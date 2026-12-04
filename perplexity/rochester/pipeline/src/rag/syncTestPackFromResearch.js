/**
 * Read Rochester_25_Test_RAG_Ingestion_Research.xlsx → download PDFs → mapping JSON.
 * PDFs land in other_product_datasheets/{urlSha256}.pdf (same stem as RAG documentId).
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { RAG_ROOT } from "./config.js";
import { resolveManufacturerProfile } from "./manufacturerProfiles.js";
import { validatePdfBuffer } from "../validatePdf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_XLSX = path.join(RAG_ROOT, "data", "Rochester_25_Test_RAG_Ingestion_Research.xlsx");

const FETCH_HEADERS = {
  Accept: "application/pdf,application/octet-stream,*/*;q=0.8",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};

function urlHash(url = "") {
  return crypto.createHash("sha256").update(String(url).trim()).digest("hex");
}

function manufacturerCode(label = "") {
  const s = String(label || "").toLowerCase();
  if (s.includes("texas")) return "TIS";
  if (s.includes("stmicro")) return "STM";
  if (s.includes("onsemi")) return "ONSEMI";
  if (s.includes("nxp") || s.includes("freescale")) return "NXP";
  if (s.includes("microchip") || s.includes("zarlink")) return "MCHP";
  if (s.includes("nexperia")) return "NEX";
  if (s.includes("analog")) return "ADI";
  return "MIXED";
}

function parseParts(partsField = "") {
  return String(partsField || "")
    .split(/[;,]/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 4);
}

function readManifestFromExcel(xlsxPath) {
  const py = `
import json, sys
import openpyxl
wb = openpyxl.load_workbook(sys.argv[1], read_only=True)
ws = wb["Source Manifest"]
rows = list(ws.iter_rows(values_only=True))
header = rows[0]
out = []
for r in rows[1:]:
    if not r or not r[5]: continue
    rec = dict(zip(header, r))
    st = str(rec.get("Source type") or "").strip().upper()
    url = str(rec.get("URL") or "").strip()
    if "PDF" not in st or not url.lower().endswith(".pdf"):
        continue
    out.append({
        "id": rec.get("ID"),
        "manufacturer": rec.get("Manufacturer"),
        "parts": rec.get("Parts/topic"),
        "tests": rec.get("Tests"),
        "url": url,
        "notes": rec.get("Ingestion / limitations"),
    })
print(json.dumps(out))
`;
  const res = spawnSync("python", ["-c", py, xlsxPath], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  if (res.status !== 0) {
    throw new Error(`Excel read failed: ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout.trim());
}

async function fetchPdf(url) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(url, { headers: FETCH_HEADERS, redirect: "follow", signal: controller.signal });
    const buffer = Buffer.from(await response.arrayBuffer());
    return { response, buffer };
  } finally {
    clearTimeout(t);
  }
}

async function downloadOne(entry, pdfDir) {
  const url = entry.url;
  const id = urlHash(url);
  const dest = path.join(pdfDir, `${id}.pdf`);
  try {
    await fs.access(dest);
    return { url, id, status: "skipped", dest };
  } catch {
    /* download */
  }
  try {
    const { response, buffer } = await fetchPdf(url);
    if (response.status !== 200) {
      return { url, id, status: "failed", error: `http_${response.status}` };
    }
    const validation = validatePdfBuffer(buffer, {
      contentType: response.headers.get("content-type") || "",
    });
    if (!validation.valid) {
      return { url, id, status: "invalid_pdf", error: validation.error };
    }
    await fs.mkdir(pdfDir, { recursive: true });
    await fs.writeFile(dest, buffer);
    return { url, id, status: "downloaded", dest, bytes: buffer.length };
  } catch (err) {
    return { url, id, status: "failed", error: err.message };
  }
}

function buildMapping(entries) {
  const mapping = [];
  for (const e of entries) {
    const mfg = manufacturerCode(e.manufacturer);
    const parts = parseParts(e.parts);
    const series = parts[0] || e.id;
    if (!parts.length) {
      mapping.push({
        productId: e.id,
        productName: series,
        series,
        manufacturer: mfg,
        datasheetUrl: e.url,
        productUrl: null,
        testIds: e.tests,
      });
      continue;
    }
    for (const pn of parts) {
      mapping.push({
        productId: `${e.id}-${pn}`,
        productName: pn,
        series,
        manufacturer: mfg,
        datasheetUrl: e.url,
        productUrl: null,
        testIds: e.tests,
      });
    }
  }
  return mapping;
}

async function main() {
  const skipTi = !process.argv.includes("--include-ti");
  const xlsxArg = process.argv.slice(2).find((a) => /\.xlsx$/i.test(a));
  const xlsx = xlsxArg ? path.resolve(xlsxArg) : DEFAULT_XLSX;

  const profile = resolveManufacturerProfile("testpack");
  const pdfDir = profile.pdfDir;
  const mappingPath = profile.mappingPath;

  console.log("[testpack] Excel:", xlsx);
  console.log("[testpack] PDF dir:", pdfDir);

  let entries = readManifestFromExcel(xlsx);
  if (skipTi) {
    entries = entries.filter((e) => !/texas instruments/i.test(String(e.manufacturer || "")));
    console.log("[testpack] Skipping TI PDFs (already in ti profile). Use --include-ti to force.");
  }
  console.log("[testpack] PDF sources:", entries.length);

  const results = [];
  for (const entry of entries) {
    results.push(await downloadOne(entry, pdfDir));
    console.log("[testpack]", entry.id, results[results.length - 1].status, entry.url.slice(0, 72));
  }

  const mapping = buildMapping(entries);
  await fs.mkdir(path.dirname(mappingPath), { recursive: true });
  await fs.writeFile(
    mappingPath,
    JSON.stringify({ generatedAt: new Date().toISOString(), mapping }, null, 2),
    "utf8"
  );

  const summary = {
    entries: entries.length,
    downloaded: results.filter((r) => r.status === "downloaded").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    failed: results.filter((r) => r.status === "failed").length,
    invalidPdf: results.filter((r) => r.status === "invalid_pdf").length,
    mappingRows: mapping.length,
    mappingPath,
    pdfDir,
  };
  await fs.writeFile(
    path.join(path.dirname(mappingPath), "testpack_sync_summary.json"),
    JSON.stringify({ summary, results }, null, 2),
    "utf8"
  );
  console.log("[testpack] done", summary);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

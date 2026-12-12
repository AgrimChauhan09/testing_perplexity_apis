/**
 * Download/copy PDFs for Rochester Electronics (REI) manufacturer only.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { logInfo, logWarn } from "./logger.js";
import {
  isWidenViewerUrl,
  resolveDatasheetDownloadUrl,
} from "./resolveDatasheetUrl.js";
import { validatePdfBuffer, validatePdfFile } from "./validatePdf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const DEFAULT_URLS = path.join(
  ROOT,
  "output",
  "rochester-manufacturer",
  "rochester_manufacturer_datasheet_urls.json"
);
const DEFAULT_PDF_DIR = path.join(ROOT, "rochester_datasheets");
const MAIN_PDF_DIR = path.join(ROOT, "datasheets");
const OUT_META = path.join(ROOT, "output", "rochester-manufacturer");

const CONCURRENCY = 8;
const TIMEOUT_MS = 25_000;

function urlHash(url) {
  return crypto.createHash("sha256").update(String(url).trim()).digest("hex");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadUrls(filePath) {
  const data = JSON.parse(await fs.readFile(filePath, "utf8"));
  return [...new Set((data.urls || []).map((u) => String(u).trim()).filter(Boolean))];
}

async function copyIfValid(src, dest) {
  try {
    const check = await validatePdfFile(src, fs);
    if (!check.valid) return false;
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    return true;
  } catch {
    return false;
  }
}

async function fetchPdf(url) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/pdf,application/octet-stream,*/*",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  return { response, buffer, contentType: response.headers.get("content-type") || "" };
}

async function downloadOne(url, pdfDir) {
  const hash = urlHash(url);
  const dest = path.join(pdfDir, `${hash}.pdf`);
  const mainSrc = path.join(MAIN_PDF_DIR, `${hash}.pdf`);

  try {
    await fs.access(dest);
    const ok = await validatePdfFile(dest, fs);
    if (ok.valid) return { url, status: "skipped", localFile: dest };
  } catch {
    /* continue */
  }

  if (await copyIfValid(mainSrc, dest)) {
    return { url, status: "copied_from_main", localFile: dest };
  }

  const fetchUrl = resolveDatasheetDownloadUrl(url);
  try {
    const { response, buffer, contentType } = await fetchPdf(fetchUrl);
    if (response.status !== 200) {
      return { url, status: "failed", error: `http_${response.status}` };
    }
    const validation = validatePdfBuffer(buffer, { contentType });
    if (!validation.valid) {
      return { url, status: "invalid_pdf", error: validation.error };
    }
    await fs.mkdir(pdfDir, { recursive: true });
    await fs.writeFile(dest, buffer);
    return { url, status: "downloaded", localFile: dest, sizeBytes: buffer.length };
  } catch (err) {
    return { url, status: "failed", error: err.message };
  }
}

async function runPool(urls, pdfDir) {
  let i = 0;
  const results = [];
  async function worker() {
    while (true) {
      const idx = i++;
      if (idx >= urls.length) break;
      results[idx] = await downloadOne(urls[idx], pdfDir);
      if ((idx + 1) % 20 === 0) {
        const ok = results.filter((r) =>
          ["downloaded", "copied_from_main", "skipped"].includes(r?.status)
        ).length;
        logInfo("REI PDF progress", { done: idx + 1, total: urls.length, ok });
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  return results;
}

async function main() {
  const urlsFile = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_URLS;
  const pdfDir = process.argv[3] ? path.resolve(process.argv[3]) : DEFAULT_PDF_DIR;

  const urls = await loadUrls(urlsFile);
  logInfo("Rochester manufacturer PDF run", { urls: urls.length, pdfDir });

  const results = await runPool(urls, pdfDir);
  const summary = {
    totalUrls: urls.length,
    downloaded: results.filter((r) => r.status === "downloaded").length,
    copiedFromMainCatalog: results.filter((r) => r.status === "copied_from_main").length,
    skippedExisting: results.filter((r) => r.status === "skipped").length,
    failed: results.filter((r) => r.status === "failed").length,
    invalidPdf: results.filter((r) => r.status === "invalid_pdf").length,
    generatedAt: new Date().toISOString(),
  };

  const files = await fs.readdir(pdfDir).catch(() => []);
  summary.pdfsOnDisk = files.filter((f) => f.endsWith(".pdf")).length;

  await fs.mkdir(OUT_META, { recursive: true });
  await fs.writeFile(
    path.join(OUT_META, "rochester_datasheets_download_summary.json"),
    JSON.stringify(summary, null, 2),
    "utf8"
  );
  await fs.writeFile(
    path.join(OUT_META, "rochester_datasheets_download_results.json"),
    JSON.stringify({ summary, results }, null, 2),
    "utf8"
  );

  console.log("\n======== Rochester (REI) datasheets ========");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

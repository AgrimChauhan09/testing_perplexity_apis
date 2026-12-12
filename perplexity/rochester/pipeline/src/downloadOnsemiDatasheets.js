/**
 * Download onsemi PDFs into onsemi_datasheets/ (hash filenames, resume-safe).
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { logInfo } from "./logger.js";
import { resolveDatasheetDownloadUrl } from "./resolveDatasheetUrl.js";
import { validatePdfBuffer, validatePdfFile } from "./validatePdf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const DEFAULT_URLS = path.join(
  ROOT,
  "output",
  "onsemi-manufacturer",
  "onsemi_manufacturer_datasheet_urls.json"
);
const DEFAULT_PDF_DIR = path.join(ROOT, "onsemi_datasheets");
const MAIN_PDF_DIR = path.join(ROOT, "datasheets");
const TI_PDF_DIR = path.join(ROOT, "Texus_datasheets");
const NSC_PDF_DIR = path.join(ROOT, "National_Semiconductor");
const OUT_META = path.join(ROOT, "output", "onsemi-manufacturer");

const CONCURRENCY = 10;
const TIMEOUT_MS = 30_000;

function urlHash(url) {
  return crypto.createHash("sha256").update(String(url).trim()).digest("hex");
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
  const altSources = [
    path.join(MAIN_PDF_DIR, `${hash}.pdf`),
    path.join(TI_PDF_DIR, `${hash}.pdf`),
    path.join(NSC_PDF_DIR, `${hash}.pdf`),
  ];

  try {
    await fs.access(dest);
    const ok = await validatePdfFile(dest, fs);
    if (ok.valid) return { url, status: "skipped", localFile: dest };
  } catch {
    /* continue */
  }

  for (const src of altSources) {
    if (await copyIfValid(src, dest)) {
      return { url, status: "copied_from_existing", localFile: dest };
    }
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
      if ((idx + 1) % 25 === 0) {
        const ok = results.filter((r) =>
          ["downloaded", "copied_from_existing", "skipped"].includes(r?.status)
        ).length;
        logInfo("onsemi PDF progress", { done: idx + 1, total: urls.length, ok });
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  return results;
}

export async function downloadOnsemiPdfs(options = {}) {
  const urlsFile = options.urlsFile || DEFAULT_URLS;
  const pdfDir = options.pdfDir || DEFAULT_PDF_DIR;

  const urls = await loadUrls(urlsFile);
  logInfo("onsemi PDF download", { urls: urls.length, pdfDir });

  const results = await runPool(urls, pdfDir);
  const summary = {
    totalUrls: urls.length,
    downloaded: results.filter((r) => r.status === "downloaded").length,
    copiedFromExisting: results.filter((r) => r.status === "copied_from_existing").length,
    skippedExisting: results.filter((r) => r.status === "skipped").length,
    failed: results.filter((r) => r.status === "failed").length,
    invalidPdf: results.filter((r) => r.status === "invalid_pdf").length,
    generatedAt: new Date().toISOString(),
  };

  const files = await fs.readdir(pdfDir).catch(() => []);
  summary.pdfsOnDisk = files.filter((f) => f.endsWith(".pdf")).length;

  await fs.mkdir(OUT_META, { recursive: true });
  await fs.writeFile(
    path.join(OUT_META, "onsemi_datasheets_download_summary.json"),
    JSON.stringify(summary, null, 2),
    "utf8"
  );
  await fs.writeFile(
    path.join(OUT_META, "onsemi_datasheets_download_results.json"),
    JSON.stringify({ summary, results }, null, 2),
    "utf8"
  );

  console.log("\n======== onsemi datasheets ========");
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

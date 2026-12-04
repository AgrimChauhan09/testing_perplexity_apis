/**
 * Phase 2: download + validate unique datasheet PDFs from datasheet_urls_az.json
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { logError, logInfo, logWarn } from "./logger.js";
import {
  isWidenViewerUrl,
  resolveDatasheetDownloadUrl,
} from "./resolveDatasheetUrl.js";
import { validatePdfBuffer, validatePdfFile } from "./validatePdf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const DEFAULT_INPUT = path.join(
  ROOT,
  "output",
  "full-catalog",
  "datasheet_urls_az.json"
);
const DEFAULT_PDF_DIR = path.join(ROOT, "datasheets");
const DEFAULT_OUTPUT_DIR = path.join(ROOT, "output");
const STATE_FILE = "datasheet_download_state.json";
const RESULTS_FILE = "datasheet_download_results.json";
const SUMMARY_FILE = "datasheet_download_summary.json";

const DEFAULT_CONCURRENCY = 10;
const WIDEN_TIMEOUT_MS = 25_000;
const VENDOR_TIMEOUT_MS = 8_000;
const LOG_EVERY = 40;
const STATE_SAVE_EVERY = 200;
const HEARTBEAT_MS = 45_000;

const FETCH_HEADERS = {
  Accept: "application/pdf,application/octet-stream,*/*;q=0.8",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};

function timeoutForFetchUrl(fetchUrl = "") {
  if (/rocelec\.widen\.net\/download/i.test(fetchUrl)) return WIDEN_TIMEOUT_MS;
  if (/widen\.net|widencdn/i.test(fetchUrl)) return WIDEN_TIMEOUT_MS;
  return VENDOR_TIMEOUT_MS;
}

function hostOf(url = "") {
  try {
    return new URL(url).hostname;
  } catch {
    return "unknown";
  }
}

function summarizeQueueHosts(queue) {
  const hosts = {};
  for (const u of queue) {
    const h = hostOf(u);
    hosts[h] = (hosts[h] || 0) + 1;
  }
  return Object.entries(hosts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([h, n]) => `${h}:${n}`);
}

function parseArgs(argv) {
  const opts = {
    input: DEFAULT_INPUT,
    pdfDir: DEFAULT_PDF_DIR,
    outputDir: DEFAULT_OUTPUT_DIR,
    concurrency: DEFAULT_CONCURRENCY,
    resume: true,
    limit: 0,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input") opts.input = path.resolve(argv[++i] || opts.input);
    else if (a === "--pdf-dir") opts.pdfDir = path.resolve(argv[++i] || opts.pdfDir);
    else if (a === "--output-dir") opts.outputDir = path.resolve(argv[++i] || opts.outputDir);
    else if (a === "--concurrency") opts.concurrency = Number(argv[++i]) || opts.concurrency;
    else if (a === "--no-resume") opts.resume = false;
    else if (a === "--limit") opts.limit = Number(argv[++i]) || 0;
    else if (a === "--help" || a === "-h") opts.help = true;
  }
  opts.concurrency = Math.min(10, Math.max(5, opts.concurrency));
  return opts;
}

function urlHash(url) {
  return crypto.createHash("sha256").update(String(url).trim()).digest("hex");
}

function localPdfPath(pdfDir, hash) {
  return path.join(pdfDir, `${hash}.pdf`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function urlPriority(url) {
  if (/widen\.net|widencdn\.net/i.test(url)) return 0;
  if (/rocelec/i.test(url)) return 1;
  return 2;
}

function sortUrlsForDownload(urls) {
  return [...urls].sort(
    (a, b) => urlPriority(a) - urlPriority(b) || a.localeCompare(b)
  );
}

async function loadUrls(inputPath) {
  const raw = await fs.readFile(inputPath, "utf8");
  const data = JSON.parse(raw);
  const urls = Array.isArray(data) ? data : data.urls || [];
  return sortUrlsForDownload(
    [...new Set(urls.map((u) => String(u).trim()).filter(Boolean))]
  );
}

async function loadState(statePath) {
  try {
    const raw = await fs.readFile(statePath, "utf8");
    const data = JSON.parse(raw);
    return { byUrl: data.byUrl || {} };
  } catch {
    return { byUrl: {} };
  }
}

async function saveStateCompact(statePath, byUrl) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const compact = {};
  for (const [url, row] of Object.entries(byUrl)) {
    compact[url] = {
      status: row.status,
      httpStatus: row.httpStatus ?? null,
      error: row.error ?? null,
      sizeBytes: row.sizeBytes ?? null,
      localFile: row.localFile ?? null,
    };
  }
  await fs.writeFile(statePath, JSON.stringify({ byUrl: compact }), "utf8");
}

function buildSummary(urls, byUrl, bytesThisRun, startedAt) {
  const values = urls.map((u) => byUrl[u]).filter(Boolean);
  const success = values.filter((r) => r.status === "success");
  const failed = values.filter((r) => r.status === "failed");
  const invalid = values.filter((r) => r.status === "invalid_pdf");
  const skipped = success.filter((r) => r.skipped);
  const downloadedNow = success.filter((r) => !r.skipped);
  const totalBytes = success.reduce((n, r) => n + (r.sizeBytes || 0), 0);

  return {
    totalUniqueUrls: urls.length,
    downloadedSuccessfully: downloadedNow.length,
    alreadyDownloadedSkipped: skipped.length,
    failed: failed.length,
    invalidPdfs: invalid.length,
    pending: urls.filter((u) => !byUrl[u] || byUrl[u].status === "pending").length,
    totalBytesDownloaded: totalBytes,
    bytesDownloadedThisRun: bytesThisRun,
    durationMs: Date.now() - startedAt,
    generatedAt: new Date().toISOString(),
  };
}

async function writeSummary(outputDir, summary) {
  await fs.mkdir(outputDir, { recursive: true });
  await fs.writeFile(path.join(outputDir, SUMMARY_FILE), JSON.stringify(summary, null, 2), "utf8");
}

async function writeFullResults(outputDir, urls, byUrl, summary) {
  const results = urls.map((url) => byUrl[url] || { url, status: "pending" });
  await fs.writeFile(
    path.join(outputDir, RESULTS_FILE),
    JSON.stringify({ summary, results }, null, 2),
    "utf8"
  );
}

async function fetchPdf(url, timeoutMs) {
  const response = await fetch(url, {
    headers: FETCH_HEADERS,
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const contentType = response.headers.get("content-type") || "";
  const buffer = Buffer.from(await response.arrayBuffer());
  return { response, contentType, buffer };
}

async function trySkipExisting(url, pdfDir, hash) {
  const filePath = localPdfPath(pdfDir, hash);
  try {
    const check = await validatePdfFile(filePath, fs);
    if (check.valid) {
      const stat = await fs.stat(filePath);
      return {
        url,
        localFile: path.relative(ROOT, filePath).replace(/\\/g, "/"),
        status: "success",
        httpStatus: 200,
        contentType: "application/pdf",
        sizeBytes: stat.size,
        skipped: true,
      };
    }
    await fs.unlink(filePath).catch(() => {});
  } catch {
    /* download */
  }
  return null;
}

async function downloadOne(url, opts) {
  const hash = urlHash(url);
  const filePath = localPdfPath(opts.pdfDir, hash);
  const fetchUrl = resolveDatasheetDownloadUrl(url);

  if (opts.resume) {
    const skip = await trySkipExisting(url, opts.pdfDir, hash);
    if (skip) return skip;
  }

  const timeoutMs = timeoutForFetchUrl(fetchUrl);

  try {
    const { response, contentType, buffer } = await fetchPdf(fetchUrl, timeoutMs);
    const httpStatus = response.status;

    if (httpStatus !== 200) {
      return {
        url,
        status: "failed",
        error: `http_${httpStatus}`,
        httpStatus,
      };
    }

    const validation = validatePdfBuffer(buffer, { contentType });
    if (!validation.valid) {
      return {
        url,
        localFile: null,
        status: "invalid_pdf",
        httpStatus,
        contentType,
        sizeBytes: buffer.length,
        error: validation.error,
      };
    }

    await fs.mkdir(opts.pdfDir, { recursive: true });
    await fs.writeFile(filePath, buffer);

    return {
      url,
      fetchUrl: fetchUrl !== url ? fetchUrl : undefined,
      localFile: path.relative(ROOT, filePath).replace(/\\/g, "/"),
      status: "success",
      httpStatus: 200,
      contentType,
      sizeBytes: buffer.length,
      skipped: false,
    };
  } catch (err) {
    const msg = err.message || String(err);
    if (msg.includes("429")) {
      await sleep(1500);
      try {
        const { response, contentType, buffer } = await fetchPdf(
          fetchUrl,
          timeoutForFetchUrl(fetchUrl)
        );
        if (response.status !== 200) {
          return { url, status: "failed", error: `http_${response.status}`, httpStatus: response.status };
        }
        const validation = validatePdfBuffer(buffer, { contentType });
        if (!validation.valid) {
          return { url, status: "invalid_pdf", httpStatus: 200, error: validation.error };
        }
        await fs.mkdir(opts.pdfDir, { recursive: true });
        await fs.writeFile(filePath, buffer);
        return {
          url,
          localFile: path.relative(ROOT, filePath).replace(/\\/g, "/"),
          status: "success",
          httpStatus: 200,
          contentType,
          sizeBytes: buffer.length,
          skipped: false,
        };
      } catch (e2) {
        return { url, status: "failed", error: e2.message || "retry_failed" };
      }
    }
    return { url, status: "failed", error: msg };
  }
}

function urlNeedsDownload(url, opts, state) {
  if (!opts.resume) return true;
  const prior = state.byUrl[url];
  if (prior?.status === "success") return false;
  if (prior?.status === "failed") return false;
  if (prior?.status === "invalid_pdf" && isWidenViewerUrl(url)) return true;
  if (prior?.status === "invalid_pdf") return false;
  return true;
}

function logProgress(urls, queue, completed, state, ctx, opts) {
  const success = urls.map((u) => state.byUrl[u]).filter((r) => r?.status === "success").length;
  let failed = 0;
  let invalid = 0;
  for (let j = Math.max(0, completed - LOG_EVERY); j < completed; j++) {
    const u = queue[j];
    const r = state.byUrl[u];
    if (r?.status === "failed") failed += 1;
    if (r?.status === "invalid_pdf") invalid += 1;
  }
  let onDisk = ctx.pdfCount;
  fs.readdir(opts.pdfDir)
    .then((files) => {
      onDisk = files.filter((f) => f.endsWith(".pdf")).length;
      ctx.pdfCount = onDisk;
      logInfo("Progress", {
        completed,
        queueSize: queue.length,
        success,
        pdfsOnDisk: onDisk,
        lastBatchFailed: failed,
        lastBatchInvalid: invalid,
        note:
          onDisk === success && failed + invalid > 0
            ? "vendor_urls_may_fail_fast_no_new_pdfs"
            : undefined,
      });
      const summary = buildSummary(urls, state.byUrl, ctx.bytesThisRun, ctx.startedAt);
      writeSummary(opts.outputDir, summary).catch(() => {});
    })
    .catch(() => {});
}

async function runPool(urls, opts, state, ctx) {
  const queue = urls.filter((url) => urlNeedsDownload(url, opts, state));
  const hostPreview = summarizeQueueHosts(queue);
  logInfo("Download queue", {
    total: urls.length,
    pending: queue.length,
    topHosts: hostPreview,
  });
  if (hostPreview.some((h) => /analog|ti\.com|maxim/i.test(h))) {
    logInfo(
      "Vendor phase: Analog/TI/Maxim URLs often block bots or return HTML — expect failures, not new PDFs"
    );
  }

  let index = 0;
  let completed = 0;
  let lastCompleted = 0;
  const heartbeat = setInterval(() => {
    if (completed === lastCompleted) {
      logInfo("Still working…", {
        completed,
        queueSize: queue.length,
        pdfsOnDisk: ctx.pdfCount,
      });
    }
    lastCompleted = completed;
  }, HEARTBEAT_MS);

  async function worker() {
    while (true) {
      const i = index++;
      if (i >= queue.length) break;
      const url = queue[i];
      const result = await downloadOne(url, opts);
      state.byUrl[url] = result;
      if (result.status === "success" && !result.skipped) {
        ctx.bytesThisRun += result.sizeBytes || 0;
      }
      completed += 1;

      if (completed % LOG_EVERY === 0) {
        logProgress(urls, queue, completed, state, ctx, opts);
      }

      if (completed % STATE_SAVE_EVERY === 0) {
        saveStateCompact(ctx.statePath, state.byUrl).catch((e) =>
          logWarn("State save failed", { error: e.message })
        );
      }
    }
  }

  const workers = Array.from({ length: opts.concurrency }, () => worker());
  await Promise.all(workers);
  clearInterval(heartbeat);
}

function printSummary(summary) {
  console.log("");
  console.log("========== Datasheet Download Summary ==========");
  console.log(`Total unique URLs:           ${summary.totalUniqueUrls}`);
  console.log(`Downloaded successfully:     ${summary.downloadedSuccessfully}`);
  console.log(`Already downloaded/skipped:  ${summary.alreadyDownloadedSkipped}`);
  console.log(`Failed:                      ${summary.failed}`);
  console.log(`Invalid PDFs:                ${summary.invalidPdfs}`);
  console.log(`Pending:                     ${summary.pending}`);
  console.log(`Total bytes downloaded:      ${summary.totalBytesDownloaded}`);
  console.log("================================================");
  console.log("");
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    console.log(`
Usage: node src/downloadDatasheets.js [options]

  --input <path>        Default: output/full-catalog/datasheet_urls_az.json
  --pdf-dir <path>      Default: ./datasheets
  --concurrency <5-10>  Default: 10
  Non-HTTP-200 responses are skipped (no PDF saved).
`);
    return;
  }

  const statePath = path.join(opts.outputDir, STATE_FILE);
  let urls = await loadUrls(opts.input);
  if (opts.limit > 0) urls = urls.slice(0, opts.limit);

  const state = opts.resume ? await loadState(statePath) : { byUrl: {} };
  await fs.mkdir(opts.pdfDir, { recursive: true });

  const startedAt = Date.now();
  const ctx = {
    startedAt,
    bytesThisRun: 0,
    statePath,
    pdfCount: 0,
  };

  logInfo("Datasheet download starting (full run)", {
    urls: urls.length,
    concurrency: opts.concurrency,
    pdfDir: opts.pdfDir,
    resume: opts.resume,
    rule: "http_200_only",
  });

  await runPool(urls, opts, state, ctx);

  const pdfFiles = await fs.readdir(opts.pdfDir).catch(() => []);
  ctx.pdfCount = pdfFiles.filter((f) => f.endsWith(".pdf")).length;

  await saveStateCompact(statePath, state.byUrl);
  const summary = buildSummary(urls, state.byUrl, ctx.bytesThisRun, startedAt);
  summary.pdfsOnDisk = ctx.pdfCount;
  await writeSummary(opts.outputDir, summary);
  try {
    await writeFullResults(opts.outputDir, urls, state.byUrl, summary);
  } catch (e) {
    logWarn("Full results JSON skipped (too large?)", { error: e.message });
    await fs.writeFile(
      path.join(opts.outputDir, "datasheet_download_results.partial.json"),
      JSON.stringify({ summary, note: "Use state file + datasheets folder for full inventory" }),
      "utf8"
    );
  }
  printSummary(summary);
}

main().catch((err) => {
  logError("Datasheet download crashed", { error: err.message, stack: err.stack });
  process.exitCode = 1;
});

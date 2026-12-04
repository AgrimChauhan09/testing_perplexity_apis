/**
 * Hybrid stage before `prepare`: triage every PDF of a profile, send only the
 * complex-table pages to Docling, write <out>/docling/<stem>.tables.json.
 *
 *   node src/rag/v2/runDocling.js --profile ae --out output/rag_v2_ae [--workers 4] [--threads 3] [--table-mode accurate|fast] [--triage-only]
 *
 * --spec-pages: also send pages whose pdf.js text carries a Min/Typ/Max spec
 * table header (Miller MMIC: pdf.js loses empty Min/Max cells there, e.g.
 * "Isolation 19 24 | dB" = Min 19, Typ 24, Max empty). --hidden-text DIR drops
 * painted-over template text first (see hiddenText.js).
 *
 * Then: runPipelineV2 --docling <out>/docling  (docs whose sidecar changed are re-prepared).
 * Resumable: triage results are cached per stem + sha256; Docling skips sidecars
 * already written for the same bytes. PDFs with no flagged page get an empty
 * sidecar (tables: []) so prepare knows they were triaged.
 */
import "../loadEnv.js";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MANUFACTURER_PROFILES } from "../manufacturerProfiles.js";
import { doclingTablesPath } from "./doclingTables.js";
import { triagePdf } from "./pageTriage.js";
import { extractPdfPages } from "../extractPdf.js";
import { loadHiddenSpans } from "./hiddenText.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../../..");
const PY = path.join(ROOT, "tools", "docling", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const RUNNER = path.join(ROOT, "tools", "docling", "run_docling.py");
const TRIAGE_VERSION = "t1";

function parseArgs(argv) {
  const o = { profile: null, out: null, workers: 4, threads: 3, tableMode: "accurate", triageOnly: false, docTypes: [], specPages: false, hiddenTextDir: null, onlyPages: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--profile") o.profile = argv[++i];
    else if (a === "--out") o.out = path.resolve(argv[++i]);
    else if (a === "--workers") o.workers = Number(argv[++i]) || o.workers;
    else if (a === "--threads") o.threads = Number(argv[++i]) || o.threads;
    else if (a === "--table-mode") o.tableMode = argv[++i];
    else if (a === "--triage-only") o.triageOnly = true;
    else if (a === "--spec-pages") o.specPages = true;
    else if (a === "--hidden-text") o.hiddenTextDir = path.resolve(argv[++i]);
    else if (a === "--only-pages") o.onlyPages = path.resolve(argv[++i]);
    else if (a === "--doc-types") o.docTypes = String(argv[++i] || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
  }
  if (!o.profile || !o.out) throw new Error("--profile and --out are required");
  return o;
}

/** Electrical-spec table page: a Min / Typ / Max column header. */
function isSpecTablePage(text = "") {
  return /\bMin\b|Min\./i.test(text) && /Typ/i.test(text) && /\bMax\b|Max\./i.test(text);
}

/**
 * pdf.js read the page right-to-left with no gaps (some Miller PDFs):
 * "dB15.51514.5Small Signal Gain", "UnitsMax.Typ.Min.Parameters",
 * "Equivalent circuitDescriptionFunctionPAD". The whole PDF comes from one
 * producer, so every page of such a document goes to Docling.
 */
function isGluedReversedPage(text = "") {
  return (
    /^(?:dBm?|dBc|GHz|MHz|mA|ns|deg)[-+±]?\d[^\n]*[A-Za-z]{3}/m.test(text) ||
    /Units?Max\.?|Max\.?Typ\.?Min|DescriptionFunction|FunctionPAD|FunctionPad/.test(text)
  );
}

async function readJson(p) {
  try {
    return JSON.parse(await fs.readFile(p, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  const profile = MANUFACTURER_PROFILES[opts.profile];
  if (!profile) throw new Error(`unknown profile ${opts.profile}`);
  const dir = path.join(opts.out, "docling");
  const triageDir = path.join(dir, "triage");
  await fs.mkdir(triageDir, { recursive: true });

  const pdfs = (await fs.readdir(profile.pdfDir, { recursive: Boolean(profile.pdfDirRecursive) }))
    .map(String)
    .filter((f) => /\.pdf$/i.test(f))
    .map((f) => path.join(profile.pdfDir, f))
    .sort();
  console.log(`[docling] ${opts.profile}: ${pdfs.length} PDFs`);

  // --doc-types DataSheet,TechnicalReference: only those mapping document types
  // get Docling; the rest get an empty sidecar (pdf.js only, no triage).
  const typeOf = new Map();
  if (opts.docTypes.length && profile.mappingPath) {
    const raw = await readJson(profile.mappingPath);
    for (const r of raw?.mapping || raw || []) if (r.localPdfStem) typeOf.set(r.localPdfStem, String(r.documentType || "DataSheet").toLowerCase());
  }
  // --only-pages FILE ({ "<pdf stem>": [page, …] }): Docling ONLY these pages of
  // these PDFs (targeted re-extraction of broken pdf.js tables). Every other PDF
  // is left untouched — no triage, no sidecar written — so prepare keeps it as is.
  const only = opts.onlyPages ? JSON.parse(await fs.readFile(opts.onlyPages, "utf8")) : null;
  const t0 = Date.now();
  const jobs = [];
  const stats = { pdfs: pdfs.length, pages: 0, flagged: 0, triaged: 0, cachedTriage: 0, emptySidecars: 0, alreadyDone: 0, errors: 0 };
  for (const [n, pdf] of pdfs.entries()) {
    const stem = path.basename(pdf, ".pdf");
    if (only && !Array.isArray(only[stem])) {
      stats.notSelected = (stats.notSelected || 0) + 1;
      continue;
    }
    const buf = await fs.readFile(pdf);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const side = await readJson(doclingTablesPath(dir, stem));
    if (opts.docTypes.length && !opts.docTypes.includes(typeOf.get(stem) || "datasheet")) {
      if (side?.sha256 !== sha256) {
        const skip = { sha256, signature: `${sha256.slice(0, 12)}:type-skipped`, pages: [], tables: [], generatedAt: new Date().toISOString() };
        await fs.writeFile(doclingTablesPath(dir, stem), JSON.stringify(skip));
      }
      stats.typeSkipped = (stats.typeSkipped || 0) + 1;
      continue;
    }
    const cachePath = path.join(triageDir, `${stem}.json`);
    let tri = await readJson(cachePath);
    if (tri?.sha256 !== sha256 || tri?.version !== TRIAGE_VERSION) {
      try {
        tri = { sha256, version: TRIAGE_VERSION, pages: await triagePdf(pdf) };
      } catch (e) {
        stats.errors += 1;
        console.warn(`[docling] triage failed ${stem}: ${e?.message || e}`);
        continue;
      }
      await fs.writeFile(cachePath, JSON.stringify(tri));
      stats.triaged += 1;
    } else stats.cachedTriage += 1;
    let pages = tri.pages.filter((p) => p.reasons.includes("complex_table")).map((p) => p.page);
    if (opts.specPages) {
      if (!Array.isArray(tri.specPages)) {
        const hidden = await loadHiddenSpans(opts.hiddenTextDir, { sourceFileIds: [stem], documentId: sha256 }).catch(() => null);
        const ex = await extractPdfPages(pdf, { hiddenSpans: hidden?.byPage || null }).catch(() => null);
        const exPages = ex?.pages || [];
        tri.reversedText = exPages.some((p) => isGluedReversedPage(p.text));
        tri.specPages = tri.reversedText
          ? exPages.filter((p) => p.text.trim()).map((p) => p.page)
          : exPages.filter((p) => isSpecTablePage(p.text)).map((p) => p.page);
        await fs.writeFile(cachePath, JSON.stringify(tri));
      }
      stats.specPages = (stats.specPages || 0) + tri.specPages.length;
      pages = [...new Set([...pages, ...tri.specPages])].sort((a, b) => a - b);
    }
    if (only) pages = [...new Set(only[stem].map(Number).filter((x) => x > 0))].sort((a, b) => a - b);
    stats.pages += tri.pages.length;
    stats.flagged += pages.length;
    // Done only if the sidecar already covers every page asked now (an empty
    // sidecar from a triage-only / complex_table-only run is redone).
    if (side?.sha256 === sha256 && pages.every((n) => (side.pages || []).includes(n))) {
      stats.alreadyDone += 1;
      continue;
    }
    if (!pages.length) {
      const empty = { sha256, signature: `${sha256.slice(0, 12)}:none`, pages: [], tables: [], generatedAt: new Date().toISOString() };
      await fs.writeFile(doclingTablesPath(dir, stem), JSON.stringify(empty));
      stats.emptySidecars += 1;
      continue;
    }
    jobs.push({ pdf, stem, sha256, pages });
    if ((n + 1) % 50 === 0) console.log(`[docling] triage ${n + 1}/${pdfs.length}`);
  }
  stats.triageSeconds = Math.round((Date.now() - t0) / 1000);
  stats.jobs = jobs.length;
  stats.jobPages = jobs.reduce((n, j) => n + j.pages.length, 0);
  console.log("[docling] triage", stats);
  const jobsPath = path.join(dir, "jobs.json");
  await fs.writeFile(jobsPath, JSON.stringify(jobs, null, 1));
  if (opts.triageOnly || !jobs.length) return;

  const workers = Math.max(1, Math.min(opts.workers, Math.floor(os.cpus().length / opts.threads)));
  console.log(`[docling] converting ${stats.jobPages} pages of ${jobs.length} PDFs (workers=${workers} threads=${opts.threads} tables=${opts.tableMode})`);
  const code = await new Promise((resolve) => {
    const p = spawn(PY, [RUNNER, "--jobs", jobsPath, "--out", dir, "--workers", String(workers), "--threads", String(opts.threads), "--table-mode", opts.tableMode], {
      stdio: "inherit",
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    p.on("close", resolve);
  });
  if (code !== 0) {
    console.error(`[docling] runner exited ${code}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

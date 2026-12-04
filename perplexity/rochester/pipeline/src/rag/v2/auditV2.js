/**
 * Validation gate for v2 chunk shards — run BEFORE anything goes to Milvus.
 *
 *   node src/rag/v2/auditV2.js [--out DIR] [--golden FILE]
 *
 * Writes <out>/audit_report.json ({ pass, checks[] }) and exits 1 on failure.
 * ingestMilvus.js refuses to ingest unless the latest report passed for the
 * same pipeline version.
 *
 * Checks (generic, per corpus):
 *  - every inventory document produced a shard; no worker failures
 *  - no chunk exceeds the embedding window (real tokens)
 *  - metadata completeness (manufacturer, page, product, MPNs, datasheet URL)
 *  - residual running headers/footers, cross-document duplicate chunks
 *  - tiny chunks, content-type mix (TOC / legal share), OCR coverage
 *  - golden checks: known facts must be present, row-intact, in ONE chunk
 */
import "../loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_V2_OUTPUT_DIR, PIPELINE_VERSION, v2TokenBudget } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = { out: DEFAULT_V2_OUTPUT_DIR, golden: path.join(__dirname, "goldenChecks.json") };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--out") o.out = path.resolve(argv[++i]);
    else if (argv[i] === "--golden") o.golden = path.resolve(argv[++i]);
  }
  return o;
}

const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : 0);

function normLine(l) {
  return l.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

export async function auditShards(outDir, goldenPath) {
  const budget = v2TokenBudget();
  const inventory = JSON.parse(await fs.readFile(path.join(outDir, "inventory.json"), "utf8"));
  const runSummary = JSON.parse(await fs.readFile(path.join(outDir, "run_summary.json"), "utf8").catch(() => "{}"));
  const docsDir = path.join(outDir, "docs");
  const files = await fs.readdir(docsDir);
  const metas = [];
  const chunkStats = {
    total: 0,
    overWindow: [],
    tokens: [],
    noManufacturer: 0,
    noPage: 0,
    noProduct: 0,
    noMpns: 0,
    noUrl: 0,
    tiny: 0,
    contentTypes: {},
    boilerplateChunks: 0,
    staleVersion: 0,
  };
  const hashDocs = new Map();
  const allChunksForGolden = [];
  const golden = JSON.parse(await fs.readFile(goldenPath, "utf8").catch(() => "[]"));
  const goldenDocs = new Set(golden.map((g) => g.sourceFileId).filter(Boolean));

  for (const f of files.filter((x) => x.endsWith(".meta.json"))) {
    const meta = JSON.parse(await fs.readFile(path.join(docsDir, f), "utf8"));
    metas.push(meta);
    if (meta.status === "duplicate") continue; // merged into its canonical document, not ingested
    const raw = await fs.readFile(path.join(docsDir, f.replace(".meta.json", ".chunks.jsonl")), "utf8").catch(() => "");
    const rows = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const lineCounts = new Map();
    for (const c of rows) {
      chunkStats.total += 1;
      chunkStats.tokens.push(c.token_count);
      if (c.token_count > budget.windowTokens - 2) chunkStats.overWindow.push(`${c.document_id.slice(0, 12)}#${c.chunk_index}:${c.token_count}`);
      if (!c.manufacturer) chunkStats.noManufacturer += 1;
      if (!c.page && c.content_type !== "metadata_only") chunkStats.noPage += 1;
      if (!c.product_name) chunkStats.noProduct += 1;
      if (!c.mpns?.length) chunkStats.noMpns += 1;
      if (!c.datasheet_url) chunkStats.noUrl += 1;
      if (c.token_count < 25) chunkStats.tiny += 1;
      if (c.pipeline_version !== PIPELINE_VERSION) chunkStats.staleVersion += 1;
      chunkStats.contentTypes[c.content_type] = (chunkStats.contentTypes[c.content_type] || 0) + 1;
      // Boilerplate is not ingested, so it does not count as a duplicate.
      if (c.content_type !== "boilerplate") {
        const set = hashDocs.get(c.content_hash) || new Set();
        set.add(c.document_id);
        hashDocs.set(c.content_hash, set);
      }
      const body = c.text.split("\n").slice(1);
      for (const l of new Set(body.filter((x) => x.trim() && (x.match(/ \| /g) || []).length < 2).map(normLine))) {
        if (l.length >= 6) lineCounts.set(l, (lineCounts.get(l) || 0) + 1);
      }
      if (c.source_file_ids?.some((id) => goldenDocs.has(id)) || golden.some((g) => g.mpn && c.chunk_mpns?.includes(g.mpn))) {
        allChunksForGolden.push(c);
      }
    }
    // A non-table line repeated in ≥30% (and ≥5) of a document's chunks is boilerplate.
    const boiler = [...lineCounts].filter(([, n]) => n >= 5 && n >= rows.length * 0.3).map(([l]) => l);
    if (boiler.length) {
      chunkStats.boilerplateChunks += rows.filter((c) => c.text.split("\n").slice(1).some((x) => boiler.includes(normLine(x)))).length;
      meta.residualBoilerplate = boiler.slice(0, 5);
    }
  }

  const crossDocDupChunks = [...hashDocs.values()].filter((s) => s.size > 1).reduce((n, s) => n + s.size - 1, 0);
  const tokens = chunkStats.tokens.sort((a, b) => a - b);
  const q = (p) => tokens[Math.min(tokens.length - 1, Math.floor(p * tokens.length))] || 0;
  const T = chunkStats.total;
  const checks = [];
  const add = (name, ok, value, threshold, severity = "fail") =>
    checks.push({ name, status: ok ? "pass" : severity, value, threshold });

  const expected = inventory.documents.length;
  const doneIds = new Set(
    metas.filter((m) => (m.status === "done" || m.status === "duplicate") && m.pipelineVersion === PIPELINE_VERSION).map((m) => m.documentId)
  );
  const missing = inventory.documents.filter((d) => !doneIds.has(d.documentId)).map((d) => d.documentId.slice(0, 12));
  add("all documents processed", missing.length === 0, { expected, done: doneIds.size, missing: missing.slice(0, 20) }, "0 missing");
  add("no worker failures", !(runSummary.failures || []).length, (runSummary.failures || []).length, 0);
  add("pipeline version consistent", chunkStats.staleVersion === 0, chunkStats.staleVersion, 0);
  add("no chunk exceeds embedding window", chunkStats.overWindow.length === 0, { count: chunkStats.overWindow.length, examples: chunkStats.overWindow.slice(0, 5), p50: q(0.5), p95: q(0.95), max: tokens.at(-1) }, `≤ ${budget.windowTokens - 2} tokens`);
  add("manufacturer present", pct(chunkStats.noManufacturer, T) <= 1, `${pct(chunkStats.noManufacturer, T)}% missing`, "≤1%");
  add("page number present", pct(chunkStats.noPage, T) <= 1, `${pct(chunkStats.noPage, T)}% missing`, "≤1%");
  add("catalogue product present", pct(chunkStats.noProduct, T) <= 5, `${pct(chunkStats.noProduct, T)}% missing`, "≤5%", "warn");
  add("MPN list present", pct(chunkStats.noMpns, T) <= 5, `${pct(chunkStats.noMpns, T)}% missing`, "≤5%");
  add("datasheet URL present", pct(chunkStats.noUrl, T) <= 5, `${pct(chunkStats.noUrl, T)}% missing`, "≤5%", "warn");
  add("residual running header/footer", pct(chunkStats.boilerplateChunks, T) <= 5, `${pct(chunkStats.boilerplateChunks, T)}% of chunks`, "≤5%", "warn");
  add("cross-document duplicate chunks", pct(crossDocDupChunks, T) <= 2, `${pct(crossDocDupChunks, T)}% (${crossDocDupChunks})`, "≤2%", "warn");
  add("tiny chunks (<25 tokens)", pct(chunkStats.tiny, T) <= 3, `${pct(chunkStats.tiny, T)}%`, "≤3%", "warn");
  const nonEvidence = (chunkStats.contentTypes.toc || 0) + (chunkStats.contentTypes.legal || 0);
  add("TOC + legal share (tagged, filterable)", pct(nonEvidence, T) <= 15, `${pct(nonEvidence, T)}%`, "≤15%", "warn");
  const unreadable = metas.filter((m) => m.extractError).map((m) => `${m.fileName} (${String(m.extractError).slice(0, 60)})`);
  add("unreadable / corrupt PDFs (indexed as catalogue metadata only)", unreadable.length === 0, unreadable.slice(0, 10), "0", "warn");
  const metaOnly = metas.filter((m) => m.metadataOnly && !m.extractError).map((m) => m.fileName);
  add("documents with no extractable text", metaOnly.length === 0, metaOnly.slice(0, 10), "0", "warn");
  const ocrTrunc = metas.filter((m) => m.ocr?.truncated).map((m) => m.fileName);
  add("OCR truncated by page cap", ocrTrunc.length === 0, ocrTrunc, "0", "warn");

  // Golden: the fact must be inside ONE chunk (row-intact), in the right document.
  const goldenResults = [];
  for (const g of golden) {
    const re = new RegExp(g.mustMatch, g.flags || "m");
    const pool = allChunksForGolden.filter(
      (c) => (!g.sourceFileId || c.source_file_ids?.includes(g.sourceFileId)) && (!g.mpn || c.chunk_mpns?.includes(g.mpn) || c.mpns?.includes(g.mpn))
    );
    const hit = pool.find((c) => re.test(c.text) && (!g.contentType || c.content_type === g.contentType));
    goldenResults.push({ name: g.name, pass: Boolean(hit), chunk: hit ? `${hit.document_id.slice(0, 12)}#${hit.chunk_index} p${hit.page}` : null, candidates: pool.length });
  }
  add("golden facts present in a single chunk", goldenResults.every((r) => r.pass), goldenResults, "all pass");

  const pass = checks.every((c) => c.status !== "fail");
  const report = {
    pass,
    pipelineVersion: PIPELINE_VERSION,
    generatedAt: new Date().toISOString(),
    totals: {
      documents: metas.length,
      textDuplicatesMerged: metas.filter((m) => m.status === "duplicate").length,
      chunks: T,
      tokens: { p50: q(0.5), p90: q(0.9), p99: q(0.99), max: tokens.at(-1) || 0 },
      contentTypes: chunkStats.contentTypes,
      extraction: metas.reduce((m, x) => ((m[x.extractionMethod] = (m[x.extractionMethod] || 0) + 1), m), {}),
      sectionSource: metas.reduce((m, x) => ((m[x.sectionSource] = (m[x.sectionSource] || 0) + 1), m), {}),
      duplicatePdfCopiesCollapsed: inventory.stats?.duplicateCopies ?? 0,
    },
    checks,
  };
  await fs.writeFile(path.join(outDir, "audit_report.json"), JSON.stringify(report, null, 1), "utf8");
  return report;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  auditShards(opts.out, opts.golden)
    .then((r) => {
      console.log(JSON.stringify(r.totals, null, 1));
      for (const c of r.checks) {
        const v = typeof c.value === "object" ? JSON.stringify(c.value).slice(0, 400) : c.value;
        console.log(`${c.status === "pass" ? "PASS" : c.status.toUpperCase()}  ${c.name}: ${v}  (${c.threshold})`);
      }
      console.log(r.pass ? "\nAUDIT PASSED" : "\nAUDIT FAILED — fix before ingesting to Milvus");
      if (!r.pass) process.exitCode = 1;
    })
    .catch((err) => {
      console.error("[audit] failed", err);
      process.exitCode = 1;
    });
}

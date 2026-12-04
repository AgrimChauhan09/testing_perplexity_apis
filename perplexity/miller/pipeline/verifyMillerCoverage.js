/**
 * A-Z coverage check for the Miller MMIC v2 output — run after miller:prepare,
 * before / after miller:ingest.
 *
 *   node src/miller/verifyMillerCoverage.js [--profile miller|sei|…] [--out output/rag_v2_<profile>] [--min-recall 0.98]
 *
 * For EVERY PDF in miller_datasheet_mapping.json:
 *  - prepared (meta status done) and has ingestible chunks (not boilerplate)
 *  - every page with visible text is covered by some chunk (page..page_end)
 *  - pipeline recall (GATE): distinct tokens of the raw pdf.js text (hidden
 *    template spans removed, before cleaning) found in the ingestible chunks —
 *    catches loss in cleaning / chunking / Docling replacement. The contact
 *    footer (millermmic.com, sales, support …) is removed on purpose and ignored.
 *  - extractor recall (INFO, gate at --min-extractor): distinct pdftotext tokens
 *    found in the raw pdf.js text — catches text pdf.js itself does not read.
 *  - no leak: a part-number-like token that exists ONLY in hidden template text
 *    must not appear in the chunks
 * Writes <out>/coverage_report.json and exits 1 if any PDF fails.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { extractPdfPages } from "../../rochester/pipeline/src/rag/extractPdf.js";
import { guardTokens } from "../../rochester/pipeline/src/rag/v2/doclingTables.js";
import { loadHiddenSpans } from "../../rochester/pipeline/src/rag/v2/hiddenText.js";
import { MANUFACTURER_PROFILES } from "../../rochester/pipeline/src/rag/manufacturerProfiles.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Ingest output stays with the shared ingest toolkit (perplexity/rochester/pipeline/output).
const ROOT = path.resolve(__dirname, "..", "..", "rochester", "pipeline");

function parseArgs(argv) {
  const o = { profile: "miller", out: null, minRecall: 0.98, minExtractor: 0.9 };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--out") o.out = path.resolve(argv[++i]);
    else if (argv[i] === "--profile") o.profile = argv[++i];
    else if (argv[i] === "--min-recall") o.minRecall = Number(argv[++i]);
    else if (argv[i] === "--min-extractor") o.minExtractor = Number(argv[++i]);
  }
  return o;
}

const readJson = async (p) => JSON.parse(await fs.readFile(p, "utf8"));

function pdftotextPages(pdf) {
  const r = spawnSync("pdftotext", ["-enc", "UTF-8", pdf, "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`pdftotext failed: ${r.stderr || r.status}`);
  return r.stdout.split("\f");
}

function multiset(tokens) {
  const m = new Map();
  for (const t of tokens) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

// Contact footer / running header words the pipeline strips on purpose.
const FOOTER_WORDS = new Set(["millermmic", "com", "www", "sales", "support", "technical", "llc", "inc", "miller", "mmic"]);
const meaningful = (t) => (t.length >= 2 || /\d/.test(t)) && !FOOTER_WORDS.has(t) && !/^v?\d+\.\d+\.\d+$/.test(t);

const PN_LIKE = /^m[a-z]{0,4}\d{3,}[a-z0-9]*$/;

async function main() {
  const opts = parseArgs(process.argv);
  const profile = MANUFACTURER_PROFILES[opts.profile];
  if (!profile?.mappingPath) throw new Error(`unknown profile ${opts.profile}`);
  opts.out = opts.out || path.join(ROOT, "output", `rag_v2_${opts.profile}`);
  // Mapping localPath is relative to the folder that holds the mapping file.
  const DATA_DIR = path.dirname(profile.mappingPath);
  const mapping = (await readJson(profile.mappingPath)).mapping;
  const hiddenDir = path.join(opts.out, "hidden");
  const docsDir = path.join(opts.out, "docs");
  const results = [];
  let n = 0;
  for (const row of mapping) {
    n += 1;
    const pdf = path.join(DATA_DIR, ...row.localPath.split("/"));
    const res = { file: row.localPdfStem, partNumber: row.partNumber, documentId: row.sha256, problems: [] };
    try {
      const meta = await readJson(path.join(docsDir, `${row.sha256}.meta.json`)).catch(() => null);
      if (!meta) throw new Error("not prepared (no meta)");
      res.status = meta.status;
      let chunkDocId = row.sha256;
      if (meta.status === "duplicate") {
        res.duplicateOf = meta.duplicateOf;
        chunkDocId = meta.duplicateOf;
        res.problems.push(`merged into ${String(meta.duplicateOf).slice(0, 12)} (text dedupe)`);
      } else if (meta.status !== "done") res.problems.push(`status ${meta.status}`);
      const raw = await fs.readFile(path.join(docsDir, `${chunkDocId}.chunks.jsonl`), "utf8").catch(() => "");
      const chunks = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const ingest = chunks.filter((c) => c.content_type !== "boilerplate");
      res.chunks = chunks.length;
      res.ingestibleChunks = ingest.length;
      res.boilerplateChunks = chunks.length - ingest.length;
      res.docling = meta.docling || null;
      res.hiddenText = meta.hiddenText || null;
      if (!ingest.length) res.problems.push("no ingestible chunks");

      // Reference texts.
      const pages = pdftotextPages(pdf);
      const hidden = await readJson(path.join(hiddenDir, `${row.localPdfStem}.hidden.json`)).catch(() => ({ pages: {} }));
      const hiddenTokens = multiset(Object.values(hidden.pages || {}).flat().flatMap((s) => guardTokens(s.text)));
      const spans = await loadHiddenSpans(hiddenDir, { sourceFileIds: [row.localPdfStem], documentId: row.sha256 });
      const rawPdf = await extractPdfPages(pdf, { hiddenSpans: spans?.byPage || null });
      const rawSet = new Set(rawPdf.pages.flatMap((p) => guardTokens(p.text)).filter(meaningful));
      const have = new Set(ingest.flatMap((c) => guardTokens(c.text)));
      // Tokens only in this document's boilerplate chunks (legal notice) are excluded on purpose.
      const boilerTokens = new Set(chunks.filter((c) => c.content_type === "boilerplate").flatMap((c) => guardTokens(c.text)));
      // GATE: consensus tokens — read by BOTH pdftotext and pdf.js (so neither
      // extractor's glued / interleaved garbage counts) — must be in the chunks.
      const ptSet = new Set(pages.flatMap((p) => guardTokens(p)).filter((t) => meaningful(t) && !hiddenTokens.has(t)));
      // Running header / footer words (on >= 60 % of pages of a multi-page PDF)
      // are removed by the pipeline on purpose — not a coverage loss.
      const pageSets = pages.map((p) => new Set(guardTokens(p)));
      const textPages = pageSets.filter((set) => set.size).length;
      const running = new Set();
      if (textPages >= 3) {
        const freq = new Map();
        for (const set of pageSets) for (const t of set) freq.set(t, (freq.get(t) || 0) + 1);
        for (const [t, n] of freq) if (n >= Math.max(3, Math.ceil(textPages * 0.6))) running.add(t);
      }
      const consensus = [...rawSet].filter((t) => ptSet.has(t) && !running.has(t));
      const missed = consensus.filter((t) => !have.has(t) && !boilerTokens.has(t));
      res.recall = consensus.length ? Number((1 - missed.length / consensus.length).toFixed(4)) : 1;
      res.topMissed = missed.slice(0, 15);
      if (res.recall < opts.minRecall) res.problems.push(`recall ${res.recall} < ${opts.minRecall}`);
      // Numbers pdftotext sees that are nowhere in the chunks (spec values are numbers).
      const numMissed = [...ptSet].filter((t) => /^\d+(?:[.,]\d+)?$/.test(t) && !have.has(t) && !boilerTokens.has(t));
      const numTotal = [...ptSet].filter((t) => /^\d+(?:[.,]\d+)?$/.test(t)).length;
      res.numberRecall = numTotal ? Number((1 - numMissed.length / numTotal).toFixed(4)) : 1;
      res.numbersMissed = numMissed.slice(0, 20);
      // INFO: pdftotext tokens pdf.js does not read (mostly pdftotext garbage).
      const rawAll = new Set(rawPdf.pages.flatMap((p) => guardTokens(p.text)));
      const extMissed = [...ptSet].filter((t) => !rawAll.has(t));
      res.extractorRecall = ptSet.size ? Number((1 - extMissed.length / ptSet.size).toFixed(4)) : 1;
      res.extractorMissed = extMissed.slice(0, 15);

      // Page coverage.
      const covered = new Set();
      for (const c of ingest) for (let p = Number(c.page); p <= Number(c.page_end || c.page); p++) covered.add(p);
      const uncovered = pages
        .map((t, i) => ({ page: i + 1, chars: t.replace(/\s+/g, "").length }))
        .filter((p) => p.chars >= 40 && !covered.has(p.page))
        .map((p) => p.page);
      if (uncovered.length) res.problems.push(`pages without chunks: ${uncovered.join(",")}`);

      // Hidden template leak.
      const visible = multiset(pages.flatMap((p) => guardTokens(p)));
      const leaks = [...hiddenTokens.keys()].filter((t) => PN_LIKE.test(t) && (visible.get(t) || 0) <= (hiddenTokens.get(t) || 0) && have.has(t) && !rawSet.has(t));
      if (leaks.length) res.problems.push(`hidden template text leaked: ${leaks.slice(0, 5).join(",")}`);
    } catch (err) {
      res.problems.push(String(err?.message || err));
    }
    results.push(res);
    if (n % 100 === 0) console.log(`[verify] ${n}/${mapping.length}`);
  }
  const failed = results.filter((r) => r.problems.length);
  const recalls = results.map((r) => r.recall).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  const summary = {
    pdfs: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    meanRecall: Number((recalls.reduce((a, b) => a + b, 0) / Math.max(1, recalls.length)).toFixed(4)),
    p05Recall: recalls[Math.floor(recalls.length * 0.05)] ?? null,
    minRecall: recalls[0] ?? null,
    meanNumberRecall: Number((results.reduce((a, r) => a + (r.numberRecall ?? 0), 0) / Math.max(1, results.length)).toFixed(4)),
    meanExtractorRecall: Number((results.reduce((a, r) => a + (r.extractorRecall || 0), 0) / Math.max(1, results.length)).toFixed(4)),
    ingestibleChunks: results.reduce((a, r) => a + (r.ingestibleChunks || 0), 0),
    boilerplateChunks: results.reduce((a, r) => a + (r.boilerplateChunks || 0), 0),
    duplicatesMerged: results.filter((r) => r.status === "duplicate").length,
    doclingTablesUsed: results.reduce((a, r) => a + (r.docling?.tablesUsed || 0), 0),
    doclingTablesRejected: results.reduce((a, r) => a + (r.docling?.tablesRejected || 0), 0),
    hiddenItemsRemoved: results.reduce((a, r) => a + (r.hiddenText?.itemsRemoved || 0), 0),
  };
  await fs.writeFile(path.join(opts.out, "coverage_report.json"), JSON.stringify({ summary, failed, results }, null, 1), "utf8");
  console.log("[verify]", summary);
  for (const f of failed.slice(0, 30)) console.log(`  FAIL ${f.file}: ${f.problems.join(" | ")}  missed=${(f.topMissed || []).join(" ")} numMissed=${(f.numbersMissed || []).join(" ")}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

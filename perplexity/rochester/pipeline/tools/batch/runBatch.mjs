/**
 * One command per re-crawl batch (docs/batch<N>_datasheet_urls.json from tools/batch/buildBatches.mjs):
 *   download → html (HTML pages → PDF) → check (already in Milvus) → mapping → prepare → audit → ingest
 * into the AE-cluster collection rochester_datasheet_chunks_extra_v2 (profile "batch", RE_BATCH=<N>).
 *
 * Resumable: finished steps are recorded in output/batch<N>_state.json and skipped on the next run; every
 * step itself is resumable too (download / ingest skip what is done). Stops at the first failing step.
 * Logs: output/batch<N>_<step>.log. Temp files go to the pipeline drive (C: is nearly full).
 *
 *   node tools/batch/runBatch.mjs --batch 3                 one batch
 *   node tools/batch/runBatch.mjs --batches 3,4,5           several, in order
 *   node tools/batch/runBatch.mjs --batch 3 --from prepare  redo from a step
 *   node tools/batch/runBatch.mjs --batch 3 --until audit   stop before ingest
 *   --workers 4 (ingest), --prepare-concurrency 6, --dl-concurrency 8, --delete-pdfs (after a clean ingest)
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const batches = String(arg("--batches", arg("--batch", ""))).split(",").map((s) => s.trim()).filter(Boolean);
if (!batches.length) throw new Error("--batch <N> or --batches N,M required");
const STEPS = ["download", "html", "check", "mapping", "prepare", "audit", "ingest"];
const from = arg("--from", "");
const until = arg("--until", "");
const WORKERS = arg("--workers", "4");
const PREP = arg("--prepare-concurrency", "6");
const DLC = arg("--dl-concurrency", "8");

const tmp = path.join(ROOT, "output", "tmp");
fs.mkdirSync(tmp, { recursive: true });

function commands(n) {
  const urls = `docs/batch${n}_datasheet_urls.json`;
  const dir = `datasheets_batch${n}`;
  const out = `output/rag_v2_batch${n}`;
  return {
    download: ["node", "tools/downloadMissingDatasheets.mjs", "--urls", urls, "--out", dir, "--concurrency", DLC],
    html: ["node", "tools/batch/htmlToPdf.mjs", "--dir", dir, "--urls", urls, "--concurrency", "3"],
    check: ["node", "tools/rei_new/checkExisting.mjs", "--dir", dir],
    mapping: ["node", "tools/buildRestMapping.mjs", "--dir", dir],
    prepare: ["node", "src/rag/v2/runPipelineV2.js", "--profiles", "batch", "--out", out, "--boilerplate-keep-data", "--boilerplate-min-docs", "20", "--concurrency", PREP],
    audit: ["node", "src/rag/v2/auditV2.js", "--out", out, "--golden", "src/rag/v2/goldenChecks_none.json"],
    ingest: ["node", "src/rag/milvus/ingestMilvus.js", "--out", out, "--collection", "rochester_datasheet_chunks_extra_v2", "--target", "rochester_extra", "--workers", WORKERS],
  };
}

function run(cmd, log, env) {
  return new Promise((resolve) => {
    const fd = fs.openSync(log, "a");
    const child = spawn(cmd[0], cmd.slice(1), { cwd: ROOT, env, stdio: ["ignore", fd, fd], windowsHide: true });
    child.on("exit", (code) => { fs.closeSync(fd); resolve(code ?? 1); });
    child.on("error", () => { fs.closeSync(fd); resolve(1); });
  });
}

for (const n of batches) {
  if (!fs.existsSync(path.join(ROOT, `docs/batch${n}_datasheet_urls.json`))) throw new Error(`docs/batch${n}_datasheet_urls.json missing — run tools/batch/buildBatches.mjs`);
  const stateFile = path.join(ROOT, "output", `batch${n}_state.json`);
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { done: {} };
  if (from) for (const s of STEPS.slice(STEPS.indexOf(from))) delete state.done[s];
  const env = {
    ...process.env,
    RE_BATCH: String(n),
    DL_TIMEOUT_MS: process.env.DL_TIMEOUT_MS || "180000",
    RAG_OCR_ENGINE: process.env.RAG_OCR_ENGINE || "native",
    NODE_OPTIONS: process.env.NODE_OPTIONS || "--max-old-space-size=8192",
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
  };
  const cmds = commands(n);
  for (const step of STEPS) {
    if (until && STEPS.indexOf(step) >= STEPS.indexOf(until)) break;
    if (state.done[step]) { console.log(`[batch${n}] ${step}: done earlier, skipped`); continue; }
    const log = path.join(ROOT, "output", `batch${n}_${step}.log`);
    const t0 = Date.now();
    console.log(`[batch${n}] ${step} start ${new Date().toISOString()} → ${path.relative(ROOT, log)}`);
    const code = await run(cmds[step], log, env);
    const min = ((Date.now() - t0) / 60000).toFixed(1);
    if (code !== 0) {
      console.log(`[batch${n}] ${step} FAILED (exit ${code}) after ${min} min — fix and re-run (finished steps are skipped)`);
      process.exit(code);
    }
    state.done[step] = new Date().toISOString();
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 1));
    console.log(`[batch${n}] ${step} ok (${min} min)`);
  }
  if (process.argv.includes("--delete-pdfs") && state.done.ingest) {
    const dir = path.join(ROOT, `datasheets_batch${n}`);
    let removed = 0;
    for (const f of fs.readdirSync(dir)) if (/\.(pdf|html)$/i.test(f)) { fs.rmSync(path.join(dir, f)); removed++; }
    console.log(`[batch${n}] deleted ${removed} downloaded files (JSON reports, mapping and shards kept)`);
  }
  console.log(`[batch${n}] finished`);
}

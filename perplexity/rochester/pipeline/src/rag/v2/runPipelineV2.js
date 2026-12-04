/**
 * Datasheet RAG v2 — PDFs → per-document chunk shards (no embedding here).
 *
 *   node src/rag/v2/runPipelineV2.js --profiles testpack,rei [--out DIR]
 *        [--concurrency N] [--limit N] [--force] [--skip-ocr]
 *
 * Streaming + resumable: documents are hashed and de-duplicated first, then
 * processed by a worker pool; each finished document writes its own shard, so
 * a crash or Ctrl-C resumes from the last finished document. No corpus-wide
 * in-memory arrays and no single giant JSON file (the v1 chunks.json would
 * exceed Node's max string length at ~19k PDFs).
 *
 * Next: node src/rag/v2/auditV2.js  →  node src/rag/milvus/ingestMilvus.js
 */
import "../loadEnv.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { DEFAULT_V2_OUTPUT_DIR, PIPELINE_VERSION, resolveV2Profiles, v2EmbeddingModel, v2TokenBudget } from "./config.js";
import { buildSourceInventory } from "./sourceInventory.js";
import { tagCorpusBoilerplate } from "./corpusBoilerplate.js";
import { dedupeByText } from "./textDedupe.js";
import { doclingSignature } from "./doclingTables.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = { profiles: ["testpack", "rei"], out: DEFAULT_V2_OUTPUT_DIR, concurrency: 0, limit: 0, force: false, skipOcr: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--profiles") o.profiles = String(argv[++i]).split(",").filter(Boolean);
    else if (a === "--out") o.out = path.resolve(argv[++i]);
    else if (a === "--concurrency") o.concurrency = Number(argv[++i]) || 0;
    else if (a === "--limit") o.limit = Number(argv[++i]) || 0;
    else if (a === "--force") o.force = true;
    else if (a === "--skip-ocr") o.skipOcr = true;
    else if (a === "--docling") o.doclingDir = path.resolve(argv[++i]);
    else if (a === "--hidden-text") o.hiddenTextDir = path.resolve(argv[++i]);
    else if (a === "--no-text-dedupe") o.noTextDedupe = true;
    else if (a === "--boilerplate-keep-data") o.boilerplateKeepData = true;
    else if (a === "--boilerplate-min-docs") o.boilerplateMinDocs = Number(argv[++i]) || undefined;
  }
  if (!o.concurrency) o.concurrency = Math.max(1, Math.min(6, os.cpus().length - 1));
  return o;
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
  const profiles = resolveV2Profiles(opts.profiles);
  const model = v2EmbeddingModel();
  const budget = v2TokenBudget();
  await fs.mkdir(path.join(opts.out, "docs"), { recursive: true });
  console.log(`[v2] pipeline ${PIPELINE_VERSION} profiles=${opts.profiles.join(",")} out=${opts.out}`);
  console.log(`[v2] tokenizer=${model} budget=${JSON.stringify(budget)} workers=${opts.concurrency}`);

  const t0 = Date.now();
  const inv = await buildSourceInventory(profiles, { limit: opts.limit, log: console.log });
  console.log("[v2] inventory", inv.stats);
  await fs.writeFile(
    path.join(opts.out, "inventory.json"),
    JSON.stringify(
      {
        pipelineVersion: PIPELINE_VERSION,
        profiles: opts.profiles,
        stats: inv.stats,
        documents: inv.documents.map((d) => ({
          documentId: d.documentId,
          profile: d.profile,
          fileName: d.fileName,
          sourceFileIds: d.sourceFileIds,
          aliases: d.aliases,
          productCount: d.products.length,
        })),
      },
      null,
      1
    ),
    "utf8"
  );

  const todo = [];
  let skipped = 0;
  for (const d of inv.documents) {
    const meta = await readJson(path.join(opts.out, "docs", `${d.documentId}.meta.json`));
    // --docling: a document whose Docling table sidecar changed is prepared again.
    const sig = opts.doclingDir ? await doclingSignature(opts.doclingDir, d) : null;
    const doclingStale = Boolean(opts.doclingDir) && meta?.status === "done" && (meta.docling?.signature || null) !== sig;
    if (!opts.force && !doclingStale && (meta?.status === "done" || meta?.status === "duplicate") && meta.pipelineVersion === PIPELINE_VERSION) skipped += 1;
    else todo.push(d);
  }
  // Large PDFs first so the tail of the run is not one 600-page document.
  todo.sort((a, b) => (b.size || 0) - (a.size || 0));
  console.log(`[v2] to process: ${todo.length} (already done: ${skipped})`);

  // Resume bookkeeping: the inventory takes PDFs in sorted file-name order and
  // stops at --limit unique documents, so "--limit 4000" later covers the same
  // first 2000 (skipped: shards exist) plus the next 2000.
  const lastInventoryDoc = inv.documents[inv.documents.length - 1] || null;
  const progressPath = path.join(opts.out, "progress.json");
  const writeProgress = async (extra = {}) => {
    const body = {
      stage: "prepare",
      pipelineVersion: PIPELINE_VERSION,
      profiles: opts.profiles,
      limit: opts.limit || null,
      inventoryUniqueDocuments: inv.documents.length,
      inventoryPdfFilesScanned: inv.stats.pdfFilesScanned,
      lastPdfInInventory: lastInventoryDoc ? lastInventoryDoc.fileName : null,
      alreadyDoneBeforeThisRun: skipped,
      processedThisRun: done,
      remainingThisRun: Math.max(0, todo.length - done),
      failuresThisRun: failures.length,
      updatedAt: new Date().toISOString(),
      howToContinue:
        `node src/rag/v2/runPipelineV2.js --profiles ${opts.profiles.join(",")} --out ${path.relative(process.cwd(), opts.out) || "."} --limit ${(opts.limit || inv.documents.length) + 2000}` +
        "  (raise --limit; finished documents are skipped)",
      ...extra,
    };
    await fs.writeFile(progressPath, JSON.stringify(body, null, 1), "utf8").catch(() => {});
  };

  const failures = [];
  let done = 0;
  let nextIdx = 0;
  await writeProgress({ status: "running" });
  const workers = Array.from({ length: Math.min(opts.concurrency, todo.length || 1) }, () =>
    new Worker(path.join(__dirname, "worker.js"), { workerData: { outDir: opts.out, model, budget, skipOcr: opts.skipOcr, doclingDir: opts.doclingDir || null, hiddenTextDir: opts.hiddenTextDir || null } })
  );
  await new Promise((resolve) => {
    if (!todo.length) return resolve();
    let active = 0;
    const feed = (w) => {
      if (nextIdx >= todo.length) {
        if (active === 0) resolve();
        return;
      }
      active += 1;
      w.postMessage(todo[nextIdx++]);
    };
    for (const w of workers) {
      w.on("message", (msg) => {
        active -= 1;
        done += 1;
        for (const l of msg.logs || []) console.log(l);
        if (msg.ok) {
          console.log(`[v2] ${done}/${todo.length} ${msg.documentId.slice(0, 12)} chunks=${msg.meta.chunkCount} pages=${msg.meta.pageCount} ${msg.meta.extractionMethod} ${msg.ms}ms`);
        } else {
          failures.push({ documentId: msg.documentId, error: String(msg.error).slice(0, 2000) });
          console.error(`[v2] FAILED ${msg.documentId.slice(0, 12)}: ${String(msg.error).split("\n")[0]}`);
        }
        if (done % 25 === 0) writeProgress({ status: "running" });
        feed(w);
      });
      w.on("error", (err) => {
        active -= 1;
        failures.push({ documentId: "worker", error: err?.stack || String(err) });
        console.error("[v2] worker crashed", err);
        if (active === 0 && nextIdx >= todo.length) resolve();
      });
      feed(w);
    }
  });
  await Promise.all(workers.map((w) => w.terminate()));

  // Near-duplicate documents by text (different bytes, same datasheet text).
  // --no-text-dedupe: every PDF keeps its own chunks (part variants whose
  // datasheets differ only in a few values must not be merged away).
  const dedupe = opts.noTextDedupe ? { skipped: true } : await dedupeByText(opts.out, { log: console.log });
  console.log("[v2] text dedupe", dedupe);
  // Corpus-wide boilerplate (same chunk text in ≥5 documents) → not evidence.
  const boilerplate = await tagCorpusBoilerplate(opts.out, { log: console.log, keepData: Boolean(opts.boilerplateKeepData), ...(opts.boilerplateMinDocs ? { minDocs: opts.boilerplateMinDocs } : {}) });

  const summary = {
    pipelineVersion: PIPELINE_VERSION,
    profiles: opts.profiles,
    inventory: inv.stats,
    processedThisRun: done,
    skippedAlreadyDone: skipped,
    failures,
    textDedupe: dedupe,
    boilerplate,
    seconds: Math.round((Date.now() - t0) / 1000),
    finishedAt: new Date().toISOString(),
  };
  await fs.writeFile(path.join(opts.out, "run_summary.json"), JSON.stringify(summary, null, 1), "utf8");
  await writeProgress({ status: failures.length ? "finished_with_failures" : "finished", failures: failures.slice(0, 50) });
  console.log("[v2] done", { processed: done, skipped, failures: failures.length, seconds: summary.seconds });
  console.log("[v2] next: node src/rag/v2/auditV2.js --out", opts.out);
  if (failures.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error("[v2] failed", err);
  process.exitCode = 1;
});

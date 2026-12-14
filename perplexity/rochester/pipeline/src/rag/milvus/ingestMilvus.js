/**
 * v2 shards → Milvus (Zilliz Cloud), dense (bge) + BM25 sparse.
 *
 *   node src/rag/milvus/ingestMilvus.js [--out DIR] [--collection NAME]
 *        [--recreate] [--force] [--limit-docs N] [--skip-audit-gate]
 *
 * - Refuses to run unless <out>/audit_report.json passed for this pipeline
 *   version and is newer than the last pipeline run (validation gate).
 * - Idempotent per document: rows of a document are deleted (document_id ==)
 *   before its new rows are inserted, so a re-chunked document never leaves
 *   stale chunks behind; unchanged documents are skipped via a content hash.
 * - Resumable: progress is saved after every document.
 */
import "../loadEnv.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { DEFAULT_V2_OUTPUT_DIR, PIPELINE_VERSION, v2EmbeddingDimension, v2EmbeddingLabel } from "../v2/config.js";
import { chunkToRow, collectionSchema, exprString, indexParams } from "./schema.js";
import { loadMilvusConfig, ZillizClient } from "./zillizClient.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = { out: DEFAULT_V2_OUTPUT_DIR, collection: null, recreate: false, force: false, limitDocs: 0, skipGate: false, insertBatch: 64 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") o.out = path.resolve(argv[++i]);
    else if (a === "--collection") o.collection = argv[++i];
    else if (a === "--recreate") o.recreate = true;
    else if (a === "--force") o.force = true;
    else if (a === "--limit-docs") o.limitDocs = Number(argv[++i]) || 0;
    else if (a === "--skip-audit-gate") o.skipGate = true;
    else if (a === "--insert-batch") o.insertBatch = Number(argv[++i]) || 64;
    else if (a === "--workers") o.workers = Number(argv[++i]) || 0;
    else if (a === "--target") o.target = String(argv[++i] || "").toLowerCase();
  }
  return o;
}

async function readJson(p, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(p, "utf8"));
  } catch {
    return fallback;
  }
}

async function assertAuditGate(outDir) {
  const report = await readJson(path.join(outDir, "audit_report.json"));
  const run = await readJson(path.join(outDir, "run_summary.json"), {});
  if (!report) throw new Error("No audit_report.json — run: node src/rag/v2/auditV2.js");
  if (!report.pass) throw new Error("Latest audit FAILED — fix the shards before ingesting (see audit_report.json).");
  if (report.pipelineVersion !== PIPELINE_VERSION) throw new Error(`Audit is for ${report.pipelineVersion}, pipeline is ${PIPELINE_VERSION} — re-run the audit.`);
  if (run.finishedAt && new Date(report.generatedAt) < new Date(run.finishedAt)) {
    throw new Error("Audit is older than the last pipeline run — re-run the audit.");
  }
}

export async function ensureCollection(client, name, dim, { recreate = false, log = console.log } = {}) {
  if (recreate && (await client.hasCollection(name))) {
    log(`[milvus] dropping ${name}`);
    await client.dropCollection(name);
  }
  if (!(await client.hasCollection(name))) {
    log(`[milvus] creating ${name} (dim=${dim}, dense COSINE + BM25 sparse)`);
    try {
      await client.createCollection({ collectionName: name, schema: collectionSchema(dim), indexParams: indexParams() });
    } catch (err) {
      // Some tiers reject scalar indexes on create — fall back to vector indexes only.
      log(`[milvus] create with scalar indexes failed (${err.message}); retrying with vector indexes only`);
      if (await client.hasCollection(name)) await client.dropCollection(name);
      await client.createCollection({ collectionName: name, schema: collectionSchema(dim), indexParams: indexParams().slice(0, 2) });
    }
  } else {
    const desc = await client.describeCollection(name);
    const dense = desc?.fields?.find((f) => f.name === "dense");
    const d = Number(dense?.params?.find?.((p) => p.key === "dim")?.value ?? dense?.params?.dim ?? dim);
    if (d && d !== dim) throw new Error(`Collection ${name} has dim ${d}, embedder has ${dim} — use --recreate or another collection.`);
  }
  await client.loadCollection(name);
}

function docHash(chunks, model) {
  const h = crypto.createHash("sha256");
  h.update(`${PIPELINE_VERSION}|${model}|`);
  for (const c of chunks) h.update(`${c.chunk_id}:${c.content_hash};`);
  return h.digest("hex");
}

async function main() {
  const opts = parseArgs(process.argv);
  // --target ae → Advanced Energy cluster (separate credentials / collection).
  const cfg = loadMilvusConfig(process.env, { target: opts.target });
  const collection = opts.collection || cfg.collection;
  if (!opts.skipGate) await assertAuditGate(opts.out);
  else console.warn("[milvus] WARNING: audit gate skipped");

  // "Xenova/bge-small-en-v1.5:q8" — stored per row and in the state hash.
  const model = v2EmbeddingLabel();
  const dim = v2EmbeddingDimension();
  const client = new ZillizClient(cfg);
  await ensureCollection(client, collection, dim, { recreate: opts.recreate });

  const statePath = path.join(opts.out, `milvus_state_${collection}.json`);
  const state = opts.recreate ? {} : await readJson(statePath, {});
  const saveState = () => fs.writeFile(statePath, JSON.stringify(state), "utf8");
  const docsDir = path.join(opts.out, "docs");
  let metas = (await fs.readdir(docsDir)).filter((f) => f.endsWith(".meta.json")).sort();
  if (opts.limitDocs) metas = metas.slice(0, opts.limitDocs);

  // Plan: which documents need (re)writing; duplicates get their rows removed.
  const todo = [];
  let skipped = 0;
  for (const mf of metas) {
    const meta = await readJson(path.join(docsDir, mf));
    if (meta?.status === "duplicate") {
      if (state[meta.documentId]) {
        await client.deleteWhere(collection, `document_id == ${exprString(meta.documentId)}`);
        delete state[meta.documentId];
        await saveState();
      }
      skipped += 1;
      continue;
    }
    if (meta?.status !== "done") continue;
    const raw = await fs.readFile(path.join(docsDir, mf.replace(".meta.json", ".chunks.jsonl")), "utf8");
    const chunks = raw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((c) => c.content_type !== "boilerplate");
    const hash = docHash(chunks, model);
    if (!opts.force && state[meta.documentId] === hash) {
      skipped += 1;
      continue;
    }
    todo.push({ metaFile: mf, documentId: meta.documentId, fileName: meta.fileName, hash, rows: chunks.length });
  }
  // Big documents first so the run does not end on one long tail document.
  todo.sort((a, b) => b.rows - a.rows);
  const totalRows = todo.reduce((n, d) => n + d.rows, 0);
  const cpu = os.cpus().length;
  const workers = Math.max(1, Math.min(opts.workers || Math.min(4, Math.floor(cpu / 3)) || 1, todo.length || 1));
  const onnxThreads = Math.max(1, Math.floor(cpu / workers));
  console.log(
    `[milvus] target=${cfg.target} endpoint=${cfg.endpoint.replace(/^https?:\/\//, "").split(".")[0]} collection=${collection} model=${model} todo=${todo.length} docs (${totalRows} rows) skipped=${skipped} workers=${workers} onnxThreads/worker=${onnxThreads}`
  );

  const t0 = Date.now();
  let inserted = 0;
  let done = 0;
  const failures = [];
  const pool = Array.from(
    { length: workers },
    () =>
      new Worker(path.join(__dirname, "ingestWorker.js"), {
        workerData: { model, dim, collection, insertBatch: opts.insertBatch, onnxThreads, docsDir, target: cfg.target },
      })
  );
  let next = 0;
  await new Promise((resolve) => {
    if (!todo.length) return resolve();
    let active = 0;
    const feed = (w) => {
      if (next >= todo.length) {
        if (active === 0) resolve();
        return;
      }
      active += 1;
      w.postMessage(todo[next++]);
    };
    for (const w of pool) {
      w.on("message", async (msg) => {
        active -= 1;
        done += 1;
        const d = todo.find((x) => x.documentId === msg.documentId);
        if (msg.ok) {
          inserted += msg.rows;
          state[msg.documentId] = d.hash;
          await saveState();
          // Human-readable resume marker (the state file above is what the
          // next run actually uses to skip finished documents).
          await fs
            .writeFile(
              path.join(opts.out, `ingest_progress_${collection}.json`),
              JSON.stringify(
                {
                  stage: "ingest",
                  collection,
                  documentsDoneThisRun: done,
                  documentsTodoThisRun: todo.length,
                  rowsInsertedThisRun: inserted,
                  rowsTotalThisRun: totalRows,
                  documentsInCollectionState: Object.keys(state).length,
                  lastDocument: { documentId: msg.documentId, fileName: d.fileName, rows: msg.rows },
                  failuresThisRun: failures.length,
                  updatedAt: new Date().toISOString(),
                  howToContinue: `node src/rag/milvus/ingestMilvus.js --out ${path.relative(process.cwd(), opts.out) || "."} --collection ${collection}${cfg.target !== "rochester" ? ` --target ${cfg.target}` : ""}  (finished documents are skipped)`,
                },
                null,
                1
              ),
              "utf8"
            )
            .catch(() => {});
          const elapsed = (Date.now() - t0) / 1000;
          const rate = inserted / Math.max(1, elapsed);
          const remaining = totalRows - inserted;
          console.log(
            `[milvus] ${done}/${todo.length} ${msg.documentId.slice(0, 12)} rows=${msg.rows} ${msg.ms}ms | ${inserted}/${totalRows} rows, ${rate.toFixed(1)} rows/s, ETA ${Math.round(remaining / Math.max(rate, 0.1) / 60)} min`
          );
        } else {
          failures.push({ documentId: msg.documentId, error: msg.error });
          console.error(`[milvus] FAILED ${msg.documentId.slice(0, 12)}: ${msg.error}`);
        }
        feed(w);
      });
      w.on("error", (err) => {
        active -= 1;
        failures.push({ documentId: "worker", error: err?.message || String(err) });
        console.error("[milvus] worker crashed", err);
        if (active === 0 && next >= todo.length) resolve();
      });
      feed(w);
    }
  });
  await Promise.all(pool.map((w) => w.terminate()));
  if (failures.length) {
    console.error(`[milvus] ${failures.length} documents failed — re-run the same command to retry them (resume state is saved).`);
    process.exitCode = 1;
  }
  const stats = await client.stats(collection).catch(() => null);
  console.log("[milvus] done", { inserted, failed: failures.length, skippedUnchanged: skipped, seconds: Math.round((Date.now() - t0) / 1000), collectionRowCount: stats?.rowCount ?? null });
}

main().catch((err) => {
  console.error("[milvus] ingest failed:", err.message);
  process.exitCode = 1;
});

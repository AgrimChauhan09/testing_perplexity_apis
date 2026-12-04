/**
 * Worker thread: processes one document per message and writes its shard
 * (docs/<documentId>.chunks.jsonl + .meta.json). Memory stays bounded by one
 * document regardless of corpus size.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import "../loadEnv.js";
import { loadTransformersJs } from "../transformersShared.js";
import { createTokenMeasure, processDocument } from "./processDocument.js";

const { outDir, model, budget, skipOcr, doclingDir, hiddenTextDir } = workerData;
// v2 OCRs whole documents by default (v1 capped at 120 pages); truncation is
// still recorded in the document meta and reported by the audit.
process.env.RAG_OCR_MAX_PAGES = process.env.RAG_V2_OCR_MAX_PAGES || "500";
let measurePromise = null;

async function getMeasure() {
  if (!measurePromise) {
    measurePromise = (async () => {
      const { AutoTokenizer } = await loadTransformersJs();
      return createTokenMeasure(await AutoTokenizer.from_pretrained(model));
    })();
  }
  return measurePromise;
}

async function writeShard(result) {
  const docsDir = path.join(outDir, "docs");
  await fs.mkdir(docsDir, { recursive: true });
  const id = result.meta.documentId;
  const chunksPath = path.join(docsDir, `${id}.chunks.jsonl`);
  const tmp = `${chunksPath}.tmp`;
  await fs.writeFile(tmp, result.chunks.map((c) => JSON.stringify(c)).join("\n") + (result.chunks.length ? "\n" : ""), "utf8");
  await fs.rename(tmp, chunksPath);
  // meta is written LAST: its presence marks the document as done (resume).
  await fs.writeFile(path.join(docsDir, `${id}.meta.json`), JSON.stringify({ ...result.meta, status: "done", finishedAt: new Date().toISOString() }, null, 1), "utf8");
}

parentPort.on("message", async (doc) => {
  const t0 = Date.now();
  const logs = [];
  try {
    const measure = await getMeasure();
    const result = await processDocument(doc, { measure, budget, skipOcr, doclingDir, hiddenTextDir, log: (m) => logs.push(m) });
    await writeShard(result);
    parentPort.postMessage({ ok: true, documentId: doc.documentId, meta: result.meta, ms: Date.now() - t0, logs });
  } catch (err) {
    parentPort.postMessage({ ok: false, documentId: doc.documentId, error: err?.stack || String(err), ms: Date.now() - t0, logs });
  }
});

/**
 * Ingest worker thread: owns one embedding session (bounded ONNX threads) and
 * one Zilliz client; per message it re-writes ONE document in Milvus
 * (delete by document_id → embed → insert in batches).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import "../loadEnv.js";
import { createEmbedder } from "../embeddings/createEmbedder.js";
import { v2EmbedderEnv } from "../v2/config.js";
import { chunkToRow, exprString } from "./schema.js";
import { ZillizClient } from "./zillizClient.js";

const { model, dim, collection, insertBatch, onnxThreads, docsDir } = workerData;
const embedder = createEmbedder(v2EmbedderEnv());
if (embedder.model !== model.split(":")[0]) throw new Error(`embedder model ${embedder.model} != ${model}`);
// Bound intra-op threads so N workers share the CPU instead of oversubscribing it.
embedder.sessionOptions = { intraOpNumThreads: onnxThreads, interOpNumThreads: 1 };
const client = new ZillizClient();

parentPort.on("message", async ({ metaFile, documentId }) => {
  const t0 = Date.now();
  try {
    const raw = await fs.readFile(path.join(docsDir, metaFile.replace(".meta.json", ".chunks.jsonl")), "utf8");
    // Corpus boilerplate (legal notice / RoHS footnotes shared by ≥5 datasheets) is not evidence.
    const chunks = raw
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((c) => c.content_type !== "boilerplate");
    await client.deleteWhere(collection, `document_id == ${exprString(documentId)}`);
    let embedMs = 0;
    for (let i = 0; i < chunks.length; i += insertBatch) {
      const slice = chunks.slice(i, i + insertBatch);
      const te = Date.now();
      const vectors = await embedder.embedDocuments(slice.map((c) => c.text));
      embedMs += Date.now() - te;
      await client.insert(collection, slice.map((c, k) => chunkToRow(c, vectors[k], model)));
    }
    parentPort.postMessage({ ok: true, documentId, rows: chunks.length, ms: Date.now() - t0, embedMs });
  } catch (err) {
    parentPort.postMessage({ ok: false, documentId, error: err?.message || String(err), ms: Date.now() - t0 });
  }
});

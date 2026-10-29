import "./loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";

import { DEFAULT_OUTPUT_DIR } from "./config.js";
import { createEmbedder } from "./embeddings/createEmbedder.js";
import { createVectorStore, loadVectorStoreConfig } from "./vector/vectorStore.js";

function parseArgs(argv) {
  const opts = {
    chunksPath: path.join(DEFAULT_OUTPUT_DIR, "chunks.jsonl"),
    reset: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--chunks") opts.chunksPath = path.resolve(argv[++i]);
    else if (a === "--reset") opts.reset = true;
  }
  return opts;
}

async function loadChunks(chunksPath) {
  const raw = await fs.readFile(chunksPath, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function chunkToMetadata(chunk) {
  const md = chunk.metadata || {};
  return {
    chunk_id: chunk.chunk_id || md.chunkId,
    documentId: md.documentId,
    productId: md.productId,
    productName: md.productName,
    productGeneric: md.productGeneric,
    series: md.series,
    manufacturer: md.manufacturer,
    section: md.section,
    page: md.page != null ? String(md.page) : null,
    datasheetUrl: md.datasheetUrl,
    productUrl: md.productUrl,
    extractionMode: md.extractionMode,
    scopeParts: md.scopeParts || null,
    sectionDeviceHeader: md.sectionDeviceHeader || null,
    isTable: md.isTable != null ? String(md.isTable) : null,
  };
}

async function main() {
  const opts = parseArgs(process.argv);
  const embedder = createEmbedder();
  const store = await createVectorStore();
  const cfg = loadVectorStoreConfig();

  if (opts.reset) {
    console.log("[rag:ingest] resetting collection", cfg.collection);
    await store.reset();
  }

  const chunks = await loadChunks(opts.chunksPath);
  console.log("[rag:ingest] chunks:", chunks.length);
  console.log("[rag:ingest] model:", embedder.model, "backend:", cfg.backend);

  const batchSize = Number(process.env.RAG_EMBEDDING_BATCH_SIZE || 64);
  let ingested = 0;

  for (let i = 0; i < chunks.length; i += batchSize) {
    const slice = chunks.slice(i, i + batchSize);
    const texts = slice.map((c) => c.text);
    const vectors = await embedder.embedDocuments(texts);
    await store.upsertBatch({
      ids: slice.map((c) => c.chunk_id),
      embeddings: vectors,
      documents: texts,
      metadatas: slice.map(chunkToMetadata),
      embeddingModel: embedder.model,
    });
    ingested += slice.length;
    console.log(`[rag:ingest] ${ingested}/${chunks.length}`);
  }

  console.log("[rag:ingest] done", {
    collection: cfg.collection,
    count: ingested,
    dimension: embedder.dimension,
  });
}

main().catch((err) => {
  console.error("[rag:ingest] failed", err);
  process.exitCode = 1;
});

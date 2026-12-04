import "./loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";

import { DEFAULT_OUTPUT_DIR } from "./config.js";
import { createEmbedder } from "./embeddings/createEmbedder.js";
import { metadataRecordForIngest } from "./ragChunkMetadata.js";
import { createVectorStore, loadVectorStoreConfig } from "./vector/vectorStore.js";
import { applyProfileEnv, resolveManufacturerProfile } from "./manufacturerProfiles.js";

function parseArgs(argv) {
  const opts = {
    profile: "rei",
    chunksPath: null,
    reset: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--profile" && argv[i + 1]) opts.profile = String(argv[++i]).trim().toLowerCase();
    else if (a === "--chunks") opts.chunksPath = path.resolve(argv[++i]);
    else if (a === "--reset") opts.reset = true;
  }
  const profile = resolveManufacturerProfile(opts.profile);
  applyProfileEnv(profile);
  if (!opts.chunksPath) {
    opts.chunksPath = path.join(profile.outputDir, "chunks.jsonl");
  }
  opts.profileLabel = profile.label;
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
  return metadataRecordForIngest(chunk);
}

async function main() {
  const opts = parseArgs(process.argv);
  console.log("[rag:ingest] profile:", opts.profile, opts.profileLabel);
  console.log("[rag:ingest] chunks:", opts.chunksPath);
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

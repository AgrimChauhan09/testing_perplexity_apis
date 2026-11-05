import path from "node:path";

import { RAG_ROOT } from "../config.js";
import { getTransformersPipeline } from "../transformersShared.js";

const DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";
const DEFAULT_DIM = 384;

function resolveCacheDir(config) {
  if (config.hfCacheDir) return path.resolve(config.hfCacheDir);
  return path.resolve(RAG_ROOT, "..", "perplexity", ".hf_cache");
}

async function embedOne(pipe, text, expectedDim) {
  const safe = String(text || "").trim() || "empty";
  const output = await pipe(safe, { pooling: "mean", normalize: true });
  const embedding = Array.from(output.data);
  if (expectedDim && embedding.length !== expectedDim) {
    throw new Error(`[transformers.js] expected ${expectedDim} dims, got ${embedding.length}`);
  }
  return embedding;
}

/** CLI/offline embedder — same Transformers.js stack as server + BGE (provider name "xenova" = Xenova ONNX model IDs). */
export function createXenovaEmbedder(config) {
  const expectedDim = config.dimension || DEFAULT_DIM;
  const model = config.model || DEFAULT_MODEL;
  const env = { ...process.env, RAG_HF_CACHE_DIR: resolveCacheDir(config) };

  return {
    provider: "xenova",
    model,
    get dimension() {
      return expectedDim;
    },
    async embedDocuments(texts) {
      const pipe = await getTransformersPipeline("feature-extraction", model, {}, env);
      const out = [];
      for (const t of texts) {
        out.push(await embedOne(pipe, t, expectedDim));
      }
      return out;
    },
    async embedQuery(text) {
      const pipe = await getTransformersPipeline("feature-extraction", model, {}, env);
      return embedOne(pipe, text, expectedDim);
    },
  };
}

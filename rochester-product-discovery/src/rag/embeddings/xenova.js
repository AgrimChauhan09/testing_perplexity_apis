import path from "node:path";

import { RAG_ROOT } from "../config.js";

const DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";
const DEFAULT_DIM = 384;

let pipelinePromise = null;
let pipelineInstance = null;

function resolveCacheDir(config) {
  if (config.hfCacheDir) return path.resolve(config.hfCacheDir);
  return path.resolve(RAG_ROOT, "..", "perplexity", ".hf_cache");
}

async function getPipeline(config) {
  if (pipelineInstance) return pipelineInstance;
  if (!pipelinePromise) {
    pipelinePromise = (async () => {
      const { pipeline, env } = await import("@huggingface/transformers");
      env.cacheDir = resolveCacheDir(config);
      const modelId = config.model || DEFAULT_MODEL;
      pipelineInstance = await pipeline("feature-extraction", modelId);
      return pipelineInstance;
    })();
  }
  return pipelinePromise;
}

async function embedOne(pipe, text, expectedDim) {
  const safe = String(text || "").trim() || "empty";
  const output = await pipe(safe, { pooling: "mean", normalize: true });
  const embedding = Array.from(output.data);
  if (expectedDim && embedding.length !== expectedDim) {
    throw new Error(`[xenova] expected ${expectedDim} dims, got ${embedding.length}`);
  }
  return embedding;
}

export function createXenovaEmbedder(config) {
  const expectedDim = config.dimension || DEFAULT_DIM;
  const model = config.model || DEFAULT_MODEL;

  return {
    provider: "xenova",
    model,
    get dimension() {
      return expectedDim;
    },
    async embedDocuments(texts) {
      const pipe = await getPipeline({ ...config, model });
      const out = [];
      for (const t of texts) {
        out.push(await embedOne(pipe, t, expectedDim));
      }
      return out;
    },
    async embedQuery(text) {
      const pipe = await getPipeline({ ...config, model });
      return embedOne(pipe, text, expectedDim);
    },
  };
}

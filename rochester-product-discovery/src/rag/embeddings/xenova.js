import path from "node:path";

import { RAG_ROOT } from "../config.js";
import { getTransformersPipeline } from "../transformersShared.js";

const DEFAULT_MODEL = "Xenova/all-MiniLM-L6-v2";
const DEFAULT_DIM = 384;

/** BGE family: CLS pooling + an instruction prefix on QUERIES only (per model card). */
const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

function resolveCacheDir(config) {
  if (config.hfCacheDir) return path.resolve(config.hfCacheDir);
  return path.resolve(RAG_ROOT, "..", "perplexity", ".hf_cache");
}

/**
 * Pooling + query prefix per model family. Overridable with
 * RAG_EMBEDDING_POOLING (mean|cls) and RAG_EMBEDDING_QUERY_PREFIX.
 */
export function embeddingModelProfile(model = "", env = process.env) {
  const isBge = /\/bge-(?!m3)/i.test(model) || /^bge-(?!m3)/i.test(model);
  const pooling = (env.RAG_EMBEDDING_POOLING || (isBge ? "cls" : "mean")).trim().toLowerCase();
  const queryPrefix =
    env.RAG_EMBEDDING_QUERY_PREFIX != null ? String(env.RAG_EMBEDDING_QUERY_PREFIX) : isBge ? BGE_QUERY_PREFIX : "";
  return { pooling, queryPrefix };
}

function toRows(output, n, expectedDim) {
  const data = Array.from(output.data);
  const dim = data.length / n;
  if (expectedDim && dim !== expectedDim) {
    throw new Error(`[transformers.js] expected ${expectedDim} dims, got ${dim}`);
  }
  const rows = [];
  for (let i = 0; i < n; i++) rows.push(data.slice(i * dim, (i + 1) * dim));
  return rows;
}

/** CLI/offline embedder — same Transformers.js stack as server + BGE (provider name "xenova" = Xenova ONNX model IDs). */
export function createXenovaEmbedder(config) {
  const expectedDim = config.dimension || DEFAULT_DIM;
  const model = config.model || DEFAULT_MODEL;
  const env = { ...process.env, RAG_HF_CACHE_DIR: resolveCacheDir(config) };
  const { pooling, queryPrefix } = embeddingModelProfile(model, config.env || process.env);
  // Batched inference (was one text per call). Texts longer than the model's
  // window are truncated by the tokenizer — the chunker sizes chunks in REAL
  // tokens of this model so nothing meaningful is cut.
  const batchSize = Math.max(1, Number(config.inferenceBatchSize || config.batchSize || 16));
  // Optional ONNX session options (e.g. bounded intraOpNumThreads for parallel
  // ingest workers); read lazily so callers can set embedder.sessionOptions.
  let self = null;
  const pipe = () => {
    const so = self?.sessionOptions || config.sessionOptions || null;
    const opts = { ...(so ? { session_options: so } : {}), ...(config.dtype ? { dtype: config.dtype } : {}) };
    return getTransformersPipeline("feature-extraction", model, opts, env);
  };

  const embedMany = async (texts) => {
    const p = await pipe();
    const out = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const slice = texts.slice(i, i + batchSize).map((t) => String(t || "").trim() || "empty");
      const output = await p(slice, { pooling, normalize: true });
      out.push(...toRows(output, slice.length, expectedDim));
    }
    return out;
  };

  self = {
    provider: "xenova",
    model,
    dtype: config.dtype || null,
    pooling,
    queryPrefix,
    sessionOptions: null,
    get dimension() {
      return expectedDim;
    },
    async embedDocuments(texts) {
      return embedMany(texts);
    },
    async embedQuery(text) {
      const [v] = await embedMany([`${queryPrefix}${String(text || "")}`]);
      return v;
    },
    /** Tokenizer of this model (for sizing chunks in real tokens). */
    async tokenizer() {
      return (await pipe()).tokenizer;
    },
  };
  return self;
}

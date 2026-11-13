import path from "node:path";

import { RAG_ROOT } from "../config.js";

/**
 * Embedding configuration from environment (no hard-coded provider in pipeline code).
 *
 * RAG_EMBEDDING_PROVIDER       xenova | openai | openai-compatible  (default: xenova)
 * RAG_EMBEDDING_MODEL          e.g. Xenova/all-MiniLM-L6-v2
 * RAG_HF_CACHE_DIR             HuggingFace cache (default: ../perplexity/.hf_cache)
 * RAG_EMBEDDING_DIMENSION      default 384 for MiniLM
 * RAG_EMBEDDING_API_KEY        or OPENAI_API_KEY (OpenAI providers only)
 * RAG_EMBEDDING_BASE_URL
 * RAG_EMBEDDING_BATCH_SIZE
 */

export function loadEmbeddingConfig(env = process.env) {
  const provider = (env.RAG_EMBEDDING_PROVIDER || "xenova").trim().toLowerCase();
  const model = (env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2").trim();
  const apiKey = (env.RAG_EMBEDDING_API_KEY || env.OPENAI_API_KEY || "").trim();
  const baseUrl = (env.RAG_EMBEDDING_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  const batchSize = Math.max(1, Number(env.RAG_EMBEDDING_BATCH_SIZE || 32));
  // ONNX weight precision for xenova models ("fp32" | "q8" | …); unset = library default.
  const dtype = (env.RAG_EMBEDDING_DTYPE || "").trim().toLowerCase() || null;
  const dimension = env.RAG_EMBEDDING_DIMENSION ?
    Number(env.RAG_EMBEDDING_DIMENSION)
  : provider === "xenova" ?
    384
  : null;
  const hfCacheDir =
    env.RAG_HF_CACHE_DIR ?
      path.resolve(env.RAG_HF_CACHE_DIR)
    : path.resolve(RAG_ROOT, "..", "perplexity", ".hf_cache");

  return {
    provider,
    model,
    apiKey,
    baseUrl,
    batchSize,
    dtype,
    dimension,
    hfCacheDir,
  };
}

export function assertEmbeddingConfig(config) {
  if (config.provider === "xenova" || config.provider === "huggingface") return;
  if (!config.apiKey) {
    throw new Error(
      "Missing embedding API key. Set RAG_EMBEDDING_API_KEY or OPENAI_API_KEY."
    );
  }
  if (!config.model) {
    throw new Error("Missing RAG_EMBEDDING_MODEL.");
  }
}

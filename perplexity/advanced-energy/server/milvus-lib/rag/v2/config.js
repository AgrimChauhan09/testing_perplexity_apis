/**
 * Datasheet RAG v2 (Milvus) — shared configuration.
 *
 * Bump PIPELINE_VERSION whenever extraction / cleaning / chunking / metadata
 * output changes: every chunk carries it, the audit gate checks it, and the
 * Milvus ingest re-writes documents whose stored version differs.
 */
import path from "node:path";

import { RAG_ROOT } from "../config.js";

const DEFAULT_V2_OUTPUT_DIR = path.join(RAG_ROOT, "output", "rag_v2");

/** Embedding model for the Milvus collection (512-token window, trained to 512). */
function v2EmbeddingModel(env = process.env) {
  return (env.MILVUS_EMBEDDING_MODEL || "Xenova/bge-small-en-v1.5").trim();
}

/**
 * ONNX weights precision for the Milvus embedder: "q8" (default, ~2x faster on
 * CPU, ~same retrieval quality) or "fp32". Documents AND queries must use the
 * same value — it is part of the stored embedding_model label, so changing it
 * makes the ingest re-embed every document.
 */
function v2EmbeddingDtype(env = process.env) {
  return (env.MILVUS_EMBEDDING_DTYPE || "q8").trim().toLowerCase();
}

/** Env overrides that build the Milvus embedder (ingest and query side alike). */
export function v2EmbedderEnv(env = process.env) {
  return {
    ...env,
    RAG_EMBEDDING_PROVIDER: "xenova",
    RAG_EMBEDDING_MODEL: v2EmbeddingModel(env),
    RAG_EMBEDDING_DIMENSION: String(v2EmbeddingDimension(env)),
    RAG_EMBEDDING_DTYPE: v2EmbeddingDtype(env),
  };
}

function v2EmbeddingDimension(env = process.env) {
  return Number(env.MILVUS_EMBEDDING_DIMENSION || 384);
}

/** Content types that are not technical evidence (searchable, but filtered by default). */
export const NON_EVIDENCE_CONTENT_TYPES = ["toc", "legal", "revision_history", "boilerplate"];


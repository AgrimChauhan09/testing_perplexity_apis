import path from "node:path";
import { DEFAULT_OUTPUT_DIR } from "../config.js";

export function loadRetrievalConfig(env = process.env) {
  const num = (key, fallback) => {
    const n = parseInt(String(env[key] ?? ""), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const flag = (key, fallback = false) => {
    const v = String(env[key] ?? "").trim().toLowerCase();
    if (!v) return fallback;
    return v === "1" || v === "true" || v === "yes";
  };

  return {
    vectorTopK: num("VECTOR_TOP_K", 20),
    bm25TopK: num("BM25_TOP_K", 20),
    rrfTopK: num("RRF_TOP_K", 30),
    rerankTopK: num("RERANK_TOP_K", num("RAG_TOP_K", 8)),
    /**
     * Max chunks scored by BGE after RRF/boost (and after multi-collection merge).
     * Independent of RRF_TOP_K so fusion can stay at 30 while inference stays small.
     */
    rerankCandidateLimit: Math.min(32, num("RAG_RERANK_CANDIDATE_LIMIT", 16)),
    rrfK: num("RRF_K", 60),
    chunksPath: env.RAG_CHUNKS_PATH || path.join(DEFAULT_OUTPUT_DIR, "chunks.jsonl"),
    bm25Enabled: !flag("RAG_BM25_DISABLED", false),
    rerankerEnabled: flag("RAG_RERANKER_ENABLED", true),
    /** When true, loads Xenova/bge-reranker-base via Transformers.js (same runtime as embeddings). */
    rerankerUseBge: !["0", "false", "no"].includes(
      String(env.RAG_RERANKER_USE_BGE ?? env.RAG_RERANKER_USE_HF ?? "").trim().toLowerCase()
    ),
    rerankerModel: env.RAG_RERANKER_MODEL || "Xenova/bge-reranker-base",
    rerankerBatchSize: num("RAG_RERANKER_BATCH_SIZE", 8),
    debug: flag("RAG_RETRIEVAL_DEBUG", false),
    debugDir: env.RAG_RETRIEVAL_DEBUG_DIR || path.join(DEFAULT_OUTPUT_DIR, "retrieval_debug"),
  };
}

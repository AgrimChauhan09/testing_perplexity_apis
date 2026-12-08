  /**
 * Datasheet RAG v2 (Milvus) — shared configuration.
 *
 * Bump PIPELINE_VERSION whenever extraction / cleaning / chunking / metadata
 * output changes: every chunk carries it, the audit gate checks it, and the
 * Milvus ingest re-writes documents whose stored version differs.
 */
import path from "node:path";

import { RAG_ROOT } from "../config.js";
import { MANUFACTURER_PROFILES } from "../manufacturerProfiles.js";

// v2.0.2: label-only MIN/TYP/MAX sub-columns no longer repeat a lone value
// across all of them (pdfTableLayout.bandCells).
export const PIPELINE_VERSION = "v2.0.2";

export const DEFAULT_V2_OUTPUT_DIR = path.join(RAG_ROOT, "output", "rag_v2");

/** Embedding model for the Milvus collection (512-token window, trained to 512). */
export function v2EmbeddingModel(env = process.env) {
  return (env.MILVUS_EMBEDDING_MODEL || "Xenova/bge-small-en-v1.5").trim();
}

/**
 * ONNX weights precision for the Milvus embedder: "q8" (default, ~2x faster on
 * CPU, ~same retrieval quality) or "fp32". Documents AND queries must use the
 * same value — it is part of the stored embedding_model label, so changing it
 * makes the ingest re-embed every document.
 */
export function v2EmbeddingDtype(env = process.env) {
  return (env.MILVUS_EMBEDDING_DTYPE || "q8").trim().toLowerCase();
}

/** Label stored in every row and in the ingest state hash ("model:dtype"). */
export function v2EmbeddingLabel(env = process.env) {
  return `${v2EmbeddingModel(env)}:${v2EmbeddingDtype(env)}`;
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

export function v2EmbeddingDimension(env = process.env) {
  return Number(env.MILVUS_EMBEDDING_DIMENSION || 384);
}

/**
 * Chunk budget in REAL tokens of the embedding model. 512 is the model window;
 * keep headroom for [CLS]/[SEP] and the identity header.
 */
export function v2TokenBudget(env = process.env) {
  const windowTokens = Number(env.RAG_V2_MODEL_WINDOW || 512);
  const max = Number(env.RAG_V2_CHUNK_MAX_TOKENS || Math.min(440, windowTokens - 72));
  const target = Number(env.RAG_V2_CHUNK_TARGET_TOKENS || Math.round(max * 0.7));
  const mergeBelow = Number(env.RAG_V2_CHUNK_MERGE_BELOW_TOKENS || 80);
  const headerMax = Number(env.RAG_V2_HEADER_MAX_TOKENS || 40);
  return { windowTokens, max, target, mergeBelow, headerMax };
}

/**
 * Profiles the v2 pipeline understands (same folders / mappings as v1).
 * v2 does NOT honour the v1 "image-only, pending searchable PDF" exclusions:
 * those PDFs are OCR'd and tagged extraction_method=ocr instead. Explicit
 * wrong-document exclusions (a file mapped to the wrong part) stay excluded.
 */
export function resolveV2Profiles(ids = []) {
  return ids.map((raw) => {
    const id = String(raw || "").trim().toLowerCase();
    const p = MANUFACTURER_PROFILES[id];
    if (!p) throw new Error(`Unknown profile "${raw}". Use: ${Object.keys(MANUFACTURER_PROFILES).join(", ")}`);
    const wrongDocExclusions = id === "testpack" || id === "reinew" || id === "mfrnew" || id === "mfrnew2" ? p.excludedDocumentIds : new Set();
    return {
      id,
      label: p.label,
      pdfDir: p.pdfDir,
      pdfDirRecursive: Boolean(p.pdfDirRecursive),
      mappingPath: p.mappingPath,
      defaultManufacturer: p.defaultManufacturer,
      excludedStems: wrongDocExclusions,
    };
  });
}

/** Content types that are not technical evidence (searchable, but filtered by default). */
export const NON_EVIDENCE_CONTENT_TYPES = ["toc", "legal", "revision_history", "boilerplate"];

/**
 * A chunk whose exact text appears in at least this many DIFFERENT documents is
 * corpus boilerplate (manufacturer legal notice, RoHS / marketing-status
 * footnotes, copyright lines): tagged "boilerplate" and not ingested.
 */
export const BOILERPLATE_MIN_DOCS = 5;

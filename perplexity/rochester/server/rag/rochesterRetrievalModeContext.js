/**
 * Per-request Rochester retrieval mode: milvus_rag (production, Zilliz v2) or
 * datasheet_rag (legacy Chroma).
 * Request body wins over ROCHESTER_RETRIEVAL_MODE env when set from the UI.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export const ROCHESTER_RETRIEVAL_VECTOR = "datasheet_rag";
/** Standard tier: no datasheet RAG — web search (Serper) + LLM only. */
export const ROCHESTER_RETRIEVAL_WEB = "web";

// Per-request tier: Standard forces web retrieval for every mode check in this
// request (many callers read the mode without the request payload).
const tierStore = new AsyncLocalStorage();

/** Standard tier request: datasheet RAG off for the rest of this async chain. */
export function enterRochesterWebOnlyTier() {
  tierStore.enterWith({ webOnly: true });
}

export function isRochesterWebOnlyTier() {
  return Boolean(tierStore.getStore()?.webOnly);
}
/** Milvus / Zilliz v2 collection: dense (bge) + BM25 hybrid, typed MPN filters. */
export const ROCHESTER_RETRIEVAL_MILVUS = "milvus_rag";

/** @param {unknown} mode */
export function normalizeRochesterRetrievalMode(mode) {
  const m = String(mode ?? "").trim().toLowerCase();
  if (!m) return "";
  if (m === "milvus" || m === "milvus_rag" || m === "zilliz") return ROCHESTER_RETRIEVAL_MILVUS;
  if (
    m === "vector" ||
    m === "vectordb" ||
    m === "chroma" ||
    m === "datasheet_rag" ||
    m === "datasheet" ||
    m === "hybrid"
  ) {
    return ROCHESTER_RETRIEVAL_VECTOR;
  }
  return "";
}

function envRochesterRetrievalMode() {
  const mode = String(process.env.ROCHESTER_RETRIEVAL_MODE || "").trim().toLowerCase();
  if (mode === "milvus_rag" || mode === "milvus" || mode === "zilliz") return ROCHESTER_RETRIEVAL_MILVUS;
  if (mode === "datasheet_rag" || mode === "chroma") return ROCHESTER_RETRIEVAL_VECTOR;
  // Production default: Milvus / Zilliz v2.
  return ROCHESTER_RETRIEVAL_MILVUS;
}

/**
 * @param {string} [requestOverride] normalized mode from client
 */
export function resolveRochesterRetrievalMode(requestOverride = "") {
  if (isRochesterWebOnlyTier()) return ROCHESTER_RETRIEVAL_WEB;
  const override = normalizeRochesterRetrievalMode(requestOverride);
  if (override) return override;
  return envRochesterRetrievalMode();
}

/** @param {Record<string, unknown>} [requestPayload] */
export function rochesterRetrievalModeFromRequest(requestPayload = {}) {
  const raw =
    requestPayload.rochester_retrieval_mode ??
    requestPayload.rochesterRetrievalMode ??
    requestPayload.retrieval_mode ??
    requestPayload.retrievalMode;
  return normalizeRochesterRetrievalMode(raw);
}

/** @param {Record<string, unknown>} [requestPayload] */
export function resolveRochesterRetrievalModeFromRequest(requestPayload = {}) {
  return resolveRochesterRetrievalMode(rochesterRetrievalModeFromRequest(requestPayload));
}

/** Mode for one retrieval call: per-call override (options) → request → env. */
export function effectiveRochesterRetrievalMode(options = {}) {
  const override =
    options.retrievalModeOverride ??
    options.rochesterRetrievalMode ??
    options.retrieval_mode;
  return resolveRochesterRetrievalMode(override);
}

export function isMilvusRochesterRetrievalMode(mode) {
  return resolveRochesterRetrievalMode(mode) === ROCHESTER_RETRIEVAL_MILVUS;
}

/** @param {{ userQuery?: string, sessionId?: string, clientId?: string, requestPayload?: Record<string, unknown> }} ctx */
export function logRochesterRetrievalModeChoice(ctx = {}) {
  const mode = resolveRochesterRetrievalModeFromRequest(ctx.requestPayload || {});
  const override = rochesterRetrievalModeFromRequest(ctx.requestPayload || {});
  console.info(
    "[Rochester RAG]",
    JSON.stringify({
      retrieval_mode: mode,
      client_override: override || null,
      env_default: envRochesterRetrievalMode(),
      clientId: ctx.clientId || "",
      sessionId: ctx.sessionId ? String(ctx.sessionId).slice(0, 120) : "",
      query: String(ctx.userQuery || "").slice(0, 160),
    })
  );
}

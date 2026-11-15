/**
 * Advanced Energy retrieval backend picker (composer "RAG" button).
 * Sent to the server as `ae_retrieval_mode` (server/aeMilvusRag.js).
 */
export const AE_RAG_MODES = [
  {
    id: "milvus_rag",
    label: "RAG Milvus",
    short: "Milvus",
    subtitle: "AE datasheets in Milvus (hybrid dense + BM25) + advancedenergy.com",
  },
  {
    id: "web",
    label: "Web only",
    short: "Web",
    subtitle: "advancedenergy.com search only (no datasheet RAG)",
  },
];

const STORAGE_KEY = "ae_rag_retrieval_mode_v1";
const EVENT = "ae-rag-mode-change";

export function readAeRagMode() {
  try {
    const v = String(localStorage.getItem(STORAGE_KEY) || "").trim();
    if (AE_RAG_MODES.some((m) => m.id === v)) return v;
  } catch {
    /* private mode / blocked storage */
  }
  return "milvus_rag";
}

export function writeAeRagMode(mode) {
  const next = AE_RAG_MODES.some((m) => m.id === mode) ? mode : "milvus_rag";
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* ignore */
  }
  try {
    window.dispatchEvent(new CustomEvent(EVENT, { detail: next }));
  } catch {
    /* ignore */
  }
  return next;
}

export function onAeRagModeChange(handler) {
  const fn = (e) => handler(e?.detail || readAeRagMode());
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}

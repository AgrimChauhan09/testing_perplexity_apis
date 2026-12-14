/**
 * "Deep Research" composer toggle (same behaviour as the Rochester widget):
 * while ON, every query runs on the Max tier (Perplexity Agent API) whatever
 * the model picker shows; OFF returns to the picked tier. Requires a Max plan.
 */
import { useEffect, useState } from "react";

const STORAGE_KEY = "ae_deep_research_v1";
const EVENT = "ae-deep-research-change";

export function readAeDeepResearch() {
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeAeDeepResearch(enabled) {
  const next = Boolean(enabled);
  try {
    localStorage.setItem(STORAGE_KEY, next ? "1" : "0");
  } catch {
    /* private mode / blocked storage */
  }
  try {
    window.dispatchEvent(new CustomEvent(EVENT, { detail: next }));
  } catch {
    /* ignore */
  }
  return next;
}

export function onAeDeepResearchChange(handler) {
  const fn = (e) => handler(typeof e?.detail === "boolean" ? e.detail : readAeDeepResearch());
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}

/** React state that follows the toggle across components. */
export function useAeDeepResearch() {
  const [enabled, setEnabled] = useState(readAeDeepResearch);
  useEffect(() => onAeDeepResearchChange(setEnabled), []);
  return [enabled, (v) => setEnabled(writeAeDeepResearch(v))];
}

/** Search mode actually sent with a query. */
export function effectiveSearchMode(pickedMode, deepResearchEnabled = readAeDeepResearch()) {
  return deepResearchEnabled ? "agent" : pickedMode;
}

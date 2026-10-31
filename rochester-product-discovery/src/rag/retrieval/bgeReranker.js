import path from "node:path";
import { RAG_ROOT } from "../config.js";
import { queryTokens } from "./tokenize.js";

let rerankerPromise = null;
let rerankerFailed = false;

function hfCacheDir() {
  return process.env.RAG_HF_CACHE_DIR || path.resolve(RAG_ROOT, "..", "perplexity", ".hf_cache");
}

function shouldSkipHfReranker(options = {}) {
  if (options.skipHfReranker) return true;
  if (options.embedder?.provider === "perplexity-server") return true;
  const v = String(process.env.RAG_RERANKER_USE_HF ?? "").trim().toLowerCase();
  if (v === "0" || v === "false" || v === "no") return true;
  return false;
}

async function getRerankerPipeline(modelId, options = {}) {
  if (shouldSkipHfReranker(options)) return null;
  if (rerankerFailed) return null;
  if (rerankerPromise) return rerankerPromise;
  const id = modelId || "Xenova/bge-reranker-base";
  rerankerPromise = (async () => {
    try {
      const { pipeline, env } = await import("@huggingface/transformers");
      env.cacheDir = hfCacheDir();
      return await pipeline("text-classification", id, { quantized: true });
    } catch (err) {
      console.warn("[rag:reranker] disabled:", err.message);
      rerankerFailed = true;
      return null;
    }
  })();
  return rerankerPromise;
}

/** Cheap API-path tie-breaker. Re-embedding every candidate adds 20+ serial model calls. */
function lightweightRerank(query, candidates, topK) {
  const terms = queryTokens(query);
  const scored = candidates.map((candidate) => {
    const body = `${candidate.product || ""} ${candidate.section || ""} ${candidate.text || ""}`.toLowerCase();
    const matches = terms.reduce((count, term) => count + (body.includes(term) ? 1 : 0), 0);
    const lexical = terms.length ? matches / terms.length : 0;
    const base = candidate.finalScore ?? candidate.rrfScore ?? candidate.similarity ?? 0;
    return { ...candidate, rerankScore: base + lexical * 0.08, rerankerFallback: "lexical_tiebreak" };
  });
  return scored.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
    .slice(0, topK).map((candidate, index) => ({ ...candidate, rerankRank: index + 1 }));
}

/**
 * Score query–passage pairs with BGE cross-encoder (candidate set only).
 * Falls back to embedding cosine similarity when the reranker model is unavailable.
 */
export async function rerankCandidates(
  query,
  candidates = [],
  { model, topK = 8, enabled = true, embedder = null, skipHfReranker = false } = {}
) {
  const rerankOpts = { embedder, skipHfReranker };
  if (!enabled || !candidates.length) {
    return candidates.slice(0, topK).map((c, i) => ({
      ...c,
      rerankScore: c.finalScore ?? c.rrfScore ?? c.similarity ?? 0,
      rerankRank: i + 1,
    }));
  }

  const pipe = shouldSkipHfReranker(rerankOpts)
    ? null
    : await getRerankerPipeline(model, rerankOpts);
  if (!pipe) {
    if (process.env.RAG_RERANKER_REEMBED === "1" && embedder?.embedQuery) {
      const qv = await embedder.embedQuery(String(query || "").trim());
      const scored = [];
      for (const c of candidates) {
        const dv = await embedder.embedQuery(String(c.text || "").slice(0, 800));
        let dot = 0;
        let na = 0;
        let nb = 0;
        for (let i = 0; i < qv.length; i++) {
          dot += qv[i] * dv[i];
          na += qv[i] * qv[i];
          nb += dv[i] * dv[i];
        }
        const sim = na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
        scored.push({ ...c, rerankScore: sim, rerankerFallback: "embedding_cosine" });
      }
      scored.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0));
      return scored.slice(0, topK).map((c, i) => ({ ...c, rerankRank: i + 1 }));
    }
    return lightweightRerank(query, candidates, topK);
  }

  const q = String(query || "").trim();
  const scored = [];
  for (const c of candidates) {
    const passage = String(c.text || "").slice(0, 2000);
    let score = 0;
    try {
      const out = await pipe([[q, passage]], { topk: 1 });
      score = out?.[0]?.score ?? out?.score ?? 0;
    } catch {
      score = c.finalScore ?? c.rrfScore ?? 0;
    }
    scored.push({ ...c, rerankScore: score });
  }
  scored.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0));
  return scored.slice(0, topK).map((c, i) => ({ ...c, rerankRank: i + 1 }));
}

export function resetRerankerCache() {
  rerankerPromise = null;
  rerankerFailed = false;
}

import path from "node:path";
import { RAG_ROOT } from "../config.js";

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
    if (embedder?.embedQuery) {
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
    return candidates.slice(0, topK).map((c, i) => ({
      ...c,
      rerankScore: c.finalScore ?? c.rrfScore ?? 0,
      rerankRank: i + 1,
      rerankerSkipped: true,
    }));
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

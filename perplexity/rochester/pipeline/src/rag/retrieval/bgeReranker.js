import { queryTokens } from "./tokenize.js";
import { getTransformersPipeline } from "../transformersShared.js";

let rerankerPromise = null;
let rerankerFailed = false;
let rerankerFailureReason = null;
let loggedLightweightHint = false;
/** @internal test hook */
let rerankerPipelineOverride = null;
/** Serialize native ORT forwards so parallel manufacturer/discovery retrieves cannot overlap on CPU. */
// One BGE inference at a time per process (shared by every copy of this module).
const BGE_LOCK = (globalThis[Symbol.for("perplexity.bgeInferenceLock")] ??= { p: Promise.resolve() });
let bgeInFlight = 0;
let bgePeakInFlight = 0;
let bgeInferenceRuns = 0;

async function withBgeInferenceLock(fn) {
  const previous = BGE_LOCK.p;
  let release = () => {};
  BGE_LOCK.p = new Promise((resolve) => {
    release = resolve;
  });
  await previous.catch(() => {});
  bgeInFlight += 1;
  bgePeakInFlight = Math.max(bgePeakInFlight, bgeInFlight);
  bgeInferenceRuns += 1;
  try {
    return await fn();
  } finally {
    bgeInFlight -= 1;
    release();
  }
}

function envFlagTrue(key) {
  const v = String(process.env[key] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function envFlagFalse(key) {
  const v = String(process.env[key] ?? "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "no";
}

/** BGE cross-encoder on/off. `RAG_RERANKER_USE_BGE` preferred; `RAG_RERANKER_USE_HF` kept for backward compatibility. */
export function isBgeRerankerRequested(options = {}) {
  if (options.skipHfReranker === true) return false;
  if (envFlagFalse("RAG_RERANKER_USE_BGE") || envFlagFalse("RAG_RERANKER_USE_HF")) return false;
  if (envFlagTrue("RAG_RERANKER_USE_BGE") || envFlagTrue("RAG_RERANKER_USE_HF")) return true;
  // Default OFF (2026-11-16): the fp32 BGE cross-encoder cost ~6-7 s per query
  // and 1-2 GB RAM on CPU (too slow / OOM-prone on small hosts such as Render),
  // and the lightweight lexical re-rank of the hybrid pool keeps both golden
  // retrieval suites at 7/7. Opt in with RAG_RERANKER_USE_BGE=true.
  return false;
}

function rerankBatchSize() {
  const n = parseInt(String(process.env.RAG_RERANKER_BATCH_SIZE ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 32) : 16;
}

function logLightweightOnce(reason) {
  if (loggedLightweightHint) return;
  loggedLightweightHint = true;
  console.log(`[rag:reranker] ${reason}`);
}

function passageText(candidate) {
  return String(candidate.text || "").slice(0, 2000);
}

function extractPipelineScore(modelOutput) {
  if (modelOutput == null) return 0;
  if (typeof modelOutput.score === "number") return modelOutput.score;
  if (Array.isArray(modelOutput)) {
    if (modelOutput.length === 1 && typeof modelOutput[0]?.score === "number") {
      return modelOutput[0].score;
    }
    let best = 0;
    for (const row of modelOutput) {
      if (typeof row?.score === "number" && row.score > best) best = row.score;
    }
    return best;
  }
  return 0;
}

/**
 * Transformers.js text-classification post-processes this BGE model through
 * sigmoid, which saturates many unrelated passages to exactly `1`. Rank on
 * the raw single-label logits instead; their relative ordering is the actual
 * cross-encoder signal. The callable fallback keeps test doubles and unusual
 * pipeline implementations usable.
 */
async function scoreRawBgeLogits(pipe, queries, passages) {
  if (pipe?.tokenizer && pipe?.model) {
    const inputs = await pipe.tokenizer(queries, {
      text_pair: passages,
      padding: true,
      truncation: true,
      max_length: 512,
    });
    const output = await pipe.model(inputs);
    const logits = output?.logits;
    const values = Array.from(logits?.data || []);
    const rows = Number(logits?.dims?.[0] || queries.length);
    const labels = Number(logits?.dims?.[1] || 1);
    if (rows !== queries.length || labels < 1 || values.length < rows * labels) {
      throw new Error("BGE returned an invalid logits tensor");
    }
    return queries.map((_, index) => Number(values[index * labels] || 0));
  }

  const raw = await pipe(queries, { text_pair: passages, top_k: 1 });
  const outputs = Array.isArray(raw) ? raw : [raw];
  return queries.map((_, index) =>
    extractPipelineScore(outputs.length === queries.length ? outputs[index] : outputs[index] ?? outputs[0])
  );
}

async function getRerankerPipeline(modelId) {
  if (rerankerPipelineOverride) return rerankerPipelineOverride;
  if (rerankerFailed) return null;
  if (rerankerPromise) return rerankerPromise;
  const id = modelId || process.env.RAG_RERANKER_MODEL || "Xenova/bge-reranker-base";
  rerankerPromise = (async () => {
    try {
      console.log(`[rag:reranker] loading BGE cross-encoder (${id}) via Transformers.js…`);
      // Precision via RAG_RERANKER_DTYPE (transformers.js v3+/v4 ignore
      // `quantized`). Default fp32: on the golden set q8 pushed spec tables
      // from rank 2 to rank 5–6, while fp32 kept all 7/7 in the top 2.
      const dtype = (process.env.RAG_RERANKER_DTYPE || "fp32").trim();
      const pipe = await getTransformersPipeline("text-classification", id, { quantized: true, dtype });
      console.log("[rag:reranker] BGE model ready (singleton, reused across requests).");
      return pipe;
    } catch (err) {
      rerankerFailed = true;
      rerankerFailureReason = err?.message || String(err);
      console.warn("[rag:reranker] BGE load failed — using lightweight fallback:", rerankerFailureReason);
      return null;
    }
  })().catch((err) => {
    rerankerFailed = true;
    rerankerFailureReason = err?.message || String(err);
    console.warn("[rag:reranker] BGE load failed — using lightweight fallback:", rerankerFailureReason);
    return null;
  });
  return rerankerPromise;
}

/** Cheap tie-breaker when BGE is off or unavailable. */
function lightweightRerank(query, candidates, topK) {
  const terms = queryTokens(query);
  const scored = candidates.map((candidate) => {
    const body = `${candidate.product || ""} ${candidate.section || ""} ${candidate.text || ""}`.toLowerCase();
    const matches = terms.reduce((count, term) => count + (body.includes(term) ? 1 : 0), 0);
    const lexical = terms.length ? matches / terms.length : 0;
    const base = candidate.finalScore ?? candidate.rrfScore ?? candidate.similarity ?? 0;
    return {
      ...candidate,
      rerankScore: base + lexical * 0.08,
      rerankerMode: "lightweight",
      rerankerFallback: "lexical_tiebreak",
    };
  });
  return scored
    .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
    .slice(0, topK)
    .map((candidate, index) => ({ ...candidate, rerankRank: index + 1 }));
}

async function scoreWithBge(pipe, query, candidates) {
  const q = String(query || "").trim();
  const batchSize = rerankBatchSize();
  const scored = [];

  for (let i = 0; i < candidates.length; i += batchSize) {
    const slice = candidates.slice(i, i + batchSize);
    const queries = slice.map(() => q);
    const pairs = slice.map((c) => passageText(c));
    try {
      const scores = await scoreRawBgeLogits(pipe, queries, pairs);
      for (let j = 0; j < slice.length; j++) {
        const score = scores[j];
        scored.push({
          ...slice[j],
          rerankScore: score,
          rerankerMode: "bge_cross_encoder",
        });
      }
    } catch (err) {
      console.warn("[rag:reranker] BGE batch inference failed — lexical fallback for batch:", err?.message || err);
      for (const c of slice) {
        scored.push({
          ...c,
          rerankScore: c.finalScore ?? c.rrfScore ?? c.similarity ?? 0,
          rerankerMode: "lightweight",
          rerankerFallback: "bge_batch_error",
        });
      }
    }
  }
  return scored;
}

/**
 * Score query–passage pairs with Xenova BGE cross-encoder (Transformers.js).
 * Falls back to lexical tie-break (or optional re-embed) when BGE is disabled or fails.
 */
export async function rerankCandidates(
  query,
  candidates = [],
  { model, topK = 8, enabled = true, embedder = null, skipHfReranker = false } = {}
) {
  if (!enabled || !candidates.length) {
    return candidates.slice(0, topK).map((c, i) => ({
      ...c,
      rerankScore: c.finalScore ?? c.rrfScore ?? c.similarity ?? 0,
      rerankRank: i + 1,
      rerankerMode: "passthrough",
    }));
  }

  const bgeRequested = isBgeRerankerRequested({ skipHfReranker });
  const pipe = bgeRequested ? await getRerankerPipeline(model) : null;

  if (!pipe) {
    if (bgeRequested && rerankerFailed) {
      logLightweightOnce(`BGE load failed (${rerankerFailureReason}) — lightweight fallback.`);
    } else if (!bgeRequested) {
      logLightweightOnce("BGE explicitly disabled — remove RAG_RERANKER_USE_BGE=false to restore cross-encoder scoring; using lightweight fallback.");
    }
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
        scored.push({
          ...c,
          rerankScore: sim,
          rerankerMode: "embedding_cosine",
          rerankerFallback: "embedding_cosine",
        });
      }
      scored.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0));
      return scored.slice(0, topK).map((c, i) => ({ ...c, rerankRank: i + 1 }));
    }
    return lightweightRerank(query, candidates, topK);
  }

  console.log(`[rag:reranker] scoring ${candidates.length} candidate(s) with BGE (batch=${rerankBatchSize()}).`);
  try {
    const { logProcessMemory } = await import(
      "../../../../../server/memoryDiagnostics.js"
    );
    logProcessMemory("BGE infer start", { pairs: candidates.length, batch: rerankBatchSize() });
  } catch {
    /* diagnostics optional if server path unavailable */
  }
  let scored = await withBgeInferenceLock(() => scoreWithBge(pipe, query, candidates));
  scored.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0));
  scored = scored.slice(0, topK).map((c, i) => ({ ...c, rerankRank: i + 1 }));
  const mode = scored.every((c) => c.rerankerMode === "bge_cross_encoder") ? "bge_cross_encoder" : "mixed";
  console.log(`[rag:reranker] done mode=${mode} topScore=${scored[0]?.rerankScore ?? "n/a"}`);
  try {
    const { logProcessMemory } = await import(
      "../../../../../server/memoryDiagnostics.js"
    );
    logProcessMemory("BGE infer end", { pairs: candidates.length, mode });
  } catch {
    /* diagnostics optional if server path unavailable */
  }
  return scored;
}

export function resetRerankerCache() {
  rerankerPromise = null;
  rerankerFailed = false;
  rerankerFailureReason = null;
  loggedLightweightHint = false;
  rerankerPipelineOverride = null;
  bgeInFlight = 0;
  bgePeakInFlight = 0;
  bgeInferenceRuns = 0;
}

/** @internal Inject a mock pipeline in unit tests. */
export function setRerankerPipelineForTests(pipe) {
  rerankerPipelineOverride = pipe;
  rerankerFailed = false;
  rerankerFailureReason = null;
}

export function getRerankerStatus() {
  return {
    failed: rerankerFailed,
    failureReason: rerankerFailureReason,
    loaded: Boolean(rerankerPromise) && !rerankerFailed,
    inferenceRuns: bgeInferenceRuns,
    inFlight: bgeInFlight,
    peakInFlight: bgePeakInFlight,
  };
}

import path from "node:path";
import { fileURLToPath } from "node:url";

// perplexity/ (this file is perplexity/server/common/transformersShared.js)
const PERPLEXITY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Platform copy of the Transformers.js loader (semantic-cache embeddings, BGE pre-warm).
 * The model cache is process-wide, so it is shared with every company module's copy.
 *
 * Package: `@huggingface/transformers` (npm name for Transformers.js; successor to `@xenova/transformers`).
 * Models: Hugging Face IDs under the `Xenova/*` ONNX ports (e.g. all-MiniLM-L6-v2, bge-reranker-base).
 * Runtime: one native `onnxruntime-node` per process (keep versions aligned via package overrides).
 */
// Process-wide: every copy of this module (Rochester, each company folder) shares one
// Transformers.js module and one loaded model per (task, model), so models load once.
const SHARED = (globalThis[Symbol.for("perplexity.transformersShared")] ??= { modulePromise: null, pipelines: new Map() });
/** @type {Map<string, Promise<unknown>>} */
const pipelinePromises = SHARED.pipelines;

export function resolveTransformersCacheDir(env = process.env) {
  if (env.RAG_HF_CACHE_DIR) {
    const raw = String(env.RAG_HF_CACHE_DIR).trim();
    if (raw.startsWith(".") || raw.startsWith("..")) {
      return path.resolve(PERPLEXITY_ROOT, raw.replace(/^\.\//, ""));
    }
    return path.resolve(raw);
  }
  return path.resolve(PERPLEXITY_ROOT, ".hf_cache");
}

export async function loadTransformersJs(env = process.env) {
  if (!SHARED.modulePromise) {
    SHARED.modulePromise = (async () => {
      const mod = await import("@huggingface/transformers");
      mod.env.cacheDir = resolveTransformersCacheDir(env);
      return mod;
    })();
  }
  return SHARED.modulePromise;
}

function pipelineCacheKey(task, modelId, options = {}) {
  const opt = `${options.quantized ? ":q" : ""}${options.dtype ? `:${options.dtype}` : ""}`;
  return `${task}::${modelId}${opt}`;
}

/**
 * Lazy singleton pipeline (feature-extraction, text-classification, …).
 * MiniLM embeddings and BGE reranker share the same Transformers.js module + ORT binding.
 */
function pipelineOptions(options = {}, env = process.env) {
  // Render's 512MB instance is killed by ONNX's default CPU arena once MiniLM
  // or bge-small is loaded next to the document indexes. One thread and no
  // arena keeps that spike inside the limit. LOW_MEM_ORT=1 does the same locally.
  const lowMem = env.RENDER === "true" || /^(1|true|yes)$/i.test(String(env.LOW_MEM_ORT || ""));
  if (!lowMem) return options;
  return {
    ...options,
    session_options: {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      enableCpuMemArena: false,
      enableMemPattern: false,
      ...(options.session_options || {}),
    },
  };
}

export async function getTransformersPipeline(task, modelId, options = {}, env = process.env) {
  const resolved = pipelineOptions(options, env);
  const key = pipelineCacheKey(task, modelId, resolved);
  if (!pipelinePromises.has(key)) {
    pipelinePromises.set(
      key,
      (async () => {
        const { pipeline } = await loadTransformersJs(env);
        return pipeline(task, modelId, resolved);
      })()
    );
  }
  return pipelinePromises.get(key);
}

function bgeEnabled(env = process.env) {
  const v = (k) => String(env[k] ?? "").trim().toLowerCase();
  if (["0", "false", "no"].includes(v("RAG_RERANKER_USE_BGE")) ||
      ["0", "false", "no"].includes(v("RAG_RERANKER_USE_HF"))) return false;
  return true;
}

/** Optional startup warm — avoids first-query latency for embeddings + BGE. */
export async function warmTransformersPipelines(env = process.env) {
  const embedModel = env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
  await getTransformersPipeline("feature-extraction", embedModel, {}, env);
  if (bgeEnabled(env)) {
    const rerankModel = env.RAG_RERANKER_MODEL || "Xenova/bge-reranker-base";
    await getTransformersPipeline("text-classification", rerankModel, { quantized: true }, env);
  }
}

export function resetTransformersSharedCache() {
  SHARED.modulePromise = null;
  pipelinePromises.clear();
}

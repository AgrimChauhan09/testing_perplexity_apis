import path from "node:path";
import { RAG_ROOT } from "./config.js";

/**
 * Single Transformers.js entry for Advanced Energy RAG + perplexity server.
 *
 * Package: `@huggingface/transformers` (npm name for Transformers.js; successor to `@xenova/transformers`).
 * Models: Hugging Face IDs under the `Xenova/*` ONNX ports (e.g. all-MiniLM-L6-v2, bge-reranker-base).
 * Runtime: one native `onnxruntime-node` per process (keep versions aligned via package overrides).
 */
// Process-wide: every copy of this module (Advanced Energy, each company folder) shares one
// Transformers.js module and one loaded model per (task, model), so models load once.
const SHARED = (globalThis[Symbol.for("perplexity.transformersShared")] ??= { modulePromise: null, pipelines: new Map() });
/** @type {Map<string, Promise<unknown>>} */
const pipelinePromises = SHARED.pipelines;

function resolveTransformersCacheDir(env = process.env) {
  if (env.RAG_HF_CACHE_DIR) {
    const raw = String(env.RAG_HF_CACHE_DIR).trim();
    if (raw.startsWith(".") || raw.startsWith("..")) {
      return path.resolve(RAG_ROOT, "..", "..", raw.replace(/^\.\//, ""));
    }
    return path.resolve(raw);
  }
  return path.resolve(RAG_ROOT, "..", "..", ".hf_cache");
}

async function loadTransformersJs(env = process.env) {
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


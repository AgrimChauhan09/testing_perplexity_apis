/**
 * Measure BGE pair volume: old (3 parallel 30-pair jobs) vs new (one 16-pair job).
 * Usage: node src/rag/scripts/benchMergedBge.mjs
 * Optional live model: RAG_RERANKER_USE_BGE=true
 */
import {
  rerankCandidates,
  resetRerankerCache,
  setRerankerPipelineForTests,
} from "../retrieval/bgeReranker.js";

function fakePassages(n, prefix) {
  return Array.from({ length: n }, (_, i) => ({
    chunkId: `${prefix}-${i}`,
    text: `${prefix} datasheet chunk ${i} recommended operating conditions 3.3 V 500 mA dropout. `.repeat(8),
    finalScore: 1 - i * 0.01,
  }));
}

function installSimulatedPipe() {
  setRerankerPipelineForTests({
    tokenizer: async (queries) => {
      await new Promise((r) => setTimeout(r, 8 * queries.length));
      return { queries };
    },
    model: async ({ queries }) => ({
      logits: {
        data: Float32Array.from(queries.map((_, i) => -i)),
        dims: [queries.length, 1],
      },
    }),
  });
}

function timed(label, fn) {
  return async () => {
    const t0 = Date.now();
    const result = await fn();
    const ms = Date.now() - t0;
    console.log(`${label}: ${ms} ms`);
    return { ms, result };
  };
}

const live = ["1", "true", "yes"].includes(
  String(process.env.RAG_RERANKER_USE_BGE || "").trim().toLowerCase()
);

resetRerankerCache();
if (live) {
  process.env.RAG_RERANKER_USE_BGE = "true";
  console.log("Live ONNX: Xenova/bge-reranker-base (quantized).");
} else {
  installSimulatedPipe();
  console.log("Simulated tokenizer delay (8ms/pair). Set RAG_RERANKER_USE_BGE=true for live ONNX.");
}

const oldJobs = [
  fakePassages(30, "rei"),
  fakePassages(30, "ti"),
  fakePassages(30, "testpack"),
];
const mergedCap = fakePassages(16, "merged");

// Warm
await rerankCandidates("TPS77533 dropout", fakePassages(2, "warm"), { enabled: true, topK: 2 });
const old = await timed("OLD 3×30 BGE in Promise.all (90 pairs)", async () => {
  await Promise.all(
    oldJobs.map((cands) => rerankCandidates("TPS77533 dropout", cands, { enabled: true, topK: 8 }))
  );
})();

const neu = await timed("NEW 1×16 BGE after merge (16 pairs)", async () => {
  return rerankCandidates("TPS77533 dropout", mergedCap, { enabled: true, topK: 8 });
})();

console.log(
  JSON.stringify(
    {
      liveOnnx: live,
      oldMs: old.ms,
      newMs: neu.ms,
      pairRatio: 90 / 16,
      measuredSpeedup: old.ms / Math.max(neu.ms, 1),
    },
    null,
    2
  )
);

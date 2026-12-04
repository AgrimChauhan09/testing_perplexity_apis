/**
 * Load MiniLM then BGE and run one 16-pair infer; print process.memoryUsage().
 * Does not change production retrieval. Usage:
 *   node src/rag/scripts/probeOnnxMemory.mjs
 */
import { getTransformersPipeline } from "../transformersShared.js";
import { rerankCandidates, resetRerankerCache } from "../retrieval/bgeReranker.js";

function mb(n) {
  return Math.round((Number(n) || 0) / 1024 / 1024);
}

function snap(label) {
  const u = process.memoryUsage();
  const row = {
    label,
    rssMb: mb(u.rss),
    heapUsedMb: mb(u.heapUsed),
    heapTotalMb: mb(u.heapTotal),
    externalMb: mb(u.external),
    arrayBuffersMb: mb(u.arrayBuffers),
  };
  console.log(JSON.stringify(row));
  return row;
}

process.env.RAG_RERANKER_USE_BGE = "true";

const snaps = [];
snaps.push(snap("start"));

const embedModel = process.env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
await getTransformersPipeline("feature-extraction", embedModel, {}, process.env);
snaps.push(snap("after MiniLM (unquantized options {})"));

const rerankModel = process.env.RAG_RERANKER_MODEL || "Xenova/bge-reranker-base";
await getTransformersPipeline("text-classification", rerankModel, { quantized: true }, process.env);
snaps.push(snap("after BGE quantized"));

resetRerankerCache();
const cands = Array.from({ length: 16 }, (_, i) => ({
  chunkId: `c${i}`,
  text: "recommended operating conditions 3.3 V 500 mA dropout electrical characteristics. ".repeat(20),
  finalScore: 1 - i * 0.01,
}));
await rerankCandidates("TPS77533 dropout voltage", cands, { enabled: true, topK: 8 });
snaps.push(snap("after 16-pair BGE infer"));

if (global.gc) {
  global.gc();
  snaps.push(snap("after gc()"));
}

console.log("--- deltas vs start ---");
const base = snaps[0];
for (const s of snaps.slice(1)) {
  console.log(
    JSON.stringify({
      label: s.label,
      dRssMb: s.rssMb - base.rssMb,
      dHeapUsedMb: s.heapUsedMb - base.heapUsedMb,
      dExternalMb: s.externalMb - base.externalMb,
    })
  );
}

#!/usr/bin/env node
/**
 * Warm BGE cache and verify cross-encoder ranking (requires network on first run).
 * Usage: RAG_RERANKER_USE_BGE=true node src/rag/scripts/testBgeReranker.mjs
 */
import { rerankCandidates, resetRerankerCache } from "../retrieval/bgeReranker.js";

resetRerankerCache();
const t0 = Date.now();
const q = "TPS77533 dropout voltage";
const cands = [
  { chunkId: "generic", text: "Linear regulator electrical characteristics", finalScore: 0.9 },
  { chunkId: "exact", text: "TPS77533 dropout voltage characteristics table", finalScore: 0.1 },
];

const lightweight = await rerankCandidates(q, cands, {
  enabled: true,
  skipHfReranker: true,
  topK: 2,
});
console.log("lightweight order:", lightweight.map((r) => r.chunkId));

process.env.RAG_RERANKER_USE_BGE = "true";
resetRerankerCache();
const bge = await rerankCandidates(q, cands, { enabled: true, topK: 2 });
console.log("BGE order:", bge.map((r) => ({ id: r.chunkId, score: r.rerankScore, mode: r.rerankerMode })));
console.log("elapsed_ms", Date.now() - t0);

if (bge[0]?.rerankerMode !== "bge_cross_encoder") {
  console.error("FAIL: expected bge_cross_encoder mode");
  process.exit(1);
}
if (bge[0].chunkId !== "exact") {
  console.warn("WARN: BGE top chunk differs from expected exact match (check scores)");
}
console.log("OK");

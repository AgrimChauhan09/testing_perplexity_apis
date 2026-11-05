import test from "node:test";
import assert from "node:assert/strict";

import {
  rerankCandidates,
  resetRerankerCache,
  isBgeRerankerRequested,
  setRerankerPipelineForTests,
} from "./bgeReranker.js";

const ORIG_ENV = { ...process.env };

test.afterEach(() => {
  process.env = { ...ORIG_ENV };
  resetRerankerCache();
});

test("BGE is enabled by default and respects explicit opt-out and skipHfReranker", () => {
  delete process.env.RAG_RERANKER_USE_BGE;
  delete process.env.RAG_RERANKER_USE_HF;
  assert.equal(isBgeRerankerRequested({}), true);
  process.env.RAG_RERANKER_USE_BGE = "true";
  assert.equal(isBgeRerankerRequested({}), true);
  process.env.RAG_RERANKER_USE_BGE = "false";
  assert.equal(isBgeRerankerRequested({}), false);
  assert.equal(isBgeRerankerRequested({ skipHfReranker: true }), false);
});

test("lightweight rerank prefers exact-term chunk when BGE skipped", async () => {
  process.env.RAG_RERANKER_USE_BGE = "false";
  const ranked = await rerankCandidates(
    "TPS77533 dropout voltage",
    [
      { chunkId: "generic", text: "Linear regulator electrical characteristics", finalScore: 0.1 },
      { chunkId: "exact", text: "TPS77533 dropout voltage characteristics", finalScore: 0.1 },
    ],
    { enabled: true, skipHfReranker: true, topK: 2 }
  );
  assert.equal(ranked[0].chunkId, "exact");
  assert.equal(ranked[0].rerankerMode, "lightweight");
});

test("BGE ranks raw logits rather than saturated text-classification probabilities", async () => {
  process.env.RAG_RERANKER_USE_BGE = "true";
  setRerankerPipelineForTests({
    tokenizer: async (queries) => ({ queries }),
    model: async ({ queries }) => ({
      // The real BGE pipeline's sigmoid would turn both of these into ~1.
      // Ranking on raw logits must still promote the exact passage.
      logits: {
        data: Float32Array.from(queries.map((_, i) => (i === 0 ? -6.5 : 2.5))),
        dims: [queries.length, 1],
      },
    }),
  });

  const ranked = await rerankCandidates(
    "TPS77533 dropout voltage",
    [
      { chunkId: "generic", text: "Linear regulator electrical characteristics", finalScore: 0.99 },
      { chunkId: "exact", text: "TPS77533 dropout voltage table", finalScore: 0.01 },
    ],
    { enabled: true, topK: 2 }
  );
  assert.equal(ranked[0].chunkId, "exact");
  assert.equal(ranked[0].rerankerMode, "bge_cross_encoder");
  assert.equal(ranked[0].rerankScore, 2.5);
  assert.equal(ranked[1].rerankScore, -6.5);
});

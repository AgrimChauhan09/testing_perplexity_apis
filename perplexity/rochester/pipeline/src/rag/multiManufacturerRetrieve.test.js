import test from "node:test";
import assert from "node:assert/strict";

import { multiManufacturerRetrieveFormatted } from "./multiManufacturerRetrieve.js";
import {
  resetRerankerCache,
  setRerankerPipelineForTests,
  getRerankerStatus,
} from "./retrieval/bgeReranker.js";
import { MANUFACTURER_PROFILES } from "./manufacturerProfiles.js";
import { runRetrievalPipeline } from "./retrieval/pipeline.js";

const ORIG_ENV = { ...process.env };

function makeStore(prefix, n, extra = {}) {
  return {
    query: async () =>
      Array.from({ length: n }, (_, i) => ({
        id: `${prefix}-${i}`,
        text:
          extra.exactIndex === i
            ? `${prefix} TPS77533 dropout voltage table recommended operating`
            : `${prefix} generic electrical characteristics chunk ${i}`,
        similarity: 0.9 - i * 0.01,
        distance: 0.1 + i * 0.01,
        metadata: {
          productName: extra.product || prefix,
          manufacturer: extra.manufacturer || prefix,
          manufacturerKey: extra.manufacturerKey || prefix,
        },
      })),
  };
}

test.afterEach(() => {
  process.env = { ...ORIG_ENV };
  resetRerankerCache();
});

test("multi-profile retrieve scores BGE once on the merged cap, not per collection", async () => {
  process.env.RAG_RERANKER_USE_BGE = "true";
  process.env.RAG_RERANKER_ENABLED = "true";
  let tokenizerCalls = 0;
  let pairs = 0;
  setRerankerPipelineForTests({
    tokenizer: async (queries) => {
      tokenizerCalls += 1;
      pairs += queries.length;
      return { queries };
    },
    model: async ({ queries }) => ({
      logits: {
        data: Float32Array.from(queries.map((_, i) => queries.length - i)),
        dims: [queries.length, 1],
      },
    }),
  });

  const pack = await multiManufacturerRetrieveFormatted("dropout voltage", {
    forceRag: true,
    topK: 8,
    embedder: { embedQuery: async () => [0.1, 0.2, 0.3] },
    profiles: [MANUFACTURER_PROFILES.rei, MANUFACTURER_PROFILES.ti, MANUFACTURER_PROFILES.testpack],
    storesByProfileId: {
      rei: makeStore("rei", 10, { manufacturer: "REI", manufacturerKey: "rei" }),
      ti: makeStore("ti", 10, {
        manufacturer: "TIS",
        manufacturerKey: "ti",
        exactIndex: 0,
        product: "TPS77533",
      }),
      testpack: makeStore("testpack", 10, { manufacturer: "MIXED", manufacturerKey: "testpack" }),
    },
    config: {
      bm25Enabled: false,
      chunksPath: "/tmp/rochester-rag-missing-chunks-test.jsonl",
      rerankCandidateLimit: 16,
      rrfTopK: 30,
      rerankTopK: 8,
      rerankerEnabled: true,
    },
  });

  assert.equal(getRerankerStatus().inferenceRuns, 1);
  assert.equal(tokenizerCalls, 1);
  assert.ok(pairs <= 16);
  assert.ok(pack.results.length <= 8);
  assert.ok(pack.results.length >= 1);
  assert.ok(pack.results.every((h) => h.ragProfile));
  const profiles = new Set(pack.results.map((h) => h.ragProfile));
  assert.ok(profiles.size >= 1);
  assert.deepEqual(pack.profiles, ["rei", "ti", "testpack"]);
});

test("single-collection pipeline caps BGE below RRF_TOP_K", async () => {
  process.env.RAG_RERANKER_USE_BGE = "true";
  let pairs = 0;
  setRerankerPipelineForTests({
    tokenizer: async (queries) => {
      pairs += queries.length;
      return { queries };
    },
    model: async ({ queries }) => ({
      logits: {
        data: Float32Array.from(queries.map(() => 1)),
        dims: [queries.length, 1],
      },
    }),
  });

  const hits = Array.from({ length: 20 }, (_, i) => ({
    id: `c${i}`,
    text: `chunk ${i} electrical characteristics`,
    similarity: 0.95 - i * 0.01,
    metadata: { productName: "TPS77533", manufacturer: "TIS" },
  }));

  const pack = await runRetrievalPipeline("TPS77533 operating voltage", {
    forceRag: true,
    requestedPart: "TPS77533",
    store: { query: async () => hits },
    embedder: { embedQuery: async () => [0.1] },
    topK: 8,
    config: {
      chunksPath: "/tmp/rochester-rag-missing-chunks-test.jsonl",
      bm25Enabled: false,
      rrfTopK: 30,
      rerankCandidateLimit: 12,
      rerankTopK: 8,
      rerankerEnabled: true,
    },
  });

  assert.equal(pairs, 12);
  assert.ok(pack.results.length <= 8);
});

import test from "node:test";
import assert from "node:assert/strict";

import { enrichChunkMetadata } from "./ragChunkMetadata.js";
import { classifyProductionQueryIntent, QueryIntent } from "./retrieval/queryClassifier.js";
import { resolveMpnAgainstCatalog } from "./retrieval/mpnResolution.js";
import { hitMatchesManufacturerFilter } from "./retrieval/manufacturerIsolation.js";
import { extractStructuredRequirements } from "./retrieval/requirementExtraction.js";
import {
  validateRequirementsAgainstEvidence,
  qualificationTier,
} from "./retrieval/parametricValidation.js";
import { isChunkCorpusAvailable } from "./retrieval/chunkCorpus.js";
import { runRetrievalPipeline } from "./retrieval/pipeline.js";
import { rerankCandidates } from "./retrieval/bgeReranker.js";
import {
  isRochesterPolicyOnlyTurn,
  policyEvidenceForRochesterQuery,
} from "../../../perplexity/server/rochesterPolicyEvidence.js";

test("chunk metadata uses catalog manufacturer only", () => {
  const chunk = enrichChunkMetadata(
    { chunk_id: "abc", text: "some text", metadata: { documentId: "doc1", section: "Electrical", page: 2 } },
    [
      {
        productId: "p1",
        productName: "NB6L295MMNTXG",
        manufacturer: "TIS",
        series: "NB6L295",
        datasheetUrl: "https://example.com/a.pdf",
        productUrl: "https://rocelec.com/part/x",
      },
    ],
    { documentId: "doc1", manufacturer: "TIS" }
  );
  assert.equal(chunk.metadata.manufacturer, "TIS");
  assert.equal(chunk.metadata.productId, "p1");
  assert.equal(chunk.metadata.productName, "NB6L295MMNTXG");
  assert.equal(chunk.metadata.manufacturerKey, "ti");
});

test("MPN suffix is not silently merged", () => {
  const r = resolveMpnAgainstCatalog("NB6L295MMNTX", ["NB6L295MMNTXG"]);
  assert.equal(r.status, "possible");
  assert.equal(r.exact, null);
  assert.ok(r.possibleMatches.includes("NB6L295MMNTXG"));
});

test("query classifier routes theory vs product spec", () => {
  const theory = classifyProductionQueryIntent("What is dropout voltage?");
  assert.equal(theory.intent, QueryIntent.GENERAL_THEORY);
  assert.equal(theory.useVectorSearch, false);

  const spec = classifyProductionQueryIntent("Tell me the operating voltage of MC6802");
  assert.equal(spec.intent, QueryIntent.PRODUCT_SPECIFICATION);
  assert.equal(spec.useVectorSearch, true);
});

test("manufacturer isolation blocks cross-manufacturer hits under filter", () => {
  const tiHit = { metadata: { manufacturer: "TIS", manufacturerKey: "ti" } };
  const reiHit = { metadata: { manufacturer: "REI", manufacturerKey: "rei" } };
  assert.equal(hitMatchesManufacturerFilter(tiHit, { key: "ti" }), true);
  assert.equal(hitMatchesManufacturerFilter(reiHit, { key: "ti" }), false);
});

test("requirement extraction parses LDO parametric query", () => {
  const q =
    "Find a TI 3.3 V LDO rated for at least 500 mA that can operate from a 5 V input";
  const r = extractStructuredRequirements(q);
  assert.equal(r.output_voltage_v, 3.3);
  assert.equal(r.minimum_output_current_ma, 500);
  assert.equal(r.input_voltage_v, 5);
  assert.equal(r.require_ldo, true);
  assert.equal(r.manufacturer_hint, "ti");
});

test("parametric validation tracks unknown vs fail for input voltage", () => {
  const req = {
    output_voltage: 3.3,
    minimum_output_current_ma: 500,
    input_voltage_v: 5,
    require_ldo: true,
  };
  const evidence =
    "TPS77533 linear regulator 3.3 V output. Output current 500 mA. Recommended operating input 2.7 V to 10 V.";
  const v = validateRequirementsAgainstEvidence(req, evidence, "TPS77533");
  assert.equal(v.failures.length, 0);
  assert.ok(v.passes.length >= 2);
  assert.equal(qualificationTier(v), "verified");
});

test("250 mA TPS773 class fails 500 mA requirement via MPN inference", () => {
  const req = {
    output_voltage: 3.3,
    minimum_output_current_ma: 500,
    require_ldo: true,
  };
  const v773 = validateRequirementsAgainstEvidence(
    req,
    "TPS77333 3.3 V LDO linear regulator 250 mA output",
    "TPS77333"
  );
  assert.equal(qualificationTier(v773), "rejected");

  const v77x = validateRequirementsAgainstEvidence(req, "TPS77x33 family 3.3 V", "TPS77x33");
  assert.equal(qualificationTier(v77x), "rejected");
});

test("requirement extraction parses MOSFET parametric query without LDO output voltage", () => {
  const q =
    "Need an N-channel logic-level MOSFET for switching a 24 V load that draws 2 A, driven from a 3.3 V microcontroller GPIO";
  const r = extractStructuredRequirements(q);
  assert.equal(r.product_category, "discrete_mosfet");
  assert.equal(r.load_voltage_v, 24);
  assert.equal(r.gate_drive_v, 3.3);
  assert.equal(r.minimum_load_current_ma, 2000);
  assert.equal(r.output_voltage_v, null);
  assert.equal(r.require_ldo, false);
});

test("MOSFET parametric validation passes with Vds and logic-level evidence", () => {
  const req = {
    product_category: "discrete_mosfet",
    load_voltage_v: 24,
    gate_drive_v: 3.3,
    minimum_load_current_ma: 2000,
    require_logic_level: true,
  };
  const evidence =
    "PSMN6R0-30YL logic level N-channel MOSFET. V(DS) = 30 V. Continuous drain current 6 A. V(GS)th max 1.2 V.";
  const v = validateRequirementsAgainstEvidence(req, evidence, "PSMN6R0-30YL");
  assert.equal(v.failures.length, 0);
  assert.equal(qualificationTier(v), "verified");
});

test("LDO ranking deprioritizes isolation amplifiers over regulator MPNs", async () => {
  const { scoreParametricCandidate } = await import("./retrieval/constrainedDiscovery.js");
  const req = extractStructuredRequirements(
    "Find a TI 3.3 V LDO rated for at least 500 mA that can operate from a 5 V input"
  );
  const s775 = scoreParametricCandidate("TPS77533", req, "500 mA 3.3 V linear LDO");
  const sAmc = scoreParametricCandidate("AMC3301", req, "3.3 V isolated amplifier");
  assert.ok(s775 > sAmc);
});

test("AMC3301 fails LDO parametric validation as wrong part class", () => {
  const req = {
    product_category: "linear_ldo",
    require_ldo: true,
    output_voltage: 3.3,
    minimum_output_current_ma: 500,
    input_voltage_v: 5,
  };
  const v = validateRequirementsAgainstEvidence(
    req,
    "AMC3301 precision amplifier 3.3 V supply",
    "AMC3301"
  );
  assert.equal(qualificationTier(v), "rejected");
});

test("ranking prefers 500 mA class over 250 mA for high-current query", async () => {
  const { scoreParametricCandidate } = await import("./retrieval/constrainedDiscovery.js");
  const req = extractStructuredRequirements(
    "Find a TI 3.3 V LDO rated for at least 500 mA that can operate from a 5 V input"
  );
  const s775 = scoreParametricCandidate("TPS77533", req, "500 mA 3.3 V");
  const s773 = scoreParametricCandidate("TPS77333", req, "250 mA 3.3 V");
  const sWild = scoreParametricCandidate("TPS77x33", req, "3.3 V LDO");
  assert.ok(s775 > s773);
  assert.ok(s775 > sWild);
});

test("retrieval skips BM25 when chunks.jsonl is absent (cloud deploy)", async () => {
  const missing = "/tmp/rochester-rag-missing-chunks-test.jsonl";
  assert.equal(await isChunkCorpusAvailable(missing), false);
  const pack = await runRetrievalPipeline("TPS77533 operating voltage", {
    forceRag: true,
    requestedPart: "TPS77533",
    store: {
      query: async () => [
        {
          id: "c1",
          text: "TPS77533 recommended operating conditions 3.3 V",
          similarity: 0.92,
          distance: 0.08,
          metadata: { productName: "TPS77533", manufacturer: "TIS" },
        },
      ],
    },
    embedder: { embedQuery: async () => [0.1, 0.2, 0.3] },
    config: { chunksPath: missing, bm25Enabled: true },
    skipHfReranker: true,
    topK: 3,
  });
  assert.ok(pack.results.length >= 1);
  assert.equal(pack.debug?.bm25?.length ?? 0, 0);
});

test("API rerank uses lightweight exact-term tie-break without re-embedding passages", async () => {
  const embedder = {
    embedQuery: async () => {
      throw new Error("passage embedding should not run in the API fallback");
    },
  };
  const ranked = await rerankCandidates(
    "TPS77533 dropout voltage",
    [
      { chunkId: "generic", text: "Linear regulator electrical characteristics", finalScore: 0.1 },
      { chunkId: "exact", text: "TPS77533 dropout voltage characteristics", finalScore: 0.1 },
    ],
    { enabled: true, embedder, skipHfReranker: true, topK: 2 }
  );
  assert.equal(ranked[0].chunkId, "exact");
  assert.equal(ranked[0].rerankerFallback, "lexical_tiebreak");
});

test("generic lifecycle questions use Rochester policy evidence, not a datasheet", () => {
  const query = "Our component manufacturer has discontinued a part we still need. Can Rochester help?";
  assert.equal(isRochesterPolicyOnlyTurn(query), true);
  const sources = policyEvidenceForRochesterQuery(query);
  assert.ok(sources.length >= 2);
  assert.ok(sources.every((source) => source.officialPolicyPage));
  assert.ok(sources.every((source) => !/\.pdf(?:$|\?)/i.test(source.url)));
  assert.equal(isRochesterPolicyOnlyTurn("What is the operating voltage of AM27C010?"), false);
});

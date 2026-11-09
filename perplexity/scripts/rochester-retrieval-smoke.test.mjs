/**
 * OpenSearch vectorless retrieval smoke tests — run from perplexity/:
 *   node --test scripts/rochester-retrieval-smoke.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { extractPartCandidates, extractRequestedCatalogPart } from "../server/partNumbers.js";
import { resolveComparisonPairFromThread } from "../server/conversationEntities.js";
import { orchestratedVectorlessRetrieve } from "../../rochester-product-discovery/src/rag/vectorlessOrchestrator.js";

test("AM27C010-120DM/B does not split into false comparison pair", () => {
  const q = "okay so tell me about AM27C010-120DM/B";
  assert.deepEqual(extractPartCandidates(q), ["AM27C010-120DM/B"]);
  assert.equal(extractRequestedCatalogPart(q), "AM27C010-120DM/B");
  const cmp = resolveComparisonPairFromThread([{ role: "user", content: q }], q);
  assert.equal(cmp.pair.length, 0);
});

test("follow-up details of this part does not parse this as MPN", () => {
  const q = "give me details of this part";
  assert.equal(extractRequestedCatalogPart(q), "");
});

const CASES = [
  {
    label: "AM27C010-120DM/B part brief",
    query: "tell me about AM27C010-120DM/B",
    expectText: /AM27C010/i,
    minHits: 1,
  },
  {
    label: "AM27 follow-up pronoun",
    query: "give me details of this part",
    state: { partNumbers: ["AM27C010-120DM/B"] },
    expectText: /AM27C010|CDIP|EPROM/i,
    minHits: 1,
  },
  {
    label: "AM27 package question",
    query: "what package is AM27C010-120DM/B",
    expectText: /CDIP|package/i,
    minHits: 1,
  },
  {
    label: "STM32L151VCT6TR (exact MPN in query)",
    query: "tell me about STM32L151VCT6TR",
    expectRequested: "STM32L151VCT6TR",
    minHits: 1,
  },
  {
    label: "AM27C256 sibling family",
    query: "tell me about AM27C256-120DI",
    expectText: /AM27C256|EPROM/i,
    minHits: 1,
  },
  {
    label: "AM27C010-55JC catalogue variant",
    query: "specifications for AM27C010-55JC",
    expectText: /AM27C010/i,
    minHits: 1,
  },
  {
    label: "cross-question supply after MPN",
    query: "what is the temperature range for AM27C010-120DM/B",
    expectText: /125|70|°|CDIP/i,
    minHits: 1,
  },
  {
    label: "compare phrase without second MPN",
    query: "okay so tell me about AM27C010-120DM/B",
    expectRequested: "AM27C010-120DM/B",
    minHits: 1,
  },
];

for (const c of CASES) {
  test(`vectorless retrieve: ${c.label}`, async () => {
    const pack = await orchestratedVectorlessRetrieve(c.query, {
      topK: 8,
      conversationState: c.state || null,
      hasConversationState: Boolean(c.state),
    });
    assert.ok(pack.results.length >= c.minHits, `hits=${pack.results.length}`);
  if (c.expectText) {
      const blob = pack.results.map((h) => h.text || "").join("\n");
      assert.match(blob, c.expectText);
    }
    if (c.expectRequested) {
      assert.equal(pack.requestedPart, c.expectRequested);
    }
    if (pack.requestedPart) {
      assert.doesNotMatch(String(pack.requestedPart), /^this$/i);
    }
  });
}

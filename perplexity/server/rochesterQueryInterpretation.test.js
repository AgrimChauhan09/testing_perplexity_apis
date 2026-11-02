import test from "node:test";
import assert from "node:assert/strict";
import {
  interpretRochesterRetrievalStrategy,
  isRochesterNonTechnicalSearchQuery,
  needsLiveCommerceEvidence,
} from "./rochesterQueryInterpretation.js";

test("company lifecycle, sourcing, documentation and support questions use Perplexity Search", () => {
  delete process.env.ROCHESTER_RETRIEVAL_MODE;
  for (const query of [
    "What is Rochester's lifecycle policy?",
    "What documentation is required for aerospace sourcing?",
    "How do I contact Rochester support?",
    "Does Rochester offer authorized replication and long-term supply?",
  ]) {
    assert.equal(isRochesterNonTechnicalSearchQuery(query), true, query);
    const route = interpretRochesterRetrievalStrategy(query);
    assert.equal(route.strategy, "perplexity_search", query);
    assert.equal(route.commerceSupplement, false, query);
    assert.equal(needsLiveCommerceEvidence(query), false, query);
  }
});

test("named-part replacement and engineering questions stay on product retrieval", () => {
  delete process.env.ROCHESTER_RETRIEVAL_MODE;
  assert.equal(isRochesterNonTechnicalSearchQuery("Find a replacement for LM317"), false);
  assert.notEqual(
    interpretRochesterRetrievalStrategy("Find a replacement for LM317").strategy,
    "perplexity_search"
  );
  assert.equal(isRochesterNonTechnicalSearchQuery("Explain how an LDO regulator works"), false);
});

test("mixed company-policy and stock questions add commerce only when a part context exists", () => {
  delete process.env.ROCHESTER_RETRIEVAL_MODE;
  const query = "What is Rochester's lifecycle policy and can you check stock availability?";
  assert.equal(isRochesterNonTechnicalSearchQuery(query), true);
  const policyOnly = interpretRochesterRetrievalStrategy(query);
  assert.equal(policyOnly.strategy, "perplexity_search");
  assert.equal(policyOnly.commerceSupplement, false);

  const mixed = interpretRochesterRetrievalStrategy(query, [], { topicHint: "LM317" });
  assert.equal(mixed.strategy, "perplexity_search");
  assert.equal(mixed.commerceSupplement, true);
});

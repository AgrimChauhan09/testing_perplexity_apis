import test from "node:test";
import assert from "node:assert/strict";

import {
  buildRochesterInformationalSearchQuery,
  interpretRochesterQueryRoute,
  ROCHESTER_QUERY_ROUTE,
} from "../server/intent/rochesterQueryInterpretation.js";

test("broker / original manufacturer routes to Perplexity grounded", () => {
  const q = "are STM806SM6F original manufacturer parts or broker-sourced parts?";
  const route = interpretRochesterQueryRoute(q, [], { topicHint: "STM806SM6F" });
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
  assert.equal(route.kind, "service_policy");
});

test("general theory routes to datasheet RAG first not direct Perplexity", () => {
  const route = interpretRochesterQueryRoute("how does an instrumentation amplifier work?", [], {});
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.DATASHEET_RAG);
  assert.equal(route.kind, "general_theory");
});

test("product documentation follow-up routes to RAG before Perplexity fallback", () => {
  const route = interpretRochesterQueryRoute(
    "Can you show documentation for that part?",
    [{ role: "assistant", content: "The AD8221ARZ is available." }],
    { topicHint: "AD8221ARZ" }
  );
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.DATASHEET_RAG);
  assert.equal(route.kind, "product_documentation");
});

test("informational search query (fallback) keeps the MPN and the user's own words, no fixed topic", () => {
  const q = "Are these original manufacturer parts or broker-sourced parts?";
  const sq = buildRochesterInformationalSearchQuery(q, { kind: "service_policy" }, "STM806SM6F");
  assert.match(sq, /STM806SM6F/i);
  assert.match(sq, /broker-sourced/i);
  assert.match(sq, /Rochester Electronics/i);
});

test("informational search query uses the intent model's site query when present", () => {
  const sq = buildRochesterInformationalSearchQuery(
    "What else do you need to confirm that?",
    { kind: "service_policy", llmIntent: { siteQuery: "Rochester Electronics delivery confirmation process" } },
    "LE58QL031DJCT"
  );
  assert.equal(sq, "Rochester Electronics delivery confirmation process");
});

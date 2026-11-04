import test from "node:test";
import assert from "node:assert/strict";

import {
  buildRochesterInformationalSearchQuery,
  interpretRochesterQueryRoute,
  ROCHESTER_QUERY_ROUTE,
} from "./rochesterQueryInterpretation.js";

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

test("informational search query includes MPN and authorized sourcing", () => {
  const q = "Are these original manufacturer parts or broker-sourced parts?";
  const sq = buildRochesterInformationalSearchQuery(q, { kind: "service_policy" }, "STM806SM6F");
  assert.match(sq, /STM806SM6F/i);
  assert.match(sq, /authorized sourcing|not a broker/i);
});

import test from "node:test";
import assert from "node:assert/strict";

import {
  ROCHESTER_QUERY_ROUTE,
  buildRochesterInformationalSearchQuery,
  classifyRochesterInformationalKind,
  interpretRochesterQueryRoute,
} from "./rochesterQueryInterpretation.js";

test("routes lifecycle / replacement to Perplexity grounded search", () => {
  const q =
    "Our component manufacturer has discontinued a part we still need. Can Rochester help?";
  const route = interpretRochesterQueryRoute(q, []);
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
  assert.equal(route.kind, "service_policy");
});

test("routes broker / traceability sourcing questions to Perplexity", () => {
  const broker = interpretRochesterQueryRoute(
    "Are these original manufacturer parts or broker-sourced parts?",
    []
  );
  assert.equal(broker.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);

  const trace = interpretRochesterQueryRoute(
    "I need parts with traceability for an aerospace customer.",
    []
  );
  assert.equal(trace.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
});

test("routes BOM / portal workflow to Perplexity", () => {
  const route = interpretRochesterQueryRoute(
    "Can I upload a list of parts and quantities instead of searching one at a time?",
    []
  );
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
  assert.equal(route.kind, "service_policy");
});

test("routes general theory without MPN to Perplexity", () => {
  const kind = classifyRochesterInformationalKind("What is a Zener diode?", "");
  assert.equal(kind?.kind, "general_theory");

  const route = interpretRochesterQueryRoute("What is a Zener diode?", []);
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
  assert.equal(route.kind, "general_theory");
});

test("keeps exact part spec on datasheet RAG", () => {
  const route = interpretRochesterQueryRoute(
    "What is the maximum operating temperature of AM27C512-150JC?",
    []
  );
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.DATASHEET_RAG);
});

test("routes active-part documentation follow-up to Perplexity with its MPN", () => {
  const route = interpretRochesterQueryRoute(
    "What documentation supports that for this item?",
    [],
    { topicHint: "STM806SM6F" }
  );
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
  assert.equal(route.kind, "product_documentation");
  const query = buildRochesterInformationalSearchQuery(
    "What documentation supports that for this item?",
    route,
    "STM806SM6F"
  );
  assert.match(query, /^STM806SM6F\b/);
});

test("keeps stock / price on commerce path", () => {
  const route = interpretRochesterQueryRoute("Do you have NB6L295MMNTX in stock?", []);
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE);
});

test("parametric engineering stays on parametric RAG", () => {
  const route = interpretRochesterQueryRoute(
    "Find a 3.3 V LDO that can supply at least 500 mA from a 5 V input.",
    []
  );
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG);
});

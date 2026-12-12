import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyRochesterEvidenceNeed,
  evidenceInsufficientForNeed,
  resolvePreferredRetrievalSource,
  ROCHESTER_EVIDENCE_NEED,
} from "../server/rag/rochesterRetrievalSourceSelection.js";
import {
  interpretRochesterQueryRoute,
  isWeakRochesterDatasheetRagEvidence,
  ROCHESTER_QUERY_ROUTE,
} from "../server/intent/rochesterQueryInterpretation.js";

const thread = [
  { role: "user", content: "Tell me about STM806SM6F" },
  { role: "assistant", content: "**STM806SM6F** is discussed as an active part." },
];

test("1 — broker/original manufacturer with pronoun routes Perplexity", () => {
  const q = "Is this an original manufacturer part or broker-sourced part?";
  const route = interpretRochesterQueryRoute(q, thread, { topicHint: "STM806SM6F" });
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
  assert.equal(classifyRochesterEvidenceNeed(q, "STM806SM6F", thread).need, ROCHESTER_EVIDENCE_NEED.EXTERNAL_SOURCING);
});

test("2 — manufacturer identification tries catalogue/RAG first", () => {
  const q = "Who manufactures this part?";
  const route = interpretRochesterQueryRoute(q, thread, { topicHint: "STM806SM6F" });
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.DATASHEET_RAG);
  assert.equal(resolvePreferredRetrievalSource(classifyRochesterEvidenceNeed(q, "STM806SM6F", thread)), "datasheet_rag");
});

test("3 — lifecycle status routes to Perplexity grounded", () => {
  const q = "What is the lifecycle status for STM806SM6F?";
  const route = interpretRochesterQueryRoute(q, [], { topicHint: "STM806SM6F" });
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
});

test("4 — technical specs prefer datasheet evidence", () => {
  const need = classifyRochesterEvidenceNeed("What is the supply voltage?", "STM806SM6F", []);
  assert.equal(need.need, ROCHESTER_EVIDENCE_NEED.DATASHEET_TECH);
  const ok = evidenceInsufficientForNeed({
    evidenceNeed: need,
    searchResults: [
      {
        sourceType: "datasheet",
        title: "STM806SM6F specs",
        snippet: "Recommended operating conditions supply voltage 3.0 V to 5.5 V package QFN",
      },
    ],
    userQuery: "What is the supply voltage?",
    topicHint: "STM806SM6F",
  });
  assert.equal(ok, false);
});

test("5 — pricing routes to commerce", () => {
  const q = "What is the unit price for 100 pieces?";
  const need = classifyRochesterEvidenceNeed(q, "STM806SM6F", thread);
  assert.equal(need.need, ROCHESTER_EVIDENCE_NEED.COMMERCE);
  const route = interpretRochesterQueryRoute(q, thread, { topicHint: "STM806SM6F" });
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE);
});

test("6 — general theory stays on RAG path", () => {
  const route = interpretRochesterQueryRoute("how does an instrumentation amplifier work?", [], {});
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.DATASHEET_RAG);
  assert.equal(route.kind, "general_theory");
});

test("7 — follow-up part reference keeps sourcing on active MPN", () => {
  const q = "Is it broker sourced?";
  const route = interpretRochesterQueryRoute(q, thread, { topicHint: "STM806SM6F" });
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
});

test("irrelevant datasheet chunks trigger weak RAG for sourcing follow-up", () => {
  const q = "Is this broker sourced?";
  const need = classifyRochesterEvidenceNeed(q, "STM806SM6F", thread);
  const weak = isWeakRochesterDatasheetRagEvidence({
    searchResults: [
      {
        sourceType: "datasheet",
        snippet: "Amplifiers amplifier.ti.com Communications and Telecom www.ti.com/communications",
        title: "Legal disclaimer",
      },
    ],
    userQuery: q,
    topicHint: "STM806SM6F",
    messages: thread,
    evidenceNeed: need,
    queryRoute: { route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG },
  });
  assert.equal(weak, true);
});

test("catalog manufacturer row satisfies manufacturer identification", () => {
  const need = classifyRochesterEvidenceNeed("Who makes STM806SM6F?", "STM806SM6F", []);
  const weak = isWeakRochesterDatasheetRagEvidence({
    searchResults: [
      {
        officialCatalogRecord: true,
        sourceType: "catalog",
        snippet: "Manufacturer: STMicroelectronics; Status: Active",
      },
    ],
    userQuery: "Who makes STM806SM6F?",
    topicHint: "STM806SM6F",
    evidenceNeed: need,
    queryRoute: { route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG },
  });
  assert.equal(weak, false);
});

import test from "node:test";
import assert from "node:assert/strict";

import {
  isWeakRochesterDatasheetRagEvidence,
  buildRochesterRagPerplexityFallbackQuery,
  ROCHESTER_QUERY_ROUTE,
} from "../server/intent/rochesterQueryInterpretation.js";

test("empty RAG rows triggers weak evidence", () => {
  assert.equal(
    isWeakRochesterDatasheetRagEvidence({ searchResults: [], userQuery: "op amp for sensor" }),
    true
  );
});

test("parametric exactMatches 0 triggers weak evidence", () => {
  assert.equal(
    isWeakRochesterDatasheetRagEvidence({
      searchResults: [{ url: "https://rocelec.com/x", sourceType: "catalog" }],
      parametricExactMatches: 0,
      userQuery: "low noise op amp 5V",
    }),
    true
  );
});

test("theory route with no datasheet rows triggers weak evidence", () => {
  assert.equal(
    isWeakRochesterDatasheetRagEvidence({
      searchResults: [],
      ragRoute: "theory",
      userQuery: "how does an instrumentation amp work",
      ragTheoryOnlyTurn: true,
    }),
    true
  );
});

test("PERPLEXITY_GROUNDED route never triggers weak RAG fallback", () => {
  assert.equal(
    isWeakRochesterDatasheetRagEvidence({
      searchResults: [],
      userQuery: "broker sourced?",
      queryRoute: { route: ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED },
    }),
    false
  );
});

test("fallback search query includes user thread and assistant recommendation", () => {
  const messages = [
    { role: "user", content: "I need an op amp for a precision sensor interface." },
    {
      role: "assistant",
      content:
        "**Recommendation** The **AD8221ARZ** is a precision instrumentation amplifier for sensor interfacing.",
    },
    { role: "user", content: "Single 5 V supply, rail-to-rail input and output, and low offset." },
    { role: "user", content: "Compare the three closest matches." },
  ];
  const sq = buildRochesterRagPerplexityFallbackQuery(
    "Compare the three closest matches.",
    messages,
    "AD8221ARZ"
  );
  assert.match(sq, /precision sensor|op amp/i);
  assert.match(sq, /AD8221ARZ/i);
  assert.match(sq, /5 V|rail-to-rail/i);
  assert.match(sq, /Compare the three closest/i);
});

test("existing site_search supplement skips second fallback", () => {
  assert.equal(
    isWeakRochesterDatasheetRagEvidence({
      searchResults: [{ url: "https://example.com", ragPerplexityFallback: true }],
      userQuery: "op amp",
    }),
    false
  );
});

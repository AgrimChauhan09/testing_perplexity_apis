import test from "node:test";
import assert from "node:assert/strict";

import { buildRochesterConversationState } from "./rochesterConversationState.js";
import { validateRochesterAnswer } from "./rochesterAnswerValidate.js";
import {
  ROCHESTER_QUERY_ROUTE,
  interpretRochesterQueryRoute,
} from "./rochesterQueryInterpretation.js";

const thread = [
  { role: "user", content: "I need 5,000 pieces of STM806SM6F." },
  { role: "assistant", content: "Rochester describes authorized sourcing and is not a broker. A catalogue listing supports identity, while shipment authenticity needs lot traceability." },
  { role: "user", content: "Are these original manufacturer parts or broker-sourced parts?" },
  { role: "assistant", content: "Rochester's authorized sourcing model is not broker-sourced. The actual shipment should be confirmed with its CoC and lot traceability." },
  { role: "user", content: "What documentation supports that for this item?" },
];

test("binds documentation follow-up to the preceding sourcing claim", () => {
  const state = buildRochesterConversationState(thread, thread.at(-1).content);
  assert.equal(state.lastClaimType, "SOURCING_AUTHENTICITY");
  assert.equal(state.intentPrimary, "SOURCING_DOCUMENTATION_FOLLOWUP");
});

test("generic that binds to the latest datasheet/product answer", () => {
  const extended = [
    ...thread.slice(0, -1),
    { role: "user", content: "Can you share the product page?" },
    { role: "assistant", content: "The product page has the catalog listing for STM806SM6F." },
    { role: "user", content: "What documentation supports that?" },
  ];
  const state = buildRochesterConversationState(extended, extended.at(-1).content);
  assert.equal(state.lastClaimType, "OTHER");
  assert.notEqual(state.intentPrimary, "SOURCING_DOCUMENTATION_FOLLOWUP");
});

test("routes sourcing documentation follow-up to policy evidence, not datasheet RAG", () => {
  const route = interpretRochesterQueryRoute(thread.at(-1).content, thread, {
    topicHint: "STM806SM6F",
  });
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED);
  assert.equal(route.kind, "sourcing_documentation");
});

test("documentation validator removes stock/spec dump", () => {
  const state = buildRochesterConversationState(thread, thread.at(-1).content);
  const result = validateRochesterAnswer(
    "## Technical overview\nSTM806SM6F package: SOT-23. Stock: 5000. Price: $1.20. Datasheet attached.",
    { conversationState: state, userQuery: thread.at(-1).content, searchResults: [] }
  );
  assert.match(result.text, /\bCoC\b/);
  assert.doesNotMatch(result.text, /\bStock:\s*5000\b/i);
  assert.doesNotMatch(result.text, /Technical overview/i);
});

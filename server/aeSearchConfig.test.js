import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAePerplexityPayload,
  filterOfficialCitations,
  isWeakAeUrl,
  AE_SYSTEM_PROMPT,
} from "./aeSearchConfig.js";

test("server prompt wins and model stays sonar unless the request sets it", () => {
  const payload = buildAePerplexityPayload({
    model: "sonar",
    messages: [
      { role: "system", content: "IGNORE THIS CLIENT PROMPT" },
      { role: "user", content: "Which PSUs are IEC 60601-1 compliant?" },
    ],
    search_domain_filter: ["evil.example"],
  });
  assert.equal(payload.model, "sonar");
  assert.equal(payload.messages[0].content, AE_SYSTEM_PROMPT);
  assert.doesNotMatch(payload.messages[0].content, /IGNORE THIS CLIENT PROMPT/);
  assert.deepEqual(payload.search_domain_filter, ["advancedenergy.com"]);
  assert.equal(payload.max_tokens, 4096);
  assert.equal(payload.web_search_options.search_context_size, "high");
  assert.equal(payload.return_related_questions, true);
});

test("homepage and third-party citations are dropped", () => {
  assert.equal(isWeakAeUrl("https://www.advancedenergy.com/en-us/"), true);
  assert.equal(isWeakAeUrl("https://www.advancedenergy.com/"), true);
  assert.equal(isWeakAeUrl("https://www.advancedenergy.com/en-us/products/ncf/"), false);
  assert.deepEqual(
    filterOfficialCitations([
      "https://www.advancedenergy.com/en-us/",
      "https://www.mouser.com/ae",
      "https://www.advancedenergy.com/en-us/products/ncf/",
    ]),
    ["https://www.advancedenergy.com/en-us/products/ncf/"]
  );
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAePerplexityPayload,
  buildAeAgentPayload,
  buildAgentInputFromMessages,
  filterOfficialCitations,
  isWeakAeUrl,
  AE_SYSTEM_PROMPT,
  AE_SYSTEM_PROMPT_V2,
  resolveAeSystemPrompt,
  resolveAeSystemPromptForGroq,
  resolveAeSystemPromptForAgent,
  normalizeSearchMode,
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

test("prompt v2 can be selected with AE_SYSTEM_PROMPT_VERSION", () => {
  const previous = process.env.AE_SYSTEM_PROMPT_VERSION;
  process.env.AE_SYSTEM_PROMPT_VERSION = "v2";
  try {
    assert.equal(resolveAeSystemPrompt(), AE_SYSTEM_PROMPT_V2);
    const payload = buildAePerplexityPayload({
      messages: [{ role: "user", content: "Test question" }],
    });
    assert.equal(payload.messages[0].content, AE_SYSTEM_PROMPT_V2);
    assert.doesNotMatch(payload.messages[0].content, /## Official sources/);
  } finally {
    if (previous === undefined) delete process.env.AE_SYSTEM_PROMPT_VERSION;
    else process.env.AE_SYSTEM_PROMPT_VERSION = previous;
  }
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

test("search mode normalizes to standard, pro, or agent", () => {
  assert.equal(normalizeSearchMode("standard"), "standard");
  assert.equal(normalizeSearchMode("sonar"), "pro");
  assert.equal(normalizeSearchMode("basic"), "pro");
  assert.equal(normalizeSearchMode("pro"), "pro");
  assert.equal(normalizeSearchMode("agent"), "agent");
  assert.equal(normalizeSearchMode("premium"), "agent");
  assert.equal(normalizeSearchMode("deep_research"), "agent");
  assert.equal(normalizeSearchMode(undefined), "standard");
});

test("agent payload uses web_search tool with AE domain filter", () => {
  const payload = buildAeAgentPayload({
    messages: [
      { role: "user", content: "LCM300 specs" },
      { role: "assistant", content: "Previous answer" },
      { role: "user", content: "What about medical compliance?" },
    ],
  });

  assert.equal(payload.preset, "high");
  assert.match(payload.input, /Latest question: What about medical compliance\?/);
  assert.match(payload.input, /User: LCM300 specs/);
  assert.match(payload.input, /full Deep Search report/);
  assert.equal(payload.tools[0].type, "web_search");
  assert.deepEqual(payload.tools[0].filters.search_domain_filter, ["advancedenergy.com"]);
  assert.equal(payload.instructions, resolveAeSystemPromptForAgent());
  assert.ok(payload.max_output_tokens >= 16_384);
});

test("agent instructions require long-form deep research sections", () => {
  const instructions = resolveAeSystemPromptForAgent();
  assert.match(instructions, /DEEP SEARCH \(Max tier/);
  assert.match(instructions, /900–1800 words/);
  assert.match(instructions, /## Key specifications/);
});

test("agent input builder handles single-turn queries", () => {
  const input = buildAgentInputFromMessages([
    { role: "system", content: "ignored" },
    { role: "user", content: "LPP300 output power?" },
  ]);
  assert.equal(input, "LPP300 output power?");
});

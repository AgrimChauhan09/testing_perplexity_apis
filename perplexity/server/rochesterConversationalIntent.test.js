import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyRochesterUserTurn,
  isExplicitTopicSwitchRequest,
  assistantPromptedForNewTopic,
  ROCHESTER_CONVERSATIONAL_INTENT,
  ROCHESTER_CONVERSATIONAL_REPLIES,
  buildRochesterConversationalReply,
} from "./rochesterConversationalIntent.js";
import { isStandaloneTopicAnchor } from "./conversationContext.js";
import { resolveComparisonPairFromThread } from "./conversationEntities.js";

test("topic switch is conversational and skips retrieval", () => {
  const out = classifyRochesterUserTurn("Let's discuss something different.", []);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.TOPIC_SWITCH);
  assert.equal(out.skipRetrieval, true);
  assert.match(out.reply, /discuss|topic|focus|explore|next/i);
});

test("natural topic-switch wording also clears the prior part", () => {
  for (const q of [
    "lets discuss another topic",
    "i want to discuss different topic",
    "no i want to discuss another",
    "I want to discuss a different topic",
    "okay so i want to discuss next topic",
    "lets discuss next topic",
  ]) {
    const out = classifyRochesterUserTurn(q, []);
    assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.TOPIC_SWITCH, q);
    assert.equal(out.skipRetrieval, true, q);
    assert.equal(out.clearTopicContext, true, q);
  }
});

test("the exact 'lets talk on different topic' wording clears the prior part", () => {
  const out = classifyRochesterUserTurn("lets talk on different topic", []);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.TOPIC_SWITCH);
  assert.equal(out.skipRetrieval, true);
  assert.equal(out.clearTopicContext, true);
});

test("vague affirmative after an assistant question does not re-run the old part search", () => {
  const messages = [
    { role: "user", content: "Tell me about STM32L151VCT6TR." },
    {
      role: "assistant",
      content: "Would you like to narrow this to a specific package, exact flash size, or operating temperature grade?",
    },
    { role: "user", content: "Okay, tell me." },
  ];
  const out = classifyRochesterUserTurn("Okay, tell me.", messages);
  assert.equal(out.skipRetrieval, true);
  assert.match(out.reply, /which option|specific package|constraint/i);
});

test("okay after new-topic prompt skips retrieval with explore reply", () => {
  const messages = [
    { role: "user", content: "Find a 3.3V regulator." },
    { role: "assistant", content: "Here is a recommendation..." },
    { role: "user", content: "Let's discuss something different." },
    {
      role: "assistant",
      content: "Absolutely! What topic would you like to discuss?",
    },
    { role: "user", content: "Okay." },
  ];
  assert.equal(assistantPromptedForNewTopic(messages), true);
  const out = classifyRochesterUserTurn("Okay.", messages);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.ACKNOWLEDGEMENT);
  assert.equal(out.skipRetrieval, true);
  assert.equal(out.clearTopicContext, true);
  assert.match(out.reply, /discuss next|explore|next topic|focus on|talk about next|look at now|what should we/i);
});

test("return policy after topic pivot is a new standalone anchor", () => {
  const messages = [
    { role: "user", content: "Find a 3.3V regulator." },
    { role: "assistant", content: "Recommendation..." },
    { role: "user", content: "Let's discuss something different." },
    { role: "assistant", content: "What would you like to discuss?" },
    { role: "user", content: "Okay." },
    { role: "assistant", content: "Great! What would you like to explore?" },
  ];
  const q = "Tell me about Rochester's return policy.";
  assert.equal(isExplicitTopicSwitchRequest(q), false);
  assert.equal(classifyRochesterUserTurn(q, messages).skipRetrieval, false);
  assert.equal(isStandaloneTopicAnchor(q, [...messages, { role: "user", content: q }]), true);
});

test("yes after closest-match confirm continues on the listed MPN", () => {
  const messages = [
    { role: "user", content: "tell me about PEF24628EV1X" },
    {
      role: "assistant",
      content:
        "There is no exact hit for **PEF24628EV1X** in our catalogue. The best suffix match we list is **PEF24628EV1X-ROC**.\n\nDoes **PEF24628EV1X-ROC** look like the part you meant? If not, share the full manufacturer OPN or a datasheet scan and I can check again.",
    },
    { role: "user", content: "yes" },
  ];
  const out = classifyRochesterUserTurn("yes", messages);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.CONFIRM_PART_MATCH);
  assert.equal(out.skipRetrieval, false);
  assert.equal(out.confirmedMpn, "PEF24628EV1X-ROC");
  assert.equal(out.reply, "");
});

test("yes after a generic next-question stays an acknowledgement", () => {
  const messages = [
    { role: "assistant", content: "Got it! What would you like to know next?" },
    { role: "user", content: "yes" },
  ];
  const out = classifyRochesterUserTurn("yes", messages);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.ACKNOWLEDGEMENT);
  assert.equal(out.skipRetrieval, true);
});

test("thanks is conversational", () => {
  const out = classifyRochesterUserTurn("Thanks!", []);
  assert.equal(out.skipRetrieval, true);
  assert.match(out.reply, /welcome|happy to help|glad|anytime|you're welcome/i);
});

test("hi is conversational", () => {
  const out = classifyRochesterUserTurn("Hi", []);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.GREETING);
  assert.equal(out.skipRetrieval, true);
});

test("topic switch has multiple reply variants", () => {
  assert.ok(ROCHESTER_CONVERSATIONAL_REPLIES.topicSwitch.length >= 5);
});

test("generic comparison after one named MPN asks for the second part", () => {
  const messages = [
    { role: "user", content: "Tell me about TMS320C31PQA40" },
    { role: "assistant", content: "TMS320C31PQA40 is a 32-bit DSP in PQFP132." },
    { role: "user", content: "okay so i want to discuss next topic" },
    { role: "assistant", content: "Sure thing! What would you like to talk about next?" },
    { role: "user", content: "okay" },
    { role: "assistant", content: "Alright. What would you like to focus on?" },
  ];
  const q = "i want to do the comparison";
  const out = classifyRochesterUserTurn(q, [...messages, { role: "user", content: q }]);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.COMPARISON_CLARIFY);
  assert.equal(out.skipRetrieval, true);
  assert.match(out.reply, /two orderable part numbers|second MPN/i);
  assert.doesNotMatch(out.reply, /PQFP132/i);
});

test("lead-free follow-up on a named MPN is a facet, not a new part intro", () => {
  const q = "is TMS320C31PQA40 is lead free?";
  const messages = [
    { role: "user", content: "Tell me about TMS320C31PQA40" },
    { role: "assistant", content: "The TMS320C31PQA40 is a 32-bit DSP..." },
    { role: "user", content: q },
  ];
  assert.equal(isStandaloneTopicAnchor(q, messages), false);
  assert.equal(classifyRochesterUserTurn(q, messages).skipRetrieval, false);
});

test("both of them compares the two user-discussed MPNs", () => {
  const q = "both of them";
  const pair = resolveComparisonPairFromThread(
    [
      { role: "user", content: "Tell me about TMS320C31PQA40" },
      { role: "assistant", content: "Overview of TMS320C31PQA40" },
      { role: "user", content: "is it lead free?" },
      { role: "assistant", content: "Yes, it is listed lead-free." },
      { role: "user", content: "Tell me about STM32L151VCT6TR" },
      { role: "assistant", content: "Overview of STM32L151VCT6TR" },
      { role: "user", content: q },
    ],
    q
  );
  assert.deepEqual(pair.pair, ["TMS320C31PQA40", "STM32L151VCT6TR"]);
  assert.equal(pair.needsClarification, false);
});

test("naming an MPN after the 300-unit clarify is not a new topic intro", () => {
  const q = "TMS320C31PQA40";
  const messages = [
    { role: "user", content: "Tell me about TMS320C31PQA40" },
    { role: "assistant", content: "The TMS320C31PQA40 is a DSP. Stock 947 at $90.91." },
    { role: "user", content: "okay so i want to discuss next topic" },
    { role: "assistant", content: "Absolutely! What topic would you like to discuss?" },
    { role: "user", content: "i want 300 units" },
    {
      role: "assistant",
      content: "I can check stock and pricing for **300 units** — which orderable part number should I use?",
    },
    { role: "user", content: q },
  ];
  assert.equal(isStandaloneTopicAnchor(q, messages), false);
  assert.equal(classifyRochesterUserTurn(q, messages).skipRetrieval, false);
});

test("quantity after topic switch asks which part", () => {
  const messages = [
    { role: "user", content: "Tell me about TMS320C31PQA40" },
    { role: "assistant", content: "The TMS320C31PQA40 is a DSP." },
    { role: "user", content: "okay so i want to discuss next topic" },
    { role: "assistant", content: "What would you like to talk about next?" },
  ];
  const q = "i want 300 units";
  const out = classifyRochesterUserTurn(q, [...messages, { role: "user", content: q }]);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.QUANTITY_CLARIFY);
  assert.equal(out.skipRetrieval, true);
  assert.match(out.reply, /300/i);
  assert.match(out.reply, /part number/i);
  assert.doesNotMatch(out.reply, /TMS320C31PQA40/);
});

test("summarize this comparison reuses the prior table pair", () => {
  const q = "summarise this comparison";
  const pair = resolveComparisonPairFromThread(
    [
      { role: "user", content: "compare NB6L295MMNTXG and STM32L151VCT6TR" },
      {
        role: "assistant",
        content:
          "| Attribute | NB6L295MMNTXG | STM32L151VCT6TR |\n| --- | --- | --- |\n| Category | Clock | MCU |",
      },
      { role: "user", content: q },
    ],
    q
  );
  assert.deepEqual(pair.pair, ["NB6L295MMNTXG", "STM32L151VCT6TR"]);
  assert.equal(pair.summaryOnly, true);
});

test("comparison of two named MPNs still retrieves", () => {
  const q = "compare NB6L295MMNTXG and STM32L151VCT6TR";
  const out = classifyRochesterUserTurn(q, [{ role: "user", content: q }]);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.NONE);
  assert.equal(out.skipRetrieval, false);
});

test("pricing table on this part does not ask which MPN when assistant named the part", () => {
  const messages = [
    {
      role: "assistant",
      content:
        "**PSMN4R3-40MLHX** — N-channel logic-level MOSFET, 24 V, LFPAK33.",
    },
    { role: "user", content: "give me its datasheet" },
    {
      role: "assistant",
      content:
        "## Datasheet\n\n[PSMN4R3-40MLHX datasheet (PDF)](https://example.com/opa.pdf)",
    },
    { role: "user", content: "give me pricing table of this part" },
  ];
  const out = classifyRochesterUserTurn("give me pricing table of this part", messages);
  assert.notEqual(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.QUANTITY_CLARIFY);
  assert.equal(out.skipRetrieval, false);
});

test("stock price table after datasheet thread is not an orphan commerce turn", () => {
  const messages = [
    { role: "user", content: "can you give me datasheet??" },
    {
      role: "assistant",
      content:
        "Nearest match **29F400-WAF/DIE(SPANSION)**. [29F400 datasheet](https://example.com/ds.pdf)",
    },
    { role: "user", content: "give its stock price table" },
  ];
  const out = classifyRochesterUserTurn("give its stock price table", messages);
  assert.notEqual(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.QUANTITY_CLARIFY);
});

test("topic switch avoids repeating the same line as last assistant", () => {
  const last =
    "Sure — happy to switch gears. What would you like to talk about next? For order-specific confirmation, contact Rochester.";
  const reply = buildRochesterConversationalReply(
    ROCHESTER_CONVERSATIONAL_INTENT.TOPIC_SWITCH,
    { messages: [{ role: "assistant", content: last }] }
  );
  assert.notEqual(
    reply.toLowerCase(),
    "sure — happy to switch gears. what would you like to talk about next?"
  );
});

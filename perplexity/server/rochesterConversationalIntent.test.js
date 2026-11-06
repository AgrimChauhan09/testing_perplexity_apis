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

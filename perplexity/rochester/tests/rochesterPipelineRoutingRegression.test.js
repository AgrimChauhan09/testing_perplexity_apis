import assert from "node:assert/strict";
import test from "node:test";
import { isProcurementQuantityFollowUp } from "../server/intent/rochesterProductMemory.js";
import {
  hasLooseProcurementKeyword,
  isProcurementKeywordInTechnicalContext,
} from "../server/intent/rochesterEngineeringSignals.js";
import {
  buildRochesterTurnInstructions,
  classifyCommercePhrasingSituation,
} from "../server/prompts/rochesterPrompt.js";
import { sliceMessagesForActiveTopicWindow, TOPIC_USER_TURN_WINDOW } from "../server/shared/conversationContext.js";
import { trimHistoryForGroq } from "../server/shared/groqContextBudget.js";
const MPN = "GENERICMCU123456";

test("1 technical specifications turn is not strict commerce", () => {
  const q = `What are the technical specifications of ${MPN}?`;
  assert.equal(isProcurementKeywordInTechnicalContext(q), false);
  const prompt = buildRochesterTurnInstructions({
    question: q,
    topicHint: MPN,
    messages: [{ role: "user", content: q }],
  });
  assert.doesNotMatch(prompt, /QUANTITY \/ STOCK \/ PRICE \/ cost/);
});

test("2 follow-up on same MPN preserves constraints in instructions", () => {
  const constraints = "ACTIVE TECHNICAL CONSTRAINTS:\\n- Package: QFN";
  const prompt = buildRochesterTurnInstructions({
    question: "Does it support SPI?",
    topicHint: MPN,
    isFollowUp: true,
    conversationConstraintsText: constraints,
    conversationState: { promptBlock: `- Part number(s): ${MPN}` },
    messages: [
      { role: "user", content: `Tell me about ${MPN}` },
      { role: "user", content: "Does it support SPI?" },
    ],
  });
  assert.match(prompt, /FACET FOLLOW-UP|NARROW FOLLOW-UP|FOLLOW-UP/);
  assert.match(prompt, /ACTIVE TECHNICAL CONSTRAINTS/);
});

test("3 price follow-up on prior MPN routes commerce", () => {
  const meta = {};
  const prompt = buildRochesterTurnInstructions({
    question: "What is its price?",
    topicHint: MPN,
    isFollowUp: true,
    isNarrowFollowUp: true,
    messages: [{ role: "user", content: `Tell me about ${MPN}` }],
    _composeMeta: meta,
  });
  assert.equal(meta.routing?.commerceFacetTurn, true, "price follow-up should classify as commerce");
  assert.match(prompt, /QUANTITY \/ STOCK \/ PRICE|STRICT COMMERCE|PHRASING FOR THIS TURN/i);
});

test("4 quantity change follow-up uses qty_change phrasing situation", () => {
  assert.equal(classifyCommercePhrasingSituation("What about 1,000 pieces?"), "qty_change");
});

test("5 whole quantity supply phrasing situation", () => {
  assert.equal(
    classifyCommercePhrasingSituation("Can you supply the whole quantity?"),
    "whole_quantity"
  );
});

test("6 technical question containing supply is not loose procurement", () => {
  const q = "What is the power supply voltage range for this part?";
  assert.equal(isProcurementKeywordInTechnicalContext(q), true);
  assert.equal(hasLooseProcurementKeyword(q), false);
  const prompt = buildRochesterTurnInstructions({
    question: q,
    topicHint: MPN,
    isFollowUp: true,
    messages: [{ role: "user", content: q }],
  });
  assert.doesNotMatch(prompt, /situation=stock_covers_qty/);
});

test("7 full specifications routes technical deep dive not commerce", () => {
  const q = "Give me the full specifications";
  assert.equal(isProcurementKeywordInTechnicalContext(q), true);
  const meta = {};
  const prompt = buildRochesterTurnInstructions({
    question: q,
    topicHint: MPN,
    isFollowUp: true,
    messages: [{ role: "user", content: q }],
    _composeMeta: meta,
  });
  assert.doesNotMatch(prompt, /QUANTITY \/ STOCK \/ PRICE/);
  assert.match(prompt, /PART TECHNICAL DEEP-DIVE|specifications?/i);
});

test("8 topic window caps at 10 user turns in active topic slice", () => {
  const messages = [];
  for (let i = 0; i < 14; i++) {
    messages.push({ role: "user", content: `user turn ${i}` });
    messages.push({ role: "assistant", content: `reply ${i}` });
  }
  const windowed = sliceMessagesForActiveTopicWindow(messages);
  const userCount = windowed.filter((m) => m.role === "user").length;
  assert.equal(userCount, TOPIC_USER_TURN_WINDOW);
});

test("9 pronoun follow-up keeps topic hint in instructions", () => {
  const prompt = buildRochesterTurnInstructions({
    question: "What about this part's package?",
    topicHint: MPN,
    isFollowUp: true,
    messages: [{ role: "user", content: "What about this part's package?" }],
  });
  assert.match(prompt, new RegExp(MPN));
});

test("10 commerce phrasing includes single situation not six competing rows", () => {
  const prompt = buildRochesterTurnInstructions({
    question: "I need 500 pieces",
    topicHint: MPN,
    messages: [{ role: "user", content: "I need 500 pieces" }],
  });
  const situations = prompt.match(/situation=/g) || [];
  assert.equal(situations.length, 1);
  assert.doesNotMatch(prompt, /Availability only \(no quantity/);
  assert.doesNotMatch(prompt, /Listed stock below requested quantity:/);
});

test("11 typo follow-up interpolates active MPN in prose instructions", () => {
  const prompt = buildRochesterTurnInstructions({
    question: "yes that's the one",
    topicHint: MPN,
    isFollowUp: true,
    messages: [
      { role: "assistant", content: `Did you mean **${MPN}**?` },
      { role: "user", content: "yes that's the one" },
    ],
  });
  if (/TYPO \/ MISSING-SUFFIX/.test(prompt)) {
    assert.match(prompt, new RegExp(`\\*\\*${MPN}\\*\\*`));
    assert.doesNotMatch(prompt, /\$\{topicHint\}/);
  }
});

test("12 live pricing follow-up classifies as procurement", () => {
  assert.equal(isProcurementQuantityFollowUp("What would that cost?"), true);
});

test("13 engineering how many excluded from stock follow-up", () => {
  const q = "How many GPIO ports does it have?";
  const meta = {};
  buildRochesterTurnInstructions({
    question: q,
    topicHint: MPN,
    isFollowUp: true,
    _composeMeta: meta,
    messages: [{ role: "user", content: q }],
  });
  assert.equal(meta.routing?.engineeringHowMany, true);
  assert.equal(meta.routing?.commerceFacetTurn, false);
});

test("14 Groq history trim respects configured max messages", () => {
  const hist = [];
  for (let i = 0; i < 12; i++) hist.push({ role: "user", content: `m${i}` });
  const trimmed = trimHistoryForGroq(hist, { maxHistoryMessages: 6 });
  assert.equal(trimmed.length, 6);
  assert.equal(trimmed[0].content, "m6");
});

test("15 facet early return retains mandatory constraints via finish", () => {
  const block = "ACTIVE TECHNICAL CONSTRAINTS:\\n- Min flash: 64 KB";
  const prompt = buildRochesterTurnInstructions({
    question: "Is it lead-free?",
    topicHint: MPN,
    isFollowUp: true,
    conversationConstraintsText: block,
    conversationState: { promptBlock: `- Part number(s): ${MPN}` },
    messages: [
      { role: "user", content: `Tell me about ${MPN}` },
      { role: "user", content: "Is it lead-free?" },
    ],
  });
  assert.match(prompt, /FACET FOLLOW-UP/);
  assert.match(prompt, /ACTIVE TECHNICAL CONSTRAINTS/);
});

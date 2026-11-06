import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyRochesterUserTurn,
  ROCHESTER_CONVERSATIONAL_INTENT,
} from "./rochesterConversationalIntent.js";
import { isStandaloneTopicAnchor, isAttributeFacetQuestion } from "./conversationContext.js";
import {
  pendingCommerceQuantityAwaitingMpn,
  resolveComparisonPairFromThread,
} from "./conversationEntities.js";
import { buildRochesterTurnInstructions } from "./rochesterPrompt.js";
import { tryBuildComparisonAnswerFromMemory } from "./rochesterProductMemory.js";
import { repairRochesterPartAnswerProse } from "./rochesterPartPresentation.js";

const TMS = "TMS320C31PQA40";
const STM = "STM32L151VCT6TR";
const NB6 = "NB6L295MMNTXG";

test("1 tell me about part is a full research turn, not a facet", () => {
  const q = `Tell me about ${TMS}`;
  assert.equal(isAttributeFacetQuestion(q), false);
  assert.equal(classifyRochesterUserTurn(q, []).skipRetrieval, false);
  const prompt = buildRochesterTurnInstructions({ question: q, topicHint: TMS, messages: [{ role: "user", content: q }] });
  assert.match(prompt, /Technical overview|BARE PART NUMBER|DATASHEET RAG|DEFAULT RESEARCH|researcher/i);
});

test("2 lead-free follow-up is a short facet", () => {
  const q = `is ${TMS} lead free?`;
  const messages = [
    { role: "user", content: `Tell me about ${TMS}` },
    { role: "assistant", content: `${TMS} is a DSP.` },
    { role: "user", content: q },
  ];
  assert.equal(isStandaloneTopicAnchor(q, messages), false);
  const prompt = buildRochesterTurnInstructions({
    question: q,
    topicHint: TMS,
    isFollowUp: true,
    isNarrowFollowUp: true,
    messages,
  });
  assert.match(prompt, /FACET FOLLOW-UP/i);
});

test("3 package follow-up stays a facet", () => {
  assert.equal(isAttributeFacetQuestion("what is the package?"), true);
});

test("4 discuss next topic is a topic switch", () => {
  const q = "okay so i want to discuss next topic";
  const out = classifyRochesterUserTurn(q, []);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.TOPIC_SWITCH);
  assert.equal(out.skipRetrieval, true);
});

test("5 i want 300 units after switch asks which part", () => {
  const q = "i want 300 units";
  const messages = [
    { role: "user", content: `Tell me about ${TMS}` },
    { role: "assistant", content: `${TMS} overview` },
    { role: "user", content: "okay so i want to discuss next topic" },
    { role: "assistant", content: "What would you like to talk about next?" },
    { role: "user", content: q },
  ];
  const out = classifyRochesterUserTurn(q, messages);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.QUANTITY_CLARIFY);
  assert.doesNotMatch(out.reply, new RegExp(TMS));
});

test("6 naming the MPN after 300-unit clarify is commerce", () => {
  const q = TMS;
  const messages = [
    { role: "user", content: `Tell me about ${TMS}` },
    { role: "assistant", content: `${TMS} overview. 947 in stock at $90.91.` },
    { role: "user", content: "okay so i want to discuss next topic" },
    { role: "assistant", content: "Absolutely! What topic would you like to discuss?" },
    { role: "user", content: "i want 300 units" },
    {
      role: "assistant",
      content: "I can check stock and pricing for **300 units** — which orderable part number should I use?",
    },
    { role: "user", content: q },
  ];
  assert.equal(pendingCommerceQuantityAwaitingMpn(messages, q), 300);
  assert.equal(isStandaloneTopicAnchor(q, messages), false);
  const prompt = buildRochesterTurnInstructions({ question: q, topicHint: TMS, isFollowUp: true, messages });
  assert.match(prompt, /STRICT COMMERCE/i);
  assert.doesNotMatch(prompt, /BARE PART NUMBER TURN/i);
});

test("7 tell me about part again is retrieval, not skip", () => {
  const q = `Tell me about ${TMS}`;
  assert.equal(classifyRochesterUserTurn(q, []).skipRetrieval, false);
});

test("8 i want to do the comparison asks for the second MPN", () => {
  const q = "i want to do the comparison";
  const messages = [
    { role: "user", content: `Tell me about ${TMS}` },
    { role: "assistant", content: `${TMS} overview` },
    { role: "user", content: q },
  ];
  const out = classifyRochesterUserTurn(q, messages);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.COMPARISON_CLARIFY);
  assert.match(out.reply, /second MPN|two orderable/i);
  assert.doesNotMatch(out.reply, /PQFP132/i);
});

test("9 compare it with a second MPN resolves both parts", () => {
  const q = `compare it with ${STM}`;
  const pair = resolveComparisonPairFromThread(
    [
      { role: "user", content: `Tell me about ${TMS}` },
      { role: "assistant", content: `${TMS} overview` },
      { role: "user", content: "i want to do the comparison" },
      { role: "assistant", content: "What is the second MPN?" },
      { role: "user", content: q },
    ],
    q
  );
  assert.deepEqual(pair.pair.sort(), [STM, TMS].sort());
  assert.equal(pair.needsClarification, false);
});

test("summarise this comparison does not reuse the memory comparison table", () => {
  const q = "summarise this comparison";
  const memory = {
    byPart: new Map([
      [TMS, { partNumber: TMS, manufacturer: ["TI"], category: ["DSP"], package: ["PQFP132"] }],
      [STM, { partNumber: STM, manufacturer: ["ST"], category: ["MCU"], package: ["LQFP100"] }],
    ]),
    userPartOrder: [TMS, STM],
    assistantProductOrder: [TMS, STM],
    activePart: STM,
  };
  const out = tryBuildComparisonAnswerFromMemory(
    q,
    [
      { role: "user", content: `compare ${TMS} and ${STM}` },
      { role: "assistant", content: `| Attribute | ${TMS} | ${STM} |\n| --- | --- | --- |` },
      { role: "user", content: q },
    ],
    memory
  );
  assert.equal(out, null);
});

test("10 summarise this comparison reuses the table pair", () => {
  const q = "summarise this comparison";
  const pair = resolveComparisonPairFromThread(
    [
      { role: "user", content: `compare ${TMS} and ${STM}` },
      {
        role: "assistant",
        content: `| Attribute | ${TMS} | ${STM} |\n| --- | --- | --- |\n| Category | DSP | MCU |`,
      },
      { role: "user", content: q },
    ],
    q
  );
  assert.deepEqual(pair.pair, [TMS, STM]);
  assert.equal(pair.summaryOnly, true);
});

test("11 first of two products is retrieval", () => {
  assert.equal(classifyRochesterUserTurn(`Tell me about ${NB6}`, []).skipRetrieval, false);
});

test("12 RoHS follow-up on part 1 is a facet", () => {
  assert.equal(isAttributeFacetQuestion("is it RoHS compliant?"), true);
});

test("13 second product intro is retrieval", () => {
  assert.equal(classifyRochesterUserTurn(`Tell me about ${STM}`, []).skipRetrieval, false);
});

test("14 both of them compares the two discussed MPNs", () => {
  const q = "both of them";
  const pair = resolveComparisonPairFromThread(
    [
      { role: "user", content: `Tell me about ${NB6}` },
      { role: "assistant", content: `${NB6} overview` },
      { role: "user", content: "is it RoHS compliant?" },
      { role: "assistant", content: "Yes." },
      { role: "user", content: `Tell me about ${STM}` },
      { role: "assistant", content: `${STM} overview` },
      { role: "user", content: q },
    ],
    q
  );
  assert.deepEqual(pair.pair, [NB6, STM]);
});

test("15 quantity after a later topic switch still asks which part", () => {
  const q = "give me 500 units price";
  const messages = [
    { role: "user", content: `Tell me about ${NB6}` },
    { role: "assistant", content: `${NB6} overview` },
    { role: "user", content: `Tell me about ${STM}` },
    { role: "assistant", content: `${STM} overview` },
    { role: "user", content: "both of them" },
    { role: "assistant", content: `## Comparison\n| Attribute | ${NB6} | ${STM} |` },
    { role: "user", content: "okay so i want to discuss next topic" },
    { role: "assistant", content: "What would you like to talk about next?" },
    { role: "user", content: q },
  ];
  const out = classifyRochesterUserTurn(q, messages);
  assert.equal(out.intent, ROCHESTER_CONVERSATIONAL_INTENT.QUANTITY_CLARIFY);
  assert.match(out.reply, /500/i);
  assert.doesNotMatch(out.reply, new RegExp(NB6));
  assert.doesNotMatch(out.reply, new RegExp(STM));
});

test("incomplete memory comparison is not used", () => {
  const out = tryBuildComparisonAnswerFromMemory(
    `compare it with ${STM}`,
    [
      { role: "user", content: `Tell me about ${TMS}` },
      { role: "assistant", content: `${TMS} overview` },
      { role: "user", content: `compare it with ${STM}` },
    ],
    { byPart: new Map(), userPartOrder: [TMS], assistantProductOrder: [], activePart: TMS }
  );
  assert.equal(out, null);
});

test("answer repair no longer throws mpn is not defined", () => {
  assert.doesNotThrow(() =>
    repairRochesterPartAnswerProse(`The **${TMS}** is a DSP.\n\n- **Package:** PQFP132`, {
      userQuery: TMS,
      topicHint: TMS,
    })
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { classifyRochesterIntent } from "../server/intent/rochesterIntent.js";
import {
  isEngineeringHowManyQuestion,
  isStockOrPriceFollowUp,
  isProcurementQuantityFollowUp,
} from "../server/intent/rochesterProductMemory.js";
import {
  buildRochesterTurnInstructions,
  finalizeRochesterTurnInstructions,
  buildRochesterTurnContext,
  listRochesterInstructionBlocks,
  rochesterQueryRequestsCommerce,
} from "../server/prompts/rochesterPrompt.js";
const CONSTRAINTS =
  "ACTIVE TECHNICAL CONSTRAINTS (from this conversation — treat as hard filters unless evidence proves a row fails):\n" +
  "- Minimum program flash: 64 KB";

const PROMPT_BLOCK =
  "ACTIVE CONVERSATION CONSTRAINTS (mandatory on this turn):\n- Part number(s): STM32L151VCT6TR";

function stateWithPrompt() {
  return {
    partNumbers: ["STM32L151VCT6TR"],
    promptBlock: PROMPT_BLOCK,
    priorRecommendedMpns: [],
  };
}

test("finalize preserves constraints and prompt block on facet early return", () => {
  const ctx = buildRochesterTurnContext({
    question: "Is it RoHS compliant?",
    topicHint: "STM32L151VCT6TR",
    isFollowUp: true,
    isNarrowFollowUp: true,
    conversationConstraintsText: CONSTRAINTS,
    conversationState: { promptBlock: PROMPT_BLOCK },
    messages: [
      { role: "user", content: "Tell me about STM32L151VCT6TR" },
      { role: "user", content: "Is it RoHS compliant?" },
    ],
  });
  const prompt = buildRochesterTurnInstructions({
    question: "Is it RoHS compliant?",
    topicHint: "STM32L151VCT6TR",
    isFollowUp: true,
    isNarrowFollowUp: true,
    conversationConstraintsText: CONSTRAINTS,
    conversationState: { promptBlock: PROMPT_BLOCK },
    messages: ctx.messages,
  });
  assert.match(prompt, /ACTIVE TECHNICAL CONSTRAINTS/);
  assert.match(prompt, /Part number\(s\): STM32L151VCT6TR/);
  assert.match(prompt, /FACET FOLLOW-UP/);
  const blocks = listRochesterInstructionBlocks(ctx, "facet_follow_up");
  assert.ok(blocks.includes("conversationConstraints"));
  assert.ok(blocks.includes("conversationState.promptBlock"));
});

test("facet turn via buildRochesterTurnInstructions includes constraints after fix", () => {
  const meta = {};
  const prompt = buildRochesterTurnInstructions({
    question: "What is its operating voltage?",
    topicHint: "STM32L151VCT6TR",
    isFollowUp: true,
    conversationConstraintsText: CONSTRAINTS,
    conversationState: stateWithPrompt(),
    messages: [
      { role: "user", content: "Tell me about STM32L151VCT6TR" },
      { role: "user", content: "What is its operating voltage?" },
    ],
    _composeMeta: meta,
  });
  assert.match(prompt, /ACTIVE TECHNICAL CONSTRAINTS/);
  assert.match(prompt, /FACET FOLLOW-UP/);
  assert.equal(meta.turnId, "facet_follow_up");
  assert.equal(meta.includesConversationConstraints, true);
});

test("commerce pending MPN preserves conversation constraints", () => {
  const messages = [
    { role: "user", content: "i want 300 units" },
    { role: "assistant", content: "Which MPN?" },
    { role: "user", content: "TMS320C31PQA40" },
  ];
  const prompt = buildRochesterTurnInstructions({
    question: "TMS320C31PQA40",
    topicHint: "TMS320C31PQA40",
    isFollowUp: true,
    messages,
    conversationConstraintsText: CONSTRAINTS,
    conversationState: { promptBlock: PROMPT_BLOCK },
  });
  assert.match(prompt, /STRICT COMMERCE/);
  assert.match(prompt, /ACTIVE TECHNICAL CONSTRAINTS/);
  assert.match(prompt, /Part number\(s\): STM32L151VCT6TR/);
});

test("greeting omits stale prompt block but may keep engineering constraints", () => {
  const prompt = buildRochesterTurnInstructions({
    question: "Hey",
    topicHint: "STM32L151VCT6TR",
    isFollowUp: true,
    conversationConstraintsText: CONSTRAINTS,
    conversationState: { promptBlock: PROMPT_BLOCK },
    messages: [
      { role: "user", content: "Tell me about STM32L151VCT6TR" },
      { role: "user", content: "Hey" },
    ],
  });
  assert.match(prompt, /CONVERSATIONAL GREETING/);
  assert.match(prompt, /ACTIVE TECHNICAL CONSTRAINTS/);
  assert.doesNotMatch(prompt, /ACTIVE CONVERSATION CONSTRAINTS \(mandatory on this turn\):/);
});

test("comparison clarify omits prompt block", () => {
  const prompt = buildRochesterTurnInstructions({
    question: "compare the first two parts",
    conversationState: {
      promptBlock: PROMPT_BLOCK,
      priorRecommendedMpns: ["PARTA", "PARTB"],
    },
    messages: [{ role: "user", content: "compare the first two parts" }],
    conversationConstraintsText: CONSTRAINTS,
  });
  assert.match(prompt, /clarification/i);
  assert.doesNotMatch(prompt, /Part number\(s\): STM32L151VCT6TR/);
});

test("engineering how many timers is not commerce", () => {
  const q = "How many timers does STM32L151VCT6TR have?";
  assert.equal(isEngineeringHowManyQuestion(q), true);
  assert.equal(isStockOrPriceFollowUp(q), false);
  assert.equal(rochesterQueryRequestsCommerce(q), false);
  const { primary, secondary } = classifyRochesterIntent(q);
  assert.ok(!secondary.includes("COMMERCIAL"), `unexpected COMMERCIAL in ${secondary}`);
  assert.notEqual(primary, "COMMERCIAL");
  const prompt = buildRochesterTurnInstructions({
    question: q,
    topicHint: "STM32L151VCT6TR",
    isFollowUp: true,
    datasheetRagMode: true,
    conversationConstraintsText: CONSTRAINTS,
    conversationState: stateWithPrompt(),
    messages: [{ role: "user", content: q }],
  });
  assert.doesNotMatch(prompt, /STRICT COMMERCE MODE/);
});

test("how many units available is commerce", () => {
  const q = "How many units are available?";
  assert.equal(isEngineeringHowManyQuestion(q), false);
  assert.equal(isStockOrPriceFollowUp(q), true);
});

test("procurement quantity follow-up preserved", () => {
  assert.equal(isProcurementQuantityFollowUp("What would that cost?"), true);
  const prompt = buildRochesterTurnInstructions({
    question: "What would that cost?",
    topicHint: "STM32L151VCT6TR",
    isFollowUp: true,
    isNarrowFollowUp: true,
    conversationState: stateWithPrompt(),
    conversationConstraintsText: CONSTRAINTS,
    messages: [
      { role: "user", content: "I need 500 pieces" },
      { role: "user", content: "What would that cost?" },
    ],
  });
  assert.match(prompt, /QUANTITY \/ STOCK \/ PRICE|STRICT COMMERCE|ACTIVE MPN/i);
  assert.match(prompt, /ACTIVE TECHNICAL CONSTRAINTS/);
});

test("finalizeRochesterTurnInstructions unit contract", () => {
  const ctx = buildRochesterTurnContext({
    conversationConstraintsText: CONSTRAINTS,
    conversationState: { promptBlock: PROMPT_BLOCK },
    isFollowUp: true,
    messages: [{ role: "user", content: "x" }, { role: "user", content: "y" }],
  });
  const out = finalizeRochesterTurnInstructions(ctx, "TURN-DIRECTIVE", "default");
  assert.match(out, /ACTIVE TECHNICAL CONSTRAINTS/);
  assert.match(out, /TURN-DIRECTIVE/);
  assert.match(out, /Part number\(s\): STM32L151VCT6TR/);
});

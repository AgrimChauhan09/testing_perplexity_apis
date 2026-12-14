import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPartScopedRagQuery,
  extractInformationNeed,
  isDocumentCitedAsEvidence,
  PART_PROFILE_RAG_TERMS,
} from "../server/intent/rochesterInformationNeed.js";
import { isRochesterDatasheetTurn } from "../server/answer/rochesterDeterministicAnswers.js";
import { buildRochesterTurnInstructions } from "../server/prompts/rochesterPrompt.js";
import { classifyRochesterIntent } from "../server/intent/rochesterIntent.js";

// Questions across device classes that name the datasheet only as the evidence source.
const CITED_QUESTIONS = [
  ["STM32L151VCT6TR", "For the STM32L151VCT6TR, how many timer peripherals does it have in total, including general-purpose, basic and watchdog timers? Give the exact names and cite the official ST datasheet", /timer/],
  ["IRF540NPBF", "What is the gate charge at 10V according to the datasheet?", /gate charge/],
  ["SN74LVC1G08DBVR", "What's the propagation delay? Use the PDF as the source.", /propagation delay/],
  ["LM358DR", "Datasheet and pinout for LM358DR", /pinout/],
  ["LP2985-33DBVR", "Is it RoHS compliant per the datasheet?", /rohs/],
  ["ATMEGA328P-AU", "Which UART peripherals are available, based on the Microchip datasheet?", /uart/],
];

// Pure document / link requests — no information need beyond the document.
const DOCUMENT_ONLY = [
  "Send me the datasheet for STM32L151VCT6TR",
  "datasheet?",
  "Show me its datasheet",
  "I need the datasheet for this part",
  "Can you share the Texas Instruments datasheet for LM317T?",
];

test("information need keeps the question and drops source/request wording", () => {
  for (const [part, q, re] of CITED_QUESTIONS) {
    const need = extractInformationNeed(q, { partHints: [part] });
    assert.match(need.text, re, q);
    assert.doesNotMatch(need.text, /datasheet|pdf|cite|official/i, q);
    assert.equal(isDocumentCitedAsEvidence(q, { partHints: [part] }), true, q);
  }
});

test("document-only requests have no information need", () => {
  for (const q of DOCUMENT_ONLY) {
    assert.deepEqual(extractInformationNeed(q).terms, [], q);
    assert.equal(isDocumentCitedAsEvidence(q), false, q);
  }
});

test("deterministic PDF-link answer only fires for document-only requests", () => {
  for (const [part, q] of CITED_QUESTIONS) {
    assert.equal(isRochesterDatasheetTurn(q, part), false, q);
  }
  for (const q of DOCUMENT_ONLY) {
    assert.equal(isRochesterDatasheetTurn(q, "STM32L151VCT6TR"), true, q);
  }
});

test("part-scoped RAG query is built from the user's question, not a fixed profile", () => {
  for (const [part, q, re] of CITED_QUESTIONS) {
    const rag = buildPartScopedRagQuery(part, q);
    assert.ok(rag.startsWith(part), rag);
    assert.match(rag, re, rag);
    assert.ok(!rag.includes(PART_PROFILE_RAG_TERMS), rag);
  }
  // Follow-up without the MPN in the message still targets the asked section.
  assert.match(buildPartScopedRagQuery("STM32L151VCT6TR", "what about its ADC?"), /^STM32L151VCT6TR adc/);
});

test("profile-style turns keep the general part-profile query", () => {
  for (const q of ["STM32L151VCT6TR", "Tell me more about this part", "Give me the specs", "Show me its datasheet"]) {
    assert.equal(
      buildPartScopedRagQuery("STM32L151VCT6TR", q),
      `STM32L151VCT6TR ${PART_PROFILE_RAG_TERMS}`,
      q
    );
  }
});

test("turn instructions answer the cited question and keep conversation constraints", () => {
  for (const [part, q] of CITED_QUESTIONS) {
    for (const narrow of [false, true]) {
      const meta = {};
      const prompt = buildRochesterTurnInstructions({
        question: q,
        topicHint: part,
        isFollowUp: narrow,
        isNarrowFollowUp: narrow,
        conversationConstraintsText: "ACTIVE TECHNICAL CONSTRAINTS:\n- Package: SOIC-8",
        _composeMeta: meta,
      });
      assert.equal(meta.turnId, "datasheet_grounded_technical", q);
      assert.doesNotMatch(prompt, /DATASHEET_REQUEST/, q);
      assert.match(prompt, /ACTIVE TECHNICAL CONSTRAINTS/, q);
    }
  }
});

test("datasheet-only narrow follow-up still gets the link-only directive", () => {
  const meta = {};
  buildRochesterTurnInstructions({
    question: "Show me its datasheet",
    topicHint: "STM32L151VCT6TR",
    isFollowUp: true,
    isNarrowFollowUp: true,
    _composeMeta: meta,
  });
  assert.equal(meta.turnId, "datasheet_request");
});

test("commerce question mentioning the datasheet is not forced into link-only or technical mode", () => {
  const meta = {};
  buildRochesterTurnInstructions({
    question: "What is its price for 500 pieces? Also cite the datasheet",
    topicHint: "STM32L151VCT6TR",
    isFollowUp: true,
    isNarrowFollowUp: true,
    _composeMeta: meta,
  });
  assert.notEqual(meta.turnId, "datasheet_grounded_technical");
  assert.notEqual(meta.turnId, "datasheet_request");
});

test("intent classifier does not treat cited questions as document requests", () => {
  for (const [, q] of CITED_QUESTIONS) {
    assert.notEqual(classifyRochesterIntent(q).primary, "DATASHEET_DOCS", q);
  }
});

test("part-profile and bare-MPN routes only fire when no specific question was asked", () => {
  const route = (q) => {
    const meta = {};
    buildRochesterTurnInstructions({ question: q, _composeMeta: meta });
    return meta.turnId;
  };
  assert.equal(route("What is LM317T?"), "part_profile");
  assert.equal(route("Tell me about LP2985-33DBVR"), "part_profile");
  assert.equal(route("LM358DR"), "bare_part_number");
  for (const q of [
    "What is the dropout voltage of LP2985-33DBVR?",
    "What is the RDS(on) of IRF540NPBF at 10V?",
    "Pinout for LM358DR",
  ]) {
    assert.notEqual(route(q), "part_profile", q);
    assert.notEqual(route(q), "bare_part_number", q);
  }
});

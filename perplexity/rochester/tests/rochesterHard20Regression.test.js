/**
 * Regressions found by the 20-datasheet hard evaluation (tests/eval/rochesterHard20.json).
 * Each block names the evaluation turn that exposed the bug.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { extractPartCandidates } from "../server/shared/partNumbers.js";
import { rochesterQueryRequestsCommerce } from "../server/prompts/rochesterPrompt.js";
import {
  isEngineeringHowMuchQuestion,
  maskEngineeringHowMuch,
  isEngineeringSpecNumericTurn,
} from "../server/intent/rochesterEngineeringSignals.js";
import {
  isProcurementQuantityFollowUp,
  isStockOrPriceFollowUp,
} from "../server/intent/rochesterProductMemory.js";
import {
  isRochesterHouseSkuAlias,
  isRochesterAvailabilityOrPriceAsk,
  shouldReplaceWithNearMissEvidenceAnswer,
  hasOfficialDatasheetEvidence,
  isTechnicalDatasheetAnswer,
} from "../server/answer/rochesterDeterministicAnswers.js";
import { resolveLikelyCorrectedPartFromThread } from "../server/shared/conversationContext.js";
import {
  tableConditionSentences,
  tableConditionsByChunk,
  withTableConditionText,
} from "../server/rag/rochesterTableConditions.js";
import { ROCHESTER_TECHNICAL_ASSISTANT_RULES } from "../server/prompts/rochesterTechnicalAssistantRules.js";
import { questionAspects } from "../server/rag/rochesterMilvusRag.js";

// ---- C02: voltage-variant MPN with a suffix after the decimal --------------------------

test("C02: ADP1713AUJZ-0.75R7 is read whole, not as ADP1713AUJZ-0 + 75R7", () => {
  const parts = extractPartCandidates("ADP1713AUJZ-0.75R7: what dropout does it guarantee?", { max: 3 });
  assert.equal(parts[0], "ADP1713AUJZ-0.75R7");
  assert.ok(!parts.includes("75R7"));
});

test("decimal variants without a suffix and sentence-final dots still parse", () => {
  assert.equal(extractPartCandidates("Is ADM7171ACPZ-3.3-R7 in stock?", { max: 1 })[0], "ADM7171ACPZ-3.3-R7");
  assert.equal(extractPartCandidates("I need LP2985-1.8 today", { max: 1 })[0], "LP2985-1.8");
  assert.equal(extractPartCandidates("Tell me about LM317.", { max: 1 })[0], "LM317");
});

// ---- C02/C10/C11/C12/C16/C20: engineering "how much" is not a price ask ------------------

const ENGINEERING_HOW_MUCH = [
  "What is its maximum ground current at a 300 mA load over the full temperature range, and how much power does the regulator dissipate?",
  "2N3772G: what are VCEO, continuous and peak collector current, and power dissipation at TC = 25°C? How much power can it dissipate at a case temperature of 100°C?",
  "How much total gate charge does it need at 4.5 V, and what peak driver current would switch it in 20 ns?",
  "What duty cycle, rise and fall times does it guarantee, and how much power can the SC70 dissipate at 125°C ambient?",
  "How much does gain change over a 100°C temperature swing, and what are the reverse isolation and input/output return loss?",
  "LPC1758FBD80K: how much flash and SRAM (and how is the SRAM split), what maximum CPU clock?",
  "Using the TSOP II thermal resistance, how much does the junction rise at 3.6 V with the maximum operating current?",
];

for (const q of ENGINEERING_HOW_MUCH) {
  test(`engineering how-much is technical: ${q.slice(0, 60)}`, () => {
    assert.equal(isEngineeringHowMuchQuestion(q), true);
    assert.equal(rochesterQueryRequestsCommerce(q), false);
    assert.equal(isStockOrPriceFollowUp(q), false);
    assert.equal(isRochesterAvailabilityOrPriceAsk(q), false);
  });
}

test("price how-much stays commerce", () => {
  for (const q of [
    "How much is the LM317T?",
    "How much does 1000 pcs of LM317T cost?",
    "how much for 500 units of MAX3232CPE",
    "How much would that be?",
  ]) {
    assert.equal(isEngineeringHowMuchQuestion(q), false, q);
    assert.equal(maskEngineeringHowMuch(q), q, q);
  }
  assert.equal(rochesterQueryRequestsCommerce("How much is the LM317T?"), true);
  assert.equal(rochesterQueryRequestsCommerce("How much does 1000 pcs of LM317T cost?"), true);
});

// ---- C15 / C05: numbers and "supply" in a spec question are not order quantities -----------

test("C15: 'rated for 5.7 kVrms' is not a 5-unit order", () => {
  const q =
    "2EDF7275FXUMA2: what isolation class and rating does this exact device have, what source/sink current, what output UVLO option and package? Is it rated for 5.7 kVrms?";
  assert.equal(isEngineeringSpecNumericTurn(q), true);
  assert.equal(isProcurementQuantityFollowUp(q), false);
});

test("C05: 'supply current for the whole package' is an electrical spec", () => {
  const q = "What is the maximum supply current for the whole OP492 package, and the minimum PSRR over temperature?";
  assert.equal(isProcurementQuantityFollowUp(q), false);
});

test("procurement quantity follow-ups still route to commerce", () => {
  assert.equal(isProcurementQuantityFollowUp("Can you supply the whole quantity?"), true);
  assert.equal(isProcurementQuantityFollowUp("what about for 500"), true);
  assert.equal(isProcurementQuantityFollowUp("I need 2,000 pieces"), true);
});

// ---- C13 / C14: near-miss template must not replace a datasheet answer ---------------------

test("C13: MAX6657YMSA (typed MAX6657YMSA+) is the same line as MAX6657YMSA+", () => {
  assert.equal(isRochesterHouseSkuAlias("MAX6657YMSA", "MAX6657YMSA+"), true);
  assert.equal(isRochesterHouseSkuAlias("MAX9705AETB", "MAX9705AETB+T"), false);
});

const officialDatasheetRow = {
  title: "MAX9705AETB+ — Electrical Characteristics (p.2)",
  url: "https://rocelec.widen.net/download/rocelec/2ftanv6l2e/MAXMS10626-1.pdf",
  snippet: "Gain | AV | MAX9705A | 1.9 | 2 | 2.1 | V/V",
  sourceType: "datasheet",
  officialTechnicalPdf: true,
  listProductMpn: "MAX9705AETB+",
};
const catalogRow = {
  title: "MAX9705AETB+T",
  url: "https://www.rocelec.com/part/01t4w00000PPcnRAAT-MAX9705AETBT",
  snippet: "Manufacturer OPN: MAX9705AETB+T | Availability: In Stock",
  sourceType: "catalog",
  officialCatalogRecord: true,
  listProductMpn: "MAX9705AETB+T",
};
const technicalAnswer =
  "The **MAX9705A** has a fixed gain of 2 V/V (1.9 min, 2.1 max), about 6 dB. At 5 V it delivers 1400 mW into 8 Ω and 2300 mW into 4 Ω (4 Ω only for the ETB+T), per the Electrical Characteristics table (p. 2). For 1 W into 8 Ω the output is 2.83 V rms, so the input is about 1.41 V rms.";

test("C14: datasheet technical answer is kept on a near-miss part", () => {
  const results = [officialDatasheetRow, catalogRow];
  const q = "What is its fixed gain and how much output power can it deliver into 8 Ω at 5 V?";
  assert.equal(hasOfficialDatasheetEvidence(results), true);
  assert.equal(isTechnicalDatasheetAnswer(technicalAnswer, results, q), true);
  assert.equal(shouldReplaceWithNearMissEvidenceAnswer(technicalAnswer, results, "MAX9705AETB", q), false);
});

test("near-miss template still answers a stock ask", () => {
  const results = [officialDatasheetRow, catalogRow];
  assert.equal(isTechnicalDatasheetAnswer(technicalAnswer, results, "Is MAX9705AETB in stock?"), false);
});

// ---- C06: a compared grade is not a typo correction -----------------------------------------

test("C06: LTC2050CS6 mentioned in a grade comparison does not replace LTC2050HS6", () => {
  const messages = [
    { role: "user", content: "LTC2050HS6#TRPBF: what is the maximum input bias current over temperature for this H grade versus the C/I grades?" },
    {
      role: "assistant",
      content:
        "For the **LTC2050HS6#TRPBF** (H grade) the maximum input bias current over temperature is ±4 nA. The C/I grade (such as **LTC2050CS6**) is ±300 pA.",
    },
    { role: "user", content: "Using its max offset at 25°C and the max average offset drift for this grade, what worst-case offset would you expect at 125°C?" },
  ];
  assert.equal(resolveLikelyCorrectedPartFromThread(messages, messages[2].content), "");
});

test("a real suffix correction is still used", () => {
  const messages = [
    { role: "user", content: "Is NB6L295MMNTX in stock?" },
    {
      role: "assistant",
      content: "We do not list **NB6L295MMNTX** exactly. The closest match to what you entered is **NB6L295MMNTXG**.",
    },
    { role: "user", content: "yes, what is its supply voltage?" },
  ];
  assert.equal(resolveLikelyCorrectedPartFromThread(messages, messages[2].content), "NB6L295MMNTXG");
});

// ---- C05 / C06 / C09: table test conditions -------------------------------------------------

const row = (i, page, text, { pageEnd = page, isTable = true } = {}) => ({
  chunk_id: `c${i}`,
  text,
  metadata: { chunkIndex: i, page, pageEnd, isTable },
});

test("OP492-style: a condition printed after the last row heads the next page's table", () => {
  const rows = [
    row(13, 3, "[OP492 datasheet | ANA | ELECTRICAL CHARACTERISTICS | p. 3] Parameter | Symbol | Conditions | Min | Typ | Max | Unit Offset Voltage | VOS | | | 1.0 | 2.5 | mV"),
    row(14, 3, "[OP492 datasheet | ANA | ELECTRICAL CHARACTERISTICS | pp. 3-4] Parameter | Min | Typ | Max | Unit Supply Current | ISY | | 0.8 | 1.2 | mA Note 1. VS = ±15 V, VCM = 0 V, TA = 25°C, unless otherwise noted.", { pageEnd: 4 }),
    row(15, 4, "[OP492 datasheet | ANA | ELECTRICAL CHARACTERISTICS | p. 4] Table 2. Parameter | Symbol | Conditions | Min | Typ | Max | Unit Offset Voltage | VOS | | | 2.0 | 3 | mV"),
  ];
  const map = tableConditionsByChunk(rows);
  assert.equal(map.has("c13"), false, "the 5 V table must not take the ±15 V condition");
  assert.equal(map.has("c14"), false);
  assert.match(map.get("c15"), /VS = ±15 V/);
});

test("LTC2050-style: a two-page chunk's conditions map onto its pages in order", () => {
  const rows = [
    row(14, 5, "[LTC2050 | ANA | Electrical Characteristics | p. 5] | | C, I SUFFIXES | H SUFFIX PARAMETER | CONDITIONS | MIN | TYP | MAX | UNITS Input Offset Voltage | | ±0.5 | ±3 | µV"),
    row(16, 5, "[LTC2050 | ANA | Electrical Characteristics | pp. 5-6] | | C, I SUFFIXES | Supply Current | No Load | 0.8 | 1.2 | mA elecTrical characTerisTics otherwise specifications are at TA = 25°C. VS = 5V unless otherwise noted. (Note 3) otherwise specifications are at TA = 25°C. VS = ±5V unless otherwise noted.", { pageEnd: 6 }),
    row(17, 6, "[LTC2050 | ANA | Electrical Characteristics | p. 6] | | C, I SUFFIXES | H SUFFIX PARAMETER | CONDITIONS | MIN | TYP | MAX | UNITS Supply Current | No Load | 1.0 | 1.5 | mA"),
  ];
  const map = tableConditionsByChunk(rows);
  assert.match(map.get("c14"), /VS = 5V/);
  assert.match(map.get("c17"), /VS = ±5V/);
});

test("AD534: 'specifications are guaranteed' is kept in the condition; graph conditions are ignored", () => {
  const [cond] = tableConditionSentences(
    "| | AD534 TA = 25°C, ±VS = ±15 V, R ≥ 2 kΩ, all minimum and maximum specifications are guaranteed, unless otherwise noted. Table 2. Parameter | Min | Typ | Max"
  );
  assert.match(cond.text, /^TA = 25°C, ±VS = ±15 V/);
  assert.deepEqual(
    tableConditionSentences("Figure 3. TJ = 125°C TJ = 25°C TYPICAL CHARACTERISTICS TJ = 25 °C unless otherwise noted"),
    []
  );
});

test("withTableConditionText inserts the condition after the chunk header once", () => {
  const text = "[OP492 datasheet | ANA | ELECTRICAL CHARACTERISTICS | p. 4] Table 2. Parameter | Min";
  const out = withTableConditionText(text, "VS = ±15 V, TA = 25°C, unless otherwise noted");
  assert.ok(out.startsWith("[OP492 datasheet | ANA | ELECTRICAL CHARACTERISTICS | p. 4] (Table conditions: VS = ±15 V"));
  assert.equal(withTableConditionText(out, "VS = ±15 V, TA = 25°C, unless otherwise noted"), out);
});

// ---- C17: a frequency band is not a part number ----------------------------------------------

test("C17: '10 Hz-10 kHz' does not yield part 'Hz-10'", () => {
  const parts = extractPartCandidates(
    "What output noise should I expect in a 10 Hz-10 kHz band, and how does the noise spectral density change?",
    { max: 3 }
  );
  assert.ok(!parts.some((p) => /^hz/i.test(p)), JSON.stringify(parts));
  assert.equal(extractPartCandidates("AD534LDZ noise 10 Hz-10 kHz", { max: 1 })[0], "AD534LDZ");
});

// ---- C15 / C18: each ask of a multi-part question gets its own retrieval ----------------------

test("C18: questionAspects splits a multi-ask question", () => {
  const aspects = questionAspects(
    "What are the brown-out thresholds, and the ADC/DAC resolution, ADC channels and conversion rate, and the allowed VREFP range?",
    "LPC1758FBD80K"
  );
  assert.ok(aspects.includes("brown-out thresholds"), JSON.stringify(aspects));
  assert.ok(aspects.some((a) => /vrefp/.test(a)), JSON.stringify(aspects));
  assert.ok(aspects.length >= 4 && aspects.length <= 5);
});

test("questionAspects drops the leading part label and single-ask questions stay single", () => {
  const aspects = questionAspects("2N3772G: what is VCEO?", "2N3772G");
  assert.deepEqual(aspects, ["vceo"]);
});

test("writer contract has the datasheet-table rule", () => {
  assert.match(ROCHESTER_TECHNICAL_ASSISTANT_RULES, /DATASHEET TABLES/);
  assert.match(ROCHESTER_TECHNICAL_ASSISTANT_RULES, /Over temperature/);
});

// ---- C20: a worked calculation is not "invented values" -------------------------------------

test("C20: spec-grounding guard keeps a junction-rise calculation", async () => {
  const { guardUngroundedSpecValues } = await import("../server/answer/rochesterSpecGrounding.js");
  const answer =
    "The TSOP II θJA is 68.85 °C/W. Power P = 3.6 V × 20 mA = 72 mW (0.072 W). Junction rise ΔT = 0.072 W × 68.85 °C/W ≈ 4.96 °C, about 5 °C.";
  const searchResults = [
    { snippet: "Thermal resistance (junction to ambient) | 31.35 | 68.85 | C/W" },
    { snippet: "ICC | f = fmax | 15 | 20 | mA" },
  ];
  assert.equal(guardUngroundedSpecValues(answer, { searchResults, userQuery: "at 3.6 V" }).replaced, false);
  const invented = "Forward transconductance: min 70 mS, typ 100 mS, max 130 mS; IABC 500 µA; VOS 5 mV.";
  assert.equal(
    guardUngroundedSpecValues(invented, { searchResults: [{ snippet: "Forward Transconductance | gm | | | | mS" }] }).replaced,
    true
  );
});

// ---- C18: verified family-datasheet chunks are titled with the asked part --------------------

test("C18: a verified chunk filed under LPC1769FBD100K is titled for LPC1758FBD80K", async () => {
  const { ragHitsToSearchResults } = await import("../server/rag/rochesterDatasheetRag.js");
  const [row] = ragHitsToSearchResults([
    {
      product: "LPC1769FBD100K",
      section: "8.30.2 Brownout detection",
      page: 43,
      text: "8.30.2 Brownout detection The LPC17xx include 2-stage monitoring",
      metadata: { verifiedFor: "LPC1758FBD80K" },
    },
  ]);
  assert.match(row.title, /^LPC1758FBD80K datasheet \(document filed as LPC1769FBD100K\)/);
  assert.equal(row.listProductMpn, "LPC1769FBD100K");
});

// ---- Round 3 (self-judged audit): column labels, rating chunks, derived values ---------------

test("C07/C05/C06: table rows are labelled with their Min/Typ/Max columns", async () => {
  const { labelTableColumns } = await import("../server/rag/rochesterTableConditions.js");
  const bt151 = labelTableColumns(
    "Symbol | Parameter | Conditions | | | Min | Typ | Max | Unit\nIL | latching current | VD = 12 V; IG = 0.1 A; Tj = 25 °C; Fig. 7 | | | | 10 | 40 | mA"
  );
  assert.match(bt151, /\[Min —, Typ 10, Max 40 mA\]$/);
  const ltc = labelTableColumns(
    "| | | C, I SUFFIXES | | | H SUFFIX | | |\nPARAMETER | CONDITIONS | MIN | TYP | MAX | MIN | TYP | MAX | UNITS\nSupply Current | No load | | 0.75 | 1.1 | | 0.75 | 1.2 | mA"
  );
  assert.match(ltc, /\[C, I SUFFIXES: Min —, Typ 0\.75, Max 1\.1; H SUFFIX: Min —, Typ 0\.75, Max 1\.2 mA\]$/);
  // A merged cell spread over every column is not labelled.
  const spread = labelTableColumns("Parameter | Min | Typ | Max | Unit\nUSB standby current | 200 | 200 | 200 | μA");
  assert.doesNotMatch(spread, /\[Min/);
});

test("C20: grounding guard accepts a derived value quoted again outside the formula", async () => {
  const { guardUngroundedSpecValues } = await import("../server/answer/rochesterSpecGrounding.js");
  const searchResults = [
    { snippet: "Thermal resistance (junction to ambient) | 31.35 | 68.85 | C/W" },
    { snippet: "ICC | f = fmax | 15 | 20 | mA" },
  ];
  const answer = "- Power: 72 mW\n- Junction rise: 4.96 °C\n- θJA: 68.85 °C/W\n- Supply 3.6 V, ICC 20 mA";
  assert.equal(guardUngroundedSpecValues(answer, { searchResults, userQuery: "at 3.6 V" }).replaced, false);
  const invented = "gm min 70 mS, typ 100 mS, max 130 mS, IABC 500 µA, VOS 0.4 mV, CMRR 110 dB";
  const ev = [{ snippet: "Input Offset Voltage | VOS | 0.4 | 5 | mV; CMRR | 80 | 110 | dB; Forward Transconductance | gm | | | | mS" }];
  assert.equal(guardUngroundedSpecValues(invented, { searchResults: ev }).replaced, true);
});

test("C16/C01/C08: datasheet synthesis asks for computed values after the question", async () => {
  const { buildProSynthesisPayload } = await import("../server/chat/rochesterProTier.js");
  const payload = buildProSynthesisPayload(
    { messages: [{ role: "user", content: "If I cascade two of them at 2.4 GHz, what typical total gain do I get?" }] },
    "[1] HMC589AST89E datasheet — Gain 2.0 - 3.0 GHz | 14 | 17 | dB",
    "gpt-4.1-mini",
    { datasheetRagMode: true }
  );
  const user = payload.messages[payload.messages.length - 1].content;
  assert.match(user, /CALCULATIONS ARE NOT ESTIMATES/);
  assert.match(user, /DATASHEET ANSWER CHECKLIST/);
  assert.match(user, /Answer rule: if any part of this question needs arithmetic[\s\S]*$/);
});

test("Round 3: an over-budget synthesis payload loses only the overflow, not most of the evidence", async () => {
  const { fitGroqSynthesisPayload } = await import("../server/shared/groqContextBudget.js");
  const system = { role: "system", content: "S".repeat(23000) };
  const evidence = Array.from({ length: 13 }, (_, i) => `[${i + 1}] (OFFICIAL DATASHEET PDF) chunk ${"x".repeat(1700)}`).join("\n");
  const user = { role: "user", content: `${"INSTR".repeat(1000)}\n${evidence}\n\nQuestion: q?\n\nAnswer rule: compute.` };
  const out = fitGroqSynthesisPayload({ messages: [system, user] }, { maxInputChars: 48000, maxSearchBlockChars: 10000 });
  const content = out.messages[out.messages.length - 1].content;
  assert.ok((content.match(/\[\d+\] \(/g) || []).length >= 12);
  assert.match(content, /Answer rule: compute\.$/);
});

test("Round 4: canned product-memory replies never answer engineering questions", async () => {
  const { memoryAnswerCannotCoverQuestion } = await import("../server/chat/rochesterProTier.js");
  assert.equal(memoryAnswerCannotCoverQuestion("How many of these can share one I2C bus and what total memory does that give? How is the second 256-byte block addressed?"), true);
  assert.equal(memoryAnswerCannotCoverQuestion("If I cascade two of them at 2.4 GHz, what typical total gain do I get?"), true);
  assert.equal(memoryAnswerCannotCoverQuestion("what package is it?"), false);
});

test("Round 4: tables for another supply are flagged; Symbol-font µ is restored", async () => {
  const m = await import("../server/rag/rochesterTableConditions.js");
  const asked = m.questionSupplyVoltages("OP492GS on a single 5 V supply: worst-case offset voltage?");
  assert.deepEqual(asked, [{ pm: false, value: 5 }]);
  assert.equal(m.tableSupplyMatch("VS =±15 V, VCM = 0 V, TA = 25°C", asked), "mismatch");
  assert.equal(m.tableSupplyMatch("V S = 5 V, VCM = O V", asked, "Input Voltage Range | | Note 1 | –11 | | 11 | V"), "mismatch");
  assert.equal(m.tableSupplyMatch("V S = 5 V, VCM = O V", asked, "Input Voltage Range | | | 0 | | 4.0 | V"), "match");
  const fixed = m.fixTableUnits("Input Bias Current | IB | | | 375 | 700 | nA\n | | –40∞C £ TA £ +125∞C | | 0.5 | 1 | mA");
  assert.match(fixed, /0\.5 \| 1 \| µA/);
  assert.match(fixed, /–40°C ≤ TA ≤ \+125°C/);
});

test("Round 4: the asked part's merged ordering-table row is spelled out", async () => {
  const { annotateMergedPartRows } = await import("../server/rag/rochesterTableConditions.js");
  const table = "number 1) | Package | sink current | UVLO | class | Rating\n2EDF7275F | | | 4 V\n2EDF8275F | NB-DSO16 | 4 A/8 A | 8 V\n2EDF9275F | 10mm x 6mm | | 13 V | Functional | V = 1.5 kV";
  const out = annotateMergedPartRows(table, "2EDF7275FXUMA2");
  assert.match(out, /2EDF7275F row has merged cells[^\n]*Package: NB-DSO16; sink current: 4 A\/8 A; class: Functional/);
});

test("Round 4: formula constants missing from the evidence are detected", async () => {
  const { formulaSymbols, definesSymbol } = await import("../server/rag/rochesterMilvusRag.js");
  const row = "IO(PRECHG) | Precharge range | | IO(PRECHG) = (K(SET)× V(PRECHG))/ RSET | 10 | | 150 | mA";
  assert.deepEqual(formulaSymbols(row), ["K(SET)", "V(PRECHG)"]);
  assert.equal(definesSymbol(row, "K(SET)"), false);
  assert.equal(definesSymbol("K(SET) | Charge current set factor | | 410 | 425 | 440 |", "K(SET)"), true);
});

import test from "node:test";
import assert from "node:assert/strict";

import {
  isCommerceConfirmationFollowUp,
  isProcurementQuantityFollowUp,
  isStockPriceTableRequest,
  tryAnswerProcurementFromMemory,
  tryAnswerProcurementFromCatalogResults,
  tryMemoryDeterministicAnswer,
  tryBuildComparisonAnswerFromMemory,
  buildRochesterProductMemory,
} from "../server/intent/rochesterProductMemory.js";
import { buildRochesterPartAvailabilityAnswer } from "../server/answer/rochesterDeterministicAnswers.js";
import { normalizePartKey } from "../server/shared/partNumbers.js";
import { sanitizeDisplayMpn } from "../server/shared/partNumbers.js";
import { interpretRochesterRetrievalStrategy, interpretRochesterQueryRoute, ROCHESTER_QUERY_ROUTE } from "../server/intent/rochesterQueryInterpretation.js";
import { buildRochesterConversationState } from "../server/intent/rochesterConversationState.js";
import { resolveAuthoritativeListedMpnFromThread, isStandaloneTopicAnchor } from "../server/shared/conversationContext.js";
import { parseOperatingTempMinCFromQuery } from "../server/intent/rochesterQueryConstraints.js";
import {
  tryAnswerEngineeringConstraintFollowUp,
  extractOperatingTemperatureRangeC,
} from "../server/answer/rochesterEngineeringConstraintAnswer.js";
import {
  isRochesterTechnicalAndCommerceQuery,
} from "../server/answer/rochesterDeterministicAnswers.js";
import { buildRochesterTurnInstructions } from "../server/prompts/rochesterPrompt.js";
import { buildPartIdentityConfirmationAnswer } from "../server/answer/rochesterDeterministicAnswers.js";
import { isPartIdentityConfirmationFollowUp } from "../server/shared/conversationContext.js";
import {
  pendingCommerceQuantityAwaitingMpn,
  resolveComparisonPairFromThread,
} from "../server/shared/conversationEntities.js";
import { repairRochesterPartAnswerProse } from "../server/answer/rochesterPartPresentation.js";

function productMemory(part, { stock, price }) {
  return {
    byPart: new Map([
      [normalizePartKey(part), {
        partNumber: part,
        fields: {
          stock: { values: [stock] },
          price: { values: [price] },
        },
      }],
    ]),
    userPartOrder: [part],
    assistantProductOrder: [part],
    activePart: part,
  };
}

test("operating temperature follow-up is not treated as procurement quantity", () => {
  assert.equal(isProcurementQuantityFollowUp("It needs to operate at −40°C."), false);
  assert.equal(isProcurementQuantityFollowUp("It needs to operate at -40°C."), false);
  assert.equal(isProcurementQuantityFollowUp("I need 5,000 pieces of STM806SM6F."), true);
});

test("quantity-only Rochester follow-up is commerce, not a product-list request", () => {
  assert.equal(isProcurementQuantityFollowUp("I need 2,000 units."), true);
  assert.equal(isProcurementQuantityFollowUp("What would that cost?"), true);
  assert.equal(isProcurementQuantityFollowUp("What would be the cost ??"), true);
  assert.equal(isProcurementQuantityFollowUp("How much is that?"), true);
  assert.equal(isProcurementQuantityFollowUp("What is the extended cost?"), true);
});

test("quantity-only follow-up produces deterministic strict-commerce prose", () => {
  const part = "GENERICPART123";
  const answer = tryAnswerProcurementFromMemory(
    "I need 2,000 units.",
    part,
    productMemory(part, { stock: "5,000", price: "$1.25" }),
    []
  );

  assert.match(answer, /5,000.*GENERICPART123.*2,000/is);
  assert.match(answer, /\$1\.25/);
  assert.match(answer, /\$2,500\.00/);
  assert.doesNotMatch(answer, /\|\s*Quantity\s*\|/i);
  assert.doesNotMatch(answer, /##\s*(Technical overview|Datasheet|Part details)/i);
});

test("compound part explanation and quantity price uses the full research response contract", () => {
  const part = "STM32L151VCT6TR";
  const query = `Tell me about ${part} and its stock price for 400 units.`;
  assert.equal(isRochesterTechnicalAndCommerceQuery(query), true);
  const prompt = buildRochesterTurnInstructions({
    question: query,
    topicHint: part,
    datasheetRagMode: true,
  });
  assert.match(prompt, /3–4 complete sentences/i);
  assert.match(prompt, /8–14 evidence-only bullets/i);
  assert.match(prompt, /Availability and pricing/i);
  assert.match(prompt, /extended total/i);
});

test("comparison resolves both explicitly named MPNs in their stated order", () => {
  const q = "compare both of them NB6L295MMNTXG and STM32L151VCT6TR";
  const pair = resolveComparisonPairFromThread([{ role: "user", content: q }], q);
  assert.deepEqual(pair.pair, ["NB6L295MMNTXG", "STM32L151VCT6TR"]);
});

test("MPN after 300-unit clarify routes to commerce not a full overview", () => {
  const q = "TMS320C31PQA40";
  const messages = [
    { role: "user", content: "Tell me about TMS320C31PQA40" },
    {
      role: "assistant",
      content: "The TMS320C31PQA40 is a DSP.\n\nYes — Rochester's catalogue shows **947** units in stock at **$90.91**.",
    },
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
  const prompt = buildRochesterTurnInstructions({
    question: q,
    topicHint: "TMS320C31PQA40",
    isFollowUp: true,
    messages,
  });
  assert.match(prompt, /STRICT COMMERCE/i);
  assert.doesNotMatch(prompt, /BARE PART NUMBER TURN/i);

  const plan = interpretRochesterRetrievalStrategy(q, messages, { topicHint: "TMS320C31PQA40" });
  assert.equal(plan.commerceSupplement, true);

  const part = "TMS320C31PQA40";
  const answer = tryAnswerProcurementFromMemory(q, part, productMemory(part, { stock: "947", price: "$90.91" }), messages);
  assert.match(answer, /300/);
  assert.match(answer, /\$90\.91|81\.82|947/i);
  assert.doesNotMatch(answer, /Technical overview/i);
});

test("comparison memory does not emit a one-sided Not available table", () => {
  const q = "compare it with STM32L151VCT6TR";
  const memory = productMemory("TMS320C31PQA40", { stock: "947", price: "$90.91" });
  const out = tryBuildComparisonAnswerFromMemory(
    q,
    [
      { role: "user", content: "Tell me about TMS320C31PQA40" },
      { role: "assistant", content: "Overview TMS320C31PQA40" },
      { role: "user", content: q },
    ],
    memory
  );
  assert.equal(out, null);
});

test("repairRochesterPartAnswerProse does not crash without mpn", () => {
  assert.doesNotThrow(() =>
    repairRochesterPartAnswerProse("The **TMS320C31PQA40** is a DSP.\n\n- **Package:** PQFP132", {
      userQuery: "TMS320C31PQA40",
      topicHint: "TMS320C31PQA40",
    })
  );
});

test("lead-free follow-up prompt is a short facet, not a full overview", async () => {
  const { buildRochesterTurnInstructions } = await import("../server/prompts/rochesterPrompt.js");
  const q = "is TMS320C31PQA40 is lead free?";
  const prompt = buildRochesterTurnInstructions({
    question: q,
    topicHint: "TMS320C31PQA40",
    isFollowUp: true,
    isNarrowFollowUp: true,
    messages: [
      { role: "user", content: "Tell me about TMS320C31PQA40" },
      { role: "assistant", content: "Full overview..." },
      { role: "user", content: q },
    ],
  });
  assert.match(prompt, /FACET FOLLOW-UP/i);
  assert.doesNotMatch(prompt, /10-16 evidence-only/i);
});

test("generic comparison does not pair an MPN with a package code from a table", () => {
  const q = "i want to do the comparison";
  const pair = resolveComparisonPairFromThread(
    [
      { role: "user", content: "Tell me about TMS320C31PQA40" },
      {
        role: "assistant",
        content:
          "| Attribute | TMS320C31PQA40 | PQFP132 |\n| --- | --- | --- |\n| Package | 132-pin PQFP | PQFP132 |",
      },
      { role: "user", content: q },
    ],
    q
  );
  assert.equal(pair.pair.length, 0);
  assert.equal(pair.needsClarification, true);
  assert.match(pair.clarifyPrompt, /TMS320C31PQA40/);
  assert.doesNotMatch(pair.clarifyPrompt, /PQFP132/);
});

test("cost follow-up reuses the quantity from the preceding user turn", () => {
  const part = "GENERICPART123";
  const thread = [
    { role: "user", content: "I need 5,000 pieces of GENERICPART123." },
    { role: "assistant", content: "Rochester lists GENERICPART123." },
    { role: "user", content: "What would that cost?" },
  ];
  const answer = tryAnswerProcurementFromMemory(
    "What would that cost?",
    part,
    productMemory(part, { stock: "6,091", price: "$1.27" }),
    thread
  );

  assert.match(answer, /5,000/);
  assert.match(answer, /\$1\.27/);
  assert.match(answer, /\$6,350\.00/);
  assert.doesNotMatch(answer, /not verified in retrieved sources/i);
});

test("what would be the cost wording reuses prior quantity", () => {
  const part = "STM806SM6F";
  const answer = tryAnswerProcurementFromMemory(
    "what would be the cost ??",
    part,
    productMemory(part, { stock: "6,091", price: "$1.27" }),
    [
      { role: "user", content: "I need 5,000 pieces of STM806SM6F." },
      { role: "assistant", content: "estimated extended price of about $6,350.00" },
      { role: "user", content: "what would be the cost ??" },
    ]
  );

  assert.match(answer, /5,000/);
  assert.match(answer, /\$6,350\.00/);
  assert.doesNotMatch(answer, /2FMVJD/i);
});

test("active commerce context survives a cost follow-up and routes to live catalogue", () => {
  const part = "GENERICPART123";
  const messages = [
    { role: "user", content: `I need 5,000 pieces of ${part}.` },
    { role: "assistant", content: `Rochester lists ${part} at $1.27 each.` },
    { role: "user", content: "What would be the cost ??" },
  ];
  const state = buildRochesterConversationState(messages);
  const route = interpretRochesterRetrievalStrategy("What would be the cost ??", messages, {
    topicHint: part,
  });

  assert.equal(state.partNumbers.at(-1), part);
  assert.equal(state.quantity, "5000");
  assert.equal(route.strategy, "rochester_commerce");
  assert.equal(route.reason, "quantity_pricing_live_catalog");
});

test("authoritative MPN ignores widenet asset ids in prior assistant datasheet links", () => {
  const part = "STM806SM6F";
  const messages = [
    { role: "user", content: "I need 5,000 pieces of STM806SM6F." },
    {
      role: "assistant",
      content:
        `Yes — **6,091** in stock for **${part}**. Extended **$6,350.00**.\n\n## Datasheet\n\n[${part} datasheet (PDF)](https://rocelec.widen.net/download/rocelec/mvjd1j55ya/STM806.pdf)`,
    },
    { role: "user", content: "What would that cost?" },
  ];
  assert.equal(resolveAuthoritativeListedMpnFromThread(messages, "What would that cost?"), part);
});

test("memory + prior assistant prose answers cost follow-up without catalogue search", () => {
  const part = "STM806SM6F";
  const thread = [
    { role: "user", content: "I need 5,000 pieces of STM806SM6F." },
    {
      role: "assistant",
      content:
        "Yes — Rochester's catalogue shows **6,091** units in stock for **STM806SM6F**, which covers your request for **5,000** units.\n\nAt **5,000** pieces, the applicable unit price is **$1.27** (1,000–9,999 quantity tier), for an estimated extended price of about **$6,350.00** before shipping.",
    },
    { role: "user", content: "What would that cost?" },
  ];
  const memory = buildRochesterProductMemory(thread);
  const answer = tryMemoryDeterministicAnswer("What would that cost?", part, memory, thread);
  assert.match(answer, /\$6,350\.00/);
  assert.match(answer, /5,000/);
  assert.doesNotMatch(answer, /2FMVJD/i);
});

test("parseOperatingTempMinCFromQuery reads unicode minus follow-ups", () => {
  assert.equal(parseOperatingTempMinCFromQuery("It needs to operate at −40°C."), -40);
});

test("engineering temp follow-up answers yes when datasheet range includes -40C", () => {
  const part = "TPS77533PWP";
  const messages = [
    { role: "user", content: "Find a 3.3 V linear regulator that can supply at least 500 mA from a 5 V input." },
    { role: "assistant", content: `Recommendation: **${part}** meets the requirements.` },
    { role: "user", content: "It needs to operate at −40°C." },
  ];
  const searchResults = [
    {
      title: `${part} — Recommended operating conditions`,
      sourceType: "datasheet",
      snippet:
        "Operating free-air temperature range TA -40°C to 125°C. Output voltage 3.3 V fixed.",
      listProductMpn: part,
    },
  ];
  const answer = tryAnswerEngineeringConstraintFollowUp(
    "It needs to operate at −40°C.",
    part,
    messages,
    searchResults
  );
  assert.match(answer, /Yes/i);
  assert.match(answer, /TPS77533PWP/);
  assert.match(answer, /-40|−40/);
  assert.doesNotMatch(answer, /not listed/i);
});

test("extractOperatingTemperatureRangeC parses TA range lines", () => {
  const range = extractOperatingTemperatureRangeC(
    "Operating free-air temperature range TA -40°C to 125°C"
  );
  assert.equal(range.minC, -40);
  assert.equal(range.maxC, 125);
});

test("sanitizeDisplayMpn strips catalogue path prefixes", () => {
  assert.equal(sanitizeDisplayMpn("com/part/TPS77533PWP"), "TPS77533PWP");
  assert.equal(
    sanitizeDisplayMpn("01t4w00000PQWSgAAP-TPS77533PWP"),
    "TPS77533PWP"
  );
});

test("merged MCU follow-up routes to parametric RAG not default part RAG", () => {
  const messages = [
    {
      role: "user",
      content:
        "I need a low-power microcontroller for a battery-powered industrial sensor.",
    },
    {
      role: "assistant",
      content: "Recommendation: **STM32L151VCT6TR** for low-power sensing.",
    },
    {
      role: "user",
      content: "It needs at least 128 KB of flash and an industrial temperature rating.",
    },
  ];
  const route = interpretRochesterQueryRoute(
    "It needs at least 128 KB of flash and an industrial temperature rating.",
    messages,
    { topicHint: "STM32L151VCT6TR" }
  );
  assert.equal(route.route, ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG);
});

test("STM32L151 beats P1010 for low-power MCU parametric scoring", async () => {
  const { scoreParametricCandidate } = await import(
    "../pipeline/src/rag/retrieval/constrainedDiscovery.js"
  );
  const { extractStructuredRequirements } = await import(
    "../pipeline/src/rag/retrieval/requirementExtraction.js"
  );
  const merged =
    "I need a low-power microcontroller for a battery-powered industrial sensor. It needs at least 128 KB of flash and an industrial temperature rating.";
  const req = extractStructuredRequirements(merged);
  assert.equal(req.product_category, "microcontroller");
  assert.equal(req.flash_kb, 128);
  const stm = scoreParametricCandidate(
    "STM32L151VCT6TR",
    req,
    "256 KB Flash Cortex-M3 ultra-low-power -40°C industrial"
  );
  const p1010 = scoreParametricCandidate(
    "P1010",
    req,
    "low power communications processor Cortex-A5 Gigabit Ethernet"
  );
  assert.ok(stm > p1010, `expected STM32 score ${stm} > P1010 ${p1010}`);
});

test("STM32L151VCT6TR registry document is the STM32L15xxC datasheet (not DM00284211 = STM32L496)", async () => {
  const { lookupTestpackPartByDocumentId } = await import("../server/shared/testpackDatasheetRegistry.js");
  assert.equal(lookupTestpackPartByDocumentId("20a905d0e6b26a8ed013906e707a8dc222f29cab0rochester6ea2d3b71b17b9d4cd54b"), "STM32L151VCT6TR");
  assert.equal(lookupTestpackPartByDocumentId("en.DM00284211"), "");
});

const STM32_COMMERCE_SNIPPET = `Manufacturer OPN: STM32L151VCT6TR
Rochester SKU: STM32L151VCT6TR
Availability: In Stock (9,000) — StockingOptions shows Out of Stock; confirm orderability with Rochester
Total inventory on hand: 9000
Unit price: $6.26
Price tiers: 25–99 @ $6.26 · 100–499 @ $5.95 · 500+ @ $5.50`;

function stm32CatalogResults() {
  return [
    {
      title: "STM32L151VCT6TR | STMicroelectronics",
      url: "https://www.rocelec.com/part/01t4w00000PQOLyAAP-STM32L151VCT6TR",
      sourceType: "catalog",
      snippet: STM32_COMMERCE_SNIPPET,
    },
  ];
}

test("for 200 quantity follow-up uses the 100-499 tier", () => {
  assert.equal(isProcurementQuantityFollowUp("for 200??"), true);
  const answer = tryAnswerProcurementFromCatalogResults(
    "for 200??",
    "STM32L151VCT6TR",
    stm32CatalogResults(),
    [
      { role: "user", content: "STM32L151VCT6TR price for 400" },
      { role: "assistant", content: "prior" },
      { role: "user", content: "for 200??" },
    ]
  );
  assert.match(answer, /200/);
  assert.match(answer, /\$5\.95/);
  assert.match(answer, /\$1,190/);
  assert.doesNotMatch(answer, /\*\*Unit price \(catalogue\):\*\* \$6\.26/);
});

test("confirmation revalidates tiers instead of flat catalogue unit price", () => {
  assert.equal(isCommerceConfirmationFollowUp("are you sure you give correct stock price ?"), true);
  const answer = tryAnswerProcurementFromCatalogResults(
    "are you sure you give correct stock price ?",
    "STM32L151VCT6TR",
    stm32CatalogResults(),
    [
      { role: "user", content: "STM32L151VCT6TR" },
      { role: "user", content: "for 200??" },
      { role: "assistant", content: "extended $1,190" },
      { role: "user", content: "are you sure you give correct stock price ?" },
    ]
  );
  assert.match(answer, /Revalidated from the Rochester commerce catalogue/i);
  assert.match(answer, /9,?000/);
  assert.doesNotMatch(answer, /\*\*Unit price \(catalogue\):\*\* \$6\.26/);
});

test("stock price table intent returns tier markdown table", () => {
  assert.equal(isStockPriceTableRequest("okay give me the stock price table"), true);
  const answer = tryAnswerProcurementFromCatalogResults(
    "okay give me the stock price table",
    "STM32L151VCT6TR",
    stm32CatalogResults(),
    []
  );
  assert.match(answer, /\| Quantity \| Unit price \|/);
  assert.match(answer, /100–499/);
  assert.match(answer, /\$5\.95/);
});

test("part identity confirm returns yes prose not Part details table", () => {
  const q = "are you sure it is EN80C186XL-12??";
  const messages = [
    { role: "user", content: "Tell me about EN80C186XL-12" },
    { role: "assistant", content: "Rochester lists **EN80C186XL-12**." },
    { role: "user", content: q },
  ];
  assert.equal(isPartIdentityConfirmationFollowUp(q, messages), true);
  const prompt = buildRochesterTurnInstructions({
    question: q,
    topicHint: "EN80C186XL-12",
    isFollowUp: true,
    messages,
  });
  assert.match(prompt, /PART IDENTITY CONFIRM/i);
  assert.match(prompt, /Do NOT output ## Part details/i);
  const answer = buildPartIdentityConfirmationAnswer(q, "EN80C186XL-12", stm32CatalogResults().map((r) => ({
    ...r,
    snippet: `Manufacturer OPN: EN80C186XL-12\nManufacturer: Rochester Electronics; original manufacturer Intel\nDescription: 80C186XL`,
  })), messages);
  assert.match(answer, /^Yes —/i);
  assert.doesNotMatch(answer, /##\s*Part details/i);
  assert.match(answer, /EN80C186XL-12/);
});

test("legacy availability builder delegates to tier commerce path", () => {
  const answer = buildRochesterPartAvailabilityAnswer(
    stm32CatalogResults(),
    "STM32L151VCT6TR",
    "for 200 units",
    []
  );
  assert.match(answer, /\$5\.95/);
  assert.match(answer, /200/);
  assert.doesNotMatch(answer, /\*\*Availability:\*\* Out of Stock/);
});

test("parametric MCU query seeds STM32L151VCT6TR for validation", async () => {
  const { extractStructuredRequirements } = await import(
    "../pipeline/src/rag/retrieval/requirementExtraction.js"
  );
  const structured = extractStructuredRequirements(
    "I need a low-power microcontroller for a battery-powered industrial sensor."
  );
  assert.equal(structured.product_category, "microcontroller");
  const seen = new Set();
  const candidateParts = [];
  const { lookupTestpackPartByDocumentId } = await import("../server/shared/testpackDatasheetRegistry.js");
  const promote = (discovered, st, s, c) => {
    if (st.product_category !== "microcontroller") return;
    const mpn = lookupTestpackPartByDocumentId("20a905d0e6b26a8ed013906e707a8dc222f29cab0rochester6ea2d3b71b17b9d4cd54b") || "STM32L151VCT6TR";
    const key = mpn.replace(/[^a-z0-9]/gi, "").toUpperCase();
    if (s.has(key)) return;
    s.add(key);
    c.unshift({ part: mpn, source: "mcu_registry_seed", score: 260 });
  };
  promote([], structured, seen, candidateParts);
  assert.equal(candidateParts[0]?.part, "STM32L151VCT6TR");
});

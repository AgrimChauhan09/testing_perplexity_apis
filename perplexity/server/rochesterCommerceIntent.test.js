import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveRochesterTurnCommerceIntent,
  isExplicitTotalPriceRequest,
  ROCHESTER_COMMERCE_INTENT,
} from "./rochesterTurnCommerceIntent.js";
import { classifyRochesterUserTurn, isNewPartRequest } from "./rochesterConversationalIntent.js";
import { computeExtendedTotal } from "./rochesterCommerceQuote.js";
import { filterSearchResultsForExactPart } from "./rochesterDatasheetUrl.js";
import {
  tierForQuantity,
  isStockInventoryConfirmationQuestion,
  resolveOrderQuantityFromTurn,
  isBareQuantityPriceFollowUp,
} from "./rochesterProductMemory.js";
import { parseRequestedUnitCount } from "./conversationEntities.js";

const part = "PEF24628EV1X";
const threadA = [
  { role: "user", content: `What is the price of 100 units of ${part}?` },
  { role: "assistant", content: `The unit price is **$71.56** each for **${part}**.` },
];

test("Test A turn 2 — total price intent", () => {
  const q = "How much for 100 units?";
  assert.equal(isExplicitTotalPriceRequest(q), true);
  const intent = resolveRochesterTurnCommerceIntent({
    userQuery: q,
    messages: [...threadA, { role: "user", content: q }],
    topicHint: part,
  });
  assert.equal(intent.intent, ROCHESTER_COMMERCE_INTENT.TOTAL_PRICE);
  assert.equal(intent.quantity, 100);
  assert.equal(intent.includeLineTotal, true);
});

test("Test B — quantity update intent", () => {
  const q = "What about 500 instead?";
  const intent = resolveRochesterTurnCommerceIntent({
    userQuery: q,
    messages: [
      { role: "user", content: `What is the price of 566 units of ${part}?` },
      { role: "assistant", content: "…" },
      { role: "user", content: q },
    ],
    topicHint: part,
  });
  assert.equal(intent.intent, ROCHESTER_COMMERCE_INTENT.UPDATE_QUANTITY);
  assert.equal(intent.quantity, 500);
  assert.equal(intent.requiresFreshRetrieval, true);
});

test("Test C — new part request clears topic", () => {
  const q = "I want to check for a different part.";
  assert.equal(isNewPartRequest(q), true);
  const conv = classifyRochesterUserTurn(q, threadA);
  assert.equal(conv.skipRetrieval, true);
  assert.equal(conv.clearTopicContext, true);
  assert.match(conv.reply, /(?:part number|MPN)/i);
});

test("Test D — datasheet rows filtered to requested MPN", () => {
  const stm = "https://www.st.com/resource/en/datasheet/stm32l151vc.pdf";
  const pefUrl = "https://rocelec.widen.net/download/rocelec/x/RE_DSHEET_PEF24628EV1X.pdf";
  const rows = filterSearchResultsForExactPart(
    [
      { title: "STM32L151VCT6TR", url: stm, listProductMpn: "STM32L151VCT6TR" },
      { title: "STM32L151VCT6TR", url: stm, listProductMpn: "STM32L151VCT6TR" },
      { title: part, url: pefUrl, listProductMpn: part },
    ],
    part
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].listProductMpn, part);
});

test("Test E — deterministic extended total", () => {
  assert.equal(computeExtendedTotal(69.28, 566), 39212.48);
  const tier = tierForQuantity(
    [
      { minQuantity: 100, maxQuantity: 499, unitPrice: 71.56 },
      { minQuantity: 500, maxQuantity: null, unitPrice: 69.28 },
    ],
    566
  );
  assert.equal(tier?.unitPrice, 69.28);
  assert.equal(computeExtendedTotal(tier.unitPrice, 566), 39212.48);
});

test("bare for-quantity follow-up parses without unit keyword", () => {
  assert.equal(parseRequestedUnitCount("and for 1 ??"), 1);
  assert.equal(isBareQuantityPriceFollowUp("and for 1 ??"), true);
  const intent = resolveRochesterTurnCommerceIntent({
    userQuery: "and for 1 ??",
    messages: [
      { role: "user", content: "how much cost for the 435 pieces of STM32L151VCT6TR" },
      { role: "assistant", content: "Unit price for **435** ..." },
      { role: "user", content: "and for 1 ??" },
    ],
    topicHint: "STM32L151VCT6TR",
  });
  assert.equal(intent.intent, ROCHESTER_COMMERCE_INTENT.UPDATE_QUANTITY);
  assert.equal(intent.quantity, 1);
});

test("stock scepticism is not treated as order quantity", () => {
  const q = "are you sure you have 9000 units??";
  assert.equal(isStockInventoryConfirmationQuestion(q), true);
  const thread = [
    { role: "user", content: "i want 30" },
    { role: "assistant", content: "9000 in stock" },
    { role: "user", content: q },
  ];
  assert.equal(resolveOrderQuantityFromTurn(q, thread), 30);
  const intent = resolveRochesterTurnCommerceIntent({
    userQuery: q,
    messages: thread,
    topicHint: "STM32L151VCT6TR",
  });
  assert.equal(intent.stockConfirmation, true);
  assert.equal(intent.quantity, 30);
});

test("Test F — full price break intent", () => {
  const q = "Show all pricing breaks from 0 to 10000 units";
  const intent = resolveRochesterTurnCommerceIntent({
    userQuery: q,
    messages: [{ role: "user", content: q }],
    topicHint: part,
  });
  assert.equal(intent.intent, ROCHESTER_COMMERCE_INTENT.ALL_PRICE_BREAKS);
  assert.equal(intent.requiresTool, true);
});

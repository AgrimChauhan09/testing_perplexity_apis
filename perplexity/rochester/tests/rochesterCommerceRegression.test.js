import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveRochesterTurnCommerceIntent,
  ROCHESTER_COMMERCE_INTENT,
} from "../server/commerce/rochesterTurnCommerceIntent.js";
import {
  extractPreviousUnitPriceFromThread,
  formatPriceVerificationResponse,
  computeExtendedTotal,
} from "../server/commerce/rochesterCommerceQuote.js";
import {
  isCommerceConfirmationFollowUp,
  isInventoryAvailabilityQuestion,
} from "../server/intent/rochesterProductMemory.js";
import { filterSearchResultsForExactPart } from "../server/answer/rochesterDatasheetUrl.js";
import { classifyRochesterUserTurn } from "../server/intent/rochesterConversationalIntent.js";

const part = "STM32L151VCT6TR";
const pricedThread = [
  { role: "user", content: `I need 2,000 units of ${part}` },
  {
    role: "assistant",
    content: `**${part}** (Rochester catalogue)\n- **Quantity:** 2,000 units\n- **Unit price:** $5.32 USD each\n- **Line total:** $10,640.00 USD`,
  },
];

test("extract previous unit price from bullet format", () => {
  assert.equal(extractPreviousUnitPriceFromThread(pricedThread), 5.32);
});

test("price verification response unchanged", () => {
  const text = formatPriceVerificationResponse({
    partNumber: part,
    quantity: 2000,
    previousUnitUsd: 5.32,
    liveUnitUsd: 5.32,
    tierLabel: "1,000–9,999",
    priceMatchesPrevious: true,
    verifiedViaApi: true,
  });
  assert.match(text, /Unchanged/i);
  assert.match(text, /\$5\.32/);
  assert.match(text, /10,640/);
});

test("price verification response changed", () => {
  const text = formatPriceVerificationResponse({
    partNumber: part,
    quantity: 2000,
    previousUnitUsd: 5.32,
    liveUnitUsd: 5.01,
    tierLabel: "1,000+",
    priceMatchesPrevious: false,
    verifiedViaApi: true,
  });
  assert.match(text, /Updated/i);
  assert.match(text, /5\.32/);
  assert.match(text, /5\.01/);
});

test("inventory vs price verification intents", () => {
  assert.equal(isInventoryAvailabilityQuestion("Is it available?"), true);
  assert.equal(isCommerceConfirmationFollowUp("Is it available?"), false);
  assert.equal(isCommerceConfirmationFollowUp("Is this price correct?"), true);
  const stockQty = resolveRochesterTurnCommerceIntent({
    userQuery: "Do you have enough stock for 2,000 units?",
    messages: pricedThread,
    topicHint: part,
  });
  assert.equal(stockQty.intent, ROCHESTER_COMMERCE_INTENT.INVENTORY_LOOKUP);
  const verify = resolveRochesterTurnCommerceIntent({
    userQuery: "Are you sure it is correct price??",
    messages: pricedThread,
    topicHint: part,
  });
  assert.equal(verify.intent, ROCHESTER_COMMERCE_INTENT.PRICE_VERIFICATION);
});

test("total price intent for quantity quote", () => {
  const intent = resolveRochesterTurnCommerceIntent({
    userQuery: "What is the price for 2,000 units?",
    messages: [],
    topicHint: part,
  });
  assert.equal(intent.intent, ROCHESTER_COMMERCE_INTENT.TOTAL_PRICE);
  assert.equal(intent.includeLineTotal, true);
});

test("quantity change intent", () => {
  const intent = resolveRochesterTurnCommerceIntent({
    userQuery: "What about 500 instead?",
    messages: [...pricedThread, { role: "user", content: "What about 500 instead?" }],
    topicHint: part,
  });
  assert.equal(intent.intent, ROCHESTER_COMMERCE_INTENT.UPDATE_QUANTITY);
});

test("new part switching", () => {
  const out = classifyRochesterUserTurn("I want to check another part.", pricedThread);
  assert.equal(out.skipRetrieval, true);
  assert.equal(out.clearTopicContext, true);
});

test("datasheet dedupe and exact MPN", () => {
  const stm = "https://www.st.com/resource/en/datasheet/stm32l151vc.pdf";
  const pef = "https://rocelec.widen.net/download/rocelec/x/RE_DSHEET_PEF24628EV1X.pdf";
  const rows = filterSearchResultsForExactPart(
    [
      { title: "STM32", url: stm, listProductMpn: "STM32L151VCT6TR" },
      { title: "STM32 dup", url: stm, listProductMpn: "STM32L151VCT6TR" },
      { title: "PEF24628EV1X", url: pef, listProductMpn: "PEF24628EV1X" },
    ],
    "PEF24628EV1X"
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].listProductMpn, "PEF24628EV1X");
});

test("extended total math", () => {
  assert.equal(computeExtendedTotal(5.32, 2000), 10640);
  assert.equal(computeExtendedTotal(69.28, 566), 39212.48);
});

test("all pricing breaks intent", () => {
  const intent = resolveRochesterTurnCommerceIntent({
    userQuery: "Show all pricing breaks",
    topicHint: part,
    messages: [],
  });
  assert.equal(intent.intent, ROCHESTER_COMMERCE_INTENT.ALL_PRICE_BREAKS);
});

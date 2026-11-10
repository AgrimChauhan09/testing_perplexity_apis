import test from "node:test";
import assert from "node:assert/strict";

import { pickAuthoritativePriceTiers, productToCommerceRecord } from "./rochesterCommerceRecord.js";
import { resolveGuestPricingTiers } from "./rochesterCatalogFilters.js";
import {
  resolveCommerceToolPartNumber,
  applyAuthoritativeCommercePricingFromTools,
} from "./rochesterCommerceTools.js";
import {
  tierForQuantity,
  isCompletePricingBreakRequest,
  isCommercePricingTableFollowUp,
  isStockPriceTableRequest,
} from "./rochesterProductMemory.js";
import {
  shouldDelegateToRochesterOrchestrator,
  rochesterOrchestratorEnabled,
} from "./rochesterOrchestrator.js";
import { isStandaloneTopicAnchor } from "./conversationContext.js";
import { dedupeVolumePricingMarkdown, formatUsdAmount } from "./rochesterPricingPresentation.js";

const rochesterClient = { clientId: "rochester-electronics", catalog: { type: "salesforce-commerce" } };

test("commerce tools override wrong model part with authoritative active MPN", () => {
  const resolved = resolveCommerceToolPartNumber(
    { part_number: "EN87C196NT-ROC", quantity: 200 },
    { activePart: "PEF24628EV1X-ROC", userQuery: "what price is for 200 units??" }
  );
  assert.equal(resolved, "PEF24628EV1X-ROC");
});

test("orchestrator enabled by default", () => {
  const prev = process.env.ROCHESTER_ORCHESTRATOR;
  delete process.env.ROCHESTER_ORCHESTRATOR;
  assert.equal(rochesterOrchestratorEnabled(), true);
  process.env.ROCHESTER_ORCHESTRATOR = "0";
  assert.equal(rochesterOrchestratorEnabled(), false);
  if (prev === undefined) delete process.env.ROCHESTER_ORCHESTRATOR;
  else process.env.ROCHESTER_ORCHESTRATOR = prev;
});

test("give me table range follow-up keeps commerce context not new topic", () => {
  const q = "give me table  range from 0-1000";
  assert.equal(isCommercePricingTableFollowUp(q), true);
  const messages = [
    { role: "user", content: "stock price for EN80C186XL-20 of 300 units" },
    { role: "assistant", content: "Unit price for **EN80C186XL-20** at 300 units is $122.10." },
  ];
  assert.equal(isStandaloneTopicAnchor(q, messages), false);
});

test("pricing break follow-up is a tier-table request not a single-qty quote", () => {
  const q = "I need all the pricing break starting from 0 - 10000";
  assert.equal(isCompletePricingBreakRequest(q), true);
  assert.equal(isStockPriceTableRequest(q), true);
});

test("delegates quantity follow-ups when topic hint carries the OPN", () => {
  assert.equal(
    shouldDelegateToRochesterOrchestrator({
      userQuery: "What about 2000?",
      messages: [{ role: "user", content: "Price for EN80C186XL-20 for 300 units" }],
      topicHint: "EN80C186XL-20",
      clientConfig: rochesterClient,
    }),
    true
  );
});

test("tier selection picks correct break for quantity", () => {
  const tiers = [
    { minQuantity: 1, maxQuantity: 99, unitPrice: 6.26 },
    { minQuantity: 100, maxQuantity: 999, unitPrice: 5.5 },
    { minQuantity: 1000, maxQuantity: null, unitPrice: 5.01 },
  ];
  assert.equal(tierForQuantity(tiers, 300)?.unitPrice, 5.5);
  assert.equal(tierForQuantity(tiers, 2000)?.unitPrice, 5.01);
  assert.equal(tierForQuantity(tiers, 50)?.unitPrice, 6.26);
});

test("commerce record normalizes guest tier arrays", () => {
  const record = productToCommerceRecord({
    fields: {
      ProductCode: { value: "EN80C186XL-20" },
      TotalInventory__c: { value: "1200" },
      StockingOptions__c: { value: "In Stock" },
      UnitPrice__c: { value: "6.26" },
    },
    _guestPriceTiers: [
      { minimumQuantity: 1, maximumQuantity: 99, tierUnitPrice: 6.26 },
      { minimumQuantity: 100, maximumQuantity: 999, tierUnitPrice: 5.5 },
    ],
    _sellableStockUnits: 1200,
  });
  assert.equal(record.partNumber, "EN80C186XL-20");
  assert.equal(record.priceTiers.length, 2);
  assert.equal(tierForQuantity(record.priceTiers, 500)?.unitPrice, 5.5);
});

test("formatUsdAmount preserves up to 4 decimal unit prices", () => {
  assert.equal(formatUsdAmount(0.9785), "$0.9785");
  assert.equal(formatUsdAmount(1.99), "$1.99");
  assert.equal(formatUsdAmount(0.8807), "$0.8807");
});

test("guest pricing tiers prefer tierUnitPrice over percentage recompute", () => {
  const tiers = resolveGuestPricingTiers({
    unitPrice: "9.01",
    priceAdjustment: {
      priceAdjustmentTiers: [
        {
          adjustmentType: "PercentageBasedAdjustment",
          adjustmentValue: "5",
          lowerBound: "100",
          upperBound: "499",
          tierUnitPrice: "8.56",
        },
        {
          adjustmentType: "PercentageBasedAdjustment",
          adjustmentValue: "10",
          lowerBound: "500",
          upperBound: "999",
          tierUnitPrice: "8.11",
        },
      ],
    },
  });
  assert.equal(tiers[0].unitPrice, 8.56);
  assert.equal(tiers[1].unitPrice, 8.11);
});

test("guest API tiers beat live page scraped tiers for catalogue tables", () => {
  const tiers = pickAuthoritativePriceTiers({
    _guestPriceTiers: [{ minimumQuantity: 100, maximumQuantity: 499, tierUnitPrice: 8.56 }],
    _livePagePriceTiers: [{ minimumQuantity: 100, maximumQuantity: 499, unitPrice: 8.5595 }],
  });
  assert.equal(tiers[0].unitPrice, 8.56);
});

test("authoritative pricing replaces LLM-rounded volume table", () => {
  const llm =
    "Here is pricing:\n\n| Quantity       | Unit Price (USD) |\n|----------------|------------------|\n| 100 - 499      | $0.98            |";
  const tool = JSON.stringify({
    ok: true,
    part_number: "PSMN4R3-40MLHX",
    tiers: [
      { minQuantity: 1, maxQuantity: 99, unitPrice: 0.9785 },
      { minQuantity: 100, maxQuantity: null, unitPrice: 0.8807 },
    ],
  });
  const out = applyAuthoritativeCommercePricingFromTools(llm, [
    { name: "get_all_price_breaks", result: tool },
  ]);
  assert.match(out, /\$0\.9785/);
  assert.match(out, /\$0\.8807/);
  assert.doesNotMatch(out, /\| 1–99 \| \$0\.98 \|/);
});

test("dedupeVolumePricingMarkdown keeps one catalogue table", () => {
  const dup = `Intro\n\n| Quantity | Unit Price (USD) |\n| --- | --- |\n| 25–99 | $9.01 |\n\n## Volume pricing\n\n| Quantity | Unit price |\n| --- | --- |\n| 25–99 | $9.01 |\n\n## Datasheet\n\n[PDF](https://example.com/a.pdf)`;
  const once = dedupeVolumePricingMarkdown(dup);
  assert.equal((once.match(/\| 25–99 \|/g) || []).length, 1);
  assert.match(once, /## Datasheet/);
});

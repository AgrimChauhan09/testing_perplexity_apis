import { test } from "node:test";
import assert from "node:assert/strict";
import { answerAeStockTurn, buildStockAnswer, exactListings, isStockOrPriceQuestion } from "../server/commerce/aeStockLookup.js";
import { RAG_PROFILES, runWithRagProfile } from "../server/config/ragProfile.js";

const AE = RAG_PROFILES.ae;

const mouserAdh = {
  distributor: "Mouser",
  manufacturerPartNumber: "ADH1100380S50B4LI",
  manufacturer: "Advanced Energy / Artesyn",
  distributorPartNumber: "826-ADH110038050B4LI",
  inStock: 0,
  onOrder: [{ quantity: 36, date: "2027-02-19" }],
  factoryStock: 0,
  leadTime: "224 Days",
  lifecycle: "Factory Special Order",
  minimumOrder: 1,
  orderMultiple: 1,
  availabilityText: "",
  priceBreaks: [
    { quantity: 1, price: 236.9, currency: "USD" },
    { quantity: 5, price: 217.26, currency: "USD" },
  ],
  url: "https://www.mouser.com/ProductDetail/x",
  source: "supplier_api",
};
const result = (listings, extra = {}) => ({
  partNumber: "x",
  listings,
  offers: [],
  stock: [],
  providerErrors: [],
  enabledProviders: ["Mouser"],
  checkedAt: "2026-11-21T09:05:00.000Z",
  ...extra,
});

test("commerce questions are detected, datasheet ordering questions are not", () => {
  for (const q of [
    "what is stock of this part ADH1100-380S50B-4LI",
    "price of LCM300Q?",
    "lead time for CSV2000BP-3",
    "where can I buy MINT1275",
    "is LPP300 available to order",
    "ADH1100 ka kitna stock hai",
  ]) assert.ok(isStockOrPriceQuestion(q), q);
  for (const q of [
    "What are the specifications of the LPP300 power supply?",
    "ordering information for LCM300",
    "what is the output current available at 70C",
    "LCM300 efficiency",
  ]) assert.ok(!isStockOrPriceQuestion(q), q);
});

test("listings match the part number regardless of dashes, and only for the profile brand", () => {
  const other = { ...mouserAdh, manufacturer: "Other Corp" };
  const near = { ...mouserAdh, manufacturerPartNumber: "ADH1100380S28B4LI" };
  const emptyDup = {
    ...mouserAdh, manufacturerPartNumber: "ADH1100-380S50B-4LI", inStock: null, onOrder: [], priceBreaks: [], leadTime: "0 Days", lifecycle: "",
  };
  const got = exactListings(result([mouserAdh, other, near, emptyDup]), "ADH1100-380S50B-4LI", AE);
  assert.equal(got.length, 1, "empty duplicate listing dropped");
  assert.equal(got[0].distributor, "Mouser");
  assert.equal(got[0].inStock, 0);
});

test("answer shows exactly the API figures: 0 in stock, 36 on order, lead time, price breaks", () => {
  const md = buildStockAnswer("ADH1100-380S50B-4LI", result([mouserAdh]), AE);
  assert.match(md, /\*\*not in stock\*\*/);
  assert.match(md, /36 units on order/);
  assert.match(md, /224 Days/);
  // Two tables: stock & availability, then price breaks per order quantity.
  assert.match(md, /\| \[Mouser\]\(https:\/\/www\.mouser\.com\/ProductDetail\/x\) \| ADH1100-380S50B-4LI \| 0 — not in stock \| 36 \(expected 19 Feb 2027\) \| 224 Days \| Factory Special Order \|/);
  assert.match(md, /\| 1\+ \| USD 236\.90 \|/);
  assert.match(md, /\| 5\+ \| USD 217\.26 \|/);
  assert.match(md, /Checked 21 Nov 2026, 09:05 UTC/);
});

test("in-stock headline sums distributors that have stock", () => {
  const dk = { ...mouserAdh, distributor: "DigiKey", inStock: 12, onOrder: [], url: "" };
  const md = buildStockAnswer("ADH1100-380S50B-4LI", result([{ ...mouserAdh, inStock: 3 }, dk]), AE);
  assert.match(md, /\*\*in stock\*\* — 3 at Mouser, 12 at DigiKey \(15 in total\)/);
});

test("a base / series part lists its orderable variants with live stock", () => {
  const v4 = { ...mouserAdh, manufacturerPartNumber: "LCM300Q-T-4", inStock: 6, onOrder: [], leadTime: "112 Days", lifecycle: "" };
  const v1 = { ...mouserAdh, manufacturerPartNumber: "LCM300Q-T-1", inStock: 0, onOrder: [], leadTime: "112 Days", lifecycle: "" };
  const md = buildStockAnswer("LCM300Q", result([v4, v1]), AE);
  assert.match(md, /sold as orderable variants\. 1 of the 2 variants .* \*\*in stock\*\*/);
  assert.match(md, /\| LCM300Q-T-4 \| \[Mouser\]/);
  assert.match(md, /\| LCM300Q-T-1 \| \[Mouser\]/);
  assert.doesNotMatch(md, /could not find/);
});

test("unknown part says not found and never invents stock", () => {
  const md = buildStockAnswer("ZZZ9999", result([]), AE);
  assert.match(md, /could not find \*\*ZZZ9999\*\*/);
  assert.doesNotMatch(md, /in stock\*\*/);
});

test("provider errors are surfaced", () => {
  const md = buildStockAnswer("ADH1100-380S50B-4LI", result([mouserAdh], { providerErrors: ["DigiKey: DigiKey auth returned 401"] }), AE);
  assert.match(md, /could not be checked: DigiKey: DigiKey auth returned 401/);
});

test("full orderable part numbers are kept (not cut to the series)", async () => {
  const { fullPartNumberIn } = await import("../server/commerce/aeStockLookup.js");
  await runWithRagProfile(AE, async () => {
    assert.equal(fullPartNumberIn("what is stock of this part ADH1100-380S50B-4LI"), "ADH1100-380S50B-4LI");
    assert.equal(fullPartNumberIn("price of CSV2000BP-3?"), "CSV2000BP-3");
    assert.equal(fullPartNumberIn("lead time LCM300Q."), "LCM300Q");
    assert.equal(fullPartNumberIn("stock please"), "");
  });
});

test("answerAeStockTurn: part from the turn, from the thread, or asks for one", async () => {
  await runWithRagProfile(AE, async () => {
    const calls = [];
    const lookup = async (p) => (calls.push(p), result([mouserAdh]));
    const env = { AE_LIVE_STOCK: "1" };

    const a = await answerAeStockTurn("what is stock of this part ADH1100-380S50B-4LI", [], { env, lookup });
    assert.equal(a.partNumber, "ADH1100-380S50B-4LI");
    assert.match(a.reply, /Live distributor stock/);

    const thread = [
      { role: "user", content: "specs of ADH1100-380S50B-4LI" },
      { role: "assistant", content: "The ADH1100-380S50B-4LI is a 1100 W DC-DC converter." },
      { role: "user", content: "what is its price?" },
    ];
    const b = await answerAeStockTurn("what is its price?", thread, { env, lookup });
    assert.equal(b.partNumber, "ADH1100-380S50B-4LI");

    const c = await answerAeStockTurn("what is the stock?", [], { env, lookup });
    assert.match(c.reply, /Which Advanced Energy part number/);

    assert.equal(await answerAeStockTurn("LCM300 efficiency", [], { env, lookup }), null);
    assert.equal(await answerAeStockTurn("stock of LCM300", [], { env: { AE_LIVE_STOCK: "0" }, lookup }), null);
    assert.deepEqual(calls, ["ADH1100-380S50B-4LI", "ADH1100-380S50B-4LI"]);
  });
});

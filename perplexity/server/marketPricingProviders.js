/*
  THIRD-PARTY DISTRIBUTOR PRICING — DISABLED FOR NOW

  Reason: the current Market-based pricing feature must use only Advanced
  Energy/Artesyn catalog and official Advanced Energy quote paths. This module
  is intentionally not imported anywhere, so it cannot make network calls.

  To restore later:
  1. Remove this wrapping comment.
  2. Import getDistributorPricingContext / formatDistributorPricingContext in
     directlineMiddleware.js.
  3. Enable the corresponding environment variables in .env.

  The implementation below is preserved as a reference for Mouser + DigiKey.

import { Buffer } from "node:buffer";

const MAX_RESULTS = 5;
const clean = (value) => String(value || "").trim();
const normalizedOffers = (offers) => offers
  .filter((offer) => offer && Number.isFinite(Number(offer.price)))
  .slice(0, MAX_RESULTS);

async function fetchMouserOffers(partNumber, env) {
  const apiKey = clean(env.MOUSER_API_KEY);
  if (!apiKey) return [];
  const response = await fetch(
    `https://api.mouser.com/api/v1/search/keyword?apiKey=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ SearchByKeywordRequest: {
        keyword: partNumber, records: MAX_RESULTS, startingRecord: 0,
        searchOptions: "", responseGroup: "None",
      } }),
      signal: AbortSignal.timeout(7000),
    }
  );
  if (!response.ok) throw new Error(`Mouser returned ${response.status}`);
  const payload = await response.json();
  return normalizedOffers((payload.SearchResults?.Parts || []).flatMap((part) =>
    (part.PriceBreaks || []).map((priceBreak) => ({
      distributor: "Mouser",
      manufacturerPartNumber: part.ManufacturerPartNumber,
      manufacturer: part.Manufacturer,
      quantity: Number(priceBreak.Quantity || 1),
      price: Number(priceBreak.Price),
      currency: priceBreak.Currency || "USD",
      availability: part.Availability || "Availability not published",
      url: part.ProductDetailUrl || "",
    }))
  ));
}

async function getDigiKeyAccessToken(env) {
  const clientId = clean(env.DIGIKEY_CLIENT_ID);
  const clientSecret = clean(env.DIGIKEY_CLIENT_SECRET);
  if (!clientId || !clientSecret) return "";
  const response = await fetch("https://api.digikey.com/v1/oauth2/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error(`DigiKey auth returned ${response.status}`);
  return clean((await response.json()).access_token);
}

async function fetchDigiKeyOffers(partNumber, env) {
  const clientId = clean(env.DIGIKEY_CLIENT_ID);
  const token = await getDigiKeyAccessToken(env);
  if (!clientId || !token) return [];
  const response = await fetch("https://api.digikey.com/products/v4/search/keyword", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "X-DIGIKEY-Client-Id": clientId,
      "X-DIGIKEY-Locale-Site": clean(env.DIGIKEY_SITE) || "US",
      "X-DIGIKEY-Locale-Language": "en",
      "X-DIGIKEY-Locale-Currency": clean(env.MARKET_PRICING_CURRENCY) || "USD",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ Keywords: partNumber, RecordCount: MAX_RESULTS, RecordStartPosition: 0 }),
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error(`DigiKey returned ${response.status}`);
  const payload = await response.json();
  return normalizedOffers((payload.Products || []).flatMap((part) =>
    (part.StandardPricing || []).map((priceBreak) => ({
      distributor: "DigiKey",
      manufacturerPartNumber: part.ManufacturerProductNumber,
      manufacturer: part.Manufacturer?.Name || "",
      quantity: Number(priceBreak.BreakQuantity || 1),
      price: Number(priceBreak.UnitPrice),
      currency: clean(env.MARKET_PRICING_CURRENCY) || "USD",
      availability: part.QuantityAvailable != null ? `${part.QuantityAvailable} available` : "Availability not published",
      url: part.ProductUrl || "",
    }))
  ));
}

export async function getDistributorPricingContext(partNumber, env = process.env) {
  const query = clean(partNumber);
  if (!query) return { offers: [], providerErrors: [], enabledProviders: [] };
  const tasks = [
    ["Mouser", env.MOUSER_API_KEY ? fetchMouserOffers(query, env) : null],
    ["DigiKey", env.DIGIKEY_CLIENT_ID && env.DIGIKEY_CLIENT_SECRET ? fetchDigiKeyOffers(query, env) : null],
  ].filter(([, task]) => task);
  const settled = await Promise.allSettled(tasks.map(([, task]) => task));
  const offers = settled.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  const providerErrors = settled.flatMap((result, index) =>
    result.status === "rejected" ? [`${tasks[index][0]}: ${result.reason?.message || "request failed"}`] : []
  );
  return { offers, providerErrors, enabledProviders: tasks.map(([name]) => name) };
}

export function formatDistributorPricingContext(context) {
  if (!context.enabledProviders.length) {
    return "No live distributor API is configured. Do not invent prices; state that live pricing needs supplier API credentials.";
  }
  if (!context.offers.length) {
    return `Live supplier lookup ran against ${context.enabledProviders.join(" and ")} but returned no price breaks. Do not invent prices.`;
  }
  return [
    "LIVE DISTRIBUTOR DATA (quote exactly; do not fabricate missing values):",
    ...context.offers.map((offer) => `${offer.distributor} | MPN ${offer.manufacturerPartNumber || "unknown"} | qty ${offer.quantity} | ${offer.currency} ${offer.price} each | ${offer.availability}${offer.url ? ` | ${offer.url}` : ""}`),
  ].join("\\n");
}
*/

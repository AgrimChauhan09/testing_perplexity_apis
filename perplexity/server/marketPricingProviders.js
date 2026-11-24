import { Buffer } from "node:buffer";

const MAX_RESULTS = 5;
const TIMEOUT = 8000;
const clean = (value) => String(value ?? "").trim();
const part = (value) => clean(value).replace(/\s+/g, "");
const price = (value) => {
  const parsed = typeof value === "number" ? value : Number(String(value ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
};

function uniqueOffers(offers) {
  const seen = new Set();
  return offers.filter((offer) => {
    if (!offer || !Number.isFinite(offer.price)) return false;
    const key = [offer.distributor, offer.manufacturerPartNumber, offer.quantity, offer.price].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, MAX_RESULTS);
}

/** Manufacturer part numbers compared without punctuation: "ADH1100-380S50B-4LI" == "ADH1100380S50B4LI". */
export const mpnKey = (value) => clean(value).toUpperCase().replace(/[^A-Z0-9]/g, "");

const intOrNull = (value) => {
  const n = Number(String(value ?? "").replace(/[^0-9.-]/g, ""));
  return String(value ?? "").trim() !== "" && Number.isFinite(n) ? n : null;
};

/**
 * One structured row per distributor listing (stock, inbound, lead time,
 * lifecycle, MOQ, price breaks) — the chat stock answer is built from these.
 */
async function mouserListings(query, env) {
  const key = clean(env.MOUSER_API_KEY);
  if (!key) return [];
  const response = await fetch(`https://api.mouser.com/api/v1/search/keyword?apiKey=${encodeURIComponent(key)}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(TIMEOUT),
    body: JSON.stringify({ SearchByKeywordRequest: { keyword: query, records: MAX_RESULTS, startingRecord: 0, searchOptions: "", responseGroup: "None" } }),
  });
  if (!response.ok) throw new Error(`Mouser returned ${response.status}`);
  const data = await response.json();
  return (data.SearchResults?.Parts || []).map((item) => ({
    distributor: "Mouser",
    manufacturerPartNumber: clean(item.ManufacturerPartNumber),
    manufacturer: clean(item.Manufacturer),
    description: clean(item.Description),
    packaging: clean((item.ProductAttributes || []).filter((a) => /packaging/i.test(a?.AttributeName || "")).map((a) => a.AttributeValue).join(", ")),
    distributorPartNumber: clean(item.MouserPartNumber),
    inStock: intOrNull(item.AvailabilityInStock),
    onOrder: (item.AvailabilityOnOrder || [])
      .map((o) => ({ quantity: intOrNull(o.Quantity), date: clean(o.Date).slice(0, 10) }))
      .filter((o) => o.quantity),
    factoryStock: intOrNull(item.FactoryStock),
    leadTime: clean(item.LeadTime),
    lifecycle: clean(item.LifecycleStatus),
    minimumOrder: intOrNull(item.Min),
    orderMultiple: intOrNull(item.Mult),
    availabilityText: clean(item.Availability),
    priceBreaks: (item.PriceBreaks || [])
      .map((t) => ({ quantity: Number(t.Quantity || 1), price: price(t.Price), currency: clean(t.Currency) || "USD" }))
      .filter((t) => Number.isFinite(t.price)),
    url: clean(item.ProductDetailUrl),
    source: "supplier_api",
  }));
}

function listingAvailabilityText(l) {
  if (l.inStock != null) return `${l.inStock} in stock`;
  return l.availabilityText || "Availability not published";
}

function listingsToOffers(listings) {
  return uniqueOffers(listings.flatMap((l) => l.priceBreaks.map((t) => ({
    distributor: l.distributor, manufacturerPartNumber: l.manufacturerPartNumber, manufacturer: l.manufacturer,
    quantity: t.quantity, price: t.price, currency: t.currency,
    availability: listingAvailabilityText(l), url: l.url, source: l.source,
  }))));
}

async function digiKeyToken(env) {
  const id = clean(env.DIGIKEY_CLIENT_ID), secret = clean(env.DIGIKEY_CLIENT_SECRET);
  if (!id || !secret) return "";
  const response = await fetch("https://api.digikey.com/v1/oauth2/token", {
    method: "POST", signal: AbortSignal.timeout(TIMEOUT),
    headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  if (!response.ok) throw new Error(`DigiKey auth returned ${response.status}`);
  return clean((await response.json()).access_token);
}

async function digiKeyListings(query, env) {
  const id = clean(env.DIGIKEY_CLIENT_ID), token = await digiKeyToken(env);
  if (!id || !token) return [];
  const currency = clean(env.MARKET_PRICING_CURRENCY) || "USD";
  const response = await fetch("https://api.digikey.com/products/v4/search/keyword", {
    method: "POST", signal: AbortSignal.timeout(TIMEOUT),
    headers: { Authorization: `Bearer ${token}`, "X-DIGIKEY-Client-Id": id, "X-DIGIKEY-Locale-Site": clean(env.DIGIKEY_SITE) || "US", "X-DIGIKEY-Locale-Language": "en", "X-DIGIKEY-Locale-Currency": currency, "Content-Type": "application/json" },
    body: JSON.stringify({ Keywords: query, RecordCount: MAX_RESULTS, RecordStartPosition: 0 }),
  });
  if (!response.ok) throw new Error(`DigiKey returned ${response.status}`);
  const data = await response.json();
  return (data.Products || []).map((item) => ({
    distributor: "DigiKey",
    manufacturerPartNumber: clean(item.ManufacturerProductNumber),
    manufacturer: clean(item.Manufacturer?.Name),
    description: clean(item.Description?.ProductDescription || item.Description?.DetailedDescription),
    packaging: clean(item.ProductVariations?.[0]?.PackageType?.Name),
    distributorPartNumber: clean(item.ProductVariations?.[0]?.DigiKeyProductNumber),
    inStock: intOrNull(item.QuantityAvailable),
    onOrder: [],
    factoryStock: null,
    leadTime: item.ManufacturerLeadWeeks ? `${clean(item.ManufacturerLeadWeeks)} weeks` : "",
    lifecycle: clean(item.ProductStatus?.Status),
    minimumOrder: intOrNull(item.ProductVariations?.[0]?.MinimumOrderQuantity),
    orderMultiple: null,
    availabilityText: "",
    priceBreaks: (item.StandardPricing || item.ProductVariations?.[0]?.StandardPricing || [])
      .map((t) => ({ quantity: Number(t.BreakQuantity || 1), price: price(t.UnitPrice), currency }))
      .filter((t) => Number.isFinite(t.price)),
    url: clean(item.ProductUrl),
    source: "supplier_api",
  }));
}

// The public AE stock dialog is dynamically rendered and varies by deployment.
// Configure its approved JSON endpoint when known; the HTML mode is deliberately
// best effort and never invents a quantity if the page contains no stock row.
function stockUrl(query, env) {
  const template = clean(env.AE_STOCK_ENDPOINT_TEMPLATE || env.AE_STOCK_URL_TEMPLATE);
  return template ? template.replace("{partNumber}", encodeURIComponent(query)) : "";
}
function text(html) { return clean(html).replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " "); }
async function aeStock(query, env) {
  const url = stockUrl(query, env);
  if (!url) return [];
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), headers: { Accept: "application/json, text/html;q=0.9", "User-Agent": "AE-Market-Pricing/1.0" } });
  if (!response.ok) throw new Error(`Advanced Energy stock source returned ${response.status}`);
  if ((response.headers.get("content-type") || "").includes("application/json")) {
    const data = await response.json(), items = Array.isArray(data) ? data : data.items || data.results || data.stock || [];
    return items.slice(0, MAX_RESULTS).map((item) => ({ distributor: clean(item.distributor) || "Advanced Energy", manufacturerPartNumber: clean(item.partNumber || item.mpn) || query, availability: clean(item.availability) || (item.quantity != null ? `${item.quantity} available` : "Availability not published"), url: clean(item.url) || url, source: "ae_stock_endpoint" }));
  }
  const rows = (await response.text()).match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  return rows.map(text).filter((row) => row.toLowerCase().includes(query.toLowerCase())).map((row) => {
    const quantity = row.match(/(?:availability|in stock)\s*:?\s*(\d[\d,]*)/i)?.[1];
    return quantity ? { distributor: "Advanced Energy", manufacturerPartNumber: query, availability: `${quantity.replace(/,/g, "")} available`, url, source: "ae_stock_page" } : null;
  }).filter(Boolean).slice(0, MAX_RESULTS);
}

export function configuredMarketProviders(env = process.env) {
  return [
    clean(env.MOUSER_API_KEY) && "Mouser",
    clean(env.DIGIKEY_CLIENT_ID) && clean(env.DIGIKEY_CLIENT_SECRET) && "DigiKey",
    (clean(env.AE_STOCK_ENDPOINT_TEMPLATE) || clean(env.AE_STOCK_URL_TEMPLATE)) && "Advanced Energy stock",
  ].filter(Boolean);
}

export async function getMarketAvailability(partNumber, env = process.env) {
  const query = part(partNumber);
  if (!query) return { partNumber: "", offers: [], stock: [], listings: [], providerErrors: [], enabledProviders: [] };
  const tasks = [
    ["Mouser", clean(env.MOUSER_API_KEY) ? mouserListings(query, env) : null],
    ["DigiKey", clean(env.DIGIKEY_CLIENT_ID) && clean(env.DIGIKEY_CLIENT_SECRET) ? digiKeyListings(query, env) : null],
    ["Advanced Energy stock", stockUrl(query, env) ? aeStock(query, env) : null],
  ].filter(([, task]) => task);
  const settled = await Promise.allSettled(tasks.map(([, task]) => task));
  const results = settled.map((result) => (result.status === "fulfilled" ? result.value : []));
  // Mouser / DigiKey return structured listings; the AE stock source returns plain stock rows.
  const listings = results.flatMap((rows, i) => (tasks[i][0] === "Advanced Energy stock" ? [] : rows));
  const stock = results.flatMap((rows, i) => (tasks[i][0] === "Advanced Energy stock" ? rows : []));
  return {
    partNumber: query,
    offers: listingsToOffers(listings),
    stock,
    listings,
    providerErrors: settled.flatMap((result, index) => result.status === "rejected" ? [`${tasks[index][0]}: ${result.reason?.message || "request failed"}`] : []),
    enabledProviders: tasks.map(([name]) => name), checkedAt: new Date().toISOString(),
  };
}

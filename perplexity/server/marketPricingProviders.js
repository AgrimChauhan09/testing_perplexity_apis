import { Buffer } from "node:buffer";

// Distributor APIs return at most 50 records per search; show everything they return.
const MAX_RESULTS = 50;
const TIMEOUT = 8000;
const clean = (value) => String(value ?? "").trim();
const part = (value) => clean(value).replace(/\s+/g, "");
const price = (value) => {
  const parsed = typeof value === "number" ? value : Number(String(value ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
};

function uniqueOffers(offers) {
  const seen = new Set();
  // Cap PER DISTRIBUTOR: a global cap of 5 let Mouser's five price breaks fill the list
  // and DigiKey (20 in stock for NGB250S12K) never reached the AE widget.
  const perDistributor = new Map();
  return offers.filter((offer) => {
    if (!offer || !Number.isFinite(offer.price)) return false;
    const key = [offer.distributor, offer.manufacturerPartNumber, offer.quantity, offer.price].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    const n = perDistributor.get(offer.distributor) || 0;
    if (n >= MAX_RESULTS) return false;
    perDistributor.set(offer.distributor, n + 1);
    return true;
  });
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

/**
 * "exact" (same MPN without punctuation: MAX708SEUA+ = MAX708SEUA), "suffix variant"
 * (packaging / RoHS / ordering suffix: P87C51RD2BA → P87C51RD2BA,512, AM27C256-55PC →
 * AM27C256-55PC-G) or null (a different part).
 */
/** Safe normalisation for EXACT identity: case, spaces and separators only — "+" (RoHS) stays. */
export const exactMpnKey = (value) => clean(value).toUpperCase().replace(/[\s\-_/.,#]/g, "");

export function mpnMatch(listingMpn = "", query = "") {
  const a = mpnKey(listingMpn);
  const q = mpnKey(query);
  if (!a || !q) return null;
  if (exactMpnKey(listingMpn) === exactMpnKey(query)) return "exact";
  if (a === q) return "suffix variant"; // differs only by "+" (RoHS) or similar marks
  if (a.startsWith(q) && a.length - q.length <= 5) return "suffix variant";
  if (q.startsWith(a) && q.length - a.length <= 3 && a.length >= 6) return "suffix variant";
  return null;
}

const money = (n, cur = "USD") => (Number.isFinite(n) ? `${cur === "USD" ? "$" : `${cur} `}${n < 1 ? n.toFixed(4) : n.toFixed(2)}` : "");

/**
 * One fixed row per supplier: Supplier | Exact MPN matched | Stock | Unit price @1 (lowest
 * break) | Price breaks | Lead time | Link | Match status — "No exact MPN match" instead of
 * an unrelated part, so every requested supplier is always shown.
 */
/**
 * What differs between the requested MPN and a variant ("PEF24624E" vs "PEF 24624 E V2.2-G"
 * → version suffix "V2.2-G"; "DM54165J/883" vs "DM54165J/B" → screening "/B" vs "/883").
 */
export function suffixDifference(requested = "", variant = "") {
  const a = mpnKey(requested);
  const b = mpnKey(variant);
  let n = 0;
  while (n < Math.min(a.length, b.length) && a[n] === b[n]) n++;
  // Suffixes as written ("V2.1", "V2.2-G"), not the punctuation-free key ("V21").
  const rawTail = (raw, keyLen) => {
    let seen = 0;
    const s = clean(raw);
    for (let i = 0; i < s.length; i++) {
      if (/[A-Za-z0-9]/.test(s[i])) seen++;
      if (seen === keyLen) return s.slice(i + 1).replace(/^[\s\-_/.,#]+/, "");
    }
    return keyLen === 0 ? s : "";
  };
  const want = rawTail(requested, n) || a.slice(n);
  const got = rawTail(variant, n) || b.slice(n);
  const raw = `${clean(variant)} ${got}`;
  const kind = /V\d/i.test(got) || /\bV\d/i.test(clean(variant))
    ? "version / revision"
    : /883|QML|MIL|^B$|\/B\b/i.test(`${want} ${got} ${clean(variant)}`)
      ? "screening / qualification"
      : /^(?:G|Z|PBF|LF|E\d?)$|\+$/i.test(got) || /\+$/.test(clean(variant))
        ? "RoHS / lead-free"
        : /^(?:T|TR|R\d*|REEL\d*|T\d+)$/i.test(got)
          ? "packaging (tape & reel / tray)"
          : "ordering / package code";
  return {
    requestedSuffix: want || "(none)",
    variantSuffix: got || (raw.includes("+") ? "+" : "(none)"),
    kind,
    text: `${clean(variant)} vs requested ${clean(requested)} — ${kind} suffix "${got || "(none)"}"${want ? ` (requested has "${want}")` : ""}`,
  };
}

const NA = "Not available";
function rowFromListing(supplier, l, requested) {
  const breaks = [...(l.priceBreaks || [])].sort((a, b) => a.quantity - b.quantity);
  return {
    supplier,
    mpn: l.manufacturerPartNumber,
    stock: l.inStock != null ? l.inStock : null,
    stockText: l.inStock != null ? `${l.inStock} in stock` : l.availabilityText || NA,
    unitPrice: breaks[0] ? `${money(breaks[0].price, breaks[0].currency)}${breaks[0].quantity > 1 ? ` (min ${breaks[0].quantity})` : ""}` : NA,
    // Every break, full values — never cut mid-number.
    priceBreaks: breaks.length ? breaks.map((t) => `${t.quantity}+: ${money(t.price, t.currency)}`).join("; ") : NA,
    leadTime: l.leadTime && !/^0\s*(?:days?|weeks?)$/i.test(l.leadTime) ? l.leadTime : NA,
    url: l.url || "",
    ...(l.matchStatus !== "exact" ? { difference: suffixDifference(requested, l.manufacturerPartNumber).text } : {}),
  };
}

/**
 * Main row = the EXACT requested MPN only ("No exact MPN match" otherwise). Suffix / version
 * variants (DigiKey "PEF 24624 E V2.2-G" for PEF24624E) go to `variants` — shown in a
 * separate "Closest variant pricing — not exact requested MPN" section, never as exact.
 */
export function supplierRow(supplier, listings = [], settled = null, requested = "") {
  if (settled?.status === "rejected") return { supplier, matchStatus: "Lookup failed", note: settled.reason?.message || "request failed", variants: [] };
  const byStock = (x, y) => (y.inStock || 0) - (x.inStock || 0);
  const exact = listings.filter((l) => l.matchStatus === "exact").sort(byStock)[0];
  const variants = listings.filter((l) => l.matchStatus !== "exact").sort(byStock).map((l) => ({ ...rowFromListing(supplier, l, requested), matchStatus: "Variant — not exact requested MPN" }));
  if (!exact) return { supplier, matchStatus: "No exact MPN match", variants };
  return { ...rowFromListing(supplier, exact, requested), matchStatus: "Exact", variants };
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
  // Keyword search returns anything sharing a token ("AM27C256-55PC" → JT06A-22-55PC
  // connectors, "N87C196KC-20" → H8196KDCA): only the same MPN (or a packaging / RoHS
  // suffix of it) is a listing of the asked part.
  const listings = results
    .flatMap((rows, i) => (tasks[i][0] === "Advanced Energy stock" ? [] : rows))
    .map((l) => ({ ...l, matchStatus: mpnMatch(l.manufacturerPartNumber, query) }))
    .filter((l) => l.matchStatus);
  const stock = results.flatMap((rows, i) => (tasks[i][0] === "Advanced Energy stock" ? rows : []));
  const suppliers = tasks
    .filter(([name]) => name !== "Advanced Energy stock")
    .map(([name], i) => supplierRow(name, listings.filter((l) => l.distributor === name), settled[tasks.findIndex(([n]) => n === name)], query));
  return {
    partNumber: query,
    offers: listingsToOffers(listings),
    stock,
    listings,
    suppliers,
    providerErrors: settled.flatMap((result, index) => result.status === "rejected" ? [`${tasks[index][0]}: ${result.reason?.message || "request failed"}`] : []),
    enabledProviders: tasks.map(([name]) => name), checkedAt: new Date().toISOString(),
  };
}

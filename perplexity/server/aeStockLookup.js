/**
 * Live stock / price / lead-time answers for datasheet-RAG clients (AE, Miller, SEI).
 *
 * Datasheets never contain inventory, so "what is the stock of X" used to go to
 * Milvus RAG and come back as "the documentation does not provide stock
 * information". These turns are now answered from the official distributor
 * APIs in marketPricingProviders.js (Mouser, DigiKey; plus an approved AE
 * stock endpoint if AE_STOCK_ENDPOINT_TEMPLATE is configured).
 *
 * The reply is built in code, not by the LLM, so every quantity / price / date
 * shown is exactly what the distributor API returned at check time.
 * advancedenergy.com's own stock dialog is NOT scraped: its robots.txt
 * disallows /stock/stock-check-table and /stock/distributor-table.
 *
 * Kill switch: <PREFIX>_LIVE_STOCK=0 (AE_LIVE_STOCK=0 for all profiles).
 */
import { getMarketAvailability, mpnKey } from "./marketPricingProviders.js";
import { aeDocumentsForModel, resolveThreadModel } from "./aeConversation.js";
import { currentRagProfile, profileEnv } from "./ragProfile.js";

const COMMERCE_RE =
  /\b(stock|in[- ]?stock|inventory|availability|lead[- ]?times?|prices?|pricing|cost|costs|quote|buy|purchase|distributors?|on[- ]order|moq|minimum\s+order|cheap\w*|sast\w*|mehng\w*|digi[- ]?key|mouser|kharid\w*|daam|kitne\s+ka|kitna\s+stock|available\s+(?:to\s+(?:buy|order)|for\s+(?:purchase|order)|now|anywhere))\b/i;
// Datasheet questions that merely contain a commerce word stay on RAG.
const DOC_COMMERCE_RE =
  /\b(ordering\s+(?:information|info|code|codes|guide|table|options?)|order(?:ing)?\s+code|part\s+number(?:ing)?\s+(?:system|scheme|key|guide)|how\s+to\s+order\s+(?:the\s+)?(?:option|variant)|cost[- ]effective|low[- ]cost)\b/i;

export function liveStockEnabled(profile = currentRagProfile(), env = process.env) {
  return !/^(0|false|off|no)$/i.test(String(profileEnv("LIVE_STOCK", "1", profile, env)).trim());
}

/** "what is the stock of ADH1100-380S50B-4LI", "price and lead time?", "where can I buy LCM300Q" */
export function isStockOrPriceQuestion(text = "") {
  const q = String(text || "").trim();
  if (!q || q.length > 300) return false;
  if (DOC_COMMERCE_RE.test(q)) return false;
  return COMMERCE_RE.test(q);
}

const fmtInt = (n) => Number(n).toLocaleString("en-US");
// "USD 155.95", never "$155.95": the chat's markdown renderer reads "$…$" as inline math —
// the dollar signs vanished and the In stock / On order columns collapsed. Two decimals
// (DigiKey sends 160.442 / 150.6468); four only below 1 for cheap parts.
const fmtMoney = (p, currency = "USD") => {
  const n = Number(p);
  const digits = Math.abs(n) < 1 ? 4 : 2;
  return `${currency || "USD"} ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
};

function fmtDate(iso = "") {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

function fmtCheckedAt(iso) {
  const d = new Date(iso || Date.now());
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}, ${d
    .toISOString()
    .slice(11, 16)} UTC`;
}

function brandMatches(listing, profile) {
  const want = String(profile.brand || "").split(/\s+/)[0].toLowerCase();
  const got = String(listing.manufacturer || "").toLowerCase();
  return !want || !got || got.includes(want);
}

/** Listings for exactly this part (punctuation-insensitive), from this profile's brand. */
export function exactListings(result, partNumber, profile = currentRagProfile()) {
  const key = mpnKey(partNumber);
  const rows = (result?.listings || [])
    .filter((l) => mpnKey(l.manufacturerPartNumber) === key && brandMatches(l, profile))
    .map((l) => ({ ...l, leadTime: /^0\s*(days?|weeks?)?$/i.test(String(l.leadTime || "").trim()) ? "" : l.leadTime }));
  // Distributors sometimes return a second, empty listing for the same part
  // (e.g. the dashed spelling with no stock, price or inbound data) — drop it.
  const hasData = (l) => l.inStock != null || l.priceBreaks?.length || l.onOrder?.length || l.availabilityText;
  const withData = rows.filter(hasData);
  return withData.length ? withData : rows;
}

function priceCell(l) {
  if (!l.priceBreaks?.length) return "—";
  return [...l.priceBreaks]
    .sort((a, b) => a.quantity - b.quantity)
    .map((t) => `${fmtInt(t.quantity)}+: ${fmtMoney(t.price, t.currency)}`)
    .join(" · ");
}

function onOrderCell(l) {
  if (!l.onOrder?.length) return "—";
  return l.onOrder.map((o) => `${fmtInt(o.quantity)}${o.date ? ` (expected ${fmtDate(o.date)})` : ""}`).join(" · ");
}

function productPageFor(partNumber) {
  try {
    const { docs } = aeDocumentsForModel(partNumber);
    return docs.find((d) => d.productUrl)?.productUrl || "";
  } catch {
    return "";
  }
}

/** Orderable variants of a base / series part: "LCM300Q" → LCM300Q-T-1, LCM300Q-T-4 … */
export function variantListings(result, partNumber, profile = currentRagProfile()) {
  const key = mpnKey(partNumber);
  if (key.length < 4) return [];
  return (result?.listings || []).filter(
    (l) =>
      brandMatches(l, profile) &&
      mpnKey(l.manufacturerPartNumber).startsWith(key) &&
      mpnKey(l.manufacturerPartNumber) !== key &&
      (l.inStock != null || l.priceBreaks?.length || l.onOrder?.length)
  );
}

/**
 * Two tables instead of one cramped row per distributor (user, 2026-12-01):
 *  1. Stock & availability — distributor, part number, in stock, on order, lead time,
 *     lifecycle, MOQ (every listing, no cap);
 *  2. Price breaks — one row per order quantity, one column per listing, the lowest
 *     price of each row in bold. Many listings (variant searches) → long format instead.
 */
function listingLabel(l, rows) {
  const sameDist = rows.filter((r) => r.distributor === l.distributor).length > 1;
  return sameDist ? `${l.distributor} ${l.manufacturerPartNumber}` : l.distributor;
}

export function stockAndPriceTables(rows = [], { showPart = false } = {}) {
  const out = [];
  out.push("### Stock & availability", "");
  out.push("| Distributor | Part number | In stock | On order | Lead time | Lifecycle | MOQ |");
  out.push("|---|---|---|---|---|---|---|");
  for (const l of rows) {
    const dist = l.url ? `[${l.distributor}](${l.url})` : l.distributor;
    const stock = l.inStock != null ? (l.inStock > 0 ? fmtInt(l.inStock) : "0 — not in stock") : l.availabilityText || "Not published";
    const lead = /^0\s*(days?|weeks?)?$/i.test(String(l.leadTime || "").trim()) ? "" : l.leadTime;
    out.push(
      `| ${dist} | ${l.manufacturerPartNumber || "—"} | ${stock} | ${onOrderCell(l)} | ${lead || "Not published"} | ${l.lifecycle || "Not published"} | ${l.minimumOrder ? fmtInt(l.minimumOrder) : "Not published"} |`
    );
  }
  const priced = rows.filter((l) => l.priceBreaks?.length);
  out.push("", "### Price breaks (per unit)", "");
  if (!priced.length) {
    out.push("No distributor published a price for this part.");
    return out;
  }
  const qtys = [...new Set(priced.flatMap((l) => l.priceBreaks.map((t) => Number(t.quantity))))].sort((a, b) => a - b);
  if (priced.length <= 4) {
    out.push(`| Order quantity | ${priced.map((l) => listingLabel(l, priced)).join(" | ")} |`);
    out.push(`|---|${priced.map(() => "---").join("|")}|`);
    for (const q of qtys) {
      const cells = priced.map((l) => l.priceBreaks.find((t) => Number(t.quantity) === q) || null);
      const prices = cells.filter(Boolean).map((t) => t.price);
      const low = prices.length > 1 ? Math.min(...prices) : null;
      out.push(
        `| ${fmtInt(q)}+ | ${cells
          .map((t) => (t ? (low != null && t.price === low ? `**${fmtMoney(t.price, t.currency)}**` : fmtMoney(t.price, t.currency)) : "—"))
          .join(" | ")} |`
      );
    }
    if (priced.length > 1) out.push("", "*Bold = lowest price at that quantity. \"—\" = that distributor has no price break at this quantity (its previous break applies).*");
  } else {
    // Many listings (variants): one row per listing, one column per order quantity.
    // Up to 7 quantity columns (most common breaks); any other breaks in the last column.
    const freq = new Map();
    for (const l of priced) for (const t of l.priceBreaks) freq.set(Number(t.quantity), (freq.get(Number(t.quantity)) || 0) + 1);
    const cols = qtys.length <= 7 ? qtys : [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 7).map(([q]) => q).sort((a, b) => a - b);
    const other = qtys.length > cols.length;
    const low = new Map(cols.map((q) => [q, Math.min(...priced.map((l) => l.priceBreaks.find((t) => Number(t.quantity) === q)?.price).filter((v) => Number.isFinite(v)))]));
    out.push(`| Part number | Distributor | ${cols.map((q) => `${fmtInt(q)}+`).join(" | ")}${other ? " | Other breaks" : ""} |`);
    out.push(`|---|---|${cols.map(() => "---").join("|")}${other ? "|---" : ""}|`);
    for (const l of priced) {
      const cells = cols.map((q) => {
        const t = l.priceBreaks.find((x) => Number(x.quantity) === q);
        if (!t) return "—";
        const v = fmtMoney(t.price, t.currency);
        return t.price === low.get(q) && priced.length > 1 ? `**${v}**` : v;
      });
      const rest = other
        ? ` | ${l.priceBreaks.filter((t) => !cols.includes(Number(t.quantity))).sort((a, b) => a.quantity - b.quantity).map((t) => `${fmtInt(t.quantity)}+: ${fmtMoney(t.price, t.currency)}`).join(" · ") || "—"}`
        : "";
      out.push(`| ${l.manufacturerPartNumber} | ${l.distributor} | ${cells.join(" | ")}${rest} |`);
    }
    out.push("", "*Bold = lowest price in that quantity column. \"—\" = no price break at that quantity.*");
  }
  return out;
}

function stockTable(rows, { showPart = false } = {}) {
  const out = [];
  out.push(`| ${showPart ? "Part number | " : ""}Distributor | In stock | On order | Lead time | Price (per unit) | Status |`);
  out.push(`|${showPart ? "---|" : ""}---|---|---|---|---|---|`);
  for (const l of rows) {
    const dist = l.url ? `[${l.distributor}](${l.url})` : l.distributor;
    const stock = l.inStock != null ? fmtInt(l.inStock) : l.availabilityText || "not published";
    const status = [l.lifecycle, l.minimumOrder > 1 ? `MOQ ${fmtInt(l.minimumOrder)}` : ""].filter(Boolean).join(", ") || "—";
    const lead = /^0\s*(days?|weeks?)?$/i.test(String(l.leadTime || "").trim()) ? "" : l.leadTime;
    out.push(`| ${showPart ? `${l.manufacturerPartNumber} | ` : ""}${dist} | ${stock} | ${onOrderCell(l)} | ${lead || "—"} | ${priceCell(l)} | ${status} |`);
  }
  return out;
}

const DISTRIBUTOR_NAMES = [
  { name: "DigiKey", re: /\bdigi[\s-]?key\b/i },
  { name: "Mouser", re: /\bmouser\b/i },
  { name: "Arrow", re: /\barrow\b/i },
  { name: "Avnet", re: /\bavnet\b/i },
  { name: "Newark", re: /\bnewark|farnell\b/i },
];
const COMPARE_RE = /\b(compare|comparison|cheap\w*|lowest|best price|other (?:site|website|distributor)s?|baaki|baki|dusr\w*|doosr\w*|sast\w*|kahan|where)\b|\bvs\.?\b/i;

/** Lowest per-unit price of a listing at its smallest order quantity. */
function firstBreak(l) {
  return [...(l.priceBreaks || [])].sort((a, b) => a.quantity - b.quantity)[0] || null;
}

function listingLine(l) {
  const fb = firstBreak(l);
  const stock = l.inStock != null ? `${fmtInt(l.inStock)} in stock` : "stock not published";
  const priceTxt = fb ? `${fmtMoney(fb.price, fb.currency)} each at ${fmtInt(fb.quantity)}+` : "no price published";
  const moq = l.minimumOrder > 1 ? `, MOQ ${fmtInt(l.minimumOrder)}` : "";
  return `**${l.manufacturerPartNumber}** — ${stock}, ${priceTxt}${moq}${l.distributorPartNumber ? ` (SKU ${l.distributorPartNumber})` : ""}${l.url ? ` · [buy](${l.url})` : ""}`;
}

/**
 * Cross-questions about one distributor or a comparison ("DigiKey pe price kya
 * hai aur Mouser pe?", "which site is cheapest?"): a short per-distributor
 * summary from the same API rows, above the full table.
 */
export function distributorFocusLines(question = "", rows = []) {
  const named = DISTRIBUTOR_NAMES.filter((d) => d.re.test(question)).map((d) => d.name);
  const compare = COMPARE_RE.test(question);
  if (!rows.length || (!named.length && !compare)) return [];
  const out = [];
  const byDist = new Map();
  for (const l of rows) {
    if (!byDist.has(l.distributor)) byDist.set(l.distributor, []);
    byDist.get(l.distributor).push(l);
  }
  for (const name of named) {
    const list = byDist.get(name);
    if (!list) out.push(`- **${name}:** not connected / no listing returned for this part.`);
    else for (const l of list) out.push(`- **${name}:** ${listingLine(l)}`);
  }
  const others = [...byDist.keys()].filter((d) => !named.includes(d));
  if (!named.length) {
    for (const [d, list] of byDist) for (const l of list) out.push(`- **${d}:** ${listingLine(l)}`);
  } else if (others.length) {
    for (const d of others) for (const l of byDist.get(d)) out.push(`- **${d}** (for comparison): ${listingLine(l)}`);
  }
  if (compare || named.length > 1 || (named.length && others.length)) {
    const priced = rows.filter((l) => firstBreak(l));
    const inStockPriced = priced.filter((l) => l.inStock > 0);
    const pool = inStockPriced.length ? inStockPriced : priced;
    if (pool.length) {
      const best = pool.reduce((a, b) => (firstBreak(a).price <= firstBreak(b).price ? a : b));
      const fb = firstBreak(best);
      out.push(
        "",
        `**Lowest listed unit price${inStockPriced.length ? " (in stock)" : ""}:** ${best.distributor} — ${best.manufacturerPartNumber} at ${fmtMoney(fb.price, fb.currency)} (${fmtInt(fb.quantity)}+). Compare at your order quantity: price breaks differ per distributor.`
      );
    }
  }
  return out.length ? [...(named.length ? [] : ["**By distributor:**"]), ...out, ""] : [];
}

/**
 * Order quantity asked in the question: "cost of 200", "200 units", "qty 5k",
 * "price for 1,000 pcs". Digits inside part numbers (CSR2010FKR250), ratings
 * (1 W, 25 °C, 5%) and years are ignored.
 */
export function parseOrderQuantity(question = "", partNumber = "") {
  let q = String(question || "");
  if (partNumber) q = q.split(partNumber).join(" ");
  // drop tokens that mix letters and digits (part numbers / codes)
  q = q.replace(/\b(?=[A-Za-z0-9./-]*[A-Za-z])(?=[A-Za-z0-9./-]*\d)[A-Za-z0-9./-]+\b/g, (t) => (/^\d[\d,.]*\s*k$/i.test(t) ? t : " "));
  const UNIT_AFTER = /^\s*(?:units?|pcs?|pieces?|nos?|qty|quantity|parts?|reels?)\b/i;
  const NOT_QTY_AFTER = /^\s*(?:%|°|º|deg|v\b|volts?|w\b|watts?|a\b|amps?|ohms?|Ω|m?Ω|ppm|days?|weeks?|years?|hrs?|hours?|mm|\$|usd|dollars?|rs|inr)/i;
  const CUE_BEFORE = /(?:\b(?:of|for|buy|buying|order|ordering|qty|quantity|need|want|purchase|chahiye|lena|lene)\s*:?\s*)$/i;
  let best = null;
  for (const m of q.matchAll(/(\d{1,3}(?:,\d{3})+|\d+)(\s*k\b)?/gi)) {
    const n = Number(m[1].replace(/,/g, "")) * (m[2] ? 1000 : 1);
    if (!Number.isFinite(n) || n < 1 || n > 50_000_000) continue;
    const after = q.slice(m.index + m[0].length);
    const before = q.slice(0, m.index);
    if (/[$₹€]\s*$/.test(before) || NOT_QTY_AFTER.test(after)) continue;
    // size / case codes ("2512 size", "case 0603") are not quantities
    if (/^\s*(?:size|case|package|series|type|code|footprint)\b/i.test(after) || /\b(?:size|case|package)\s*$/i.test(before)) continue;
    if (/^(19|20)\d{2}$/.test(m[1]) && !UNIT_AFTER.test(after)) continue;
    const score = (UNIT_AFTER.test(after) ? 2 : 0) + (CUE_BEFORE.test(before) ? 1 : 0) + (m[2] ? 1 : 0);
    if (!best || score > best.score) best = { n, score };
  }
  return best && (best.score > 0 || /\b(cost|price|daam|kitna|total|how much)\b/i.test(q)) ? best.n : null;
}

/** Price for `qty` units of one listing: the break that applies, total, MOQ / stock notes. */
export function quoteForQuantity(l, qty) {
  const breaks = [...(l.priceBreaks || [])].filter((t) => Number.isFinite(t.price)).sort((a, b) => a.quantity - b.quantity);
  if (!breaks.length) return null;
  const moq = Math.max(l.minimumOrder || 0, breaks[0].quantity || 1);
  const mult = l.orderMultiple > 1 ? l.orderMultiple : 1;
  let orderQty = Math.max(qty, moq);
  if (orderQty % mult) orderQty = Math.ceil(orderQty / mult) * mult;
  const tier = [...breaks].reverse().find((t) => t.quantity <= orderQty) || breaks[0];
  const total = orderQty * tier.price;
  // A higher break can make a bigger order cheaper in total ("buy 250, pay less than for 200").
  const next = breaks.find((t) => t.quantity > orderQty && t.quantity * t.price < total);
  return {
    listing: l,
    qty,
    orderQty,
    unit: tier.price,
    currency: tier.currency || "USD",
    breakQty: tier.quantity,
    total,
    belowMoq: qty < moq,
    moq,
    short: l.inStock != null && l.inStock < orderQty,
    cheaperAt: next ? { quantity: next.quantity, unit: next.price, total: next.quantity * next.price } : null,
  };
}

/** "## Cost for N units" section, cheapest first, limited to named distributors when asked. */
export function quantityCostLines(question = "", rows = [], qty) {
  if (!qty || !rows.length) return [];
  const named = DISTRIBUTOR_NAMES.filter((d) => d.re.test(question)).map((d) => d.name);
  const quotes = rows.map((l) => quoteForQuantity(l, qty)).filter(Boolean);
  if (!quotes.length) return [];
  const focus = named.length ? quotes.filter((x) => named.includes(x.listing.distributor)) : quotes;
  const shown = (focus.length ? focus : quotes).sort((a, b) => a.total - b.total);
  const buyable = shown.filter((x) => !x.belowMoq && !x.short);
  const best = buyable[0] || shown[0];
  const out = [];
  const money = (v, c) => fmtMoney(Math.round(v * 10000) / 10000, c);
  const lead =
    best.belowMoq
      ? `**${fmtInt(qty)} units** is below the minimum order at ${best.listing.distributor} (MOQ ${fmtInt(best.moq)}); the smallest order there is ${fmtInt(best.orderQty)} units at ${money(best.unit, best.currency)} each = **${money(best.total, best.currency)}**.`
      : `**${fmtInt(qty)} units of ${best.listing.manufacturerPartNumber}** cost **${money(best.total, best.currency)}** at ${best.listing.distributor} (${money(best.unit, best.currency)} each at the ${fmtInt(best.breakQty)}+ price break)${best.short ? ` — but only ${fmtInt(best.listing.inStock)} are in stock` : ""}.`;
  out.push(lead, "");
  out.push(`## Cost for ${fmtInt(qty)} units`);
  out.push("| Distributor | Part number | Order qty | Unit price | Total | Note |", "|---|---|---|---|---|---|");
  for (const x of shown) {
    const notes = [];
    if (x.belowMoq) notes.push(`MOQ ${fmtInt(x.moq)} — minimum order priced`);
    else if (x.orderQty !== qty) notes.push(`order multiple — rounded to ${fmtInt(x.orderQty)}`);
    if (x.short) notes.push(`only ${fmtInt(x.listing.inStock)} in stock`);
    if (x.cheaperAt) notes.push(`${fmtInt(x.cheaperAt.quantity)} pcs cost less in total (${money(x.cheaperAt.total, x.currency)})`);
    out.push(
      `| ${x.listing.url ? `[${x.listing.distributor}](${x.listing.url})` : x.listing.distributor} | ${x.listing.manufacturerPartNumber} | ${fmtInt(x.orderQty)} | ${money(x.unit, x.currency)} | **${money(x.total, x.currency)}** | ${notes.join("; ") || (x === best ? (best === shown[0] ? "lowest total" : "lowest total with enough stock") : "—")} |`
    );
  }
  if (named.length && focus.length && focus.length < quotes.length) {
    const others = quotes.filter((x) => !named.includes(x.listing.distributor)).sort((a, b) => a.total - b.total);
    const o = others[0];
    if (o) out.push("", `For comparison, ${o.listing.distributor}: ${fmtInt(o.orderQty)} units at ${money(o.unit, o.currency)} each = ${money(o.total, o.currency)}${o.belowMoq ? ` (MOQ ${fmtInt(o.moq)})` : ""}.`);
  }
  out.push("", "*Totals = order quantity × the unit price of the applicable price break, before tax, duties and shipping.*", "");
  return out;
}

/** Deterministic markdown answer from a getMarketAvailability() result. */
export function buildStockAnswer(partNumber, result, profile = currentRagProfile(), { productUrl = "", question = "" } = {}) {
  const exact = exactListings(result, partNumber, profile);
  const checked = fmtCheckedAt(result?.checkedAt);
  const providers = (result?.enabledProviders || []).filter((p) => p !== "Advanced Energy stock");
  const brandPage = productUrl || profile.siteUrl;
  const out = [];
  const variants = exact.length ? [] : variantListings(result, partNumber, profile);

  if (variants.length) {
    const inStock = variants.filter((l) => l.inStock > 0);
    out.push(...quantityCostLines(question, variants, parseOrderQuantity(question, partNumber)));
    out.push(
      `**${partNumber}** is sold as orderable variants. ${
        inStock.length
          ? `${inStock.length} of the ${variants.length} variants listed by the connected distributors are **in stock**:`
          : `None of the ${variants.length} variants listed by the connected distributors is in stock right now:`
      }`,
      ""
    );
    out.push(...distributorFocusLines(question, variants));
    out.push(`## Live distributor stock`, `*Checked ${checked}*`, "");
    out.push(...stockAndPriceTables(variants, { showPart: true }));
    out.push(
      "",
      `Distributor searches return a limited number of variants; ask for a full part number (e.g. **${variants[0].manufacturerPartNumber}**) for its exact stock, or see all variants on the [${profile.brand} ${productUrl ? "product page" : "website"}](${brandPage}).`
    );
  } else if (!exact.length) {
    out.push(
      `I could not find **${partNumber}** at the connected distributors (${providers.join(", ") || "none configured"}) as of ${checked}.`
    );
    const near = (result?.listings || []).filter((l) => brandMatches(l, profile));
    if (near.length) {
      out.push("", "Closest listings returned:");
      for (const l of near) out.push(`- **${l.manufacturerPartNumber}** — ${l.distributor}: ${l.inStock != null ? `${fmtInt(l.inStock)} in stock` : "stock not published"}${l.url ? ` · [view](${l.url})` : ""}`);
    }
    out.push("", `Check the part number, or ask ${profile.brand} for availability: [${profile.brand} ${productUrl ? "product page" : "products"}](${brandPage}).`);
  } else {
    const total = exact.reduce((s, l) => s + (l.inStock || 0), 0);
    const inbound = exact.flatMap((l) => l.onOrder || []).reduce((s, o) => s + (o.quantity || 0), 0);
    const lead = exact.map((l) => l.leadTime).find(Boolean);
    const headline =
      total > 0
        ? `**${partNumber}** is **in stock** — ${exact
            .filter((l) => l.inStock > 0)
            .map((l) => `${fmtInt(l.inStock)} at ${l.distributor}`)
            .join(", ")}${exact.filter((l) => l.inStock > 0).length > 1 ? ` (${fmtInt(total)} in total)` : ""}.${
            exact.some((l) => !(l.inStock > 0)) ? ` Not in stock at: ${exact.filter((l) => !(l.inStock > 0)).map((l) => l.distributor).join(", ")}.` : ""
          }`
        : `**${partNumber}** is **not in stock** at the connected distributors right now${inbound ? ` — ${fmtInt(inbound)} unit${inbound === 1 ? "" : "s"} on order` : ""}${lead ? `; factory lead time ${lead}` : ""}.`;
    // "how much for 200?" → computed cost first; the headline / focus lines would repeat the last answer.
    const cost = quantityCostLines(question, exact, parseOrderQuantity(question, partNumber));
    if (cost.length) out.push(...cost);
    else out.push(headline, "", ...distributorFocusLines(question, exact));
    out.push(`## Live distributor stock`, `*Checked ${checked}*`, "");
    out.push(...stockAndPriceTables(exact));
    out.push("");
    out.push(
      `Stock and prices change constantly; figures are exactly what the distributor APIs reported at check time. Other authorised ${profile.brand} distributors may hold stock — see the [${profile.brand} ${productUrl ? "product page" : "website"}](${brandPage}) (Buy / Check stock) or request a quote there.`
    );
  }
  if (result?.providerErrors?.length) {
    out.push("", `> Some distributors could not be checked: ${result.providerErrors.join("; ")}.`);
  }
  return out.join("\n");
}

// Full orderable part numbers: "ADH1100-380S50B-4LI", "CSV2000BP-3", "LCM300Q".
// aeModelMentions() caps dash segments at 6 chars (enough for series-level
// RAG) and would cut ADH1100-380S50B-4LI to the series "ADH1100".
const MPN_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9./-]*[A-Za-z0-9]/g;

function messageText(m) {
  if (typeof m?.content === "string") return m.content;
  if (Array.isArray(m?.content)) return m.content.map((c) => c?.text || "").join(" ");
  return "";
}

/** Longest token that contains the series named in the text (keeps the full orderable code). */
export function fullPartNumberIn(text = "") {
  const series = resolveThreadModel(text, []);
  if (!series) return "";
  const sKey = mpnKey(series);
  let best = series;
  for (const m of String(text).matchAll(MPN_TOKEN_RE)) {
    const tok = m[0].replace(/[./-]+$/, "");
    if (/[A-Za-z]/.test(tok) && /\d/.test(tok) && mpnKey(tok).startsWith(sKey) && tok.length > best.length) best = tok;
  }
  return best;
}

/** Part number from this turn, else the most recent one in the thread (user turns first). */
export function resolveStockPartNumber(userQuery = "", messages = []) {
  const now = fullPartNumberIn(userQuery);
  if (now) return now;
  const prior = Array.isArray(messages) ? messages.slice(0, -1) : [];
  for (const role of ["user", "assistant"]) {
    for (let i = prior.length - 1; i >= 0; i--) {
      if (prior[i]?.role !== role) continue;
      const found = fullPartNumberIn(
        messageText(prior[i]).replace(/\n(?:#{1,3}\s*)?(?:Official sources|Related questions|Sources|Live distributor stock)\s*\n[\s\S]*$/i, "")
      );
      if (found) return found;
    }
  }
  return "";
}

/**
 * Returns { reply, partNumber } for a stock / price turn, or null when the turn
 * is not a commerce question (caller continues with RAG).
 */
export async function answerAeStockTurn(userQuery = "", messages = [], { env = process.env, lookup = getMarketAvailability } = {}) {
  const profile = currentRagProfile();
  if (!liveStockEnabled(profile, env)) return null;
  // "and for 5000 pcs?" right after a stock answer is a quantity follow-up.
  const prevAssistant = Array.isArray(messages) ? [...messages.slice(0, -1)].reverse().find((m) => m?.role === "assistant") : null;
  const quantityFollowUp =
    parseOrderQuantity(userQuery) != null && /Live distributor stock|## Cost for [\d,]+ units/.test(messageText(prevAssistant));
  if (!isStockOrPriceQuestion(userQuery) && !quantityFollowUp) return null;
  const partNumber = resolveStockPartNumber(userQuery, messages);
  // "Can I buy AE products directly online?", "how do I get a quote / find a distributor?"
  // are purchasing-policy questions (site pages), not a stock check missing its part number.
  if (!partNumber && !quantityFollowUp && !/\b(?:stock|in[- ]?stock|inventory|lead[- ]?times?|prices?|pricing|costs?|availability|moq|on[- ]order|daam|kitna|kitne|mehng\w*|sast\w*)\b/i.test(userQuery)) return null;
  if (!partNumber) {
    return {
      partNumber: "",
      reply: `Which ${profile.brand} part number should I check? For example ${profile.exampleModels} — I will look up live distributor stock, lead time and price.`,
    };
  }
  let result;
  try {
    result = await lookup(partNumber, env);
  } catch (e) {
    result = { listings: [], providerErrors: [e?.message || "lookup failed"], enabledProviders: [], checkedAt: new Date().toISOString() };
  }
  if (!result?.enabledProviders?.length && !result?.providerErrors?.length) {
    return {
      partNumber,
      reply: `Live stock lookup is not configured on this server (no distributor API keys). Please check availability for **${partNumber}** on the [${profile.brand} website](${profile.siteUrl}).`,
    };
  }
  return { partNumber, reply: buildStockAnswer(partNumber, result, profile, { productUrl: productPageFor(partNumber), question: userQuery }) };
}

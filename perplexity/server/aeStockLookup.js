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
  /\b(stock|in[- ]?stock|inventory|availability|lead[- ]?times?|prices?|pricing|cost|costs|quote|buy|purchase|distributors?|on[- ]order|moq|minimum\s+order|kharid\w*|daam|kitne\s+ka|kitna\s+stock|available\s+(?:to\s+(?:buy|order)|for\s+(?:purchase|order)|now|anywhere))\b/i;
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
const fmtMoney = (p, currency = "USD") =>
  `${currency === "USD" ? "$" : ""}${Number(p).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}${currency === "USD" ? "" : ` ${currency}`}`;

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
  return l.priceBreaks
    .slice(0, 4)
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

/** Deterministic markdown answer from a getMarketAvailability() result. */
export function buildStockAnswer(partNumber, result, profile = currentRagProfile(), { productUrl = "" } = {}) {
  const exact = exactListings(result, partNumber, profile);
  const checked = fmtCheckedAt(result?.checkedAt);
  const providers = (result?.enabledProviders || []).filter((p) => p !== "Advanced Energy stock");
  const brandPage = productUrl || profile.siteUrl;
  const out = [];
  const variants = exact.length ? [] : variantListings(result, partNumber, profile);

  if (variants.length) {
    const inStock = variants.filter((l) => l.inStock > 0);
    out.push(
      `**${partNumber}** is sold as orderable variants. ${
        inStock.length
          ? `${inStock.length} of the ${variants.length} variants listed by the connected distributors are **in stock**:`
          : `None of the ${variants.length} variants listed by the connected distributors is in stock right now:`
      }`,
      ""
    );
    out.push(`## Live distributor stock`, `*Checked ${checked}*`, "");
    out.push(...stockTable(variants, { showPart: true }));
    out.push(
      "",
      `Distributor searches return a limited number of variants; ask for a full part number (e.g. **${variants[0].manufacturerPartNumber}**) for its exact stock, or see all variants on the [${profile.brand} ${productUrl ? "product page" : "website"}](${brandPage}).`
    );
  } else if (!exact.length) {
    out.push(
      `I could not find **${partNumber}** at the connected distributors (${providers.join(", ") || "none configured"}) as of ${checked}.`
    );
    const near = (result?.listings || []).filter((l) => brandMatches(l, profile)).slice(0, 3);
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
        ? `**${partNumber}** is **in stock**: ${fmtInt(total)} unit${total === 1 ? "" : "s"} available at ${exact.filter((l) => l.inStock > 0).map((l) => l.distributor).join(", ")}.`
        : `**${partNumber}** is **not in stock** at the connected distributors right now${inbound ? ` — ${fmtInt(inbound)} unit${inbound === 1 ? "" : "s"} on order` : ""}${lead ? `; factory lead time ${lead}` : ""}.`;
    out.push(headline, "");
    out.push(`## Live distributor stock`, `*Checked ${checked}*`, "");
    out.push(...stockTable(exact));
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
  if (!liveStockEnabled(profile, env) || !isStockOrPriceQuestion(userQuery)) return null;
  const partNumber = resolveStockPartNumber(userQuery, messages);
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
  return { partNumber, reply: buildStockAnswer(partNumber, result, profile, { productUrl: productPageFor(partNumber) }) };
}

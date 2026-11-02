/**
 * Rochester evidence routing (Groq writes the answer; this picks backends):
 * - Tavily Search on rocelec.com handles discovery/matching — finding which
 *   part(s) answer the query, including theory/spec-style queries (e.g.
 *   "3.3V regulator >=500mA") that the commerce crawler's 200k+ SKU catalog
 *   can't search by itself. Tavily snippet text is never used as commerce
 *   evidence (see rochesterTavilyFetch in proSearchTier.js) — it's a
 *   pointer, not a data source.
 * - The commerce crawler (Rochester's own guest Commerce API) supplies the
 *   live stock, price, MOQ, and spec fields and runs by default on every
 *   turn so those columns are never left empty. Set
 *   ROCHESTER_RETRIEVAL_MODE=tavily_only to disable it (debugging only).
 * - ROCHESTER_RETRIEVAL_MODE=datasheet_rag uses ingested REI PDF chunks in
 *   Chroma (collection rochester_datasheets_poc) instead of Tavily + crawler;
 *   Groq still uses the same Rochester system prompt in proSearchTier.js.
 */
import { extractPartCandidates, extractRequestedCatalogPart, normalizePartKey } from "./partNumbers.js";
import {
  isPriorProductListFollowUp,
  isProcurementQuantityFollowUp,
  requiresFreshCatalogSearch,
} from "./rochesterProductMemory.js";
import { isRochesterCatalogLookupQuery } from "./rochesterDeterministicAnswers.js";

export const ROCHESTER_RETRIEVAL = {
  TAVILY_WEB: "tavily_web",
  /** Earlier name for the same web-discovery path. */
  PERPLEXITY_WEB: "tavily_web",
  PERPLEXITY_SEARCH: "perplexity_search",
  ROCHESTER_COMMERCE: "rochester_commerce",
  /** Local Chroma chunks from rochester-product-discovery ingest (POC vs Tavily+crawler). */
  DATASHEET_RAG: "datasheet_rag",
};

function retrievalMode() {
  return String(process.env.ROCHESTER_RETRIEVAL_MODE || "").trim().toLowerCase();
}

/** POC: evidence from ingested REI datasheet RAG only (Groq prompt unchanged). */
export function isRochesterDatasheetRagMode() {
  return retrievalMode() === "datasheet_rag";
}

/** Explicit opt-out: ROCHESTER_RETRIEVAL_MODE=tavily_only disables the commerce crawler. */
function tavilyOnlyMode() {
  return retrievalMode() === "tavily_only";
}

const THEORY_RE =
  /\b(how does|how do|how can|what is|what are|what's|why |explain|describe|tell me about|difference between|compared to|versus)\b/i;
const LIVE_COMMERCE_RE =
  /\b(stock|inventory|in[- ]?stock|out of stock|availability|available now|unit price|unit cost|pricing|priced|list price|moq|quote|rfq|how much|cost per|lead time|allocate|market price|market pricing|distributor price|unit pricing)\b/i;
const PRONOUN_COMMERCE_RE =
  /\b(its|their|this part|that part|the same part|this product|that product)\b/i;

const ROCHESTER_COMPANY_INFO_RE =
  /\b(lifecycle|life[- ]cycle|end[- ]of[- ]life|eol|obsolete|obsolescence|discontinued|long[- ]term supply|sourcing|authorized source|authorized distribution|traceability|traceable|certificate of conformance|\bcoc\b|aerospace|quality policy|quality system|manufacturing services|replication|tls\s*360|help center|knowledge center|support process|return policy|warranty|terms and conditions|company policy|documentation|help)\b/i;
const ROCHESTER_LIVE_COMMERCE_RE =
  /\b(stock|inventory|in[- ]?stock|availability|available now|unit price|unit cost|pricing|price|moq|quote|rfq|quantity|lead time|how much)\b/i;

export function isRochesterNonTechnicalSearchQuery(userQuery = "") {
  const q = String(userQuery || "").trim();
  if (!q || !ROCHESTER_COMPANY_INFO_RE.test(q)) return false;
  if (extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 }).length) return false;
  return true;
}

/**
 * True when the guest Commerce API (the crawler) should run to supplement
 * Tavily's discovery results with live stock/price/MOQ/spec data.
 *
 * Runs by default for every turn so commerce columns are never left empty —
 * the heuristics below only pick the `reason` used for logging, and still
 * short-circuit to `true` fast for the common stock/price/MOQ phrasing.
 * Only an explicit query (query empty / skipSiteSearch) or the
 * ROCHESTER_RETRIEVAL_MODE=tavily_only opt-out turns it off.
 */
export function needsLiveCommerceEvidence(userQuery = "", messages = [], opts = {}) {
  const q = String(userQuery || "").trim();
  if (!q) return false;
  if (isRochesterCatalogLookupQuery(q)) return true;
  if (isProcurementQuantityFollowUp(q)) return true;
  if (isRochesterDatasheetRagMode()) return false;
  if (tavilyOnlyMode()) return false;
  if (opts.skipSiteSearch) return false;
  if (isRochesterNonTechnicalSearchQuery(q)) {
    const namedPart = extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0] || "";
    const hasPartContext = Boolean(namedPart || normalizePartKey(opts.topicHint || "").length >= 6);
    return Boolean(ROCHESTER_LIVE_COMMERCE_RE.test(q) && hasPartContext);
  }

  if (opts.catalogListContinuation && LIVE_COMMERCE_RE.test(q)) {
    return true;
  }

  if (isPriorProductListFollowUp(q) && requiresFreshCatalogSearch(q)) {
    return true;
  }

  const namedPart =
    extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0] || "";
  const partKey = normalizePartKey(namedPart);
  const topicKey = normalizePartKey(opts.topicHint || "");

  if (LIVE_COMMERCE_RE.test(q) && !THEORY_RE.test(q)) {
    return true;
  }

  if (
    LIVE_COMMERCE_RE.test(q) &&
    (partKey.length >= 6 || topicKey.length >= 6 || PRONOUN_COMMERCE_RE.test(q))
  ) {
    return true;
  }

  if (opts.requiresFreshCatalogSearch && (partKey.length >= 6 || topicKey.length >= 6)) {
    return true;
  }

  // Default: always supplement with the crawler. Tavily (and the THEORY_RE
  // queries it's good at, e.g. "find a 3.3V regulator >=500mA") stays
  // responsible for *discovery* only; whatever part(s) come out of that
  // discovery step still need the crawler's live commerce data so stock/
  // price/spec columns are populated instead of coming back blank.
  return true;
}

/**
 * @returns {{ strategy: string, reason: string, commerceSupplement: boolean }}
 */
export function interpretRochesterRetrievalStrategy(userQuery = "", messages = [], opts = {}) {
  const topicHint = String(opts.topicHint || "").trim();
  if (isRochesterNonTechnicalSearchQuery(userQuery)) {
    return {
      strategy: ROCHESTER_RETRIEVAL.PERPLEXITY_SEARCH,
      reason: "company_policy_sourcing_support",
      commerceSupplement: needsLiveCommerceEvidence(userQuery, messages, opts),
    };
  }
  if (isRochesterCatalogLookupQuery(userQuery)) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "catalog_part_availability",
      commerceSupplement: true,
    };
  }
  if (isProcurementQuantityFollowUp(userQuery) && (topicHint || extractPartCandidates(userQuery, { max: 1 })[0])) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "quantity_pricing_live_catalog",
      commerceSupplement: true,
    };
  }
  if (isRochesterDatasheetRagMode()) {
    if (topicHint && isProcurementQuantityFollowUp(userQuery)) {
      return {
        strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
        reason: "quantity_follow_up_live_catalog",
        commerceSupplement: true,
      };
    }
    return {
      strategy: ROCHESTER_RETRIEVAL.DATASHEET_RAG,
      reason: "datasheet_rag_poc",
      commerceSupplement: false,
    };
  }
  const supplement = needsLiveCommerceEvidence(userQuery, messages, opts);
  if (supplement) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "live_stock_or_pricing",
      commerceSupplement: true,
    };
  }
  return {
    strategy: ROCHESTER_RETRIEVAL.TAVILY_WEB,
    reason: "default_tavily_web",
    commerceSupplement: false,
  };
}

/** @deprecated use needsLiveCommerceEvidence — kept for logs */
export function rochesterUsesCommerceCrawler(retrieval = null) {
  return Boolean(retrieval?.commerceSupplement);
}
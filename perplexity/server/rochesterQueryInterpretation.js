/**
 * Rochester query interpretation — routes each turn to the right evidence backend:
 *
 * 1. **Perplexity Search API → Groq** — non-product questions (lifecycle, sourcing,
 *    policies, portal/help) and general electronics theory without a named MPN.
 * 2. **Datasheet RAG (Chroma)** — part numbers, specs, parametric discovery from PDFs.
 * 3. **Commerce crawler** — live stock, price, MOQ, allocation-style purchasing.
 *
 * Tavily (non–datasheet-rag mode) still handles product discovery on rocelec.com;
 * Perplexity Search replaces Tavily for informational turns in both modes.
 */
import { classifyRetrievalQuery } from "../../rochester-product-discovery/src/rag/retrieval/queryRouter.js";
import { extractPartCandidates, extractRequestedCatalogPart, normalizePartKey } from "./partNumbers.js";
import {
  isPriorProductListFollowUp,
  isProcurementQuantityFollowUp,
  isStockOrPriceFollowUp,
  requiresFreshCatalogSearch,
} from "./rochesterProductMemory.js";
import { isRochesterCatalogLookupQuery } from "./rochesterDeterministicAnswers.js";
import { isRochesterParametricEngineeringQuery } from "./rochesterPrompt.js";
import { buildMergedParametricUserQuery } from "./rochesterQueryConstraints.js";
import { isRochesterPolicyOnlyTurn } from "./rochesterPolicyEvidence.js";
import { isSourcingDocumentationFollowUp } from "./rochesterClaimContext.js";

export const ROCHESTER_RETRIEVAL = {
  TAVILY_WEB: "tavily_web",
  /** Perplexity Search API on rocelec.com / knowledge base (informational turns). */
  PERPLEXITY_SITE_SEARCH: "perplexity_site_search",
  /** @deprecated alias */
  PERPLEXITY_WEB: "perplexity_site_search",
  ROCHESTER_COMMERCE: "rochester_commerce",
  DATASHEET_RAG: "datasheet_rag",
};

/** High-level route for logging and proSearchTier branching. */
export const ROCHESTER_QUERY_ROUTE = {
  PERPLEXITY_GROUNDED: "perplexity_grounded",
  DATASHEET_RAG: "datasheet_rag",
  PARAMETRIC_RAG: "parametric_rag",
  COMMERCE_LIVE: "commerce_live",
};

function retrievalMode() {
  return String(process.env.ROCHESTER_RETRIEVAL_MODE || "").trim().toLowerCase();
}

/** POC: evidence from ingested REI datasheet RAG only (Groq prompt unchanged). */
export function isRochesterDatasheetRagMode() {
  return retrievalMode() === "datasheet_rag";
}

function tavilyOnlyMode() {
  return retrievalMode() === "tavily_only";
}

const THEORY_RE =
  /\b(how does|how do|how can|what is|what are|what's|why |explain|describe|tell me about|difference between|compared to|versus)\b/i;
const LIVE_COMMERCE_RE =
  /\b(stock|inventory|in[- ]?stock|out of stock|availability|available now|unit price|unit cost|pricing|priced|list price|moq|quote|rfq|how much|\bcost\b|cost per|lead time|allocate|market price|market pricing|distributor price|unit pricing)\b/i;
const PRONOUN_COMMERCE_RE =
  /\b(its|their|this part|that part|the same part|this product|that product)\b/i;

const SUPPORT_INFORMATIONAL_RE =
  /\b(help center|knowledge base|contact support|customer support|return policy|warranty|password reset|how do i (?:upload|order|register)|portal help|sales team|corporate policies)\b/i;

const TECHNICAL_DOCUMENT_RE =
  /\b(datasheet|data sheet|\bpdf\b|pinout|package|operating voltage|supply voltage|dropout|rds\(?on\)?|electrical characteristics|timing|temperature rating|specification)\b/i;
const DOCUMENTATION_FOLLOW_UP_RE =
  /\b(document(?:ation|s)?|proof|evidence|certificate|coc|traceability|lot(?:\s+code)?|date code|packing|reel)\b/i;
const REFERENCE_FOLLOW_UP_RE = /\b(that|this|it|previous|above|item|part|product)\b/i;

/**
 * @returns {{ kind: 'service_policy'|'general_theory', reason: string } | null}
 */
export function classifyRochesterInformationalKind(userQuery = "", topicHint = "", messages = []) {
  const q = String(userQuery || "").trim();
  if (!q) return null;

  if (isSourcingDocumentationFollowUp(q, messages)) {
    return { kind: "sourcing_documentation", reason: "claim_documentation_follow_up" };
  }
  if (topicHint && DOCUMENTATION_FOLLOW_UP_RE.test(q) && REFERENCE_FOLLOW_UP_RE.test(q)) {
    return { kind: "product_documentation", reason: "active_part_documentation_follow_up" };
  }
  if (isRochesterPolicyOnlyTurn(q, topicHint, messages)) {
    return { kind: "service_policy", reason: "policy_or_lifecycle" };
  }
  if (SUPPORT_INFORMATIONAL_RE.test(q) && !TECHNICAL_DOCUMENT_RE.test(q)) {
    return { kind: "service_policy", reason: "support_or_workflow" };
  }

  const routing = classifyRetrievalQuery(q);
  const namedPart =
    routing.detectedPart ||
    extractRequestedCatalogPart(q) ||
    extractPartCandidates(q, { max: 1 })[0] ||
    null;
  if (routing.route === "theory" && !namedPart && !TECHNICAL_DOCUMENT_RE.test(q)) {
    return { kind: "general_theory", reason: "general_electronics_theory" };
  }
  return null;
}

/**
 * Maps a user turn to product RAG, live commerce, parametric RAG, or Perplexity Search.
 *
 * @returns {{ route: string, kind: string|null, reason: string }}
 */
export function interpretRochesterQueryRoute(userQuery = "", messages = [], opts = {}) {
  const q = String(userQuery || "").trim();
  const topicHint = String(opts.topicHint || "").trim();

  if (!q) {
    return { route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG, kind: null, reason: "empty_query" };
  }

  if (isRochesterCatalogLookupQuery(q)) {
    return { route: ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE, kind: "availability", reason: "catalog_part_lookup" };
  }

  if (
    (isProcurementQuantityFollowUp(q) || isStockOrPriceFollowUp(q)) &&
    (topicHint || extractPartCandidates(q, { max: 1 })[0])
  ) {
    return { route: ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE, kind: "quantity_pricing", reason: "procurement_follow_up" };
  }

  if (LIVE_COMMERCE_RE.test(q) && !THEORY_RE.test(q) && !isRochesterPolicyOnlyTurn(q, topicHint)) {
    const namedPart =
      extractRequestedCatalogPart(q) ||
      extractPartCandidates(q, { max: 1 })[0] ||
      topicHint;
    if (namedPart || PRONOUN_COMMERCE_RE.test(q)) {
      return { route: ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE, kind: "commercial", reason: "live_stock_or_pricing" };
    }
  }

  const mergedParametricQ = buildMergedParametricUserQuery(messages, q);
  if (
    isRochesterParametricEngineeringQuery(q) ||
    (mergedParametricQ && mergedParametricQ !== q && isRochesterParametricEngineeringQuery(mergedParametricQ))
  ) {
    return { route: ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG, kind: "parametric", reason: "parametric_engineering" };
  }

  const informational = classifyRochesterInformationalKind(q, topicHint, messages);
  if (informational) {
    return {
      route: ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED,
      kind: informational.kind,
      reason: informational.reason,
    };
  }

  return { route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG, kind: "product", reason: "default_product_rag" };
}

/** Search query sent to Perplexity Search API for informational turns. */
export function buildRochesterInformationalSearchQuery(userQuery = "", queryRoute = null, topicHint = "") {
  const q = String(userQuery || "").trim();
  if (!q) return q;
  if (queryRoute?.kind === "service_policy" || queryRoute?.kind === "product_documentation") {
    const part = String(topicHint || "").trim();
    if (part && !q.toLowerCase().includes(part.toLowerCase())) {
      return part + " " + q + " Rochester Electronics rocelec.com";
    }
    return `${q} Rochester Electronics rocelec.com`.replace(/\s+/g, " ").trim();
  }
  return q;
}

/**
 * Domain filter for Perplexity Search. General theory defaults to unrestricted
 * search unless ROCHESTER_THEORY_SEARCH_DOMAINS is set (comma-separated).
 */
export function perplexityDomainFilterForQueryRoute(queryRoute = null, clientConfig = null) {
  const domains = clientConfig?.domains?.length ? [...clientConfig.domains] : ["rocelec.com"];
  if (queryRoute?.kind === "general_theory") {
    const raw = String(process.env.ROCHESTER_THEORY_SEARCH_DOMAINS || "").trim();
    if (!raw || raw.toLowerCase() === "none" || raw.toLowerCase() === "off") {
      return null;
    }
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (!domains.includes("knowledge.rocelec.com")) {
    domains.push("knowledge.rocelec.com");
  }
  return domains;
}

export function dedupeSearchResultsByUrl(rows = []) {
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = String(row.url || row.link || "").trim().toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(row);
  }
  return out;
}

export function needsLiveCommerceEvidence(userQuery = "", messages = [], opts = {}) {
  const q = String(userQuery || "").trim();
  if (!q) return false;

  const queryRoute = interpretRochesterQueryRoute(userQuery, messages, opts);
  if (queryRoute.route === ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED) return false;
  if (queryRoute.route === ROCHESTER_QUERY_ROUTE.DATASHEET_RAG && isRochesterDatasheetRagMode()) {
    if (queryRoute.kind === "product") return false;
  }

  if (isRochesterCatalogLookupQuery(q)) return true;
  if (isProcurementQuantityFollowUp(q)) return true;
  if (isStockOrPriceFollowUp(q) && normalizePartKey(opts.topicHint || "").length >= 6) return true;
  if (isRochesterDatasheetRagMode()) {
    return queryRoute.route === ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE;
  }
  if (tavilyOnlyMode()) return false;
  if (opts.skipSiteSearch) return false;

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

  return true;
}

/**
 * @returns {{ strategy: string, reason: string, commerceSupplement: boolean, queryRoute?: object }}
 */
export function interpretRochesterRetrievalStrategy(userQuery = "", messages = [], opts = {}) {
  const topicHint = String(opts.topicHint || "").trim();
  const queryRoute = interpretRochesterQueryRoute(userQuery, messages, { ...opts, topicHint });

  if (queryRoute.route === ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED) {
    return {
      strategy: ROCHESTER_RETRIEVAL.PERPLEXITY_SITE_SEARCH,
      reason: queryRoute.reason,
      commerceSupplement: false,
      queryRoute,
    };
  }

  if (isRochesterCatalogLookupQuery(userQuery)) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "catalog_part_availability",
      commerceSupplement: true,
      queryRoute,
    };
  }
  if (isProcurementQuantityFollowUp(userQuery) && (topicHint || extractPartCandidates(userQuery, { max: 1 })[0])) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "quantity_pricing_live_catalog",
      commerceSupplement: true,
      queryRoute,
    };
  }
  if (isRochesterDatasheetRagMode()) {
    if (queryRoute.route === ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE) {
      return {
        strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
        reason: queryRoute.reason,
        commerceSupplement: true,
        queryRoute,
      };
    }
    if (queryRoute.route === ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG) {
      return {
        strategy: ROCHESTER_RETRIEVAL.DATASHEET_RAG,
        reason: "parametric_datasheet_rag",
        commerceSupplement: false,
        queryRoute,
      };
    }
    return {
      strategy: ROCHESTER_RETRIEVAL.DATASHEET_RAG,
      reason: "datasheet_rag_poc",
      commerceSupplement: false,
      queryRoute,
    };
  }
  const supplement = needsLiveCommerceEvidence(userQuery, messages, opts);
  if (supplement) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "live_stock_or_pricing",
      commerceSupplement: true,
      queryRoute,
    };
  }
  return {
    strategy: ROCHESTER_RETRIEVAL.TAVILY_WEB,
    reason: "default_tavily_web",
    commerceSupplement: false,
    queryRoute,
  };
}

/** @deprecated use needsLiveCommerceEvidence — kept for logs */
export function rochesterUsesCommerceCrawler(retrieval = null) {
  return Boolean(retrieval?.commerceSupplement);
}

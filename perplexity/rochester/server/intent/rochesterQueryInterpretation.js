/**
 * Rochester query interpretation — routes each turn to the right evidence backend:
 *
 * 1. **Perplexity Search API → Groq** — service/policy/support turns (lifecycle, broker
 *    sourcing, portal help) without attempting product PDF retrieval first.
 * 2. **Datasheet RAG (Milvus)** — part numbers, specs, parametric discovery, general
 *    theory, and part-documentation follow-ups (Perplexity only when RAG is weak).
 * 3. **Commerce crawler** — live stock, price, MOQ, allocation-style purchasing.
 *
 * Tavily (non–datasheet-rag mode) still handles product discovery on rocelec.com;
 * Perplexity Search replaces Tavily for informational turns in both modes.
 */
import { classifyRetrievalQuery } from "../../pipeline/src/rag/retrieval/queryRouter.js";
import { maskEngineeringHowMuch } from "./rochesterEngineeringSignals.js";
import { extractPartCandidates, extractRequestedCatalogPart, normalizePartKey } from "../shared/partNumbers.js";
import {
  isPriorProductListFollowUp,
  isProcurementQuantityFollowUp,
  isStockOrPriceFollowUp,
  requiresFreshCatalogSearch,
} from "./rochesterProductMemory.js";
import { isRochesterCatalogLookupQuery } from "../answer/rochesterDeterministicAnswers.js";
import { isRochesterParametricEngineeringQuery } from "../prompts/rochesterPrompt.js";
import { buildMergedParametricUserQuery } from "./rochesterQueryConstraints.js";
import { sliceMessagesForActiveTopicWindow } from "../shared/conversationContext.js";
import { pendingCommerceQuantityAwaitingMpn } from "../shared/conversationEntities.js";
import { getRochesterLlmIntent, isDeviceBehaviourMisreadAsCommerce, isDeviceBehaviourMisreadAsPolicy } from "./rochesterIntentClassifier.js";
import {
  collectRecommendedMpnsFromThread,
  isCompareClosestMatchesQuery,
} from "../shared/conversationEntities.js";
import { isRochesterPolicyOnlyTurn } from "../rag/rochesterPolicyEvidence.js";
import { productListCountFromQuery } from "../commerce/rochesterCommerceIntent.js";
import { isSourcingDocumentationFollowUp } from "./rochesterClaimContext.js";
import {
  classifyRochesterEvidenceNeed,
  evidenceInsufficientForNeed,
  ROCHESTER_EVIDENCE_NEED,
} from "../rag/rochesterRetrievalSourceSelection.js";
import { resolveRochesterRetrievalMode } from "../rag/rochesterRetrievalModeContext.js";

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

function retrievalMode(requestOverride = "") {
  return resolveRochesterRetrievalMode(requestOverride);
}

/** POC: evidence from ingested REI datasheet RAG only (Groq prompt unchanged). */
export function isRochesterDatasheetRagMode(requestOverride = "") {
  const mode = retrievalMode(requestOverride);
  return mode === "datasheet_rag" || mode === "milvus_rag";
}

function tavilyOnlyMode() {
  return String(process.env.ROCHESTER_RETRIEVAL_MODE || "").trim().toLowerCase() === "tavily_only";
}

const THEORY_RE =
  /\b(how does|how do|how can|what is|what are|what's|why |explain|describe|tell me about|difference between|compared to|versus)\b/i;
const LIVE_COMMERCE_RE =
  /\b(stock|inventory|in[- ]?stock|out of stock|availability|available now|unit price|unit cost|pricing|priced|list price|moq|quote|rfq|how much|\bcost\b|cost per|lead[- ]?times?|allocate|market price|market pricing|distributor price|unit pricing|deliver(?:y|ed|ies)?|ship(?:s|ped|ping|ment|ments)?|dispatch(?:ed)?)\b/i;

/** Live stock / price ask; an engineering "how much power" is not one. */
function liveCommerceAsk(q = "") {
  return LIVE_COMMERCE_RE.test(maskEngineeringHowMuch(q));
}
const PRONOUN_COMMERCE_RE =
  /\b(its|their|this part|that part|the same part|this product|that product)\b/i;

const SUPPORT_INFORMATIONAL_RE =
  /\b(help center|knowledge base|contact support|customer support|return policy|warranty|password reset|how do i (?:upload|order|register)|portal help|sales team|corporate policies|upload (?:a |my |our )?(?:list|bom|file|spreadsheet|excel|csv)|bulk (?:upload|search|quote|order)|product list|parts? list|shortfalls?|(?:lines?|items?) (?:that )?(?:cannot|can't|could not) be (?:filled|fulfilled|supplied)|partial(?:ly)? fill\w*)\b/i;

/** "What else do you need to confirm that?" — refers back, adds no new subject. */
const BARE_REFERRING_FOLLOW_UP_RE =
  /^(?:(?:and|so|ok(?:ay)?|then)[,\s]+)?(?:what else|anything else|what (?:other )?(?:info(?:rmation)?|details?)|what do you need|how (?:do|can) (?:i|we) (?:confirm|proceed|request|do) (?:that|this|it)|can you confirm (?:that|this|it)|is that (?:possible|confirmed|guaranteed)|how long (?:would|will) (?:that|it) take)\b[^?]{0,80}\??$/i;

function priorUserTurn(messages = [], currentQuery = "") {
  const list = Array.isArray(messages) ? messages : [];
  const users = list.filter((m) => m?.role === "user").map((m) => String(m.content || "").trim());
  if (users.length && users[users.length - 1] === String(currentQuery || "").trim()) users.pop();
  return users[users.length - 1] || "";
}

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

/** LLM intent → route object (same shape as the keyword router). */
export function routeFromLlmIntent(llm, q = "", topicHint = "", messages = []) {
  const base = { llmIntent: llm, reason: `llm_${llm.intent}` };
  switch (llm.intent) {
    case "commerce":
      if (isDeviceBehaviourMisreadAsCommerce(llm, q, topicHint)) {
        return {
          ...base,
          reason: "llm_commerce_device_behaviour",
          route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG,
          kind: "product",
          evidenceNeed: classifyRochesterEvidenceNeed(q, topicHint, messages),
        };
      }
      return { ...base, route: ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE, kind: "commercial" };
    case "policy":
      if (isDeviceBehaviourMisreadAsPolicy(llm, q, topicHint)) {
        return {
          ...base,
          reason: "llm_policy_device_behaviour",
          route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG,
          kind: "product",
          evidenceNeed: classifyRochesterEvidenceNeed(q, topicHint, messages),
        };
      }
      return {
        ...base,
        route: ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED,
        kind: "service_policy",
        evidenceNeed: classifyRochesterEvidenceNeed(q, topicHint, messages),
      };
    case "parametric":
      return { ...base, route: ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG, kind: "parametric" };
    case "part_technical":
      return {
        ...base,
        route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG,
        kind: "product",
        evidenceNeed: classifyRochesterEvidenceNeed(q, topicHint, messages),
      };
    case "general_theory":
      return {
        ...base,
        route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG,
        kind: "general_theory",
        evidenceNeed: classifyRochesterEvidenceNeed(q, topicHint, messages),
      };
    default:
      return null;
  }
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

  // Primary router: the LLM's reading of this turn in context (set once per
  // request by proSearchTier). Everything below is the keyword fallback used
  // only when that call failed, timed out, or returned "other".
  if (!opts._inherited && !opts.ignoreLlmIntent) {
    const llm = getRochesterLlmIntent(q, messages);
    const routed = llm ? routeFromLlmIntent(llm, q, topicHint, messages) : null;
    if (routed) return routed;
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

  // A bare referring follow-up keeps the previous turn's route (commerce stays
  // commerce, a workflow question stays support/grounded) instead of falling
  // through to datasheet RAG and citing unrelated datasheet pages.
  if (BARE_REFERRING_FOLLOW_UP_RE.test(q) && !extractPartCandidates(q, { max: 1 }).length && !opts._inherited) {
    const prev = priorUserTurn(messages, q);
    if (prev) {
      const prevRoute = interpretRochesterQueryRoute(prev, messages, { ...opts, _inherited: true });
      if (
        prevRoute.route === ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE ||
        prevRoute.route === ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED
      ) {
        return { ...prevRoute, reason: `follow_up_of_${prevRoute.reason}` };
      }
    }
  }

  if (liveCommerceAsk(q) && !THEORY_RE.test(q) && !isRochesterPolicyOnlyTurn(q, topicHint)) {
    const namedPart =
      extractRequestedCatalogPart(q) ||
      extractPartCandidates(q, { max: 1 })[0] ||
      topicHint;
    if (namedPart || PRONOUN_COMMERCE_RE.test(q)) {
      return { route: ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE, kind: "commercial", reason: "live_stock_or_pricing" };
    }
  }

  const mergedParametricQ = buildMergedParametricUserQuery(messages, q);
  // "Compare the three closest matches" after a requirements conversation:
  // re-run the requirement search and compare its verified candidates, rather
  // than pairing whatever MPNs happen to be in the previous answers.
  if (
    isCompareClosestMatchesQuery(q) &&
    !extractPartCandidates(q, { max: 1 }).length &&
    mergedParametricQ &&
    mergedParametricQ !== q &&
    isRochesterParametricEngineeringQuery(mergedParametricQ.replace(/\bcompare\b/gi, " "))
  ) {
    return { route: ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG, kind: "parametric", reason: "compare_closest_matches" };
  }
  if (
    isRochesterParametricEngineeringQuery(q) ||
    (mergedParametricQ && mergedParametricQ !== q && isRochesterParametricEngineeringQuery(mergedParametricQ))
  ) {
    return { route: ROCHESTER_QUERY_ROUTE.PARAMETRIC_RAG, kind: "parametric", reason: "parametric_engineering" };
  }

  const evidenceNeed = classifyRochesterEvidenceNeed(q, topicHint, messages);
  const externalNeeds = new Set([
    ROCHESTER_EVIDENCE_NEED.EXTERNAL_SOURCING,
    ROCHESTER_EVIDENCE_NEED.EXTERNAL_LIFECYCLE,
    ROCHESTER_EVIDENCE_NEED.EXTERNAL_ALTERNATIVES,
    ROCHESTER_EVIDENCE_NEED.EXTERNAL_GENERAL,
  ]);
  if (evidenceNeed && externalNeeds.has(evidenceNeed.need)) {
    return {
      route: ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED,
      kind: evidenceNeed.kind,
      reason: evidenceNeed.reason,
      evidenceNeed,
    };
  }

  const informational = classifyRochesterInformationalKind(q, topicHint, messages);
  if (informational?.kind === "service_policy") {
    return {
      route: ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED,
      kind: informational.kind,
      reason: informational.reason,
      evidenceNeed,
    };
  }
  if (informational) {
    // Theory, part documentation, and sourcing proof: try ingested RAG first;
    // Perplexity runs only when RAG evidence is weak (proSearchTier fallback).
    return {
      route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG,
      kind: informational.kind,
      reason: informational.reason,
      evidenceNeed,
    };
  }

  if (evidenceNeed?.need === ROCHESTER_EVIDENCE_NEED.EXTERNAL_MANUFACTURER) {
    return {
      route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG,
      kind: evidenceNeed.kind,
      reason: evidenceNeed.reason,
      evidenceNeed,
    };
  }

  return {
    route: ROCHESTER_QUERY_ROUTE.DATASHEET_RAG,
    kind: "product",
    reason: "default_product_rag",
    evidenceNeed,
  };
}

/** Search query sent to Perplexity Search API for informational turns. */
export function buildRochesterInformationalSearchQuery(userQuery = "", queryRoute = null, topicHint = "") {
  const q = String(userQuery || "").trim();
  if (!q) return q;
  // The intent model writes a standalone site query with references resolved
  // ("What else do you need to confirm that?" → "Rochester Electronics order
  // delivery date confirmation shipping information required").
  const llmQuery = String(queryRoute?.llmIntent?.siteQuery || "").trim();
  if (llmQuery) return /rochester/i.test(llmQuery) ? llmQuery : `${llmQuery} Rochester Electronics`;
  const partInQuery = extractPartCandidates(q, { max: 1 })[0] || "";
  const part = String(partInQuery || topicHint || "").trim();
  if (queryRoute?.kind === "service_policy" || queryRoute?.kind === "sourcing_documentation") {
    // Fallback (no LLM query): the user's own words + company, no fixed topic.
    return `${part && !q.toLowerCase().includes(part.toLowerCase()) ? `${part} ` : ""}${q} Rochester Electronics rocelec.com`
      .replace(/\s+/g, " ")
      .trim();
  }
  if (queryRoute?.kind === "product_documentation") {
    if (part && !q.toLowerCase().includes(part.toLowerCase())) {
      return `${part} ${q} Rochester Electronics rocelec.com`;
    }
    return `${q} Rochester Electronics rocelec.com`.replace(/\s+/g, " ").trim();
  }
  return q;
}

function assistantTurnSummariesForSearch(messages = [], maxTurns = 2, perTurnChars = 320) {
  const scoped = sliceMessagesForActiveTopicWindow(messages);
  const summaries = [];
  for (const msg of scoped.filter((m) => m?.role === "assistant").slice(-maxTurns)) {
    const t = String(msg.content || "")
      .replace(/\n##\s*Related questions[\s\S]*$/i, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, perTurnChars);
    if (t) summaries.push(`Assistant said: ${t}`);
  }
  return summaries.join(" ");
}

/** Perplexity query when the datasheet RAG did not return usable product evidence. */
export function buildRochesterRagPerplexityFallbackQuery(
  userQuery = "",
  messages = [],
  topicHint = ""
) {
  const q = String(userQuery || "").trim();
  const merged = buildMergedParametricUserQuery(messages, q);
  const userContext = merged && merged.length > q.length + 8 ? merged : q;
  const assistantCtx = assistantTurnSummariesForSearch(messages);
  const recommended = collectRecommendedMpnsFromThread(messages, 6);
  const part =
    String(topicHint || "").trim() ||
    recommended[0] ||
    extractPartCandidates(q, { max: 1 })[0] ||
    "";

  let out = userContext;
  if (assistantCtx && !out.includes(assistantCtx.slice(0, 40))) {
    out = `${out} ${assistantCtx}`.trim();
  }
  if (isCompareClosestMatchesQuery(q)) {
    out = `${merged || q} ${q}`.replace(/\s+/g, " ").trim();
    if (recommended.length) {
      out += ` Prior recommended parts: ${recommended.join(", ")}.`;
    }
    out += " Compare the closest matching parts for these requirements, with datasheet specifications.";
  } else if (part && !out.toLowerCase().includes(part.toLowerCase())) {
    out = `${part} ${out}`;
  }
  out = `${out} Rochester Electronics rocelec.com component selection engineering`
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1200);
  return out;
}

/** True when datasheet RAG should be supplemented with Perplexity Search before Groq. */
/** True when some datasheet row belongs to the part (base ↔ orderable prefix match). */
export function rowsHaveDatasheetForPart(rows = [], partKey = "") {
  const want = normalizePartKey(partKey);
  if (!want) return true;
  const same = (k) => {
    const n = normalizePartKey(k);
    return n.length >= 4 && (n.startsWith(want) || want.startsWith(n));
  };
  return (rows || []).some(
    (r) =>
      (r?.sourceType === "datasheet" || r?.officialTechnicalPdf) &&
      [r.listProductMpn, ...(Array.isArray(r.partTokens) ? r.partTokens : [])].some((k) => k && same(k))
  );
}

export function isWeakRochesterDatasheetRagEvidence({
  searchResults = [],
  ragRoute = "",
  scopeValidation = null,
  parametricExactMatches = null,
  userQuery = "",
  queryRoute = null,
  ragTheoryOnlyTurn = false,
  topicHint = "",
  messages = [],
  evidenceNeed = null,
} = {}) {
  if (queryRoute?.route === ROCHESTER_QUERY_ROUTE.PERPLEXITY_GROUNDED) return false;
  if (queryRoute?.route === ROCHESTER_QUERY_ROUTE.COMMERCE_LIVE) return false;

  const need =
    evidenceNeed ||
    queryRoute?.evidenceNeed ||
    classifyRochesterEvidenceNeed(userQuery, topicHint, messages);
  if (
    need &&
    evidenceInsufficientForNeed({
      evidenceNeed: need,
      searchResults,
      userQuery,
      topicHint,
    })
  ) {
    return true;
  }

  const rows = Array.isArray(searchResults) ? searchResults : [];
  if (rows.some((r) => r.ragPerplexityFallback || r.sourceType === "site_search")) {
    return false;
  }

  if (parametricExactMatches === 0) return true;

  // The part the user asks about has no datasheet in our index: catalogue rows or another
  // part's datasheet are not its specs. Supplement with web search (Perplexity in Pro).
  const askedPart = normalizePartKey(topicHint || extractPartCandidates(userQuery, { max: 1 })[0] || "");
  if (askedPart.length >= 4 && !rowsHaveDatasheetForPart(rows, askedPart)) return true;

  if (ragTheoryOnlyTurn && !rows.length) return true;
  if (String(ragRoute || "").toLowerCase() === "theory") {
    const ds = rows.filter((r) => r.sourceType === "datasheet" || r.officialTechnicalPdf);
    if (!ds.length) return true;
  }

  if (!rows.length) return true;

  const datasheetRows = rows.filter((r) => r.sourceType === "datasheet" || r.officialTechnicalPdf);
  const catalogRows = rows.filter((r) => r.officialCatalogRecord || r.sourceType === "catalog");
  if (!datasheetRows.length && !catalogRows.length) return true;

  if (scopeValidation && scopeValidation.pass === false) {
    const conflicts = Number(scopeValidation.conflictCount) || 0;
    const dsCount = datasheetRows.length;
    if (dsCount >= 1 && conflicts <= Math.max(1, Math.floor(dsCount / 2))) {
      return false;
    }
    return true;
  }

  if (
    isRochesterParametricEngineeringQuery(userQuery) &&
    parametricExactMatches == null &&
    !datasheetRows.length
  ) {
    return true;
  }

  return false;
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

  if (opts.catalogListContinuation && liveCommerceAsk(q)) {
    return true;
  }

  if (isPriorProductListFollowUp(q) && requiresFreshCatalogSearch(q)) {
    return true;
  }

  const namedPart =
    extractRequestedCatalogPart(q) || extractPartCandidates(q, { max: 1 })[0] || "";
  const partKey = normalizePartKey(namedPart);
  const topicKey = normalizePartKey(opts.topicHint || "");

  if (liveCommerceAsk(q) && !THEORY_RE.test(q)) {
    return true;
  }

  if (
    liveCommerceAsk(q) &&
    (partKey.length >= 6 || topicKey.length >= 6 || PRONOUN_COMMERCE_RE.test(q))
  ) {
    return true;
  }

  if (opts.requiresFreshCatalogSearch && (partKey.length >= 6 || topicKey.length >= 6)) {
    return true;
  }

  return false;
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

  // When the LLM classified the turn, its route is final — the keyword
  // overrides below only apply to the regex fallback.
  const llmRouted = Boolean(queryRoute.llmIntent);
  if (!llmRouted && isRochesterCatalogLookupQuery(userQuery)) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "catalog_part_availability",
      commerceSupplement: true,
      queryRoute,
    };
  }
  if (!llmRouted && isProcurementQuantityFollowUp(userQuery) && (topicHint || extractPartCandidates(userQuery, { max: 1 })[0])) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "quantity_pricing_live_catalog",
      commerceSupplement: true,
      queryRoute,
    };
  }
  if (
    !llmRouted &&
    pendingCommerceQuantityAwaitingMpn(messages, userQuery) &&
    (topicHint || extractPartCandidates(userQuery, { max: 1 })[0])
  ) {
    return {
      strategy: ROCHESTER_RETRIEVAL.ROCHESTER_COMMERCE,
      reason: "pending_quantity_named_mpn",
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
    if (productListCountFromQuery(userQuery)?.count) {
      return {
        strategy: ROCHESTER_RETRIEVAL.DATASHEET_RAG,
        reason: "datasheet_rag_product_list",
        commerceSupplement: true,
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

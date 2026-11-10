/**
 * Rochester vectorless datasheet RAG — OpenSearch BM25 only (no Chroma / embeddings).
 * Same outward API as rochesterDatasheetRag.js for proSearchTier / debug endpoints.
 */
import { buildRochesterConversationState } from "./rochesterConversationState.js";
import { mergeConversationConstraints } from "./rochesterQueryConstraints.js";
import { extractManufacturerHint } from "./rochesterCommerceIntent.js";
import { resolveComparisonPairFromThread } from "./conversationEntities.js";
import { filterProfilesByManufacturerHint, listDatasheetRagProfiles } from "../../rochester-product-discovery/src/rag/manufacturerProfiles.js";
import { orchestratedVectorlessRetrieve } from "../../rochester-product-discovery/src/rag/vectorlessOrchestrator.js";
import { buildVectorlessSearchPlan } from "./rochesterVectorlessIntelligence.js";
import { ragHitsToSearchResults } from "./rochesterDatasheetRag.js";
import {
  isVectorlessRochesterRetrievalMode,
  resolveRochesterRetrievalMode,
} from "./rochesterRetrievalModeContext.js";

export function isRochesterVectorlessRagMode(options = {}) {
  const override =
    options.retrievalModeOverride ??
    options.rochesterRetrievalMode ??
    options.retrieval_mode;
  return isVectorlessRochesterRetrievalMode(override);
}

export function effectiveRochesterRetrievalMode(options = {}) {
  const override =
    options.retrievalModeOverride ??
    options.rochesterRetrievalMode ??
    options.retrieval_mode;
  return resolveRochesterRetrievalMode(override);
}

export async function searchDatasheetRag(query, topK = 5, options = {}) {
  const q = String(query || "").trim();
  if (!q) throw new Error("query is required");

  const messages = options.messages || [];
  const constraints = mergeConversationConstraints(messages, q);
  const conversationState =
    options.conversationState ||
    (messages.length ? buildRochesterConversationState(messages, q) : null);
  const hint = options.manufacturerHint || extractManufacturerHint(q);
  const profiles = filterProfilesByManufacturerHint(listDatasheetRagProfiles(), hint);
  const comparison = resolveComparisonPairFromThread(messages, q);
  const plan = buildVectorlessSearchPlan(q, {
    messages,
    conversationState,
    comparisonParts: comparison.needsClarification ? null : comparison.pair,
  });

  console.info(
    "[Rochester RAG] vectorless retrieve",
    JSON.stringify({ query: q.slice(0, 160), topK })
  );
  const { logProcessMemory } = await import("./memoryDiagnostics.js");
  logProcessMemory("Vectorless RAG start", {
    q: q.slice(0, 80),
    strategies: plan.strategies?.join(","),
    intent: plan.intent,
  });

  const pack = await orchestratedVectorlessRetrieve(q, {
    topK: Math.min(Math.max(1, topK), 20),
    profiles,
    constraints,
    messages,
    conversationState,
    hasConversationState: messages.length > 0,
    manufacturerFilter: conversationState?.manufacturerFilter || null,
    manufacturerHint: hint,
    comparisonParts: comparison.needsClarification ? null : comparison.pair,
    forceRag: Boolean(options.forceRag),
    requestedPart:
      options.requestedPart ||
      plan.entities?.namedPart ||
      constraints.namedPart ||
      undefined,
    debug: Boolean(options.debug || process.env.RAG_RETRIEVAL_DEBUG === "1"),
  });

  logProcessMemory("Vectorless RAG end", { hits: pack.results?.length || 0 });

  const hits = (pack.results || []).map((h) => ({
    chunkId: h.chunkId,
    text: h.text,
    similarity: h.hybridScore ?? h.bm25Score ?? h.similarity,
    distance: null,
    product: h.product,
    series: h.series,
    section: h.section,
    page: h.page,
    datasheet: h.datasheet,
    documentId: h.documentId,
    metadata: h.metadata,
  }));

  return {
    query: q,
    topK: hits.length,
    route: pack.route,
    intent: pack.productionIntent?.intent || pack.route,
    productionIntent: pack.productionIntent || null,
    requestedPart: pack.requestedPart,
    comparisonParts: pack.comparisonParts || null,
    extractedRequirements: pack.extractedRequirements || null,
    numericClock: pack.numericClock,
    ragProfiles: pack.profiles || profiles.map((p) => p.id),
    debugReport: pack.debugReport,
    scopeValidation: pack.scopeValidation,
    results: hits,
    searchPlan: plan,
    retrievalBackend: "vectorless_opensearch",
  };
}

export { ragHitsToSearchResults };

export async function searchDatasheetRagForProductList(userQuery, count = 5) {
  const rag = await searchDatasheetRag(userQuery, Math.max(count * 2, 8));
  return ragHitsToSearchResults(rag.results).slice(0, count);
}

/**
 * Conversation intelligence for vectorless RAG — intent, entities, search plan (no embeddings).
 */
import { extractPartCandidates, isPartLikeToken } from "./partNumbers.js";
import { buildRochesterConversationState } from "./rochesterConversationState.js";
import { mergeConversationConstraints } from "./rochesterQueryConstraints.js";
import { extractManufacturerHint } from "./rochesterCommerceIntent.js";
import { classifyRochesterUserTurn, ROCHESTER_CONVERSATIONAL_INTENT } from "./rochesterConversationalIntent.js";
import { classifyProductionQueryIntent, QueryIntent } from "../../rochester-product-discovery/src/rag/retrieval/queryClassifier.js";
import { extractStructuredRequirements } from "../../rochester-product-discovery/src/rag/retrieval/requirementExtraction.js";

export const SearchStrategy = {
  EXACT_MPN: "exact_mpn",
  BM25_KEYWORD: "bm25_keyword",
  PARAMETRIC: "parametric_bm25",
  PRODUCT_METADATA: "product_metadata",
  COMPARISON: "comparison_mpn",
  FOLLOW_UP_SCOPE: "follow_up_scope",
  NO_RETRIEVAL: "no_retrieval",
};

/**
 * Build structured search plan from user turn + thread context.
 */
export function buildVectorlessSearchPlan(userQuery = "", options = {}) {
  const q = String(userQuery || "").trim();
  const messages = options.messages || [];
  const conversational = classifyRochesterUserTurn(q, messages);
  const constraints = mergeConversationConstraints(messages, q);
  const conversationState =
    options.conversationState ||
    (messages.length ? buildRochesterConversationState(messages, q) : null);

  const mpns = extractPartCandidates(q, { max: 6 });
  const threadPart = conversationState?.partNumbers?.[0] || "";
  const queryPart =
    (constraints.namedPart && isPartLikeToken(constraints.namedPart) ? constraints.namedPart : "") ||
    mpns.find((p) => isPartLikeToken(p)) ||
    "";
  const namedPart =
    (queryPart && isPartLikeToken(queryPart) ? queryPart : "") ||
    (threadPart && isPartLikeToken(threadPart) ? threadPart : "") ||
    null;

  const structuredReq = extractStructuredRequirements(q);
  const productionIntent = classifyProductionQueryIntent(q, {
    namedPart,
    hasConversationState: messages.length > 0,
  });

  const entities = {
    mpns,
    namedPart,
    manufacturer: extractManufacturerHint(q) || conversationState?.manufacturerFilter || null,
    productFamily: null,
    voltage: constraints.supplyVoltageV || structuredReq.output_voltage_v || structuredReq.input_voltage_v,
    current:
      constraints.minOutputCurrentMa ||
      conversationState?.loadCurrentA ||
      structuredReq.minimum_output_current_ma,
    package: constraints.package || null,
    quantity: constraints.quantity ?? conversationState?.quantity ?? null,
    application: null,
    lifecycle: null,
  };

  let strategies = [];
  let intent = productionIntent.intent;

  if (
    conversational.intent === ROCHESTER_CONVERSATIONAL_INTENT.GREETING ||
    conversational.intent === ROCHESTER_CONVERSATIONAL_INTENT.ACKNOWLEDGEMENT ||
    conversational.intent === ROCHESTER_CONVERSATIONAL_INTENT.SMALL_TALK
  ) {
    return {
      intent: "general_conversation",
      conversationalIntent: conversational.intent,
      entities,
      strategies: [SearchStrategy.NO_RETRIEVAL],
      constraints,
      conversationState,
      productionIntent,
    };
  }

  if (namedPart) {
    strategies.push(SearchStrategy.EXACT_MPN);
    strategies.push(SearchStrategy.BM25_KEYWORD);
    intent = QueryIntent.EXACT_PRODUCT;
  } else if (productionIntent.intent === QueryIntent.PARAMETRIC_PRODUCT_SEARCH) {
    strategies.push(SearchStrategy.PARAMETRIC);
    strategies.push(SearchStrategy.BM25_KEYWORD);
    strategies.push(SearchStrategy.PRODUCT_METADATA);
  } else if (productionIntent.intent === QueryIntent.COMPARISON) {
    strategies.push(SearchStrategy.COMPARISON);
  } else if (
    productionIntent.intent === QueryIntent.FOLLOW_UP &&
    (conversationState?.priorRecommendedMpns?.length || 0) > 0
  ) {
    strategies.push(SearchStrategy.FOLLOW_UP_SCOPE);
    strategies.push(SearchStrategy.BM25_KEYWORD);
  } else if (productionIntent.intent === QueryIntent.GENERAL_THEORY) {
    strategies.push(SearchStrategy.NO_RETRIEVAL);
  } else {
    strategies.push(SearchStrategy.BM25_KEYWORD);
    if (mpns.length) strategies.unshift(SearchStrategy.EXACT_MPN);
  }

  strategies = [...new Set(strategies)];

  return {
    intent,
    conversationalIntent: conversational.intent,
    entities,
    strategies,
    constraints,
    conversationState,
    productionIntent,
    comparisonParts: options.comparisonParts || null,
    expandedRequirements: structuredReq,
  };
}

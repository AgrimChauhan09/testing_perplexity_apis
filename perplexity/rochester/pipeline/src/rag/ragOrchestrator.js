/**
 * Production RAG orchestration — intent routing, comparison, multi-manufacturer hybrid retrieval.
 */
import { classifyProductionQueryIntent, QueryIntent } from "./retrieval/queryClassifier.js";
import { multiManufacturerRetrieveFormatted } from "./multiManufacturerRetrieve.js";
import { filterProfilesByManufacturerHint, listDatasheetRagProfiles } from "./manufacturerProfiles.js";
import { extractQueryMpn } from "./retrieval/mpnResolution.js";
import {
  extractStructuredRequirements,
  requirementsToValidationPayload,
} from "./retrieval/requirementExtraction.js";

function constraintsToRequirements(constraints = {}) {
  if (!constraints || typeof constraints !== "object") return null;
  const has =
    constraints.outputVoltageV != null ||
    constraints.minOutputCurrentMa != null ||
    constraints.tempMinC != null ||
    constraints.productTypes?.length;
  if (!has) return null;
  return {
    product_type: constraints.productTypes?.[0] || null,
    output_voltage: constraints.outputVoltageV,
    minimum_output_current_ma: constraints.minOutputCurrentMa,
    temperature_min_c: constraints.tempMinC,
    temperature_max_c: constraints.tempMaxC,
    package_hints: constraints.packageHints || [],
    named_part: constraints.namedPart || null,
  };
}

function partScopedQuery(part, userQuery = "") {
  const p = String(part || "").trim();
  if (!p) return String(userQuery || "").trim();
  return `${p} recommended operating conditions electrical characteristics absolute maximum ratings package ${userQuery}`.trim();
}

async function retrieveForPart(part, query, options) {
  const q = partScopedQuery(part, query);
  return multiManufacturerRetrieveFormatted(q, {
    ...options,
    requestedPart: part,
    forceRag: true,
    topK: options.topK || 8,
  });
}

async function comparisonRetrieve(query, parts, options) {
  const hits = [];
  let scopeValidation = { pass: true, reason: "comparison_scoped" };
  for (const part of parts.slice(0, 4)) {
    const pack = await retrieveForPart(part, query, options);
    if (pack.scopeValidation && !pack.scopeValidation.pass) scopeValidation = pack.scopeValidation;
    for (const h of pack.results || []) {
      hits.push({ ...h, comparisonPart: part, hybridScore: (h.hybridScore ?? 0) + 0.05 });
    }
  }
  hits.sort((a, b) => (b.hybridScore ?? 0) - (a.hybridScore ?? 0));
  const topK = Math.min(options.topK || 8, 20);
  return {
    query,
    route: "comparison",
    intent: QueryIntent.COMPARISON,
    productionIntent: { intent: QueryIntent.COMPARISON, route: "comparison" },
    requestedPart: null,
    comparisonParts: parts,
    numericClock: null,
    results: hits.slice(0, topK),
    scopeValidation,
    profiles: options.profiles?.map((p) => p.id) || [],
  };
}

/**
 * @param {string} query
 * @param {object} options — embedder, topK, profiles, messages, conversationState, manufacturerFilter, comparisonParts, forceRag, debug
 */
export async function orchestratedRetrieve(query, options = {}) {
  const q = String(query || "").trim();
  const constraints = options.constraints || {};
  const requestedPart =
    options.requestedPart ||
    constraints.namedPart ||
    extractQueryMpn(q) ||
    null;

  const productionIntent = classifyProductionQueryIntent(q, {
    namedPart: requestedPart,
    hasConversationState: Boolean(options.hasConversationState),
  });

  const structuredReq = extractStructuredRequirements(q);
  const extractedRequirements =
    constraintsToRequirements(constraints) || requirementsToValidationPayload(structuredReq);
  const manufacturerFilter =
    options.manufacturerFilter ||
    options.conversationState?.manufacturerFilter ||
    null;

  let profiles =
    options.profiles ||
    filterProfilesByManufacturerHint(listDatasheetRagProfiles(), options.manufacturerHint);

  const pipelineOptions = {
    ...options,
    requestedPart,
    forceRag:
      options.forceRag ??
      Boolean(
        productionIntent.useVectorSearch &&
          productionIntent.intent !== QueryIntent.GENERAL_THEORY
      ),
    extractedRequirements,
    manufacturerFilter,
    hasConversationState: Boolean(options.hasConversationState),
    conversationContext: {
      manufacturerFilter,
      priorRecommendedMpns: options.conversationState?.priorRecommendedMpns || [],
      requirements: extractedRequirements,
    },
    profiles,
  };

  if (
    productionIntent.intent === QueryIntent.COMPARISON &&
    Array.isArray(options.comparisonParts) &&
    options.comparisonParts.length >= 2
  ) {
    return comparisonRetrieve(q, options.comparisonParts, pipelineOptions);
  }

  if (
    productionIntent.intent === QueryIntent.PARAMETRIC_PRODUCT_SEARCH &&
    !requestedPart &&
    !options.skipParametricDecompose
  ) {
    pipelineOptions.forceRag = true;
    pipelineOptions.extractedRequirements = extractedRequirements;
  }

  if (productionIntent.intent === QueryIntent.GENERAL_THEORY && !options.forceRag && !requestedPart) {
    return {
      query: q,
      route: "theory",
      intent: QueryIntent.GENERAL_THEORY,
      productionIntent,
      requestedPart: null,
      extractedRequirements,
      results: [],
      numericClock: null,
      scopeValidation: { pass: true, reason: "theory_no_rag" },
      profiles: profiles.map((p) => p.id),
    };
  }

  const pack = await multiManufacturerRetrieveFormatted(q, pipelineOptions);
  return {
    ...pack,
    productionIntent,
    extractedRequirements,
    manufacturerFilter,
  };
}

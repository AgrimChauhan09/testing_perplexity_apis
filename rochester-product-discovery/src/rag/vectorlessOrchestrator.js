/**
 * Query orchestrator for vectorless RAG — intent, constraints, MPN + BM25 (no embeddings).
 */
import { classifyProductionQueryIntent, QueryIntent } from "./retrieval/queryClassifier.js";
import { extractStructuredRequirements, requirementsToValidationPayload } from "./retrieval/requirementExtraction.js";
import { extractQueryMpn } from "./retrieval/mpnResolution.js";
import { isPartLikeToken } from "./partNumbers.js";
import { filterProfilesByManufacturerHint, listDatasheetRagProfiles } from "./manufacturerProfiles.js";
import { filterResultsForProductScope, validateRetrievalProductScope } from "./retrieval/productContextFilter.js";
import { manufacturerHintToProfileKey } from "./ragChunkMetadata.js";
import { bm25ChunkSearch, exactMpnChunkSearch, searchProducts, vectorlessRetrieve } from "./opensearch/vectorlessSearch.js";

const PREFERRED_SPEC_SECTIONS = [
  "Electrical Characteristics",
  "Recommended Operating Conditions",
  "Absolute Maximum Ratings",
  "Package Information",
  "Pin Configuration",
  "Thermal Characteristics",
  "Ordering Information",
];

function constraintsToRequirements(constraints = {}) {
  if (!constraints || typeof constraints !== "object") return null;
  const has =
    constraints.outputVoltageV != null ||
    constraints.minOutputCurrentMa != null ||
    constraints.tempMinC != null ||
    constraints.productTypes?.length ||
    constraints.namedPart;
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

function buildExpandedParametricQuery(query, req) {
  const parts = [String(query || "").trim()];
  if (req?.product_type) parts.push(req.product_type);
  if (req?.output_voltage != null) parts.push(`${req.output_voltage}V output`);
  if (req?.minimum_output_current_ma != null) parts.push(`${req.minimum_output_current_ma}mA`);
  if (req?.input_voltage_v != null) parts.push(`${req.input_voltage_v}V input`);
  parts.push(
    "electrical characteristics recommended operating conditions absolute maximum ratings dropout package"
  );
  return parts.filter(Boolean).join(" ");
}

async function retrieveForPart(part, query, options) {
  const scoped = `${part} recommended operating conditions electrical characteristics package ${query}`.trim();
  const exact = await exactMpnChunkSearch(part, {
    topK: options.topK || 10,
    manufacturerKey: options.manufacturerKey,
  });
  if (exact.length >= (options.topK || 8)) {
    return exact.slice(0, options.topK || 8);
  }
  const bm25 = await bm25ChunkSearch(scoped, {
    topK: options.topK || 10,
    manufacturerKey: options.manufacturerKey,
    sectionTitles: PREFERRED_SPEC_SECTIONS,
  });
  const seen = new Set(exact.map((h) => h.chunkId));
  const merged = [...exact];
  for (const h of bm25) {
    if (seen.has(h.chunkId)) continue;
    merged.push(h);
    if (merged.length >= (options.topK || 8)) break;
  }
  return merged;
}

async function comparisonRetrieve(query, parts, options) {
  const hits = [];
  for (const part of parts.slice(0, 4)) {
    const partHits = await retrieveForPart(part, query, options);
    for (const h of partHits) {
      hits.push({ ...h, comparisonPart: part, hybridScore: (h.hybridScore ?? h.bm25Score ?? 0) + 0.05 });
    }
  }
  hits.sort((a, b) => (b.hybridScore ?? 0) - (a.hybridScore ?? 0));
  return hits.slice(0, options.topK || 8);
}

/**
 * @param {string} query
 * @param {object} options — messages, conversationState, constraints, profiles, comparisonParts, manufacturerHint
 */
export async function orchestratedVectorlessRetrieve(query, options = {}) {
  const q = String(query || "").trim();
  const constraints = options.constraints || {};
  const queryMpn = extractQueryMpn(q);
  const fromConversation = options.conversationState?.partNumbers?.[0] || "";
  const requestedPart =
    options.requestedPart ||
    constraints.namedPart ||
    (queryMpn && isPartLikeToken(queryMpn) ? queryMpn : "") ||
    (fromConversation && isPartLikeToken(fromConversation) ? fromConversation : "") ||
    null;

  const productionIntent = classifyProductionQueryIntent(q, {
    namedPart: requestedPart,
    hasConversationState: Boolean(options.hasConversationState),
  });

  const structuredReq = extractStructuredRequirements(q);
  const extractedRequirements =
    constraintsToRequirements(constraints) || requirementsToValidationPayload(structuredReq);

  const manufacturerHint = options.manufacturerHint || options.conversationState?.manufacturerFilter;
  const manufacturerKey =
    manufacturerHint?.key ? manufacturerHintToProfileKey(manufacturerHint) : structuredReq.manufacturer_hint;

  let profiles = options.profiles || filterProfilesByManufacturerHint(listDatasheetRagProfiles(), manufacturerHint);
  const ragProfile = profiles.length === 1 ? profiles[0].id : null;

  const topK = Math.min(Math.max(1, options.topK || 8), 25);
  const baseOpts = {
    topK,
    manufacturerKey,
    ragProfile,
    preferredSections: PREFERRED_SPEC_SECTIONS,
  };

  if (
    productionIntent.intent === QueryIntent.COMPARISON &&
    Array.isArray(options.comparisonParts) &&
    options.comparisonParts.length >= 2
  ) {
    const results = await comparisonRetrieve(q, options.comparisonParts, baseOpts);
    return {
      query: q,
      route: "comparison",
      intent: QueryIntent.COMPARISON,
      productionIntent,
      requestedPart: null,
      comparisonParts: options.comparisonParts,
      extractedRequirements,
      results,
      profiles: profiles.map((p) => p.id),
      scopeValidation: validateRetrievalProductScope(results, requestedPart),
      retrievalBackend: "vectorless_opensearch",
    };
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
      profiles: profiles.map((p) => p.id),
      scopeValidation: { pass: true, reason: "theory_no_rag" },
      retrievalBackend: "vectorless_opensearch",
    };
  }

  let searchQuery = q;
  if (productionIntent.intent === QueryIntent.PARAMETRIC_PRODUCT_SEARCH && extractedRequirements) {
    searchQuery = buildExpandedParametricQuery(q, extractedRequirements);
  }

  if (
    productionIntent.intent === QueryIntent.PARAMETRIC_PRODUCT_SEARCH &&
  !requestedPart &&
    extractedRequirements
  ) {
    await searchProducts(searchQuery, {
      topK: 5,
      manufacturerKey,
      voltageMin:
        extractedRequirements.input_voltage_v ??
        extractedRequirements.output_voltage ??
        extractedRequirements.outputVoltageV,
    }).catch(() => []);
  }

  let results = [];
  if (requestedPart) {
    results = await retrieveForPart(requestedPart, searchQuery, baseOpts);
    results = filterResultsForProductScope(results, requestedPart);
    if (!results.length) {
      results = await retrieveForPart(requestedPart, q, { ...baseOpts, ragProfile: baseOpts.ragProfile || "rei" });
      results = filterResultsForProductScope(results, requestedPart);
    }
  } else {
    const pack = await vectorlessRetrieve(searchQuery, {
      ...baseOpts,
      requestedPart: null,
      namedPart: null,
    });
    results = pack.results || [];
  }

  const priorMpns = options.conversationState?.priorRecommendedMpns || [];
  if (
    productionIntent.intent === QueryIntent.FOLLOW_UP &&
    priorMpns.length &&
    /\b(which one|lower power|higher current|compare|between them|those parts)\b/i.test(q)
  ) {
    const scoped = await comparisonRetrieve(q, priorMpns.slice(0, 3), baseOpts);
    if (scoped.length) results = scoped;
  }

  if (requestedPart) {
    results = filterResultsForProductScope(results, requestedPart);
  }

  return {
    query: q,
    route: productionIntent.route || "hybrid",
    intent: productionIntent.intent,
    productionIntent,
    requestedPart,
    extractedRequirements,
    results,
    numericClock: null,
    profiles: profiles.map((p) => p.id),
    scopeValidation: validateRetrievalProductScope(results, requestedPart),
    retrievalBackend: "vectorless_opensearch",
  };
}

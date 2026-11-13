/**
 * Rochester REI datasheet RAG — Chroma Cloud + Xenova embeddings.
 * Groq synthesis uses the same Rochester prompts as streamProTierAnswer (buildProSynthesisPayload).
 */

import { ChromaClient } from "chromadb";
import { getClientChromaOptions, getClientConfig } from "./clientConfig.js";
import {
  dedupeSearchResultsByUrl,
  interpretRochesterQueryRoute,
  isWeakRochesterDatasheetRagEvidence,
} from "./rochesterQueryInterpretation.js";
import { extractPartCandidates, normalizePartKey } from "./partNumbers.js";
import { buildRochesterConversationState } from "./rochesterConversationState.js";
import { validateRochesterAnswer } from "./rochesterAnswerValidate.js";
import { buildProSynthesisPayload, formatSearchResultsBlock, fetchRochesterRagPerplexityFallback } from "./proSearchTier.js";
import { parseBudgetFromEnv, fitGroqSynthesisPayload } from "./groqContextBudget.js";
import {
  buildSynthesisRequestHeaders,
  formatSynthesisHttpError,
  isOpenRouterBillingError,
  resolveRochesterSynthesisConfig,
  resolveSynthesisFallback,
  normalizeOpenAiChatCompletionsPayload,
} from "./llmProviderConfig.js";
import { sliceMessagesForActiveTopicWindow } from "./conversationContext.js";
import { sanitizeGroundedAnswerText } from "./answerSanitizer.js";
import { finalizeGroundedSearchAnswer } from "./groundedAnswerFinalize.js";
import {
  buildRochesterNearMissEvidenceAnswer,
  resolveEvidencePartMatch,
  shouldReplaceWithNearMissEvidenceAnswer,
  isNearMissPartEvidenceTurn,
  partTokensFromText,
} from "./rochesterDeterministicAnswers.js";
import { extractPinRowsFromText } from "./rochesterPinLookup.js";
import {
  sanitizeCitationUrl,
  pickVerifiedDatasheetUrl,
  datasheetUrlMatchesPart,
  filterSearchResultsForExactPart,
  refineDatasheetUrlForPart,
} from "./rochesterDatasheetUrl.js";
import { loadRochesterCommerceRecord } from "./rochesterCommerceRecord.js";
import { lookupTestpackDatasheetUrl } from "./testpackDatasheetRegistry.js";
import { filterResultsForProductScope } from "../../rochester-product-discovery/src/rag/retrieval/productContextFilter.js";
import {
  appendRagNumericHint,
  ragGroqBudget,
  ragSnippetChars,
  ragTopK,
} from "./rochesterRagSynthesis.js";
import { buildSpecRichSnippet } from "../../rochester-product-discovery/src/rag/retrieval/specEnrichment.js";
import { extractManufacturerHint } from "./rochesterCommerceIntent.js";
import { mergeConversationConstraints } from "./rochesterQueryConstraints.js";
import { resolveComparisonPairFromThread } from "./conversationEntities.js";

const RAG_ORCHESTRATOR_URL = new URL(
  "../../rochester-product-discovery/src/rag/ragOrchestrator.js",
  import.meta.url
).href;
const RAG_HYBRID_URL = new URL(
  "../../rochester-product-discovery/src/rag/hybridRetrieve.js",
  import.meta.url
).href;
const RAG_PROFILES_URL = new URL(
  "../../rochester-product-discovery/src/rag/manufacturerProfiles.js",
  import.meta.url
).href;
const RAG_DOCUMENT_LOADER_URL = new URL(
  "../../rochester-product-discovery/src/rag/retrieval/documentStoreLoader.js",
  import.meta.url
).href;
const RAG_DOCUMENT_SCOPE_URL = new URL(
  "../../rochester-product-discovery/src/rag/retrieval/documentScopedSearch.js",
  import.meta.url
).href;

/**
 * Named-part turns: if the retrieved chunks do not contain what was asked,
 * search the part's whole datasheet (bounded to that document) before any
 * web fallback, and report evidence coverage for the answer prompt.
 */
async function withPartDocumentEvidence(out, query, topK, options = {}) {
  const requestedPart = out?.requestedPart || options.requestedPart || "";
  if (!requestedPart || options.comparisonParts?.length || out?.comparisonParts?.length >= 2) return out;
  try {
    const [
      { ensurePartDocumentEvidence },
      { listDatasheetRagProfiles, profileChunksPath },
      { loadDocumentRowsFromStores, findDocumentIdsMentioningInStores },
    ] = await Promise.all([import(RAG_DOCUMENT_SCOPE_URL), import(RAG_PROFILES_URL), import(RAG_DOCUMENT_LOADER_URL)]);
    const profiles = listDatasheetRagProfiles();
    // Milvus mode: the whole-datasheet pass reads the SAME store (no v1 chunks.jsonl / Chroma).
    const milvus = out?.retrievalBackend === "milvus";
    const milvusHooks = milvus ? await (await import("./rochesterMilvusRag.js")).milvusDocumentStoreHooks() : null;
    const chunksPaths = milvus ? [] : profiles.map((p) => profileChunksPath(p));
    const ensured = await ensurePartDocumentEvidence({
      hits: out.results || [],
      query,
      requestedPart,
      chunksPaths,
      docTopK: Math.min(4, Math.max(2, Math.ceil(topK / 2))),
      // No chunks.jsonl on the deployed server → read the document from Chroma/OpenSearch.
      loadRows: milvusHooks ? milvusHooks.loadRows : (ids) => loadDocumentRowsFromStores(ids, profiles),
      findDocumentsMentioning: milvusHooks
        ? milvusHooks.findDocumentsMentioning
        : (token) => findDocumentIdsMentioningInStores(token, profiles),
    });
    if (ensured.documentScoped.triggered) {
      console.info(
        "[Rochester RAG] whole-datasheet pass",
        JSON.stringify({
          requestedPart,
          documents: ensured.documentScoped.documentIds.length,
          added: ensured.documentScoped.added,
          coverageBefore: Number(ensured.documentScoped.coverageBefore.ratio.toFixed(2)),
          coverageAfter: Number(ensured.coverage.ratio.toFixed(2)),
          missing: ensured.coverage.missing,
        })
      );
    }
    // A general part-profile query lists many section names; "missing" terms
    // there are not unanswered questions, so only specific asks report gaps.
    const { PART_PROFILE_RAG_TERMS } = await import("./rochesterInformationNeed.js");
    const coverage = query.includes(PART_PROFILE_RAG_TERMS)
      ? { ...ensured.coverage, covered: true, missing: [], profileQuery: true }
      : ensured.coverage;
    return {
      ...out,
      results: ensured.hits.map((h) => ({
        chunkId: h.chunkId,
        text: h.text,
        similarity: h.similarity ?? h.hybridScore ?? null,
        distance: h.distance ?? null,
        product: h.product,
        series: h.series,
        section: h.section,
        page: h.page,
        datasheet: h.datasheet,
        documentId: h.documentId,
        metadata: h.metadata,
      })),
      topK: ensured.hits.length,
      evidenceCoverage: coverage,
      documentScopedSearch: ensured.documentScoped,
    };
  } catch (err) {
    console.warn("[Rochester RAG] whole-datasheet pass skipped:", err?.message || err);
    return out;
  }
}

/** Reuse the server Transformers.js pipeline (Xenova/all-MiniLM-L6-v2) — same runtime as BGE reranker. */
async function createPerplexityRagEmbedder() {
  const { getEmbedding } = await import("./index.js");
  const model = process.env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
  // One top-level RAG turn can invoke discovery, targeted evidence retrieval,
  // and comparison retrieval. Reuse identical query vectors within that turn
  // instead of repeatedly running MiniLM for the same expanded query.
  const queryVectors = new Map();
  const embedQuery = (text) => {
    const key = String(text || "").trim() || "empty query";
    if (!queryVectors.has(key)) queryVectors.set(key, getEmbedding(key));
    return queryVectors.get(key);
  };
  return {
    provider: "perplexity-server",
    model,
    dimension: 384,
    embedQuery,
    embedDocuments: async (texts) => {
      const vectors = [];
      for (const t of texts) {
        vectors.push(await embedQuery(t));
      }
      return vectors;
    },
  };
}

const DEFAULT_COLLECTION =
  process.env.RAG_CHROMA_COLLECTION || "rochester_datasheets_poc";

let ragCollection = null;
let ragClient = null;

/** Chroma v3 needs an embeddingFunction; queries still use queryEmbeddings + getEmbedding. */
const rochesterDatasheetRagEmbeddingFunction = {
  generate: async (texts) => {
    const { getEmbedding } = await import("./index.js");
    const results = [];
    for (const txt of texts) {
      results.push(await getEmbedding(txt));
    }
    return results;
  },
};

async function getDatasheetRagCollection() {
  if (ragCollection) return ragCollection;

  const opts = getClientChromaOptions("rochester-electronics");
  if (!opts?.apiKey) {
    throw new Error(
      "Rochester Chroma not configured. Set CHROMA_API_KEY_ROCHESTER, CHROMA_TENANT_ROCHESTER, CHROMA_DATABASE_ROCHESTER in perplexity/.env"
    );
  }

  ragClient = new ChromaClient({
    host: opts.host,
    ssl: true,
    port: 443,
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      "x-chroma-token": opts.apiKey,
    },
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
    ...(opts.database ? { database: opts.database } : {}),
  });

  ragCollection = await ragClient.getOrCreateCollection({
    name: DEFAULT_COLLECTION,
    metadata: { source: "rochester-datasheet-rag-poc" },
    embeddingFunction: rochesterDatasheetRagEmbeddingFunction,
  });

  return ragCollection;
}

function hitFromRow(id, text, metadata, distance) {
  return {
    chunkId: id,
    text: text || "",
    similarity: distance != null ? 1 - distance : null,
    distance: distance ?? null,
    product: metadata?.productName || null,
    series: metadata?.series || metadata?.productGeneric || null,
    section: metadata?.section || null,
    page: metadata?.page ?? null,
    datasheet: metadata?.datasheetUrl || null,
    documentId: metadata?.documentId || null,
    metadata,
  };
}

/** Map RAG hits into the same shape Tavily/datasheet rows use for formatSearchResultsBlock + Groq. */
export function ragHitsToSearchResults(hits = []) {
  const maxSnip = ragSnippetChars();
  return hits.map((h, idx) => {
    const part =
      h.product ||
      h.metadata?.productName ||
      extractPartCandidates(h.text || "", { max: 1 })[0] ||
      `REI datasheet ${idx + 1}`;
    const section = h.section ? ` — ${h.section}` : "";
    const page = h.page != null ? ` (p.${h.page})` : "";
    const verified =
      pickVerifiedDatasheetUrl([h.datasheet, h.metadata?.datasheetUrl, h.url], part) ||
      lookupTestpackDatasheetUrl(part);
    return {
      title: `${part}${section}${page}`.trim(),
      url: sanitizeCitationUrl(verified || ""),
      snippet: buildSpecRichSnippet(h.text || "", maxSnip),
      sourceType: "datasheet",
      officialTechnicalPdf: Boolean(verified),
      listProductMpn: part,
      // Kept so the answer can link the exact page/section that was used.
      pdfPage: h.page != null && Number.isFinite(Number(h.page)) ? Number(h.page) : null,
      pdfSection: h.section || null,
      // Verified part identity of the datasheet (base/generic + orderable
      // variants from its ordering table) — used to tell a documented base
      // MPN (MC14528B) from a typo of the catalogue line (MC14528BCPG).
      listProductGeneric: h.metadata?.productGeneric || h.series || null,
      documentParts: h.metadata?.documentParts || null,
      documentId: h.documentId || h.metadata?.documentId || null,
      // Every part number printed in the FULL chunk (the snippet may be trimmed):
      // lets the answer layer see that the datasheet documents the requested MPN
      // even when Rochester's catalogue lists only another suffix of it.
      partTokens: partTokensFromText(h.text || ""),
      // Pin-function rows of the FULL chunk ("42 | D8_D9_P | O | ..."), so a
      // "what does pin 42 do" turn can be grounded on the exact row.
      pinRows: extractPinRowsFromText(h.text || ""),
    };
  });
}

/**
 * "Give me N Rochester products" — catalogue picks parts, RAG pulls spec-rich PDF excerpts per MPN.
 */
function pickDistinctCatalogProducts(flatResults = [], count = 5) {
  const list = Array.isArray(flatResults) ? flatResults : [];
  const datasheetUrlByPart = new Map();
  for (const row of list) {
    if (row.sourceType !== "datasheet" && !row.officialTechnicalPdf) continue;
    const part = extractPartCandidates(String(row.title || ""), { max: 1 })[0];
    const key = normalizePartKey(part || "");
    if (!key || datasheetUrlByPart.has(key)) continue;
    const ds = sanitizeCitationUrl(row.url || "");
    if (ds && (datasheetUrlMatchesPart(ds, part || row.title) || lookupTestpackDatasheetUrl(part) === ds)) {
      datasheetUrlByPart.set(key, ds);
    }
  }

  const picked = [];
  const seen = new Set();
  for (const row of list) {
    if (row.sourceType !== "catalog" && !row.officialCatalogRecord) continue;
    const part =
      extractPartCandidates(String(row.title || row.snippet || ""), { max: 1 })[0] ||
      String(row.title || "").split("|")[0].trim();
    const key = normalizePartKey(part || "");
    if (!key || key.length < 3 || seen.has(key)) continue;
    seen.add(key);
    picked.push({
      row,
      part,
      key,
      pageUrl: row.url || "",
      catalogSnippet: row.snippet || "",
      datasheetUrl: datasheetUrlByPart.get(key) || lookupTestpackDatasheetUrl(part) || "",
    });
    if (picked.length >= count) break;
  }
  return picked;
}

function verifiedDatasheetForPart(part, { catalogUrl = "", ragHits = [], extraUrls = [] } = {}) {
  const scoped = filterResultsForProductScope(ragHits, part);
  const fromHits = scoped.flatMap((h) => [
    h.datasheet,
    h.metadata?.datasheetUrl,
    h.url,
  ]);
  return pickVerifiedDatasheetUrl([catalogUrl, ...fromHits, ...extraUrls], part);
}

async function vectorlessSpecHitsForPart(part, specQ, topK = 8) {
  const rag = await searchDatasheetRag(specQ, topK, { requestedPart: part, forceRag: true });
  const hits = rag.results || [];
  const scoped = filterResultsForProductScope(hits, part);
  return { hits: scoped.length ? scoped : hits, retrievalBackend: rag.retrievalBackend || "vectorless_opensearch" };
}

async function enrichCatalogEntryForProductList(entry, { vectorlessList, maxSnip, logRetrieval = false }) {
  const { part, row, catalogSnippet, pageUrl, datasheetUrl: dsFromCatalog } = entry;
  const specQ = `${part} supply voltage V recommended operating conditions absolute maximum ratings temperature package access time MHz ns`;
  const pack = vectorlessList
    ? await vectorlessSpecHitsForPart(part, specQ, 8)
    : await (async () => {
        const embedder = await createPerplexityRagEmbedder();
        const { hybridRetrieveFormatted } = await import(RAG_HYBRID_URL);
        const hybrid = await hybridRetrieveFormatted(specQ, {
          topK: 8,
          embedder,
          requestedPart: part,
        });
        return { hits: hybrid.results, retrievalBackend: "hybrid_chroma_bge" };
      })();
  if (logRetrieval) {
    console.info(
      "[Rochester retrieval] " +
        JSON.stringify({
          strategy: "datasheet_rag",
          mode: "product_list_plus_specs",
          retrievalBackend: pack.retrievalBackend,
          vectorless: Boolean(vectorlessList),
        })
    );
  }
  const scoped = filterResultsForProductScope(pack.hits, part);
  const merged = scoped.map((r) => r.text).filter(Boolean).join("\n\n");
  const verifiedUrl = verifiedDatasheetForPart(part, {
    catalogUrl: dsFromCatalog,
    ragHits: scoped.length ? scoped : pack.hits,
    extraUrls: [row.datasheet, row.url],
  });
  const catalogBlock = catalogSnippet ? `Catalogue record:\n${catalogSnippet}` : "";
  const pageNote = pageUrl ? `Rochester product page (not the datasheet PDF): ${pageUrl}` : "";
  const datasheetNote = verifiedUrl ? `Verified datasheet PDF: ${verifiedUrl}` : "";
  const snippetBody = [catalogBlock, pageNote, datasheetNote, buildSpecRichSnippet(merged || row.snippet || "", maxSnip)]
    .filter(Boolean)
    .join("\n\n");
  return {
    title: part,
    url: pageUrl || "",
    snippet: snippetBody,
    sourceType: "catalog",
    officialCatalogRecord: true,
    officialTechnicalPdf: Boolean(verifiedUrl),
    listProductMpn: part,
    productPageUrl: pageUrl,
    datasheetUrl: verifiedUrl || "",
  };
}

async function loadMoreCatalogProductRows(userQuery, need, clientConfig, excludePartKeys = []) {
  const { fetchRochesterCommerceSearchResults } = await import("./rochesterCatalog.js");
  const catalog = await fetchRochesterCommerceSearchResults({
    query: userQuery,
    maxResults: Math.max(need * 5, 28),
    clientConfig,
    catalogContinuation: excludePartKeys.length
      ? { baseUserQuery: userQuery, count: need, excludePartKeys }
      : null,
    bypassCache: Boolean(excludePartKeys.length),
  });
  return pickDistinctCatalogProducts(catalog, need);
}

export async function searchDatasheetRagForProductList(
  userQuery,
  count = 5,
  clientConfig,
  options = {}
) {
  const { isRochesterVectorlessRagMode } = await import("./rochesterVectorlessRag.js");
  const vectorlessList = isRochesterVectorlessRagMode(options);

  const { fetchRochesterCommerceSearchResults } = await import("./rochesterCatalog.js");
  const need = Math.min(Math.max(1, Number(count) || 5), 20);
  const catalog = await fetchRochesterCommerceSearchResults({
    query: userQuery,
    maxResults: Math.max(need * 5, 28),
    clientConfig,
  });
  let productRows = pickDistinctCatalogProducts(catalog, need);

  if (!productRows.length) {
    const rag = await searchDatasheetRag(userQuery, Math.max(need * 2, 8), options);
    return ragHitsToSearchResults(rag.results).slice(0, need);
  }

  const maxSnip = Math.max(ragSnippetChars(), 3200);
  const out = [];
  const seen = new Set();

  async function addCatalogEntries(entries) {
    for (const entry of entries) {
      if (out.length >= need) break;
      const key = entry.key || normalizePartKey(entry.part || "");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(
        await enrichCatalogEntryForProductList(entry, {
          vectorlessList,
          maxSnip,
          logRetrieval: vectorlessList && out.length === 0,
        })
      );
    }
  }

  await addCatalogEntries(productRows);
  for (let pass = 0; out.length < need && pass < 3; pass++) {
    const more = await loadMoreCatalogProductRows(userQuery, need - out.length, clientConfig, [...seen]);
    if (!more.length) break;
    await addCatalogEntries(more);
  }

  console.info(
    "[Rochester retrieval] " +
      JSON.stringify({
        strategy: "datasheet_rag",
        mode: "product_list_plus_specs",
        count: need,
        catalogueRows: out.length,
        vectorless: Boolean(vectorlessList),
      })
  );

  return out.slice(0, need);
}

export async function searchDatasheetRag(query, topK = 5, options = {}) {
  // A family designation ("STM32L152xC") is not part metadata, so the exact-MPN
  // scope filter would drop every chunk. Retrieve unscoped; the whole-datasheet
  // pass then keeps only datasheets whose text documents the family.
  const designation = isFamilyDesignationToken(options.requestedPart) ? String(options.requestedPart).trim() : "";
  const coreOptions = designation ? { ...options, requestedPart: undefined, forceRag: true } : options;
  const out = await searchDatasheetRagCore(query, topK, coreOptions);
  const withPart = designation ? { ...out, requestedPart: designation } : out;
  return withPartDocumentEvidence(withPart, String(query || "").trim(), topK, options);
}

function isFamilyDesignationToken(token = "") {
  const t = String(token || "").trim();
  // Intel-style digit placeholder (8XC196KB) — keep in sync with rochesterDeterministicAnswers.js.
  if (/^\d{1,2}X[A-Z]{1,2}\d{2,}[A-Z0-9]*$/.test(t)) return true;
  return t.length >= 5 && /[A-Z]/.test(t) && /\d/.test(t) && /x/.test(t) && /^[A-Za-z0-9-]+$/.test(t);
}

async function searchDatasheetRagCore(query, topK = 5, options = {}) {
  const q = String(query || "").trim();
  if (!q) throw new Error("query is required");

  const { isRochesterVectorlessRagMode, searchDatasheetRag: vectorlessSearch, effectiveRochesterRetrievalMode } =
    await import("./rochesterVectorlessRag.js");
  if (effectiveRochesterRetrievalMode(options) === "milvus_rag") {
    const { searchDatasheetRagMilvus } = await import("./rochesterMilvusRag.js");
    return searchDatasheetRagMilvus(query, topK, options);
  }
  if (isRochesterVectorlessRagMode(options)) {
    return vectorlessSearch(query, topK, options);
  }

  console.info(
    "[Rochester RAG] vector retrieve",
    JSON.stringify({ query: q.slice(0, 160), topK })
  );

  const { orchestratedRetrieve } = await import(RAG_ORCHESTRATOR_URL);
  const { filterProfilesByManufacturerHint, listDatasheetRagProfiles } = await import(
    RAG_PROFILES_URL
  );
  const embedder = await createPerplexityRagEmbedder();
  const messages = options.messages || [];
  const constraints = mergeConversationConstraints(messages, q);
  const conversationState =
    options.conversationState ||
    (messages.length ? buildRochesterConversationState(messages, q) : null);
  const hint = options.manufacturerHint || extractManufacturerHint(q);
  const profiles = filterProfilesByManufacturerHint(listDatasheetRagProfiles(), hint);
  const comparison = resolveComparisonPairFromThread(messages, q);

  const { logProcessMemory } = await import("./memoryDiagnostics.js");
  logProcessMemory("RAG query start", { q: q.slice(0, 80), profiles: profiles.map((p) => p.id).join(",") });
  const pack = await orchestratedRetrieve(q, {
    topK: Math.min(Math.max(1, topK), 20),
    embedder,
    profiles,
    constraints,
    messages,
    conversationState,
    hasConversationState: messages.length > 0,
    manufacturerFilter: conversationState?.manufacturerFilter || null,
    manufacturerHint: hint,
    comparisonParts: comparison.needsClarification ? null : comparison.pair,
    forceRag: Boolean(options.forceRag),
    requestedPart: options.requestedPart || constraints.namedPart || undefined,
    debug: Boolean(options.debug || process.env.RAG_RETRIEVAL_DEBUG === "1"),
  });
  logProcessMemory("RAG query end", {
    hits: pack.results?.length || 0,
    rerankMode: pack.rerank?.mode || pack.results?.[0]?.rerankerMode || "",
  });

  const hits = pack.results.map((h) => ({
    chunkId: h.chunkId,
    text: h.text,
    similarity: h.hybridScore ?? h.similarity,
    distance: h.distance,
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
    scopeValidation: pack.scopeValidation || pack.debugReport?.validation || null,
    results: hits,
  };
}

function synthesisLlmConfig(env = process.env) {
  const readEnv = (key) => env[key] || "";
  return resolveRochesterSynthesisConfig(readEnv, env);
}

/**
 * Same Rochester system prompt + turn instructions as the live widget; evidence = RAG chunks only.
 */
export async function answerDatasheetRagWithGroq(query, topK = 5, options = {}) {
  const userQuery = String(query || "").trim();
  const retrieval = await searchDatasheetRag(userQuery, topK);
  const clientConfig = getClientConfig("rochester-electronics");
  let searchResults = ragHitsToSearchResults(retrieval.results);
  let ragPerplexityFallbackTurn = false;
  const rawMessages = Array.isArray(options.messages) ? options.messages : [];
  const messages = rawMessages.length ? sliceMessagesForActiveTopicWindow(rawMessages) : [];
  const requestMessages =
    messages.length ?
      messages
    : [{ role: "user", content: userQuery }];

  const requestedPart =
    retrieval.requestedPart ||
    extractPartCandidates(userQuery, { max: 1 })[0] ||
    "";

  if (requestedPart) {
    searchResults = filterSearchResultsForExactPart(searchResults, requestedPart);
    searchResults = dedupeSearchResultsByUrl(searchResults);
    if (!searchResults.length) {
      const record = await loadRochesterCommerceRecord({
        partNumber: requestedPart,
        clientConfig,
        bypassCache: true,
      }).catch(() => null);
      const catalogPdf = refineDatasheetUrlForPart(requestedPart, record?.datasheetUrl || "");
      if (catalogPdf) {
        searchResults = [
          {
            title: `${requestedPart} datasheet (PDF)`,
            url: catalogPdf,
            snippet: `Official Rochester Electronics catalogue datasheet for ${requestedPart}.`,
            sourceType: "datasheet",
            officialTechnicalPdf: true,
            listProductMpn: requestedPart,
          },
        ];
      } else {
        searchResults = [
          {
            title: requestedPart,
            url: "",
            snippet: `No verified datasheet PDF mapped to exact MPN ${requestedPart} in Rochester catalogue or scoped RAG results. Do not cite a different product's PDF.`,
            sourceType: "catalog",
            officialTechnicalPdf: false,
            listProductMpn: requestedPart,
          },
        ];
      }
    }
  }
  const topicHintEarly =
    options.topicHint ||
    retrieval.results[0]?.product ||
    extractPartCandidates(userQuery, { max: 1 })[0] ||
    "";
  const queryRoute = interpretRochesterQueryRoute(userQuery, messages, { topicHint: topicHintEarly });
  const perplexityApiKey =
    process.env.PERPLEXITY_API_KEY ||
    process.env.PPLX_API_KEY ||
    process.env.SUPERDEV_API_KEY ||
    "";
  const searchUrl =
    process.env.PERPLEXITY_SEARCH_URL ||
    process.env.STANDARD_SEARCH_URL ||
    "https://api.perplexity.ai/search";
  const maxSearchResults = Number(process.env.STANDARD_SEARCH_MAX_RESULTS || 8);

  if (
    isWeakRochesterDatasheetRagEvidence({
      searchResults,
      ragRoute: retrieval.route || retrieval.productionIntent?.route,
      scopeValidation: retrieval.scopeValidation,
      userQuery,
      queryRoute,
      ragTheoryOnlyTurn: String(retrieval.route || "").toLowerCase() === "theory",
      topicHint: topicHintEarly,
      messages,
    })
  ) {
    const fallbackHits = await fetchRochesterRagPerplexityFallback({
      userQuery,
      messages,
      topicHint: topicHintEarly,
      perplexityApiKey,
      searchUrl,
      clientConfig,
      maxSearchResults,
      queryRoute,
    });
    if (fallbackHits.length) {
      searchResults = dedupeSearchResultsByUrl([...fallbackHits, ...searchResults]);
      ragPerplexityFallbackTurn = true;
    }
  }

  const { url, apiKey, model } = synthesisLlmConfig();
  if (!apiKey) {
    return {
      ...retrieval,
      retrievalMode: "datasheet_rag",
      searchResults,
      answer: null,
      synthesisError:
        "Set OPENAI_API_KEY (or LLM_API_KEY), LLM_STANDARD_CHAT_URL, and LLM_STANDARD_MODEL=gpt-4.1-mini in perplexity/.env.",
    };
  }

  const evidenceMatch = resolveEvidencePartMatch(searchResults, requestedPart);
  const topicHint =
    options.topicHint ||
    evidenceMatch.listedPart ||
    retrieval.results[0]?.product ||
    extractPartCandidates(userQuery, { max: 1 })[0] ||
    "";

  const conversationState = buildRochesterConversationState(requestMessages, userQuery);
  let budget = ragGroqBudget(parseBudgetFromEnv(() => "", process.env));
  const searchBlock = appendRagNumericHint(
    formatSearchResultsBlock(searchResults, {
      clientConfig,
      maxSnippetChars: ragSnippetChars(),
    }),
    retrieval.numericClock
  );

  let synthPayload = buildProSynthesisPayload(
    { messages: requestMessages, max_tokens: budget.maxOutputTokens },
    searchBlock,
    model,
    {
      budget,
      synthesizer: "groq",
      clientConfig,
      topicHint,
      isFollowUp: Boolean(options.isFollowUp),
      isNarrowFollowUp: false,
      conversationState,
      datasheetRagMode: true,
      ragPerplexityFallbackTurn,
      ragTheoryOnlyTurn:
        ragPerplexityFallbackTurn ||
        String(retrieval.route || "").toLowerCase() === "theory",
    }
  );
  synthPayload.stream = false;
  synthPayload = fitGroqSynthesisPayload(synthPayload, budget);
  synthPayload.max_tokens = budget.maxOutputTokens ?? 8192;

  const readEnv = (key) => process.env[key] || "";
  const fallback = resolveSynthesisFallback(readEnv, process.env);
  const postSynth = (targetUrl, targetKey, payload) =>
    fetch(targetUrl, {
      method: "POST",
      headers: buildSynthesisRequestHeaders(targetKey, targetUrl),
      body: JSON.stringify(
        normalizeOpenAiChatCompletionsPayload(payload, {
          chatUrl: targetUrl,
          model: payload?.model,
        })
      ),
      signal: AbortSignal.timeout(120_000),
    });

  let response = await postSynth(url, apiKey, synthPayload);
  let errBody = "";
  if (!response.ok) {
    errBody = await response.text().catch(() => "");
    if (
      fallback &&
      isOpenRouterBillingError(response.status, errBody) &&
      /openrouter\.ai/i.test(url)
    ) {
      response = await postSynth(fallback.url, fallback.apiKey, {
        ...synthPayload,
        model: fallback.model,
      });
      errBody = response.ok ? "" : await response.text().catch(() => errBody);
    }
  }

  let parsed = {};
  if (response.ok) {
    parsed = JSON.parse(await response.text().catch(() => "{}"));
  } else if (errBody) {
    try {
      parsed = JSON.parse(errBody);
    } catch {
      parsed = {};
    }
  }
  if (!response.ok) {
    return {
      ...retrieval,
      retrievalMode: "datasheet_rag",
      searchResults,
      answer: null,
      synthesisError: formatSynthesisHttpError(response.status, errBody),
    };
  }

  let answer =
    parsed.choices?.[0]?.message?.content?.trim() ||
    parsed.choices?.[0]?.text?.trim() ||
    "";

  const validated = validateRochesterAnswer(answer, {
    userQuery,
    searchResults,
    topicHint: evidenceMatch.listedPart || topicHint,
    citationUrls: searchResults.map((r) => r.url).filter(Boolean),
    conversationState,
  });

  let displayText = sanitizeGroundedAnswerText(validated.text);
  if (
    shouldReplaceWithNearMissEvidenceAnswer(
      displayText,
      searchResults,
      requestedPart,
      userQuery
    )
  ) {
    const nearMiss = buildRochesterNearMissEvidenceAnswer(
      searchResults,
      requestedPart,
      userQuery
    );
    if (nearMiss) displayText = nearMiss;
  }
  displayText = finalizeGroundedSearchAnswer(displayText, searchResults, {
    query: userQuery,
    topicHint: evidenceMatch.listedPart || topicHint,
    companyName: clientConfig.defaultSource?.title || "Rochester Electronics",
    pruneHollowDatasheet: true,
    nearMissTurn: isNearMissPartEvidenceTurn(searchResults, requestedPart),
  });

  return {
    ...retrieval,
    retrievalMode: "datasheet_rag",
    searchResults,
    ragPerplexityFallbackTurn,
    answer: displayText,
    model,
    numericClock: retrieval.numericClock ?? null,
  };
}

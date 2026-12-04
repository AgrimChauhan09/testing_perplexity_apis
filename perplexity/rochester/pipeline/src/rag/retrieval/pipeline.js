import { createEmbedder } from "../embeddings/createEmbedder.js";
import { createVectorStore } from "../vector/vectorStore.js";
import { computeMaxClockFromHits } from "../numericClockAnswer.js";
import { resolveQueryPart } from "../productScope.js";
import { isChunkCorpusAvailable } from "./chunkCorpus.js";
import { bm25Search } from "./bm25Index.js";
import { rerankCandidates } from "./bgeReranker.js";
import { reciprocalRankFusion } from "./rrf.js";
import { applyMetadataBoost, detectQueryProduct } from "./metadataBoost.js";
import { loadRetrievalConfig } from "./retrievalConfig.js";
import { classifyRetrievalQuery } from "./queryRouter.js";
import {
  buildRetrievalDebugReport,
  persistDebugReport,
  printRetrievalDebug,
} from "./debugReport.js";
import {
  enrichHitsWithDocumentSpecs,
  expandQueryForSpecs,
  numericSpecScore,
} from "./specEnrichment.js";
import {
  chunkConflictsWithRequestedPart,
  filterResultsForProductScope,
  validateRetrievalProductScope,
} from "./productContextFilter.js";
import { filterHitsByManufacturer } from "./manufacturerIsolation.js";
import { classifyProductionQueryIntent, QueryIntent } from "./queryClassifier.js";
import { textMentionsPart } from "../partNumbers.js";

function mapVectorHit(h) {
  return {
    chunkId: h.id,
    text: h.text,
    similarity: h.similarity,
    distance: h.distance,
    product: h.metadata?.productName || null,
    series: h.metadata?.series || h.metadata?.productGeneric || null,
    section: h.metadata?.section || null,
    page: h.metadata?.page ?? null,
    datasheet: h.metadata?.datasheetUrl || null,
    documentId: h.metadata?.documentId || null,
    metadata: h.metadata || {},
    id: h.id,
  };
}

/**
 * Full pipeline: vector + BM25 → RRF → metadata boost → BGE rerank → top K.
 */
export async function runRetrievalPipeline(query, options = {}) {
  const cfg = { ...loadRetrievalConfig(), ...options.config };
  const routing = classifyRetrievalQuery(query);
  const productionIntent = classifyProductionQueryIntent(query, {
    namedPart: options.requestedPart ?? routing.detectedPart,
    hasConversationState: Boolean(options.hasConversationState),
  });
  const requestedPart =
    options.requestedPart ?? resolveQueryPart(query) ?? detectQueryProduct(query);

  if (
    (routing.route === "theory" || productionIntent.intent === QueryIntent.GENERAL_THEORY) &&
    !options.forceRag &&
    !requestedPart
  ) {
    return {
      query,
      route: "theory",
      intent: productionIntent.intent,
      productionIntent,
      requestedPart: null,
      extractedRequirements: options.extractedRequirements || null,
      results: [],
      numericClock: null,
      scopeValidation: { pass: true, reason: "theory_no_rag" },
      debug: null,
      config: cfg,
    };
  }

  const embedder = options.embedder || createEmbedder();
  const store = options.store || (await createVectorStore());
  const searchQuery = expandQueryForSpecs(query);

  const chunksPath = cfg.chunksPath;
  const corpusAvailable = chunksPath ? await isChunkCorpusAvailable(chunksPath) : false;
  const useBm25 = cfg.bm25Enabled && corpusAvailable;
  if (cfg.bm25Enabled && chunksPath && !corpusAvailable) {
    console.info(
      `[RAG] BM25/spec corpus unavailable at ${chunksPath} — using Chroma vector retrieval only.`
    );
  }

  // A multi-manufacturer request shares one expanded query embedding.
  const queryEmbedding = options.queryEmbedding || (await embedder.embedQuery(searchQuery));
  const vectorRaw = await store.query(queryEmbedding, cfg.vectorTopK);
  const vectorHits = vectorRaw.map((h, i) => ({
    ...mapVectorHit(h),
    vectorRank: i + 1,
  }));

  let bm25Hits = [];
  if (useBm25) {
    bm25Hits = await bm25Search(searchQuery, cfg.bm25TopK, cfg.chunksPath);
  }

  const vectorList = vectorHits.map((h) => ({
    id: h.chunkId,
    rank: h.vectorRank,
    source: "vector",
    hit: h,
  }));
  const bm25List = bm25Hits.map((h) => ({
    id: h.chunkId,
    rank: h.bm25Rank,
    source: "bm25",
    hit: h,
  }));

  const rrfMerged = reciprocalRankFusion(
    useBm25 ? [vectorList, bm25List] : [vectorList],
    { k: cfg.rrfK, topK: cfg.rrfTopK }
  );

  const boosted = applyMetadataBoost(rrfMerged, query, {
    manufacturerFilter: options.manufacturerFilter,
  }).map((h) => ({
    ...h,
    finalScore: (h.finalScore ?? h.rrfScore ?? 0) + numericSpecScore(h.text, h.section),
  }));
  boosted.sort((a, b) => (b.finalScore ?? 0) - (a.finalScore ?? 0));

  const deferRerank = Boolean(options.deferRerank);
  const rerankLimit = Math.min(cfg.rerankCandidateLimit || 16, cfg.rrfTopK || 30);
  const finalTopK = options.topK ?? cfg.rerankTopK;
  // Multi-collection retrieve keeps the full RRF/boosted pool (up to RRF_TOP_K)
  // and defers BGE until after merge. Single-collection still caps before BGE.
  const rerankPool = deferRerank
    ? boosted.slice(0, options.topK ?? cfg.rrfTopK)
    : boosted.slice(0, rerankLimit);

  const reranked = deferRerank
    ? rerankPool.map((candidate, index) => ({
        ...candidate,
        rerankScore: candidate.finalScore ?? candidate.rrfScore ?? candidate.similarity ?? 0,
        rerankRank: index + 1,
        rerankerMode: "deferred",
      }))
    : await rerankCandidates(query, rerankPool, {
        model: cfg.rerankerModel,
        topK: finalTopK,
        enabled: cfg.rerankerEnabled,
        embedder,
        skipHfReranker: Boolean(options.skipHfReranker),
      });

  let results = reranked.map((h) => ({
    ...h,
    hybridScore: h.rerankScore ?? h.finalScore ?? h.rrfScore ?? h.similarity,
  }));

  results = filterResultsForProductScope(results, requestedPart);
  results = filterHitsByManufacturer(results, options.manufacturerFilter);

  if (!results.length && requestedPart && useBm25) {
    const bm25Rescue = await bm25Search(`${requestedPart} specifications electrical`, 24, cfg.chunksPath);
    const mapped = bm25Rescue.map((h, i) => ({
      chunkId: h.chunkId,
      text: h.text,
      section: h.section,
      page: h.page,
      product: h.metadata?.productName,
      metadata: h.metadata || {},
      bm25Rank: i + 1,
    }));
    results = filterResultsForProductScope(mapped, requestedPart).slice(
      0,
      deferRerank ? options.topK ?? cfg.rrfTopK : finalTopK
    );
  }

  if (!results.length && requestedPart) {
    const rescue = reranked
      .filter(
        (h) =>
          textMentionsPart(h.text, requestedPart) &&
          !chunkConflictsWithRequestedPart(h, requestedPart)
      )
      .slice(0, deferRerank ? options.topK ?? cfg.rrfTopK : finalTopK);
    if (rescue.length) results = rescue;
  }

  if (!deferRerank && corpusAvailable && cfg.chunksPath) {
    results = await enrichHitsWithDocumentSpecs(results, cfg.chunksPath, {
      maxExtraPerDoc: Number(process.env.RAG_SPEC_EXTRA_CHUNKS || 5),
      requestedPart: requestedPart || "",
    });
  }

  results = filterResultsForProductScope(results, requestedPart);
  results = filterHitsByManufacturer(results, options.manufacturerFilter);

  const scopeValidation = validateRetrievalProductScope(results, requestedPart);

  const numericClock = computeMaxClockFromHits(
    filterResultsForProductScope(boosted.slice(0, 40), requestedPart),
    query
  );

  const pack = {
    query,
    route: routing.route === "mixed" ? "mixed" : "rag",
    intent: productionIntent.intent,
    productionIntent,
    manufacturerFilter: options.manufacturerFilter || null,
    requestedPart: requestedPart || null,
    detectedPart: routing.detectedPart,
    extractedRequirements: options.extractedRequirements || null,
    results,
    numericClock,
    scopeValidation,
    config: cfg,
    debug: {
      vector: vectorHits,
      bm25: bm25Hits,
      rrf: rrfMerged,
      reranked,
    },
  };

  if (cfg.debug || options.debug) {
    const report = buildRetrievalDebugReport(pack);
    printRetrievalDebug(report);
    if (cfg.debugDir) {
      pack.debugFile = await persistDebugReport(report, cfg.debugDir);
    }
    pack.debugReport = report;
  }

  return pack;
}

export async function pipelineRetrieveFormatted(query, options = {}) {
  const pack = await runRetrievalPipeline(query, options);
  return {
    query: pack.query,
    route: pack.route,
    topK: pack.results.length,
    requestedPart: pack.requestedPart,
    numericClock: pack.numericClock,
    results: pack.results,
    debugReport: pack.debugReport,
    debugFile: pack.debugFile,
    scopeValidation: pack.scopeValidation,
  };
}

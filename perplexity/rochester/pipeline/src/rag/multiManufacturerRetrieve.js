import { createVectorStore } from "./vector/vectorStore.js";
import { pipelineRetrieveFormatted } from "./retrieval/pipeline.js";
import { resolveQueryPart } from "./productScope.js";
import { expandQueryForSpecs, enrichHitsWithDocumentSpecs } from "./retrieval/specEnrichment.js";
import { isChunkCorpusAvailable } from "./retrieval/chunkCorpus.js";
import { rerankCandidates } from "./retrieval/bgeReranker.js";
import { loadRetrievalConfig } from "./retrieval/retrievalConfig.js";
import {
  filterResultsForProductScope,
  validateRetrievalProductScope,
} from "./retrieval/productContextFilter.js";
import { filterHitsByManufacturer } from "./retrieval/manufacturerIsolation.js";
import {
  listDatasheetRagProfiles,
  profileChunksPath,
  resolveManufacturerProfile,
} from "./manufacturerProfiles.js";

// Vector collection setup is stable for the lifetime of the API process.  By
// retaining the initialized store we avoid an extra remote getCollection call
// for every chat turn.  A failed initialization is never cached.
const storeByCollection = new Map();

async function getProfileStore(profile, options = {}) {
  if (options.storesByProfileId?.[profile.id]) {
    return options.storesByProfileId[profile.id];
  }
  const key = `${process.env.RAG_VECTOR_BACKEND || "auto"}:${profile.vectorCollection}`;
  if (process.env.RAG_STORE_CACHE_DISABLED === "1") {
    return createVectorStore({ ...process.env, RAG_VECTOR_COLLECTION: profile.vectorCollection });
  }
  if (!storeByCollection.has(key)) {
    const pending = createVectorStore({
      ...process.env,
      RAG_VECTOR_COLLECTION: profile.vectorCollection,
    }).catch((error) => {
      storeByCollection.delete(key);
      throw error;
    });
    storeByCollection.set(key, pending);
  }
  return storeByCollection.get(key);
}

function scoreHit(h) {
  return Number(h.hybridScore ?? h.rerankScore ?? h.finalScore ?? h.rrfScore ?? h.similarity ?? 0);
}

function dedupeHits(hits) {
  const byId = new Map();
  for (const h of hits) {
    const key = h.chunkId || h.id;
    if (!key) continue;
    const prev = byId.get(key);
    if (!prev || scoreHit(h) > scoreHit(prev)) byId.set(key, h);
  }
  return [...byId.values()].sort((a, b) => scoreHit(b) - scoreHit(a));
}

async function enrichMergedHits(results, requestedPart) {
  const groups = new Map();
  for (const hit of results) {
    const id = hit.ragProfile || "rei";
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(hit);
  }
  const enriched = [];
  for (const [profileId, hits] of groups) {
    let profile;
    try {
      profile = resolveManufacturerProfile(profileId);
    } catch {
      enriched.push(...hits);
      continue;
    }
    const chunksPath = profileChunksPath(profile);
    if (await isChunkCorpusAvailable(chunksPath)) {
      const extra = await enrichHitsWithDocumentSpecs(hits, chunksPath, {
        maxExtraPerDoc: Number(process.env.RAG_SPEC_EXTRA_CHUNKS || 5),
        requestedPart: requestedPart || "",
      });
      enriched.push(...extra);
    } else {
      enriched.push(...hits);
    }
  }
  const order = new Map(results.map((h, i) => [h.chunkId || h.id, i]));
  enriched.sort(
    (a, b) => (order.get(a.chunkId || a.id) ?? 0) - (order.get(b.chunkId || b.id) ?? 0)
  );
  return enriched;
}

/**
 * Run hybrid retrieval across one or more manufacturer profiles; merge by score.
 * BGE runs once on the merged pool (not once per vector collection).
 */
export async function multiManufacturerRetrieveFormatted(query, options = {}) {
  const profiles = options.profiles || listDatasheetRagProfiles(process.env);
  if (!profiles.length) {
    throw new Error("No RAG manufacturer profiles configured (RAG_DATASHEET_MANUFACTURERS)");
  }

  const cfg = { ...loadRetrievalConfig(), ...options.config };
  const topK = Math.min(Math.max(1, options.topK ?? cfg.rerankTopK ?? 8), 20);
  const rerankLimit = Math.min(
    Math.max(1, cfg.rerankCandidateLimit || 16),
    cfg.rrfTopK || 30
  );
  const requestedPart = options.requestedPart ?? resolveQueryPart(query) ?? null;
  const forceRag = options.forceRag ?? Boolean(requestedPart);
  const pipelineOpts = { ...options, topK, requestedPart, forceRag };
  if (!pipelineOpts.queryEmbedding && options.embedder?.embedQuery) {
    pipelineOpts.queryEmbedding = await options.embedder.embedQuery(expandQueryForSpecs(query));
  }

  if (profiles.length === 1) {
    const profile = profiles[0];
    const store = await getProfileStore(profile, options);
    const pack = await pipelineRetrieveFormatted(query, {
      ...pipelineOpts,
      store,
      config: {
        ...(options.config || {}),
        chunksPath: profileChunksPath(profile),
      },
    });
    return {
      ...pack,
      results: (pack.results || []).map((h) => ({
        ...h,
        ragProfile: h.ragProfile || profile.id,
      })),
      profiles: [profile.id],
    };
  }

  const merged = [];
  let route = "rag";
  let requestedPartOut = requestedPart;
  let numericClock = null;
  let scopeValidation = null;

  const packs = await Promise.all(
    profiles.map(async (profile) => {
      const store = await getProfileStore(profile, options);
      const pack = await pipelineRetrieveFormatted(query, {
        ...pipelineOpts,
        // Keep RRF_TOP_K per collection; do not BGE until after merge.
        topK: cfg.rrfTopK,
        deferRerank: true,
        skipHfReranker: true,
        store,
        config: {
          ...(options.config || {}),
          chunksPath: profileChunksPath(profile),
        },
      });
      return { profile, pack };
    })
  );

  for (const { profile, pack } of packs) {
    if (pack.route === "theory" && !forceRag) continue;
    route = pack.route || route;
    requestedPartOut = pack.requestedPart ?? requestedPartOut;
    numericClock = pack.numericClock ?? numericClock;
    scopeValidation = pack.scopeValidation ?? scopeValidation;
    for (const h of pack.results || []) {
      merged.push({
        ...h,
        ragProfile: profile.id,
        hybridScore: scoreHit(h),
      });
    }
  }

  let combined = dedupeHits(merged);
  combined = filterResultsForProductScope(combined, requestedPartOut);
  combined = filterHitsByManufacturer(combined, options.manufacturerFilter);

  const rerankPool = combined.slice(0, rerankLimit);
  let ranked = await rerankCandidates(query, rerankPool, {
    model: cfg.rerankerModel,
    topK,
    enabled: cfg.rerankerEnabled,
    embedder: options.embedder || null,
    skipHfReranker: Boolean(options.skipHfReranker),
  });

  let results = ranked.map((h) => ({
    ...h,
    hybridScore: h.rerankScore ?? h.finalScore ?? h.rrfScore ?? h.similarity,
  }));

  results = filterResultsForProductScope(results, requestedPartOut);
  results = filterHitsByManufacturer(results, options.manufacturerFilter);
  results = await enrichMergedHits(results, requestedPartOut);
  results = filterResultsForProductScope(results, requestedPartOut);
  results = filterHitsByManufacturer(results, options.manufacturerFilter);
  results = results.slice(0, topK);

  scopeValidation = validateRetrievalProductScope(results, requestedPartOut);

  return {
    query,
    route: merged.length ? route : forceRag ? "rag" : "theory",
    topK: results.length,
    requestedPart: requestedPartOut,
    numericClock,
    results,
    scopeValidation,
    profiles: profiles.map((p) => p.id),
    rerank: {
      candidateLimit: rerankLimit,
      pooled: rerankPool.length,
      mode: results[0]?.rerankerMode || null,
    },
  };
}

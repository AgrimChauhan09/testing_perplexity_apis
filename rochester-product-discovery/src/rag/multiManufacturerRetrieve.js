import path from "node:path";

import { createVectorStore } from "./vector/vectorStore.js";
import { pipelineRetrieveFormatted } from "./retrieval/pipeline.js";
import { resolveQueryPart } from "./productScope.js";
import { expandQueryForSpecs } from "./retrieval/specEnrichment.js";
import {
  listDatasheetRagProfiles,
  profileChunksPath,
} from "./manufacturerProfiles.js";

// Chroma collection setup is stable for the lifetime of the API process.  By
// retaining the initialized store we avoid an extra remote getCollection call
// for every chat turn.  A failed initialization is never cached.
const storeByCollection = new Map();

async function getProfileStore(profile) {
  const key = `${process.env.RAG_VECTOR_BACKEND || "auto"}:${profile.chromaCollection}`;
  if (process.env.RAG_STORE_CACHE_DISABLED === "1") {
    return createVectorStore({ ...process.env, RAG_CHROMA_COLLECTION: profile.chromaCollection });
  }
  if (!storeByCollection.has(key)) {
    const pending = createVectorStore({
      ...process.env,
      RAG_CHROMA_COLLECTION: profile.chromaCollection,
    }).catch((error) => {
      storeByCollection.delete(key);
      throw error;
    });
    storeByCollection.set(key, pending);
  }
  return storeByCollection.get(key);
}

function scoreHit(h) {
  return Number(h.hybridScore ?? h.rerankScore ?? h.finalScore ?? h.similarity ?? 0);
}

/**
 * Run hybrid retrieval across one or more manufacturer profiles; merge by score.
 */
export async function multiManufacturerRetrieveFormatted(query, options = {}) {
  const profiles = options.profiles || listDatasheetRagProfiles(process.env);
  if (!profiles.length) {
    throw new Error("No RAG manufacturer profiles configured (RAG_DATASHEET_MANUFACTURERS)");
  }

  const topK = Math.min(Math.max(1, options.topK ?? 8), 20);
  const perSourceK = Math.min(Math.max(topK, Math.ceil(topK * 1.5)), 20);
  const requestedPart = options.requestedPart ?? resolveQueryPart(query) ?? null;
  const forceRag = options.forceRag ?? Boolean(requestedPart);
  const pipelineOpts = { ...options, topK, requestedPart, forceRag };
  if (!pipelineOpts.queryEmbedding && options.embedder?.embedQuery) {
    pipelineOpts.queryEmbedding = await options.embedder.embedQuery(expandQueryForSpecs(query));
  }

  if (profiles.length === 1) {
    const profile = profiles[0];
    const store = await getProfileStore(profile);
    return pipelineRetrieveFormatted(query, {
      ...pipelineOpts,
      store,
      config: {
        ...(options.config || {}),
        chunksPath: profileChunksPath(profile),
      },
    });
  }

  const merged = [];
  let route = "rag";
  let requestedPartOut = requestedPart;
  let numericClock = null;
  let scopeValidation = null;

  const packs = await Promise.all(profiles.map(async (profile) => {
    const store = await getProfileStore(profile);
    const pack = await pipelineRetrieveFormatted(query, {
      ...pipelineOpts,
      topK: perSourceK,
      store,
      config: {
        ...(options.config || {}),
        chunksPath: profileChunksPath(profile),
      },
    });
    return { profile, pack };
  }));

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

  const byId = new Map();
  for (const h of merged) {
    const key = h.chunkId || h.id;
    if (!key) continue;
    const prev = byId.get(key);
    if (!prev || scoreHit(h) > scoreHit(prev)) byId.set(key, h);
  }

  const results = [...byId.values()]
    .sort((a, b) => scoreHit(b) - scoreHit(a))
    .slice(0, topK);

  return {
    query,
    route: merged.length ? route : forceRag ? "rag" : "theory",
    topK: results.length,
    requestedPart: requestedPartOut,
    numericClock,
    results,
    scopeValidation,
    profiles: profiles.map((p) => p.id),
  };
}

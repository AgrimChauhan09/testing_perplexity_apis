import "./loadEnv.js";
import { pipelineRetrieveFormatted, runRetrievalPipeline } from "./retrieval/pipeline.js";

/**
 * Hybrid retrieval entry (vector + BM25 + RRF + rerank + product boost).
 * Reuses existing Chroma rows and chunks.jsonl — no re-ingest.
 */
export async function hybridRetrieveChunks(query, options = {}) {
  const pack = await runRetrievalPipeline(query, options);
  return {
    results: pack.results,
    requestedPart: pack.requestedPart,
    route: pack.route,
    candidateCount: pack.debug?.rrf?.length ?? pack.results.length,
    gatedCount: pack.debug?.reranked?.length ?? pack.results.length,
    numericClock: pack.numericClock,
    debugReport: pack.debugReport,
    debugFile: pack.debugFile,
  };
}

export async function hybridRetrieveFormatted(query, options = {}) {
  return pipelineRetrieveFormatted(query, options);
}

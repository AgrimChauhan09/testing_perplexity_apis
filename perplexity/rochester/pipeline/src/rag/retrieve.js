import "./loadEnv.js";
import { orchestratedRetrieve } from "./ragOrchestrator.js";

/**
 * @param {string} query
 * @param {{ topK?: number, embedder?: import('./embeddings/createEmbedder.js').Embedder, store?: import('./vector/vectorStore.js').LocalVectorStore }} [options]
 * @returns {Promise<RetrievalHit[]>}
 */
export async function retrieveChunks(query, options = {}) {
  const pack = await orchestratedRetrieve(query, options);
  return pack.results;
}

export async function retrieveFormatted(query, options = {}) {
  return orchestratedRetrieve(query, options);
}

import "./loadEnv.js";
import { hybridRetrieveFormatted, hybridRetrieveChunks } from "./hybridRetrieve.js";

/**
 * @typedef {object} RetrievalHit
 * @property {string} chunkId
 * @property {string} text
 * @property {number|null} similarity
 * @property {number|null} distance
 * @property {string|null} product
 * @property {string|null} series
 * @property {string|null} section
 * @property {string|number|null} page
 * @property {string|null} datasheet
 * @property {string|null} documentId
 * @property {Record<string, unknown>} metadata
 */

/**
 * @param {string} query
 * @param {{ topK?: number, embedder?: import('./embeddings/createEmbedder.js').Embedder, store?: import('./vector/vectorStore.js').LocalVectorStore }} [options]
 * @returns {Promise<RetrievalHit[]>}
 */
export async function retrieveChunks(query, options = {}) {
  const pack = await hybridRetrieveChunks(query, options);
  return pack.results;
}

export async function retrieveFormatted(query, options = {}) {
  return hybridRetrieveFormatted(query, options);
}

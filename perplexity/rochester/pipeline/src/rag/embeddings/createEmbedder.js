import { assertEmbeddingConfig, loadEmbeddingConfig } from "./config.js";
import { createOpenAiCompatibleEmbedder } from "./openaiCompatible.js";
import { createXenovaEmbedder } from "./xenova.js";

/**
 * @typedef {object} Embedder
 * @property {string} provider
 * @property {string} model
 * @property {number|null} dimension
 * @property {(texts: string[]) => Promise<number[][]>} embedDocuments
 * @property {(text: string) => Promise<number[]>} embedQuery
 */

export function createEmbedder(env = process.env) {
  const config = loadEmbeddingConfig(env);
  assertEmbeddingConfig(config);

  switch (config.provider) {
    case "xenova":
    case "huggingface":
      return createXenovaEmbedder(config);
    case "openai":
    case "openai-compatible":
      return createOpenAiCompatibleEmbedder(config);
    default:
      throw new Error(`Unsupported RAG_EMBEDDING_PROVIDER: ${config.provider}`);
  }
}

export { loadEmbeddingConfig, assertEmbeddingConfig };

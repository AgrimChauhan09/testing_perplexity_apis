import { createEmbedder } from "../embeddings/createEmbedder.js";

/** @type {import("../embeddings/createEmbedder.js").Embedder | null} */
let embedder = null;

async function getEmbedder() {
  if (!embedder) embedder = createEmbedder();
  return embedder;
}

/**
 * Chroma v3 requires an embeddingFunction on getOrCreateCollection even when
 * upsert/query use precomputed vectors. Without this, the client tries
 * DefaultEmbeddingFunction (@chroma-core/default-embed).
 */
export function createChromaEmbeddingFunction() {
  return {
    generate: async (texts) => {
      const e = await getEmbedder();
      const out = [];
      for (const t of texts) {
        out.push(await e.embedQuery(String(t ?? "")));
      }
      return out;
    },
  };
}

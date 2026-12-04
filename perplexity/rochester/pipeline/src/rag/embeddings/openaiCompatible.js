/**
 * OpenAI /v1/embeddings compatible client.
 */

async function postEmbeddings(config, input) {
  const res = await fetch(`${config.baseUrl}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: config.model,
      input,
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body.error?.message || res.statusText || "embedding request failed";
    throw new Error(`Embeddings API ${res.status}: ${msg}`);
  }

  const data = body.data;
  if (!Array.isArray(data)) throw new Error("Embeddings API returned no data array");
  return data.sort((a, b) => a.index - b.index).map((row) => row.embedding);
}

function validateDimension(config, vectors) {
  if (!vectors.length) return;
  const dim = vectors[0].length;
  if (config.dimension && dim !== config.dimension) {
    throw new Error(
      `Embedding dimension ${dim} does not match RAG_EMBEDDING_DIMENSION=${config.dimension}`
    );
  }
}

export function createOpenAiCompatibleEmbedder(config) {
  let resolvedDim = config.dimension;

  async function embedBatch(texts) {
    const cleaned = texts.map((t) => String(t || "").slice(0, 8000));
    const vectors = [];
    for (let i = 0; i < cleaned.length; i += config.batchSize) {
      const slice = cleaned.slice(i, i + config.batchSize);
      const batch = await postEmbeddings(config, slice);
      vectors.push(...batch);
    }
    if (!resolvedDim && vectors[0]) resolvedDim = vectors[0].length;
    validateDimension({ ...config, dimension: resolvedDim }, vectors);
    return vectors;
  }

  return {
    provider: config.provider,
    model: config.model,
    get dimension() {
      return resolvedDim;
    },
    embedDocuments: embedBatch,
    async embedQuery(text) {
      const [vec] = await embedBatch([text]);
      return vec;
    },
  };
}

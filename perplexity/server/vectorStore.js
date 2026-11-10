/**
 * VectorStore — interface layer over the QA-turn semantic cache
 *
 * Auto-selects backend based on environment:
 *   OPENSEARCH_URL set  →  OpenSearch (local Docker or AWS OpenSearch Service)
 *   OPENSEARCH_URL unset →  Chroma (current production / Render mode)
 *
 * Interface is identical in both modes:
 *   vectorStore.init(collection)              → void  (Chroma only; no-op for OpenSearch)
 *   vectorStore.isReady                       → boolean
 *   vectorStore.search(queryVector, nResults) → VectorHit[]
 *   vectorStore.upsert(id, vector, meta, doc) → boolean
 *   vectorStore.deleteMany(ids)               → void
 *
 * AWS swap: set OPENSEARCH_URL=https://your-domain.region.es.amazonaws.com
 *           No other file needs to change.
 */

/** @typedef {{ id: string, distance: number, metadata: Record<string, any> }} VectorHit */

const OPENSEARCH_INDEX = "ae_qa_turns"; // kNN index name in OpenSearch


class ChromaVectorStore {
  constructor() {
    /** @type {import("chromadb").Collection | null} */
    this._collection = null;
  }

  init(collection) {
    this._collection = collection;
    if (collection) {
      console.log("[VectorStore/Chroma] Backend ready.");
    } else {
      console.warn("[VectorStore/Chroma] No collection — memory-fallback-only mode.");
    }
  }

  get isReady() { return this._collection !== null; }

  /** @returns {Promise<VectorHit[]>} */
  async search(queryVector, nResults = 10) {
    if (!this._collection) return [];
    try {
      const res = await this._collection.query({
        queryEmbeddings: [queryVector],
        nResults,
      });
      if (!res?.ids?.[0]?.length) return [];
      const ids       = res.ids[0];
      const distances = res.distances?.[0] ?? ids.map(() => 0);
      const metadatas = res.metadatas?.[0] ?? ids.map(() => ({}));
      return ids.map((id, i) => ({ id, distance: distances[i] ?? 0, metadata: metadatas[i] ?? {} }));
    } catch (err) {
      console.warn("[VectorStore/Chroma] search() warning:", err.message);
      return [];
    }
  }

  async upsert(id, vector, metadata, document) {
    if (!this._collection) return false;
    try {
      await this._collection.upsert({ ids: [id], embeddings: [vector], metadatas: [metadata], documents: [document] });
      return true;
    } catch (err) {
      console.error("[VectorStore/Chroma] upsert() error:", err.message);
      return false;
    }
  }

  async deleteMany(ids) {
    if (!this._collection || !ids.length) return;
    try { await this._collection.delete({ ids }); }
    catch (err) { console.error("[VectorStore/Chroma] deleteMany() error:", err.message); }
  }
}

// ── OpenSearch backend (local Docker → AWS target) ───────────────────────────

class OpenSearchVectorStore {
  constructor(url) {
    this._url    = url;
    this._client = null;
    this._ready  = false;
  }

  async _connect() {
    if (this._client) return;
    const { Client } = await import("@opensearch-project/opensearch");
    const opts = {
      node: this._url,
      ssl: this._url.startsWith("https") ? { rejectUnauthorized: false } : undefined,
    };
    const username = String(process.env.OPENSEARCH_USERNAME || process.env.OPENSEARCH_USER || "").trim();
    const password = String(process.env.OPENSEARCH_PASSWORD || "").trim();
    if (username && password) {
      opts.auth = { username, password };
    }
    this._client = new Client(opts);
    await this._ensureIndex();
    this._ready = true;
    console.log(`[VectorStore/OpenSearch] Connected → ${this._url}`);
  }

  /**
   * Create the kNN index if it doesn't exist yet.
   * 384 dimensions = MiniLM-L6-v2 (same as today's Chroma embeddings).
   * AWS: Bedrock Titan Embeddings v2 also outputs 384 by default.
   */
  async _ensureIndex() {
    try {
      const exists = await this._client.indices.exists({ index: OPENSEARCH_INDEX });
      if (exists.body) return;

      await this._client.indices.create({
        index: OPENSEARCH_INDEX,
        body: {
          settings: { "index.knn": true },
          mappings: {
            properties: {
              vector: {
                type: "knn_vector",
                dimension: 384,
                method: { name: "hnsw", space_type: "l2", engine: "nmslib" },
              },
              // Metadata fields stored alongside the vector
              type:                 { type: "keyword" },
              sessionId:            { type: "keyword" },
              userId:               { type: "keyword" },
              storedQuery:          { type: "text" },
              storedAnswer:         { type: "text", index: false },
              sourcesJson:          { type: "keyword", index: false },
              relatedQuestionsJson: { type: "keyword", index: false },
              entitiesJson:         { type: "keyword", index: false },
              createdAt:            { type: "keyword", index: false },
              lastVerifiedAt:       { type: "keyword", index: false },
            },
          },
        },
      });
      console.log(`[VectorStore/OpenSearch] Index '${OPENSEARCH_INDEX}' created.`);
    } catch (err) {
      console.error("[VectorStore/OpenSearch] _ensureIndex() error:", err.message);
    }
  }

  init(_ignored) {
    console.log(`[VectorStore/OpenSearch] Will connect to ${this._url} on first use.`);
  }

  get isReady() { return true; } // OpenSearch connects lazily; always attempt

  /** @returns {Promise<VectorHit[]>} */
  async search(queryVector, nResults = 10) {
    try {
      await this._connect();
      const res = await this._client.search({
        index: OPENSEARCH_INDEX,
        body: {
          size: nResults,
          query: {
            knn: {
              vector: { vector: queryVector, k: nResults },
            },
          },
        },
      });

      const hits = res.body?.hits?.hits ?? [];
      return hits.map((h) => ({
        id:       h._id,
        distance: 1 - (h._score ?? 0),
        metadata: h._source ?? {},
      }));
    } catch (err) {
      console.warn("[VectorStore/OpenSearch] search() warning:", err.message);
      return [];
    }
  }

  async upsert(id, vector, metadata, _document) {
    try {
      await this._connect();
      await this._client.index({
        index:   OPENSEARCH_INDEX,
        id,
        body:    { vector, ...metadata },
        refresh: "wait_for",
      });
      return true;
    } catch (err) {
      console.error("[VectorStore/OpenSearch] upsert() error:", err.message);
      return false;
    }
  }

  async deleteMany(ids) {
    if (!ids.length) return;
    try {
      await this._connect();
      await this._client.deleteByQuery({
        index: OPENSEARCH_INDEX,
        body:  { query: { ids: { values: ids } } },
      });
    } catch (err) {
      console.error("[VectorStore/OpenSearch] deleteMany() error:", err.message);
    }
  }
}


let _backend = null;

function getBackend() {
  if (_backend) return _backend;
  if (process.env.OPENSEARCH_URL) {
    _backend = new OpenSearchVectorStore(process.env.OPENSEARCH_URL);
    console.log(`[VectorStore] Using OpenSearch → ${process.env.OPENSEARCH_URL}`);
  } else {
    _backend = new ChromaVectorStore();
    console.log("[VectorStore] Using Chroma (set OPENSEARCH_URL to use OpenSearch)");
  }
  return _backend;
}

export const vectorStore = {
  init:        (collection)               => getBackend().init(collection),
  get isReady()                           { return getBackend().isReady; },
  search:      (queryVector, nResults)    => getBackend().search(queryVector, nResults),
  upsert:      (id, vec, meta, doc)       => getBackend().upsert(id, vec, meta, doc),
  deleteMany:  (ids)                      => getBackend().deleteMany(ids),
};

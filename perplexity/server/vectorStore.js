/**
 * VectorStore — Milvus-backed QA-turn semantic cache (ae_conversations qa_turn rows).
 *
 *   vectorStore.init(collection)              → void
 *   vectorStore.isReady                       → boolean
 *   vectorStore.search(queryVector, nResults) → VectorHit[]
 *   vectorStore.upsert(id, vector, meta, doc) → boolean
 *   vectorStore.deleteMany(ids)               → void
 */

/** @typedef {{ id: string, distance: number, metadata: Record<string, any> }} VectorHit */

class MilvusVectorStore {
  constructor() {
    /** @type {import("./milvusDocStore.js").MilvusDocCollection | null} */
    this._collection = null;
  }

  init(collection) {
    this._collection = collection;
    if (collection) {
      console.log("[VectorStore] Backend ready.");
    } else {
      console.warn("[VectorStore] No collection — memory-fallback-only mode.");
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
      console.warn("[VectorStore] search() warning:", err.message);
      return [];
    }
  }

  async upsert(id, vector, metadata, document) {
    if (!this._collection) return false;
    try {
      await this._collection.upsert({ ids: [id], embeddings: [vector], metadatas: [metadata], documents: [document] });
      return true;
    } catch (err) {
      console.error("[VectorStore] upsert() error:", err.message);
      return false;
    }
  }

  async deleteMany(ids) {
    if (!this._collection || !ids.length) return;
    try { await this._collection.delete({ ids }); }
    catch (err) { console.error("[VectorStore] deleteMany() error:", err.message); }
  }
}

const _backend = new MilvusVectorStore();

export const vectorStore = {
  init:        (collection)               => _backend.init(collection),
  get isReady()                           { return _backend.isReady; },
  search:      (queryVector, nResults)    => _backend.search(queryVector, nResults),
  upsert:      (id, vec, meta, doc)       => _backend.upsert(id, vec, meta, doc),
  deleteMany:  (ids)                      => _backend.deleteMany(ids),
};

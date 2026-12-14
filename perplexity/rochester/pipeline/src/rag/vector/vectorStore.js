import fs from "node:fs/promises";
import path from "node:path";

import { DEFAULT_OUTPUT_DIR } from "../config.js";

export const DEFAULT_COLLECTION = "rochester_datasheets_poc";

/**
 * v1 (offline) vector store: a local on-disk index per collection. Production datasheet
 * retrieval uses the Milvus v2 collections (src/rag/milvus/*).
 */
export function loadVectorStoreConfig(env = process.env) {
  const collection = (env.RAG_VECTOR_COLLECTION || DEFAULT_COLLECTION).trim();
  const localDir = path.resolve(
    env.RAG_VECTOR_PATH || path.join(DEFAULT_OUTPUT_DIR, "vector_db", collection)
  );
  return { backend: "local", collection, localDir };
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

export class LocalVectorStore {
  constructor(options) {
    this.collection = options.collection;
    this.dir = options.localDir;
    this.manifestPath = path.join(this.dir, "manifest.json");
    this.recordsPath = path.join(this.dir, "records.jsonl");
    this.records = [];
    this.manifest = null;
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    try {
      this.manifest = JSON.parse(await fs.readFile(this.manifestPath, "utf8"));
    } catch {
      this.manifest = {
        collection: this.collection,
        embeddingModel: null,
        embeddingDimension: null,
        count: 0,
        createdAt: new Date().toISOString(),
      };
    }
    try {
      const raw = await fs.readFile(this.recordsPath, "utf8");
      this.records = raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      this.records = [];
    }
  }

  async reset() {
    this.records = [];
    this.manifest = {
      collection: this.collection,
      embeddingModel: null,
      embeddingDimension: null,
      count: 0,
      createdAt: new Date().toISOString(),
    };
    await fs.writeFile(this.manifestPath, JSON.stringify(this.manifest, null, 2));
    await fs.writeFile(this.recordsPath, "");
  }

  async upsertBatch({ ids, embeddings, documents, metadatas, embeddingModel }) {
    const dim = embeddings[0]?.length;
    if (this.manifest.embeddingModel && embeddingModel !== this.manifest.embeddingModel) {
      throw new Error(
        `Embedding model mismatch: index has ${this.manifest.embeddingModel}, got ${embeddingModel}`
      );
    }
    if (this.manifest.embeddingDimension && dim !== this.manifest.embeddingDimension) {
      throw new Error(
        `Embedding dimension mismatch: index has ${this.manifest.embeddingDimension}, got ${dim}`
      );
    }

    const byId = new Map(this.records.map((r) => [r.id, r]));
    for (let i = 0; i < ids.length; i++) {
      byId.set(ids[i], {
        id: ids[i],
        embedding: embeddings[i],
        document: documents[i],
        metadata: metadatas[i],
      });
    }
    this.records = [...byId.values()];
    this.manifest.embeddingModel = embeddingModel;
    this.manifest.embeddingDimension = dim;
    this.manifest.count = this.records.length;
    this.manifest.updatedAt = new Date().toISOString();

    const body = this.records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    await fs.writeFile(this.recordsPath, body);
    await fs.writeFile(this.manifestPath, JSON.stringify(this.manifest, null, 2));
  }

  async query(embedding, topK = 5) {
    const scored = this.records.map((r) => {
      const similarity = cosine(embedding, r.embedding);
      return {
        id: r.id,
        text: r.document,
        metadata: r.metadata,
        similarity,
        distance: 1 - similarity,
      };
    });
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, topK);
  }

  async deleteByDocumentId(documentId) {
    const key = String(documentId || "").trim();
    if (!key) return 0;
    const before = this.records.length;
    this.records = this.records.filter((r) => String(r.metadata?.documentId || "") !== key);
    const removed = before - this.records.length;
    if (removed > 0) {
      this.manifest.count = this.records.length;
      this.manifest.updatedAt = new Date().toISOString();
      const body = this.records.map((r) => JSON.stringify(r)).join("\n") + "\n";
      await fs.writeFile(this.recordsPath, body);
      await fs.writeFile(this.manifestPath, JSON.stringify(this.manifest, null, 2));
    }
    return removed;
  }
}



export async function createVectorStore(env = process.env) {
  const cfg = loadVectorStoreConfig(env);
  const store = new LocalVectorStore(cfg);
  await store.init();
  return store;
}

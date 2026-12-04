import fs from "node:fs/promises";
import path from "node:path";

import { DEFAULT_OUTPUT_DIR } from "../config.js";
import { createChromaEmbeddingFunction } from "./chromaEmbeddingFunction.js";

export const DEFAULT_COLLECTION = "rochester_datasheets_poc";

export function loadVectorStoreConfig(env = process.env) {
  const collection = (env.RAG_CHROMA_COLLECTION || DEFAULT_COLLECTION).trim();
  const localDir = path.resolve(
    env.RAG_VECTOR_PATH || path.join(DEFAULT_OUTPUT_DIR, "vector_db", collection)
  );

  const cloud = {
    apiKey: env.RAG_CHROMA_API_KEY || env.CHROMA_API_KEY_ROCHESTER || "",
    tenant: env.RAG_CHROMA_TENANT || env.CHROMA_TENANT_ROCHESTER || "",
    database: env.RAG_CHROMA_DATABASE || env.CHROMA_DATABASE_ROCHESTER || "",
    host: env.RAG_CHROMA_HOST || env.CHROMA_HOST_ROCHESTER || "api.trychroma.com",
  };

  let backend = (env.RAG_VECTOR_BACKEND || "").trim().toLowerCase();
  if (!backend) {
    backend = cloud.apiKey ? "chroma-cloud" : "local";
  }

  const chromaUrl = (env.RAG_CHROMA_URL || "http://127.0.0.1:8000").replace(/\/$/, "");

  return { backend, collection, chromaUrl, localDir, cloud };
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

export class ChromaCloudStore {
  constructor(options) {
    this.collectionName = options.collection;
    this.cloud = options.cloud;
    this.client = null;
    this.collection = null;
    this.embeddingFunction = createChromaEmbeddingFunction();
    this._ready = false;
  }

  collectionOptions() {
    return {
      name: this.collectionName,
      metadata: { source: "rochester-product-discovery-poc" },
      embeddingFunction: this.embeddingFunction,
    };
  }

  async init() {
    if (this._ready && this.collection) return;
    if (!this.cloud.apiKey) {
      throw new Error("Chroma Cloud API key missing (CHROMA_API_KEY_ROCHESTER or RAG_CHROMA_API_KEY)");
    }
    const { ChromaClient } = await import("chromadb");
    this.client = new ChromaClient({
      host: this.cloud.host || "api.trychroma.com",
      ssl: true,
      port: 443,
      headers: {
        Authorization: `Bearer ${this.cloud.apiKey}`,
        "x-chroma-token": this.cloud.apiKey,
      },
      ...(this.cloud.tenant ? { tenant: this.cloud.tenant } : {}),
      ...(this.cloud.database ? { database: this.cloud.database } : {}),
    });
    this.collection = await this.client.getOrCreateCollection(this.collectionOptions());
    this._ready = true;
  }

  async reset() {
    await this.init();
    try {
      await this.client.deleteCollection({ name: this.collectionName });
    } catch {
      /* ok */
    }
    this.collection = await this.client.getOrCreateCollection(this.collectionOptions());
    this._ready = true;
  }

  async upsertBatch({ ids, embeddings, documents, metadatas, embeddingModel }) {
    await this.init();
    await this.collection.upsert({
      ids,
      embeddings,
      documents,
      metadatas: metadatas.map((m) => flattenMetadata(m, embeddingModel)),
    });
  }

  async query(embedding, topK = 5) {
    await this.init();
    const result = await this.collection.query({
      queryEmbeddings: [embedding],
      nResults: topK,
      include: ["documents", "metadatas", "distances"],
    });
    const out = [];
    for (let i = 0; i < (result.ids?.[0]?.length || 0); i++) {
      out.push({
        id: result.ids[0][i],
        text: result.documents?.[0]?.[i] || "",
        metadata: result.metadatas?.[0]?.[i] || {},
        distance: result.distances?.[0]?.[i] ?? null,
        similarity: result.distances?.[0]?.[i] != null ? 1 - result.distances[0][i] : null,
      });
    }
    return out;
  }

  async deleteByDocumentId(documentId) {
    await this.init();
    const key = String(documentId || "").trim();
    if (!key) return 0;
    try {
      await this.collection.delete({ where: { documentId: key } });
      return 1;
    } catch {
      return 0;
    }
  }
}

export class ChromaHttpStore {
  constructor(options) {
    this.collectionName = options.collection;
    this.url = options.chromaUrl;
    this.client = null;
    this.collection = null;
    this.embeddingFunction = createChromaEmbeddingFunction();
    this._ready = false;
  }

  collectionOptions() {
    return {
      name: this.collectionName,
      metadata: { source: "rochester-product-discovery-poc" },
      embeddingFunction: this.embeddingFunction,
    };
  }

  async init() {
    if (this._ready && this.collection) return;
    const { ChromaClient } = await import("chromadb");
    const url = new URL(this.url);
    this.client = new ChromaClient({
      host: url.hostname,
      port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 8000,
      ssl: url.protocol === "https:",
    });
    this.collection = await this.client.getOrCreateCollection(this.collectionOptions());
    this._ready = true;
  }

  async reset() {
    await this.init();
    try {
      await this.client.deleteCollection({ name: this.collectionName });
    } catch {
      /* ok */
    }
    this.collection = await this.client.getOrCreateCollection(this.collectionOptions());
    this._ready = true;
  }

  async upsertBatch(args) {
    await this.init();
    await this.collection.upsert({
      ids: args.ids,
      embeddings: args.embeddings,
      documents: args.documents,
      metadatas: args.metadatas.map((m) => flattenMetadata(m, args.embeddingModel)),
    });
  }

  async query(embedding, topK = 5) {
    await this.init();
    const result = await this.collection.query({
      queryEmbeddings: [embedding],
      nResults: topK,
      include: ["documents", "metadatas", "distances"],
    });
    const out = [];
    for (let i = 0; i < (result.ids?.[0]?.length || 0); i++) {
      out.push({
        id: result.ids[0][i],
        text: result.documents?.[0]?.[i] || "",
        metadata: result.metadatas?.[0]?.[i] || {},
        distance: result.distances?.[0]?.[i] ?? null,
        similarity: result.distances?.[0]?.[i] != null ? 1 - result.distances[0][i] : null,
      });
    }
    return out;
  }

  async deleteByDocumentId(documentId) {
    await this.init();
    const key = String(documentId || "").trim();
    if (!key) return 0;
    try {
      await this.collection.delete({ where: { documentId: key } });
      return 1;
    } catch {
      return 0;
    }
  }
}

function flattenMetadata(meta, embeddingModel) {
  const flat = { embeddingModel: String(embeddingModel) };
  for (const [k, v] of Object.entries(meta || {})) {
    if (v == null) continue;
    if (typeof v === "object") flat[k] = JSON.stringify(v);
    else flat[k] = String(v);
  }
  return flat;
}

export async function createVectorStore(env = process.env) {
  const cfg = loadVectorStoreConfig(env);
  if (cfg.backend === "chroma-cloud") {
    const store = new ChromaCloudStore(cfg);
    await store.init();
    return store;
  }
  if (cfg.backend === "chroma") {
    const store = new ChromaHttpStore(cfg);
    await store.init();
    return store;
  }
  const store = new LocalVectorStore(cfg);
  await store.init();
  return store;
}

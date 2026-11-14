/**
 * Minimal Zilliz Cloud / Milvus REST v2 client (no native gRPC dependency).
 *
 * Credentials (perplexity/.env, loaded by ../loadEnv.js):
 *   Public_Endpoint  https://in03-….cloud.zilliz.com   (or MILVUS_URI)
 *   Token            API key / user:password            (or MILVUS_TOKEN)
 *   Cluster_ID, Region_ID are informational only.
 */
import "../loadEnv.js";

export function loadMilvusConfig(env = process.env) {
  const endpoint = String(env.MILVUS_URI || env.Public_Endpoint || "").trim().replace(/\/$/, "");
  const token = String(env.MILVUS_TOKEN || env.Token || "").trim();
  // Single collection: ingest target and default for one-collection tools.
  const collection = String(env.MILVUS_COLLECTION || "datasheet_chunks_v2").trim();
  // Search reads ALL of these (comma list) and merges the results. Every
  // collection must use the same embedding model as MILVUS_EMBEDDING_MODEL.
  const collections = [
    ...new Set(
      String(env.MILVUS_SEARCH_COLLECTIONS || `${collection},datasheet_chunks_all_v2`)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];
  if (!endpoint || !token) {
    throw new Error("Milvus credentials missing: set Public_Endpoint and Token (or MILVUS_URI / MILVUS_TOKEN).");
  }
  return { endpoint, token, collection, collections, clusterId: env.Cluster_ID || null, region: env.Region_ID || null };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const JSON_FIELDS = new Set(["related_products"]);

/**
 * Zilliz REST returns Array fields in protobuf shape
 * ({ Data: { StringData: { data: [...] } } }) and JSON fields as strings —
 * normalise every returned row to plain arrays / objects.
 */
export function normalizeMilvusRow(row = {}) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && v.Data && typeof v.Data === "object") {
      const inner = Object.values(v.Data)[0];
      out[k] = Array.isArray(inner?.data) ? inner.data : [];
    } else if (JSON_FIELDS.has(k) && typeof v === "string") {
      try {
        out[k] = JSON.parse(v);
      } catch {
        out[k] = v;
      }
    } else out[k] = v;
  }
  return out;
}

/** Codes worth retrying: rate limit, timeouts, transient server errors. */
function retryable(status, body) {
  if (status === 429 || status >= 500) return true;
  const msg = String(body?.message || "").toLowerCase();
  return /timeout|rate limit|too many|unavailable|busy|retry/.test(msg);
}

export class ZillizClient {
  constructor(cfg = loadMilvusConfig()) {
    this.cfg = cfg;
    this.headers = { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json", Accept: "application/json" };
  }

  async post(pathname, body, { retries = 5, timeoutMs = 60000 } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(`${this.cfg.endpoint}${pathname}`, {
          method: "POST",
          headers: this.headers,
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        const json = await res.json().catch(() => ({}));
        if (res.ok && (json.code === 0 || json.code === 200 || json.code == null)) return json;
        lastErr = new Error(`${pathname} → HTTP ${res.status} code=${json.code} ${json.message || ""}`.trim());
        lastErr.body = json;
        if (!retryable(res.status, json) || attempt === retries) throw lastErr;
      } catch (err) {
        lastErr = err;
        const transient = err?.name === "AbortError" || /fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(String(err?.message || err));
        if ((!transient && !retryable(0, err?.body)) || attempt === retries) throw err;
      } finally {
        clearTimeout(timer);
      }
      await sleep(Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 500);
    }
    throw lastErr;
  }

  listCollections() {
    return this.post("/v2/vectordb/collections/list", {}).then((r) => r.data || []);
  }
  hasCollection(name) {
    return this.post("/v2/vectordb/collections/has", { collectionName: name }).then((r) => Boolean(r.data?.has));
  }
  describeCollection(name) {
    return this.post("/v2/vectordb/collections/describe", { collectionName: name }).then((r) => r.data);
  }
  createCollection(body) {
    return this.post("/v2/vectordb/collections/create", body, { timeoutMs: 120000 });
  }
  dropCollection(name) {
    return this.post("/v2/vectordb/collections/drop", { collectionName: name }, { timeoutMs: 120000 });
  }
  loadCollection(name) {
    return this.post("/v2/vectordb/collections/load", { collectionName: name }, { timeoutMs: 120000 });
  }
  getLoadState(name) {
    return this.post("/v2/vectordb/collections/get_load_state", { collectionName: name }).then((r) => r.data);
  }
  insert(collectionName, data) {
    return this.post("/v2/vectordb/entities/insert", { collectionName, data }, { timeoutMs: 120000 });
  }
  deleteWhere(collectionName, filter) {
    return this.post("/v2/vectordb/entities/delete", { collectionName, filter });
  }
  query(collectionName, filter, outputFields = ["chunk_id"], limit = 100) {
    return this.post("/v2/vectordb/entities/query", { collectionName, filter, outputFields, limit }).then((r) =>
      (r.data || []).map(normalizeMilvusRow)
    );
  }
  search(body) {
    return this.post("/v2/vectordb/entities/search", body).then((r) => (r.data || []).map(normalizeMilvusRow));
  }
  hybridSearch(body) {
    return this.post("/v2/vectordb/entities/hybrid_search", body).then((r) => (r.data || []).map(normalizeMilvusRow));
  }
  stats(name) {
    return this.post("/v2/vectordb/collections/get_stats", { collectionName: name }).then((r) => r.data);
  }
}

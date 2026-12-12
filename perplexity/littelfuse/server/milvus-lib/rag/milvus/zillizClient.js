/**
 * Minimal Zilliz Cloud / Milvus REST v2 client (no native gRPC dependency).
 *
 * Littelfuse credentials (perplexity/.env, loaded by ../loadEnv.js):
 *   LITTELFUSE_MILVUS_URI                 https://….cloud.zilliz.com
 *   LITTELFUSE_MILVUS_TOKEN               API key / user:password
 *   LITTELFUSE_MILVUS_COLLECTION          optional, default littelfuse_datasheets_chunks
 *   LITTELFUSE_MILVUS_SEARCH_COLLECTIONS  optional comma list read by search
 */
import "../loadEnv.js";

/** Default Milvus collection for Littelfuse datasheets. */
const DEFAULT_COLLECTION = "littelfuse_datasheets_chunks";

export function loadMilvusConfig(env = process.env) {
  // Own LITTELFUSE_ env first, else the Advanced Energy cluster env (same Zilliz cluster).
  const aeCluster = env.Cluster_ID_Adavanced_Energy && env.Region_ID_Adavanced_Energy
    ? `https://${env.Cluster_ID_Adavanced_Energy}.serverless.${env.Region_ID_Adavanced_Energy}.cloud.zilliz.com`
    : "";
  const endpoint = String(env.LITTELFUSE_MILVUS_URI || env.AE_MILVUS_URI || env.Public_Endpoint_Adavanced_Energy || env.Public_Endpoint_Advanced_Energy || aeCluster || "").trim().replace(/\/$/, "");
  const token = String(env.LITTELFUSE_MILVUS_TOKEN || env.AE_MILVUS_TOKEN || env.Token_Adavanced_Energy || env.Token_Advanced_Energy || "").trim();
  const collection = String(env.LITTELFUSE_MILVUS_COLLECTION || DEFAULT_COLLECTION).trim();
  const collections = [
    ...new Set(
      String(env.LITTELFUSE_MILVUS_SEARCH_COLLECTIONS || collection)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ),
  ];
  if (!endpoint || !token) {
    throw new Error("Littelfuse Milvus credentials missing: set LITTELFUSE_MILVUS_URI and LITTELFUSE_MILVUS_TOKEN (or the Advanced Energy cluster env).");
  }
  return { target: "littelfuse", endpoint, token, collection, collections };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const JSON_FIELDS = new Set(["related_products"]);

/**
 * Zilliz REST returns Array fields in protobuf shape
 * ({ Data: { StringData: { data: [...] } } }) and JSON fields as strings —
 * normalise every returned row to plain arrays / objects.
 */
function normalizeMilvusRow(row = {}) {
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

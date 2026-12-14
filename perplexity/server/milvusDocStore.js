/**
 * App data (users, conversations, query telemetry, usage & cost, projects) in Milvus.
 *
 * One Zilliz serverless cluster (APP_MILVUS_URI / APP_MILVUS_TOKEN, falling back to the
 * Advanced Energy serverless cluster that also holds the datasheets). Every company has
 * its own collections, e.g. rochester_users / rochester_conversations /
 * rochester_query_telemetry / rochester_usage_calls / rochester_usage_turns.
 *
 * Every collection has the same shape:
 *   id        VarChar primary key
 *   vector    FloatVector (384-d for rows that are searched by meaning; 2-d placeholder
 *             for plain records such as usage rows or accounts)
 *   document  VarChar (the row's text: query, email, packed thread JSON …)
 *   meta      JSON (all record fields)
 *   ts        Int64 (record time, ms) - used for newest-first reads and to page past the
 *             16,384-row query window
 *
 * MilvusDocCollection offers get / query / upsert / add / delete / count with a
 * `where` filter ({ field: value }, { field: { $gte: n } }, { $and: [...] }, $in …), so the
 * stores keep a small record-store API and never build Milvus filter strings themselves.
 */

const QUERY_WINDOW = 16_384;
const PAGE = 1_000;
const MAX_DOC_BYTES = 65_000;
const MAX_META_BYTES = 60_000;
export const PLAIN_DIM = 2;
export const SEMANTIC_DIM = 384;

export function appMilvusConfig(env = process.env) {
  const endpoint = String(
    env.APP_MILVUS_URI || env.AE_MILVUS_URI || env.Public_Endpoint_Adavanced_Energy || env.Public_Endpoint_Advanced_Energy || ""
  )
    .trim()
    .replace(/\/$/, "");
  const token = String(env.APP_MILVUS_TOKEN || env.AE_MILVUS_TOKEN || env.Token_Adavanced_Energy || env.Token_Advanced_Energy || "").trim();
  return endpoint && token ? { endpoint, token } : null;
}

export class MilvusUnavailable extends Error {
  constructor(message = "App data store (Milvus) is not configured: set APP_MILVUS_URI / APP_MILVUS_TOKEN.") {
    super(message);
    this.name = "MilvusUnavailable";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function milvusPost(path, body, { timeoutMs = 30_000, retries = 2 } = {}) {
  const cfg = appMilvusConfig();
  if (!cfg) throw new MilvusUnavailable();
  let lastErr;
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${cfg.endpoint}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`Milvus ${path} HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      if (json.code !== 0 && json.code !== 200) {
        const err = new Error(`Milvus ${path}: ${json.message || JSON.stringify(json).slice(0, 200)}`);
        // Rate limits / transient server states are retried; bad requests are not.
        err.retryable = /rate|limit|busy|timeout|unavailable|not loaded|loading/i.test(String(json.message || ""));
        throw err;
      }
      return json;
    } catch (err) {
      lastErr = err;
      const retryable = err.name === "AbortError" || err.retryable || /fetch failed|ECONNRESET|ETIMEDOUT|socket/i.test(String(err.message));
      // Zilliz serverless rate limits (e.g. 5 collection creates / s) clear within seconds:
      // allow more, jittered retries for those than for other transient errors.
      const rateLimited = /rate ?limit|rejected by limiter/i.test(String(err.message));
      if (!retryable || attempt >= (rateLimited ? Math.max(retries, 6) : retries)) break;
      await sleep(500 * 2 ** Math.min(attempt, 4) + Math.random() * 500);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/* ---------------------------- filter translation ---------------------------- */

function literal(v) {
  if (v === null || v === undefined) return '""';
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "0";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (Array.isArray(v)) return `[${v.map(literal).join(", ")}]`;
  return JSON.stringify(String(v));
}

function fieldRef(key) {
  // `ts` is the indexed scalar column; every other field lives in the JSON meta.
  if (key === "ts") return "ts";
  if (key === "id") return "id";
  return `meta[${JSON.stringify(String(key))}]`;
}

const OPS = { $eq: "==", $ne: "!=", $gt: ">", $gte: ">=", $lt: "<", $lte: "<=" };

/** Record-store `where` ({ a: 1, b: { $in: [...] }, $and: [...] }) → Milvus boolean expression. */
export function whereToFilter(where) {
  if (!where || typeof where !== "object") return "";
  const parts = [];
  for (const [key, value] of Object.entries(where)) {
    if (key === "$and" || key === "$or") {
      const sub = (Array.isArray(value) ? value : []).map(whereToFilter).filter(Boolean);
      if (sub.length) parts.push(`(${sub.join(key === "$and" ? " and " : " or ")})`);
      continue;
    }
    const ref = fieldRef(key);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [op, v] of Object.entries(value)) {
        if (op === "$in" || op === "$nin") {
          const list = Array.isArray(v) ? v : [];
          if (!list.length) parts.push(op === "$in" ? "false" : "true");
          else parts.push(`${ref} ${op === "$in" ? "in" : "not in"} ${literal(list)}`);
        } else if (OPS[op]) {
          parts.push(`${ref} ${OPS[op]} ${literal(v)}`);
        }
      }
    } else {
      parts.push(`${ref} == ${literal(value)}`);
    }
  }
  return parts.length > 1 ? parts.map((p) => `(${p})`).join(" and ") : parts[0] || "";
}

/* ------------------------------- row encoding ------------------------------- */

function bytes(s) {
  return Buffer.byteLength(String(s ?? ""), "utf8");
}

function clipBytes(text, max) {
  let s = String(text ?? "");
  if (bytes(s) <= max) return s;
  // Shrink by characters until the UTF-8 size fits.
  let end = Math.floor(s.length * (max / bytes(s)));
  while (end > 0 && bytes(s.slice(0, end)) > max) end = Math.floor(end * 0.95);
  return s.slice(0, end);
}

/** Keep meta under the JSON field limit: trim the longest strings first. */
function fitMeta(meta = {}) {
  const out = { ...meta };
  for (let guard = 0; guard < 20 && bytes(JSON.stringify(out)) > MAX_META_BYTES; guard++) {
    const [key] = Object.entries(out)
      .filter(([, v]) => typeof v === "string")
      .sort((a, b) => b[1].length - a[1].length)[0] || [];
    if (!key) break;
    out[key] = out[key].slice(0, Math.floor(out[key].length / 2));
  }
  return out;
}

function rowTs(meta = {}) {
  for (const k of ["ts", "timestamp", "updatedAt", "createdAt", "lastVerifiedAt"]) {
    const n = Number(meta?.[k]);
    if (Number.isFinite(n) && n > 0) return Math.trunc(n);
  }
  return Date.now();
}

/** Bag-of-words hashed unit vector: rows written without an embedding still get a valid one. */
export function hashedVector(text = "", dim = SEMANTIC_DIM) {
  const v = new Float32Array(dim);
  const words = String(text || "").toLowerCase().match(/[a-z0-9]+/g) || ["empty"];
  for (const w of words) {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    v[(h >>> 0) % dim] += h & 1 ? 1 : -1;
  }
  let norm = Math.hypot(...v);
  if (!norm) {
    v[0] = 1;
    norm = 1;
  }
  return Array.from(v, (x) => x / norm);
}

function parseMeta(m) {
  if (m && typeof m === "object") return m;
  if (typeof m === "string") {
    try {
      return JSON.parse(m);
    } catch {
      return {};
    }
  }
  return {};
}

/* --------------------------------- collection -------------------------------- */

const ensured = new Map();

export class MilvusDocCollection {
  /** @param {string} name  @param {{ dim?: number }} [opts] */
  constructor(name, { dim = PLAIN_DIM } = {}) {
    this.name = name;
    this.dim = dim;
  }

  /** Create the collection (and load it) the first time it is used. */
  async ensure() {
    if (!ensured.has(this.name)) {
      const p = (async () => {
        const has = await milvusPost("/v2/vectordb/collections/has", { collectionName: this.name });
        if (!has.data?.has) {
          await milvusPost(
            "/v2/vectordb/collections/create",
            {
              collectionName: this.name,
              schema: {
                autoId: false,
                enableDynamicField: false,
                fields: [
                  { fieldName: "id", dataType: "VarChar", isPrimary: true, elementTypeParams: { max_length: 512 } },
                  { fieldName: "vector", dataType: "FloatVector", elementTypeParams: { dim: this.dim } },
                  { fieldName: "document", dataType: "VarChar", elementTypeParams: { max_length: 65535 } },
                  { fieldName: "meta", dataType: "JSON" },
                  { fieldName: "ts", dataType: "Int64" },
                ],
              },
              indexParams: [{ fieldName: "vector", indexName: "vector", metricType: "COSINE", indexType: "AUTOINDEX" }],
              // Read-your-writes: a saved thread / account must be visible to the next request.
              params: { consistencyLevel: "Strong" },
            },
            { timeoutMs: 120_000 }
          );
          console.log(`[appData] created Milvus collection ${this.name} (dim ${this.dim})`);
        } else {
          const desc = await milvusPost("/v2/vectordb/collections/describe", { collectionName: this.name }).catch(() => null);
          const vec = (desc?.data?.fields || []).find((f) => f.name === "vector");
          const dim = Number((vec?.params || []).find((p) => p.key === "dim")?.value || vec?.params?.dim || 0);
          if (dim && dim !== this.dim) this.dim = dim;
        }
        await milvusPost("/v2/vectordb/collections/load", { collectionName: this.name }, { timeoutMs: 120_000 }).catch(() => {});
        return true;
      })();
      ensured.set(this.name, p);
      p.catch(() => ensured.delete(this.name));
    }
    await ensured.get(this.name);
    // A collection described with another dim keeps that dim for its vectors.
    return this;
  }

  vectorFor(embedding, text) {
    if (Array.isArray(embedding) && embedding.length === this.dim) return embedding.map(Number);
    if (this.dim === PLAIN_DIM) return [1, 0];
    return hashedVector(text, this.dim);
  }

  encode(id, meta, document, embedding) {
    const m = fitMeta(meta || {});
    const doc = clipBytes(document ?? "", MAX_DOC_BYTES);
    return { id: String(id).slice(0, 512), vector: this.vectorFor(embedding, doc || JSON.stringify(m).slice(0, 2000)), document: doc, meta: m, ts: rowTs(m) };
  }

  /** upsert({ ids, metadatas, documents, embeddings }) */
  async upsert({ ids = [], metadatas = [], documents = [], embeddings = [] } = {}) {
    if (!ids.length) return;
    await this.ensure();
    const rows = ids.map((id, i) => this.encode(id, metadatas[i], documents[i], embeddings[i]));
    for (let i = 0; i < rows.length; i += 100) {
      await milvusPost("/v2/vectordb/entities/upsert", { collectionName: this.name, data: rows.slice(i, i + 100) }, { timeoutMs: 60_000 });
    }
  }

  add(args) {
    return this.upsert(args);
  }

  /** delete({ ids }) or delete({ where }) */
  async delete({ ids, where } = {}) {
    await this.ensure();
    const filters = [];
    if (Array.isArray(ids) && ids.length) filters.push(`id in ${literal(ids.map(String))}`);
    const w = whereToFilter(where);
    if (w) filters.push(w);
    if (!filters.length) return;
    await milvusPost("/v2/vectordb/entities/delete", { collectionName: this.name, filter: filters.map((f) => `(${f})`).join(" and ") });
  }

  async count(where) {
    await this.ensure();
    const filter = whereToFilter(where) || 'id != ""';
    const res = await milvusPost("/v2/vectordb/entities/query", { collectionName: this.name, filter, outputFields: ["count(*)"] });
    return Number(res.data?.[0]?.["count(*)"] || 0);
  }

  async countFilter(filter) {
    const res = await milvusPost("/v2/vectordb/entities/query", { collectionName: this.name, filter: filter || 'id != ""', outputFields: ["count(*)"] });
    return Number(res.data?.[0]?.["count(*)"] || 0);
  }

  async page(filter, limit, offset, outputFields) {
    const res = await milvusPost(
      "/v2/vectordb/entities/query",
      { collectionName: this.name, filter: filter || 'id != ""', outputFields, limit, offset },
      { timeoutMs: 60_000 }
    );
    return res.data || [];
  }

  /**
   * Every row matching `filter`. The query window is 16,384 rows (offset + limit), so a
   * larger result is split into ts ranges until each range fits.
   */
  async rowsFor(filter, outputFields, lo = 0, hi = 9_999_999_999_999) {
    const ranged = [filter, lo > 0 || hi < 9_999_999_999_999 ? `ts >= ${lo} and ts < ${hi}` : ""].filter(Boolean).map((f) => `(${f})`).join(" and ");
    const n = await this.countFilter(ranged);
    if (n === 0) return [];
    if (n > QUERY_WINDOW - PAGE && hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      return [...(await this.rowsFor(filter, outputFields, lo, mid)), ...(await this.rowsFor(filter, outputFields, mid, hi))];
    }
    const out = [];
    for (let offset = 0; offset < n && offset < QUERY_WINDOW; offset += PAGE) {
      const rows = await this.page(ranged, Math.min(PAGE, QUERY_WINDOW - offset), offset, outputFields);
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
    return out;
  }

  /**
   * get({ ids?, where?, limit?, offset?, newestFirst?, include? }) →
   * { ids, metadatas, documents, embeddings? }
   */
  async get({ ids, where, limit, offset = 0, newestFirst = false, include } = {}) {
    await this.ensure();
    const filters = [];
    if (Array.isArray(ids)) {
      if (!ids.length) return { ids: [], metadatas: [], documents: [] };
      filters.push(`id in ${literal(ids.map(String))}`);
    }
    const w = whereToFilter(where);
    if (w) filters.push(w);
    const filter = filters.map((f) => `(${f})`).join(" and ");
    const withVectors = Array.isArray(include) && include.includes("embeddings");
    const outputFields = ["id", "document", "meta", "ts", ...(withVectors ? ["vector"] : [])];
    let rows;
    if (newestFirst && limit) rows = await this.newest(filter, limit + offset, outputFields);
    else rows = await this.rowsFor(filter, outputFields);
    rows.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
    if (limit) rows = rows.slice(offset, offset + limit);
    else if (offset) rows = rows.slice(offset);
    return {
      ids: rows.map((r) => String(r.id)),
      metadatas: rows.map((r) => parseMeta(r.meta)),
      documents: rows.map((r) => (r.document == null ? null : String(r.document))),
      ...(withVectors ? { embeddings: rows.map((r) => r.vector || null) } : {}),
    };
  }

  /** Newest `limit` rows: widen a ts window back from now until it holds enough rows. */
  async newest(filter, limit, outputFields) {
    const now = Date.now() + 60_000;
    let span = 7 * 86_400_000;
    for (let i = 0; i < 12; i++) {
      const lo = Math.max(0, now - span);
      const ranged = [filter, `ts >= ${lo}`].filter(Boolean).map((f) => `(${f})`).join(" and ");
      const n = await this.countFilter(ranged);
      if (n >= limit || lo === 0) return this.rowsFor(filter, outputFields, lo, 9_999_999_999_999);
      span *= 4;
    }
    return this.rowsFor(filter, outputFields);
  }

  /**
   * query({ queryEmbeddings: [vec], nResults, where }) →
   * { ids: [[…]], distances: [[…]] (cosine distance, 0 = same), metadatas: [[…]], documents: [[…]] }
   */
  async query({ queryEmbeddings = [], nResults = 10, where } = {}) {
    await this.ensure();
    const vector = this.vectorFor(queryEmbeddings[0], "");
    const filter = whereToFilter(where);
    const res = await milvusPost("/v2/vectordb/entities/search", {
      collectionName: this.name,
      data: [vector],
      annsField: "vector",
      limit: Math.max(1, Math.min(Number(nResults) || 10, 100)),
      ...(filter ? { filter } : {}),
      outputFields: ["id", "document", "meta", "ts"],
    });
    const rows = res.data || [];
    return {
      ids: [rows.map((r) => String(r.id))],
      distances: [rows.map((r) => 1 - Number(r.distance ?? r.score ?? 0))],
      metadatas: [rows.map((r) => parseMeta(r.meta))],
      documents: [rows.map((r) => (r.document == null ? null : String(r.document)))],
    };
  }
}

const collections = new Map();

/** Shared handle per collection name. `dim` only matters when the collection is created. */
export function appCollection(name, { dim = PLAIN_DIM } = {}) {
  if (!collections.has(name)) collections.set(name, new MilvusDocCollection(name, { dim }));
  return collections.get(name);
}

export async function listAppCollections() {
  const res = await milvusPost("/v2/vectordb/collections/list", {});
  return Array.isArray(res.data) ? res.data : [];
}

/** Drop one collection (migration scratch / smoke tests only). */
export async function dropAppCollection(name) {
  ensured.delete(name);
  collections.delete(name);
  await milvusPost("/v2/vectordb/collections/drop", { collectionName: name }, { timeoutMs: 120_000 });
}

export function isAppMilvusConfigured() {
  return Boolean(appMilvusConfig());
}

/* ------------------------------ company prefixes ----------------------------- */

/**
 * Collection prefix per company: rochester_*, miller_*, sei_*, littelfuse_*, ae_*.
 * Companies declare it as `appDataPrefix` in their client config; any other client
 * (dynamic sites, background jobs) gets its sanitised id.
 */
const PREFIX_BY_KEY = new Map();

export function registerAppDataPrefix(keys = [], prefix = "") {
  const p = sanitizeKey(prefix);
  if (!p) return;
  for (const k of keys) if (k) PREFIX_BY_KEY.set(sanitizeKey(k), p);
}

export function sanitizeKey(value = "") {
  return (
    String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || ""
  );
}

export function appDataPrefix(clientOrApp = "") {
  const key = sanitizeKey(clientOrApp);
  if (!key || key === "advanced_energy") return "ae";
  return PREFIX_BY_KEY.get(key) || key;
}

/** e.g. appDataCollectionName("miller-mmic", "users") → "miller_users" */
export function appDataCollectionName(clientOrApp, kind) {
  return `${appDataPrefix(clientOrApp)}_${kind}`;
}

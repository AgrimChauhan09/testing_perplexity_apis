/**
 * Usage persistence, isolated per app. MongoDB (same MONGODB_URI as support
 * tickets) is the source of truth so the Express server and the Vite dev
 * middleware write to one place; an in-memory store keeps the dashboard
 * working when Mongo is not configured or unreachable.
 *
 * Every app has its own collections — AE and Rochester never share one:
 *
 *   ae_llm_usage_calls / ae_llm_usage_turns / ae_llm_usage_settings
 *   rochester_llm_usage_calls / rochester_llm_usage_turns / rochester_llm_usage_settings
 *   <other client>_llm_usage_*   (Miller, SEI, …)
 *   system_llm_usage_calls       (background calls outside any chat turn)
 *
 *   *_calls     one document per upstream LLM / search API call
 *   *_turns     one document per user question (turn)
 *   *_settings  { _id: "settings", usdInrRate }
 */
import dotenv from "dotenv";
import { MongoClient } from "mongodb";

dotenv.config();

const MEMORY_LIMIT = 20_000;
/** app → { calls, turns, settings } */
const memory = new Map();
let db = null;
let connecting = null;
let disabledUntil = 0;
const indexed = new Set();

function dbName() {
  return process.env.USAGE_MONGODB_DB_NAME || process.env.MONGODB_DB_NAME || "advanced_energy";
}

/** "rochester", "ae", "miller-electric" → safe collection prefix. */
export function usageAppKey(app = "") {
  const key = String(app || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return key || "system";
}

export function usageCollectionName(app, kind) {
  const suffix = kind === "turns" ? "turns" : kind === "settings" ? "settings" : "calls";
  return `${usageAppKey(app)}_llm_usage_${suffix}`;
}

async function getDb() {
  if (db) return db;
  const uri = process.env.USAGE_MONGODB_URI || process.env.MONGODB_URI;
  if (!uri || Date.now() < disabledUntil) return null;
  if (!connecting) {
    connecting = (async () => {
      const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
      await client.connect();
      db = client.db(dbName());
      console.log(`[usage] MongoDB connected (${dbName()}: <app>_llm_usage_calls / _turns, one set per app).`);
      return db;
    })()
      .catch((err) => {
        console.warn(`[usage] MongoDB unavailable, usage kept in memory for 5 min: ${err.message}`);
        disabledUntil = Date.now() + 5 * 60_000;
        return null;
      })
      .finally(() => {
        connecting = null;
      });
  }
  return connecting;
}

/** Collection handle for one app; indexes are created the first time it is used. */
async function collectionFor(app, kind) {
  const d = await getDb();
  if (!d) return null;
  const name = usageCollectionName(app, kind);
  const col = d.collection(name);
  if (!indexed.has(name)) {
    indexed.add(name);
    const specs =
      kind === "calls"
        ? [[{ ts: -1 }], [{ userId: 1, ts: -1 }], [{ sessionId: 1, ts: -1 }], [{ turnId: 1 }]]
        : kind === "turns"
          ? [[{ ts: -1 }], [{ userId: 1, ts: -1 }], [{ sessionId: 1, ts: -1 }], [{ turnId: 1 }, { unique: true }]]
          : [];
    Promise.all(specs.map(([keys, opts]) => col.createIndex(keys, opts))).catch((err) => {
      indexed.delete(name);
      console.warn(`[usage] index create failed on ${name}:`, err.message);
    });
  }
  return col;
}

/**
 * App keys that have usage data in MongoDB ("ae", "rochester", "miller_mmic",
 * "sei_electronics" …), discovered from the <app>_llm_usage_calls collections.
 * Memory-only apps are included too. "system" (background calls) is excluded.
 */
export async function listUsageAppKeys() {
  const keys = new Set([...memory.keys()]);
  const d = await getDb();
  if (d) {
    try {
      for (const { name } of await d.listCollections({}, { nameOnly: true }).toArray()) {
        const m = /^(.+)_llm_usage_calls$/.exec(name);
        if (m) keys.add(m[1]);
      }
    } catch (err) {
      console.warn("[usage] listCollections failed:", err.message);
    }
  }
  keys.delete("system");
  return [...keys].sort();
}

export function usageStoreBackend() {
  return db ? "mongodb" : "memory";
}

function mem(app) {
  const key = usageAppKey(app);
  if (!memory.has(key)) memory.set(key, { calls: [], turns: [], settings: null });
  return memory.get(key);
}

function pushMemory(list, doc) {
  list.unshift(doc);
  if (list.length > MEMORY_LIMIT) list.length = MEMORY_LIMIT;
}

export async function saveUsageCall(doc) {
  const col = await collectionFor(doc.app, "calls");
  if (col) {
    try {
      await col.insertOne({ ...doc });
      return;
    } catch (err) {
      console.warn("[usage] call insert failed:", err.message);
    }
  }
  pushMemory(mem(doc.app).calls, doc);
}

export async function saveUsageTurn(doc) {
  const col = await collectionFor(doc.app, "turns");
  if (col) {
    try {
      await col.updateOne({ turnId: doc.turnId }, { $set: doc }, { upsert: true });
      return;
    } catch (err) {
      console.warn("[usage] turn upsert failed:", err.message);
    }
  }
  pushMemory(mem(doc.app).turns, doc);
}

function memoryMatch(doc, filter) {
  for (const [k, v] of Object.entries(filter)) {
    if (k === "ts") {
      if (v.$gte != null && doc.ts < v.$gte) return false;
      if (v.$lte != null && doc.ts > v.$lte) return false;
    } else if (v && typeof v === "object" && Array.isArray(v.$in)) {
      if (!v.$in.includes(doc[k])) return false;
    } else if (doc[k] !== v) return false;
  }
  return true;
}

/**
 * Mongo-style equality / $in / ts range filter on ONE app's collection; newest first.
 * `app` is required — there is no cross-app query.
 */
// The dashboard fires overview + users/records together and each needs the same
// rows; identical queries share one in-flight result instead of each building its
// own copy of the collection in memory (matters on small instances).
const sharedQueries = new Map();
const SHARED_QUERY_MS = 3_000;

export function findUsage(kind, filter = {}, { app, limit = 200_000 } = {}) {
  if (!app) return Promise.reject(new Error("findUsage: app is required (usage data is isolated per app)"));
  const key = `${app}|${kind === "turns" ? "turns" : "calls"}|${limit}|${JSON.stringify(filter)}`;
  const hit = sharedQueries.get(key);
  if (hit) return hit;
  const p = queryUsage(kind, filter, { app, limit });
  sharedQueries.set(key, p);
  const drop = () => setTimeout(() => sharedQueries.delete(key), SHARED_QUERY_MS).unref?.();
  p.then(drop, () => sharedQueries.delete(key));
  return p;
}

async function queryUsage(kind, filter, { app, limit }) {
  const k = kind === "turns" ? "turns" : "calls";
  const col = await collectionFor(app, k);
  if (col) {
    try {
      return await col.find(filter, { projection: { _id: 0 } }).sort({ ts: -1 }).limit(limit).toArray();
    } catch (err) {
      console.warn("[usage] query failed, using memory:", err.message);
    }
  }
  return mem(app)[k].filter((doc) => memoryMatch(doc, filter)).slice(0, limit);
}

/** Settings live in each app's own settings collection. */
export async function getUsageSettings(app) {
  const defaults = { usdInrRate: Number(process.env.USAGE_USD_INR_RATE) || 88 };
  const col = await collectionFor(app, "settings");
  if (col) {
    try {
      const doc = await col.findOne({ _id: "settings" });
      return { ...defaults, ...(doc ? { usdInrRate: doc.usdInrRate, updatedAt: doc.updatedAt, updatedBy: doc.updatedBy } : {}) };
    } catch {
      /* fall through */
    }
  }
  return { ...defaults, ...(mem(app).settings || {}) };
}

export async function saveUsageSettings(patch, by = "", app) {
  const rate = Number(patch?.usdInrRate);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 1000) throw new Error("usdInrRate must be a positive number");
  const next = { usdInrRate: rate, updatedAt: Date.now(), updatedBy: by };
  const col = await collectionFor(app, "settings");
  if (col) await col.updateOne({ _id: "settings" }, { $set: next }, { upsert: true });
  else mem(app).settings = next;
  return getUsageSettings(app);
}

/** Warm the connection at boot so the first chat turn does not pay for it. */
export function initUsageStore() {
  return getDb();
}

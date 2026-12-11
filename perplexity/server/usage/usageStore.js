/**
 * Usage & cost persistence, isolated per app, in Milvus (same app-data cluster as the
 * accounts and conversations - see ../milvusDocStore.js). An in-memory store keeps the
 * dashboard working when Milvus is not configured or unreachable.
 *
 * Every app has its own collections - AE and Rochester never share one:
 *
 *   ae_usage_calls / ae_usage_turns
 *   rochester_usage_calls / rochester_usage_turns
 *   miller_usage_* / sei_usage_* / littelfuse_usage_*
 *   system_usage_calls   (background calls outside any chat turn)
 *
 *   *_calls     one row per upstream LLM / search API call   (id = call id)
 *   *_turns     one row per user question (turn)             (id = turnId)
 *
 * Each row keeps the whole usage document in `meta`; `ts` is the indexed time column.
 */
import dotenv from "dotenv";
import "../clientConfig.js"; // registers each company's collection prefix
import { appCollection, appDataCollectionName, appDataPrefix, isAppMilvusConfigured, listAppCollections } from "../milvusDocStore.js";

dotenv.config();

const MEMORY_LIMIT = 20_000;
/** app → { calls, turns } */
const memory = new Map();
let disabledUntil = 0;
let lastBackend = "memory";

/** "rochester", "ae", "miller-electric" → app key used for usage context / routing. */
export function usageAppKey(app = "") {
  const key = String(app || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return key || "system";
}

export function usageCollectionName(app, kind) {
  const suffix = kind === "turns" ? "turns" : "calls";
  return appDataCollectionName(usageAppKey(app), `usage_${suffix}`);
}

function available() {
  return isAppMilvusConfigured() && Date.now() >= disabledUntil;
}

function markDown(err) {
  console.warn(`[usage] Milvus unavailable, usage kept in memory for 5 min: ${err?.message || err}`);
  disabledUntil = Date.now() + 5 * 60_000;
  lastBackend = "memory";
}

function collectionFor(app, kind) {
  return available() ? appCollection(usageCollectionName(app, kind)) : null;
}

/**
 * App keys that have usage data ("ae", "rochester", "miller", "sei", "littelfuse" …),
 * discovered from the <app>_usage_calls collections. Memory-only apps are included too.
 * "system" (background calls) is excluded.
 */
export async function listUsageAppKeys() {
  const keys = new Set([...memory.keys()].map((k) => appDataPrefix(k)));
  if (available()) {
    try {
      for (const name of await listAppCollections()) {
        const m = /^(.+)_usage_calls$/.exec(String(name));
        if (m) keys.add(m[1]);
      }
    } catch (err) {
      console.warn("[usage] list collections failed:", err.message);
    }
  }
  keys.delete("system");
  return [...keys].sort();
}

export function usageStoreBackend() {
  return lastBackend;
}

function mem(app) {
  const key = appDataPrefix(usageAppKey(app));
  if (!memory.has(key)) memory.set(key, { calls: [], turns: [] });
  return memory.get(key);
}

function pushMemory(list, doc) {
  list.unshift(doc);
  if (list.length > MEMORY_LIMIT) list.length = MEMORY_LIMIT;
}

async function writeRow(app, kind, id, doc) {
  const col = collectionFor(app, kind);
  if (!col) return false;
  try {
    await col.upsert({ ids: [String(id)], metadatas: [doc], documents: [""] });
    lastBackend = "milvus";
    return true;
  } catch (err) {
    markDown(err);
    return false;
  }
}

export async function saveUsageCall(doc) {
  const id = doc.id || `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  if (await writeRow(doc.app, "calls", id, { ...doc, id })) return;
  pushMemory(mem(doc.app).calls, doc);
}

export async function saveUsageTurn(doc) {
  if (await writeRow(doc.app, "turns", doc.turnId || doc.id || `turn_${Date.now()}`, doc)) return;
  const list = mem(doc.app).turns;
  const i = list.findIndex((t) => t.turnId && t.turnId === doc.turnId);
  if (i >= 0) list[i] = { ...list[i], ...doc };
  else pushMemory(list, doc);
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
 * Equality / $in / ts range filter on ONE app's collection; newest first.
 * `app` is required - there is no cross-app query.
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
  const col = collectionFor(app, k);
  if (col) {
    try {
      const res = await col.get({ where: filter });
      lastBackend = "milvus";
      const docs = res.metadatas.map((m) => ({ ...m }));
      docs.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
      // Rows written while the store was down are still shown.
      const extra = mem(app)[k].filter((doc) => memoryMatch(doc, filter));
      return [...extra, ...docs].slice(0, limit);
    } catch (err) {
      markDown(err);
    }
  }
  return mem(app)[k].filter((doc) => memoryMatch(doc, filter)).slice(0, limit);
}

/** Warm the store at boot so the first chat turn does not pay for collection setup. */
export async function initUsageStore() {
  if (!isAppMilvusConfigured()) {
    console.warn("[usage] APP_MILVUS_URI / token not set - usage is kept in memory only.");
    return null;
  }
  try {
    await appCollection(usageCollectionName("system", "calls")).ensure();
    lastBackend = "milvus";
    console.log("[usage] Milvus ready (<app>_usage_calls / _turns, one set per app; costs in USD).");
  } catch (err) {
    markDown(err);
  }
  return null;
}

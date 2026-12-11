/**
 * Per-company chat threads in Milvus (<company>_conversations): one main row per thread
 * plus part rows for long threads (sessionDocCodec). Accounts live in companyUserStore.js,
 * query telemetry in <company>_query_telemetry.
 */
import { getEnvCompanyCredentials } from "./clientConfig.js";
import {
  assembleSessionRows,
  deleteSessionDocuments,
  getAllSessionRows,
  upsertSessionDocuments,
} from "./sessionDocCodec.js";

const inMemoryCompanySessions = new Map();

function storeKey(clientId) {
  return clientId;
}

export function companyStoreFromParent(parentStore) {
  return parentStore || null;
}

function sessionMap(clientId) {
  const key = storeKey(clientId);
  if (!inMemoryCompanySessions.has(key)) {
    inMemoryCompanySessions.set(key, new Map());
  }
  return inMemoryCompanySessions.get(key);
}

export function normalizeCompanySessionId(id = "") {
  const raw = String(id || "").trim();
  if (!raw) return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  if (raw.startsWith("sess_")) return raw;
  if (raw.startsWith("p_")) return `sess_${raw.slice(2)}`;
  return `sess_${raw}`;
}

/** Collapse duplicate turns (query-log append + client full save, or hard-refresh races). */
export function dedupeSessionTurns(messages = []) {
  if (!Array.isArray(messages) || messages.length < 2) return Array.isArray(messages) ? messages : [];
  const out = [];
  const seenIds = new Set();
  for (const m of messages) {
    if (!m) continue;
    const id = String(m.id || "");
    if (id && seenIds.has(id)) continue;
    const q = String(m.query || "").trim().toLowerCase();
    const prev = out[out.length - 1];
    const pq = prev ? String(prev.query || "").trim().toLowerCase() : "";
    if (prev && q && q === pq) {
      out[out.length - 1] = { ...prev, ...m, id: prev.id || m.id };
      if (prev.id) seenIds.add(String(prev.id));
      continue;
    }
    if (id) seenIds.add(id);
    out.push(m);
  }
  return out;
}

/** Fields the widget renders; the full answer is kept (no slicing, no dropped turns). */
function slimMessagesForStorage(messages = []) {
  return (messages || []).map((m) => ({
    id: m.id,
    query: m.query || "",
    answer: String(m.answer || ""),
    sources: Array.isArray(m.sources) ? m.sources.slice(0, 12) : [],
    related: Array.isArray(m.related) ? m.related.slice(0, 8) : [],
    timestamp: m.timestamp || Date.now(),
  }));
}

export async function saveCompanySession({
  clientId,
  sessionsCollection,
  userId,
  sessionData,
  getEmbedding,
}) {
  const sessionId = normalizeCompanySessionId(sessionData?.id);
  const title = String(sessionData?.title || "Untitled project").slice(0, 200);
  const createdAt = Number(sessionData?.createdAt) || Date.now();
  const messages = dedupeSessionTurns(Array.isArray(sessionData?.messages) ? sessionData.messages : []);
  const pinned = Boolean(sessionData?.pinned);

  const formatted = {
    id: sessionId,
    userId,
    title,
    createdAt,
    pinned,
    messages,
  };

  const byUser = sessionMap(clientId);
  let userSessions = byUser.get(userId);
  if (!userSessions) {
    userSessions = new Map();
    byUser.set(userId, userSessions);
  }
  userSessions.set(sessionId, formatted);

  if (sessionsCollection && typeof getEmbedding === "function") {
    try {
      const slim = slimMessagesForStorage(messages);
      const sessionText = `${title}\n${JSON.stringify(slim).substring(0, 1000)}`;
      const embedding = await getEmbedding(sessionText);
      if (!Array.isArray(embedding) || embedding.length !== 384) {
        throw new Error(`Expected 384-dim embedding, got ${embedding?.length}`);
      }
      const { partCount } = await upsertSessionDocuments(sessionsCollection, {
        sessionId,
        userId,
        embedding,
        messages: slim,
        mainMetadata: {
          type: "user_session",
          userId: String(userId),
          clientId,
          title,
          createdAt: String(createdAt),
          pinned: pinned ? "true" : "false",
          messageCount: String(messages.length),
        },
        extraPartMetadata: { clientId },
      });
      console.log(`[${clientId}] Saved session ${sessionId} (${messages.length} messages, ${partCount} part${partCount === 1 ? "" : "s"}) for ${userId}`);
    } catch (e) {
      console.error(`[${clientId}] session save error:`, e.message);
    }
  }

  return formatted;
}

export function getCompanySessionsInMemory(clientId, userId) {
  const userSessions = sessionMap(clientId).get(userId);
  if (!userSessions) return [];
  return [...userSessions.values()].sort((a, b) => b.createdAt - a.createdAt);
}

/** Remove a chat thread from memory + the store so refresh cannot resurrect it. */
export async function deleteCompanySession({
  clientId,
  sessionsCollection,
  userId,
  sessionId,
}) {
  const sid = normalizeCompanySessionId(sessionId);
  const byUser = sessionMap(clientId).get(userId);
  if (byUser) byUser.delete(sid);

  if (sessionsCollection) {
    try {
      await deleteSessionDocuments(sessionsCollection, sid);
      console.log(`[${clientId}] Deleted session ${sid} for ${userId}`);
    } catch (e) {
      console.warn(`[${clientId}] session delete warning:`, e.message);
    }
  }
  return { id: sid, deleted: true };
}

export async function loadCompanySessions({
  clientId,
  sessionsCollection,
  userId,
}) {
  if (!sessionsCollection) return getCompanySessionsInMemory(clientId, userId);
  try {
    const res = await getAllSessionRows(sessionsCollection, { userId: String(userId) });
    const assembled = assembleSessionRows(res, { isMainRow: (meta) => meta.type === "user_session" });
    const items = [...assembled.values()].map(({ id, meta, messages }) => ({
      id,
      userId: meta.userId || userId,
      title: meta.title || "Untitled project",
      createdAt: meta.createdAt ? Number(meta.createdAt) : Date.now(),
      pinned: meta.pinned === "true",
      messages: dedupeSessionTurns(messages),
    }));
    items.sort((a, b) => b.createdAt - a.createdAt);
    const byUser = sessionMap(clientId);
    const userSessions = new Map(items.map((s) => [s.id, s]));
    byUser.set(userId, userSessions);
    return items;
  } catch (e) {
    console.warn(`[${clientId}] load sessions warning:`, e.message);
    return getCompanySessionsInMemory(clientId, userId);
  }
}

export function verifyCompanyClientSecret(clientId, secret) {
  const env = getEnvCompanyCredentials(clientId);
  if (!env?.clientSecret) return false;
  return String(secret || "") === String(env.clientSecret);
}


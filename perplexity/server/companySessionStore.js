/**
 * Per-company Chroma: user_session documents (one row per chat thread) and users.
 * Query logs stay in *_query_logs; this module owns threaded session memory.
 */
import { getClientChromaOptions, getEnvCompanyCredentials } from "./clientConfig.js";

const inMemoryCompanySessions = new Map();
const inMemoryCompanyUsers = new Map();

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

function userMap(clientId) {
  const key = storeKey(clientId);
  if (!inMemoryCompanyUsers.has(key)) {
    inMemoryCompanyUsers.set(key, new Map());
  }
  return inMemoryCompanyUsers.get(key);
}

export function normalizeCompanySessionId(id = "") {
  const raw = String(id || "").trim();
  if (!raw) return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  if (raw.startsWith("sess_")) return raw;
  if (raw.startsWith("p_")) return `sess_${raw.slice(2)}`;
  return `sess_${raw}`;
}

function compactMessagesForStorage(messages = [], maxBytes = 14000) {
  const slim = (messages || []).map((m) => ({
    id: m.id,
    query: m.query || "",
    answer: String(m.answer || "").slice(0, 8000),
    sources: Array.isArray(m.sources) ? m.sources.slice(0, 12) : [],
    related: Array.isArray(m.related) ? m.related.slice(0, 8) : [],
    timestamp: m.timestamp || Date.now(),
  }));
  let json = JSON.stringify(slim);
  if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
  while (slim.length > 1 && Buffer.byteLength(JSON.stringify(slim), "utf8") > maxBytes) {
    slim.shift();
  }
  return JSON.stringify(slim);
}

export async function ensureCompanyUser({
  clientId,
  usersCollection,
  userId,
  email,
  getEmbedding,
}) {
  const id = String(userId || "").trim();
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!id || !normalizedEmail) return null;

  const mem = userMap(clientId);
  if (mem.has(id)) return mem.get(id);

  const record = {
    id,
    email: normalizedEmail,
    clientId,
    createdAt: Date.now(),
  };
  mem.set(id, record);

  if (usersCollection && typeof getEmbedding === "function") {
    try {
      const embedding = await getEmbedding(normalizedEmail);
      if (Array.isArray(embedding) && embedding.length === 384) {
        await usersCollection.upsert({
          ids: [id],
          embeddings: [embedding],
          metadatas: [
            {
              type: "user",
              email: normalizedEmail,
              userId: id,
              clientId,
              createdAt: String(record.createdAt),
            },
          ],
          documents: [normalizedEmail],
        });
      }
    } catch (e) {
      console.warn(`[${clientId}] company user upsert warning:`, e.message);
    }
  }
  return record;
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
  const messages = Array.isArray(sessionData?.messages) ? sessionData.messages : [];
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
      const compactJson = compactMessagesForStorage(messages, 14000);
      const sessionText = `${title}\n${compactJson.substring(0, 1000)}`;
      const embedding = await getEmbedding(sessionText);
      if (!Array.isArray(embedding) || embedding.length !== 384) {
        throw new Error(`Expected 384-dim embedding, got ${embedding?.length}`);
      }
      await sessionsCollection.upsert({
        ids: [sessionId],
        embeddings: [embedding],
        metadatas: [
          {
            type: "user_session",
            userId: String(userId),
            clientId,
            title,
            createdAt: String(createdAt),
            pinned: pinned ? "true" : "false",
            messageCount: String(messages.length),
          },
        ],
        documents: [compactJson],
      });
      console.log(`[${clientId}] Saved session ${sessionId} (${messages.length} messages) for ${userId}`);
    } catch (e) {
      console.error(`[${clientId}] Chroma session save error:`, e.message);
    }
  }

  return formatted;
}

export async function appendCompanySessionTurn({
  clientId,
  sessionsCollection,
  userId,
  sessionId,
  turn,
  title,
  getEmbedding,
}) {
  const sid = normalizeCompanySessionId(sessionId);
  const byUser = sessionMap(clientId).get(userId);
  const existing = byUser?.get(sid);
  const messages = Array.isArray(existing?.messages) ? [...existing.messages] : [];
  const normTurn = {
    id: turn.id || `t_${Date.now()}`,
    query: turn.query || "",
    answer: turn.answer || "",
    sources: turn.sources || [],
    related: turn.related || [],
    timestamp: turn.timestamp || Date.now(),
  };
  const idx = messages.findIndex((m) => m.id === normTurn.id);
  if (idx >= 0) messages[idx] = { ...messages[idx], ...normTurn };
  else messages.push(normTurn);

  return saveCompanySession({
    clientId,
    sessionsCollection,
    userId,
    getEmbedding,
    sessionData: {
      id: sid,
      title: title || existing?.title || normTurn.query?.slice(0, 48) || "Untitled project",
      createdAt: existing?.createdAt || Date.now(),
      pinned: existing?.pinned,
      messages,
    },
  });
}

export function getCompanySessionsInMemory(clientId, userId) {
  const userSessions = sessionMap(clientId).get(userId);
  if (!userSessions) return [];
  return [...userSessions.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export async function loadCompanySessionsFromChroma({
  clientId,
  sessionsCollection,
  userId,
}) {
  if (!sessionsCollection) return getCompanySessionsInMemory(clientId, userId);
  try {
    const res = await sessionsCollection.get({
      where: { userId: String(userId) },
    });
    const items = (res?.ids || [])
      .map((id, i) => {
        const meta = res.metadatas?.[i] || {};
        if (meta.type !== "user_session") return null;
        let messages = [];
        try {
          messages = JSON.parse(res.documents?.[i] || "[]");
        } catch {
          messages = [];
        }
        return {
          id,
          userId: meta.userId || userId,
          title: meta.title || "Untitled project",
          createdAt: meta.createdAt ? Number(meta.createdAt) : Date.now(),
          pinned: meta.pinned === "true",
          messages,
        };
      })
      .filter(Boolean);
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

export function companyChromaUsersCollectionName(clientId) {
  const opts = getClientChromaOptions(clientId);
  if (!opts) return null;
  return `${clientId.replace(/[^a-z0-9_-]/gi, "_")}_users`;
}

/**
 * Reads Advanced Energy chat threads from the platform ae_conversations collection.
 * server/index.js binds that collection after the app data store connects; this module does
 * not open a second client.
 */
import { getUserByEmail, getUserById, publicUserFields } from "../../../server/userStore.js";
import {
  assembleSessionRows,
  getAllSessionRows,
  SESSION_PART_TYPE,
} from "../../../server/sessionDocCodec.js";
import { sessionIdCandidates } from "./aeConversationHistory.js";

let sessionsCollection = null;

export function bindAeSessionsCollection(collection) {
  sessionsCollection = collection || null;
}

function requireCollection() {
  if (!sessionsCollection) {
    const err = new Error("Conversation store is not ready.");
    err.status = 503;
    throw err;
  }
  return sessionsCollection;
}

function sessionFromRow({ id, meta, messages }, fallbackUserId) {
  let turns = messages;
  if (typeof meta?.messagesJson === "string") {
    try {
      turns = JSON.parse(meta.messagesJson);
    } catch {
      turns = messages;
    }
  }
  return {
    id,
    userId: String(meta?.userId || fallbackUserId || ""),
    title: meta?.title || "Untitled project",
    createdAt: meta?.createdAt ? Number(meta.createdAt) : 0,
    messages: Array.isArray(turns) ? turns : [],
  };
}

function assemble(res, fallbackUserId) {
  const assembled = assembleSessionRows(res, {
    isMainRow: (meta) => meta?.type !== "qa_turn" && meta?.type !== SESSION_PART_TYPE,
  });
  return [...assembled.values()].map((row) => sessionFromRow(row, fallbackUserId));
}

export async function findUserByEmail(email) {
  const user = await getUserByEmail(String(email || ""));
  return publicUserFields(user);
}

export async function findUserById(userId) {
  const user = await getUserById(String(userId || ""));
  return publicUserFields(user);
}

export async function listSessions(userId) {
  const collection = requireCollection();
  const res = await getAllSessionRows(collection, { userId: String(userId) });
  const sessions = assemble(res, userId);
  sessions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return sessions;
}

export async function getSession(sessionId) {
  const collection = requireCollection();
  for (const id of sessionIdCandidates(sessionId)) {
    const main = await collection.get({ ids: [id] });
    if (!main?.ids?.length) continue;
    let parts = { ids: [], metadatas: [], documents: [] };
    try {
      parts = await getAllSessionRows(collection, {
        $and: [{ type: SESSION_PART_TYPE }, { sessionId: id }],
      });
    } catch (err) {
      console.warn("[ae conversation history] session parts:", err?.message || err);
    }
    const merged = {
      ids: [...(main.ids || []), ...(parts.ids || [])],
      metadatas: [...(main.metadatas || []), ...(parts.metadatas || [])],
      documents: [...(main.documents || []), ...(parts.documents || [])],
    };
    const [session] = assemble(merged, "");
    if (session) return session;
  }
  return null;
}

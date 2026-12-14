/**
 * Advanced Energy conversation-history request parsing and response shaping.
 * Storage lives in aeConversationStore.js; this module stays free of the store
 * so the date filter and the HTTP contract can be tested on their own.
 */
import crypto from "node:crypto";

export function historyApiKey(env = process.env) {
  return String(env.AE_HISTORY_API_KEY || "").trim();
}

export function providedHistoryKey(req) {
  const headers = req?.headers || {};
  return String(headers["x-ae-history-key"] || headers["x-history-key"] || "").trim();
}

export function historyKeyMatches(expected, given) {
  const a = Buffer.from(String(expected || ""), "utf8");
  const b = Buffer.from(String(given || ""), "utf8");
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readField(req, names) {
  const body = req?.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const query = req?.query && typeof req.query === "object" ? req.query : {};
  for (const name of names) {
    const value = body[name] ?? query[name];
    if (value != null && String(value).trim() !== "") return value;
  }
  return "";
}

/** Epoch ms. A bare YYYY-MM-DD is a UTC calendar day (start, or end when endOfDay). */
export function parseRangeBound(value, { endOfDay = false } = {}) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d{10,13}$/.test(raw)) {
    const n = Number(raw);
    return raw.length <= 10 ? n * 1000 : n;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [year, month, day] = raw.split("-").map(Number);
    const ms = endOfDay
      ? Date.UTC(year, month - 1, day, 23, 59, 59, 999)
      : Date.UTC(year, month - 1, day, 0, 0, 0, 0);
    return Number.isNaN(ms) ? NaN : ms;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? NaN : parsed;
}

export function sessionIdCandidates(raw) {
  const id = String(raw || "").trim();
  if (!id || id.length > 200) return [];
  const out = [id];
  if (id.startsWith("p_")) out.push(`sess_${id.slice(2)}`);
  else if (!id.startsWith("sess_")) out.push(`sess_${id}`);
  return [...new Set(out)];
}

function turnTimestamp(turn, session) {
  const stamp = Number(turn?.timestamp || turn?.createdAt || 0);
  if (stamp > 0) return stamp;
  return Number(session?.createdAt) || 0;
}

export function filterSessionsByRange(sessions, fromMs, toMs) {
  const bounded = fromMs != null || toMs != null;
  const out = [];
  for (const session of sessions || []) {
    const turns = (Array.isArray(session.messages) ? session.messages : []).filter((turn) => {
      if (!turn) return false;
      if (!bounded) return true;
      const stamp = turnTimestamp(turn, session);
      if (!stamp) return false;
      if (fromMs != null && stamp < fromMs) return false;
      if (toMs != null && stamp > toMs) return false;
      return true;
    });
    if (!turns.length) continue;
    out.push({ ...session, messages: turns });
  }
  out.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  return out;
}

function iso(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

function publicSource(source) {
  if (!source || typeof source !== "object") return null;
  const { embedding, embeddings, vector, ...rest } = source;
  return rest;
}

function publicTurn(turn, session) {
  const stamp = turnTimestamp(turn, session);
  const related = Array.isArray(turn.relatedQuestions)
    ? turn.relatedQuestions
    : Array.isArray(turn.related)
      ? turn.related
      : [];
  return {
    id: turn.id || null,
    query: String(turn.query || ""),
    answer: String(turn.answer || ""),
    timestamp: stamp || null,
    timestamp_iso: iso(stamp),
    search_mode: turn.searchMode || "",
    tool_mode: turn.toolMode || "",
    sources: (Array.isArray(turn.sources) ? turn.sources : []).map(publicSource).filter(Boolean),
    related_questions: related,
  };
}

export function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email || "",
    first_name: user.firstName || "",
    last_name: user.lastName || "",
    plan: user.plan || "",
  };
}

export function shapeHistoryResponse({ user, email, sessionId, fromMs, toMs, sessions }) {
  const threads = (sessions || []).map((session) => ({
    session_id: session.id,
    title: session.title || "Untitled project",
    created_at: Number(session.createdAt) || null,
    created_at_iso: iso(session.createdAt),
    user_id: session.userId || user?.id || "",
    turns: (session.messages || []).map((turn) => publicTurn(turn, session)),
  }));
  const turnCount = threads.reduce((sum, thread) => sum + thread.turns.length, 0);
  return {
    user: publicUser(user),
    filter: {
      email: email || user?.email || "",
      session_id: sessionId || "",
      from: fromMs,
      to: toMs,
      from_iso: iso(fromMs),
      to_iso: iso(toMs),
    },
    session_count: threads.length,
    turn_count: turnCount,
    sessions: threads,
  };
}

function fail(res, status, error) {
  return res.status(status).json({ error });
}

/**
 * POST or GET /api/advanced-energy/conversations
 * Header: x-ae-history-key
 * Body or query: email + from + to, and/or session_id.
 */
export function createHistoryHandler({
  getApiKey = () => historyApiKey(),
  findUserByEmail,
  findUserById,
  listSessions,
  getSession,
}) {
  return async function aeConversationHistory(req, res) {
    try {
      const expected = String(getApiKey() || "").trim();
      if (!expected) {
        return fail(res, 503, "Conversation history API key is not configured (AE_HISTORY_API_KEY).");
      }
      if (!historyKeyMatches(expected, providedHistoryKey(req))) {
        return fail(res, 401, "Invalid history API key. Send header x-ae-history-key.");
      }

      const email = String(readField(req, ["email", "user_email", "userEmail"]) || "").trim().toLowerCase();
      const sessionRaw = String(readField(req, ["session_id", "sessionId"]) || "").trim();
      const fromRaw = readField(req, ["from", "start", "from_date", "fromDate"]);
      const toRaw = readField(req, ["to", "end", "to_date", "toDate"]);

      if (!email && !sessionRaw) {
        return fail(res, 400, "email or session_id is required.");
      }
      if (email && !email.includes("@")) {
        return fail(res, 400, "email must be a valid email address.");
      }

      const fromMs = parseRangeBound(fromRaw, { endOfDay: false });
      const toMs = parseRangeBound(toRaw, { endOfDay: true });
      if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
        return fail(res, 400, "from and to must be YYYY-MM-DD, an ISO date-time, or epoch milliseconds.");
      }
      if ((fromRaw && fromMs == null) || (toRaw && toMs == null)) {
        return fail(res, 400, "from and to must be YYYY-MM-DD, an ISO date-time, or epoch milliseconds.");
      }
      if ((fromMs == null) !== (toMs == null)) {
        return fail(res, 400, "Send both from and to, or neither.");
      }
      if (fromMs != null && toMs != null && toMs < fromMs) {
        return fail(res, 400, "to must be on or after from.");
      }
      if (email && !sessionRaw && (fromMs == null || toMs == null)) {
        return fail(res, 400, "from and to are required when looking up a user by email.");
      }

      let user = null;
      if (email) {
        user = await findUserByEmail(email);
        if (!user) return fail(res, 404, "No Advanced Energy user with that email.");
      }

      let sessions = [];
      if (sessionRaw) {
        const found = await getSession(sessionRaw);
        if (!found) return fail(res, 404, "No conversation found for that session_id.");
        if (user && String(found.userId || "") !== String(user.id || "")) {
          return fail(res, 404, "No conversation found for that session_id.");
        }
        sessions = [found];
        if (!user && found.userId) user = await findUserById(found.userId);
      } else {
        sessions = await listSessions(user.id);
      }

      let filtered = filterSessionsByRange(sessions, fromMs, toMs);
      if (sessionRaw && sessions[0] && !filtered.length) {
        filtered = [{ ...sessions[0], messages: [] }];
      }
      return res.json(shapeHistoryResponse({
        user,
        email,
        sessionId: sessionRaw,
        fromMs,
        toMs,
        sessions: filtered,
      }));
    } catch (err) {
      const status = Number(err?.status) || 500;
      console.error("[ae conversation history]", err?.message || err);
      return fail(res, status, status === 500 ? "Failed to read conversation history." : (err.message || "Failed to read conversation history."));
    }
  };
}

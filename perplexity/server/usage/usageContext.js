/**
 * Per-request usage context. Every LLM call made while handling one user turn
 * (intent classification, query rewrite, synthesis, fallback) inherits it, so
 * token/cost records carry user, conversation and client without threading
 * ids through every function.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";

const storage = new AsyncLocalStorage();

export function getUsageContext() {
  return storage.getStore() || null;
}

export function runWithUsageContext(ctx, fn) {
  return storage.run(ctx, fn);
}

/** Fill in fields learned after the context started (e.g. once the body is parsed). */
export function updateUsageContext(patch = {}) {
  const ctx = storage.getStore();
  if (!ctx) return null;
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && v !== null && v !== "") ctx[k] = v;
  }
  return ctx;
}

export function appForClient(clientId = "") {
  const id = String(clientId || "").toLowerCase();
  if (id.includes("rochester")) return "rochester";
  if (!id || id === "advanced-energy") return "ae";
  return id;
}

/** Signed-in user from the X-AE-Auth JWT (AE app / company widget sign-in). */
export function userFromRequest(req) {
  const raw = String(req?.headers?.["x-ae-auth"] || "").replace(/^Bearer\s+/i, "").trim();
  const secret = String(process.env.JWT_SECRET || "").trim();
  if (!raw || !secret) return null;
  try {
    const d = jwt.verify(raw, secret);
    if (!d?.id && !d?.email) return null;
    return { userId: String(d.id || d.email), userEmail: d.email ? String(d.email).toLowerCase() : "" };
  } catch {
    return null;
  }
}

export function newTurnContext(req, extra = {}) {
  const body = req?.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? req.body : {};
  const signedIn = userFromRequest(req);
  const bodyUser = body.user_id || body.userId ? String(body.user_id || body.userId).slice(0, 200) : "";
  const clientId = String(body.client_id || body.clientId || extra.clientId || "advanced-energy");
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  const query = String(body.query || body.message || lastUser?.content || "").slice(0, 500);
  const userId = signedIn?.userId || bodyUser || "";
  return {
    turnId: `turn_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
    startedAt: Date.now(),
    clientId,
    app: appForClient(clientId),
    userId: userId || "guest",
    userEmail: signedIn?.userEmail || (bodyUser.includes("@") ? bodyUser.toLowerCase() : ""),
    sessionId: String(body.session_id || body.sessionId || "").slice(0, 120) || "",
    searchMode: String(body.search_mode || body.searchMode || "").toLowerCase() || "",
    query,
    route: extra.route || req?.originalUrl?.split("?")[0] || "",
    errorSeen: false,
    calls: 0,
    ...extra,
  };
}

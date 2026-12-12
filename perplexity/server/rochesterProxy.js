/**
 * Rochester Electronics company module. Rochester's assistant is Python (perplexity/rochester:
 * FastAPI + LangGraph, run with `python -m uvicorn rochester.main:app --port 8090` from perplexity/).
 * The platform keeps users / plans / sessions; this module forwards Rochester's chat and API routes
 * to that service (ROCHESTER_PY_URL, default http://127.0.0.1:8090) and streams the SSE back unchanged.
 * Usage & cost for Rochester's LLM / search calls is recorded by the Python service itself
 * (rochester/usage → rochester_usage_calls / rochester_usage_turns), so this proxy records none.
 */
import { resolveRequestUserPlanForRequest } from "./planAccess.js";
import { getUserById } from "./userStore.js";

export const CLIENT_ID = "rochester-electronics";

export { ROCHESTER_CLIENT_CONFIG } from "./rochesterClientConfig.js";

const UPSTREAM_TIMEOUT_MS = Number(process.env.ROCHESTER_PY_TIMEOUT_MS || 300_000);

function pyUrl() {
  return String(process.env.ROCHESTER_PY_URL || "http://127.0.0.1:8090").replace(/\/+$/, "");
}

function internalHeaders(extra = {}) {
  return { "Content-Type": "application/json", "x-internal-token": process.env.ROCHESTER_PY_INTERNAL_TOKEN || "", ...extra };
}

async function forwardJson(req, res, path, { method = "POST", headers = {} } = {}) {
  try {
    const upstream = await fetch(`${pyUrl()}${path}${method === "GET" && req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""}`, {
      method,
      headers: internalHeaders({
        "x-client-secret": req.get?.("x-client-secret") || req.get?.("x-rochester-client-secret") || "",
        ...headers,
      }),
      body: method === "GET" ? undefined : JSON.stringify(req.body || {}),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    res.status(upstream.status).type(upstream.headers.get("content-type") || "application/json").send(await upstream.text());
  } catch (err) {
    res.status(502).json({ error: `Rochester service unavailable: ${err?.message || err}` });
  }
}

export async function handleChat({ req, res, requestPayload, clientConfig, initialEnv = {}, usageCtx = null }) {
  // The Python service records this turn and its calls; the platform turn row is skipped.
  if (usageCtx) {
    usageCtx.query = "";
    usageCtx.calls = 0;
  }
  let plan = "";
  const openPlanClients = String(process.env.OPEN_PLAN_CLIENTS ?? CLIENT_ID).split(",").map((s) => s.trim());
  if (!openPlanClients.includes(clientConfig.clientId)) {
    const jwtSecret = process.env.JWT_SECRET || initialEnv.JWT_SECRET || "";
    const userPlan = await resolveRequestUserPlanForRequest(req, { jwtSecret, getUserById }).catch(() => null);
    plan = String(userPlan?.plan || userPlan || "");
  }
  const usageUser = {
    turnId: usageCtx?.turnId || "",
    userId: usageCtx?.userId || "guest",
    userEmail: usageCtx?.userEmail || "",
    sessionId: usageCtx?.sessionId || "",
  };
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  try {
    const upstream = await fetch(`${pyUrl()}/api/perplexity/chat`, {
      method: "POST",
      headers: internalHeaders({ "x-user-plan": plan, "x-usage-user": JSON.stringify(usageUser) }),
      body: JSON.stringify(requestPayload),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!upstream.ok || !upstream.body) throw new Error(`HTTP ${upstream.status}`);
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } catch (err) {
    console.error("[Rochester → Python]", err?.message || err);
    res.write(`data: ${JSON.stringify({ error: "Rochester assistant is unavailable — please retry." })}\n\n`);
    res.write("data: [DONE]\n\n");
  }
  res.end();
}

export function registerRoutes(app, { adminAuthMiddleware }) {
  app.get("/api/admin/rochester/index/stats", adminAuthMiddleware, (req, res) =>
    forwardJson(req, res, "/api/admin/rochester/index/stats", { method: "GET" })
  );
  app.post("/api/admin/rochester/index/sync", adminAuthMiddleware, (req, res) =>
    forwardJson(req, res, "/api/admin/rochester/index/sync")
  );
  app.post("/api/rochester/datasheet-rag/search", (req, res) => forwardJson(req, res, "/api/rochester/datasheet-rag/search"));
  app.post("/api/rochester/datasheet-rag/ask", (req, res) => forwardJson(req, res, "/api/rochester/datasheet-rag/ask"));
}

/** Market-pricing widget: the Python service puts Rochester's own live catalogue rows in front of the distributor result. */
export async function prepareMarketRows(partNumber) {
  return async (result) => {
    if (!result || typeof result !== "object") return;
    try {
      const r = await fetch(`${pyUrl()}/api/rochester/market-rows`, {
        method: "POST",
        headers: internalHeaders(),
        body: JSON.stringify({ partNumber, result }),
        signal: AbortSignal.timeout(15_000),
      });
      if (r.ok) Object.assign(result, await r.json());
    } catch (err) {
      console.warn("[Rochester market rows]", err?.message || err);
    }
  };
}

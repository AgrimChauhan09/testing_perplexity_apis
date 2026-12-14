/**
 * Turn lifecycle: open a usage context for one user question, close it when
 * the HTTP response ends and store the turn (query, response time, status).
 */
import { newTurnContext, runWithUsageContext } from "./usageContext.js";
import { saveUsageTurn } from "./usageStore.js";

function watchForErrors(res, ctx) {
  const write = res.write.bind(res);
  res.write = (chunk, ...rest) => {
    if (!ctx.errorSeen) {
      const head = typeof chunk === "string" ? chunk.slice(0, 40) : Buffer.isBuffer(chunk) ? chunk.subarray(0, 40).toString() : "";
      if (/^data: \{"error"/.test(head)) ctx.errorSeen = true;
    }
    return write(chunk, ...rest);
  };
}

/** Run `handler` inside a fresh usage context; the turn is saved on response close. */
export function runUsageTurn(req, res, handler, extra = {}) {
  const ctx = newTurnContext(req, extra);
  watchForErrors(res, ctx);
  let saved = false;
  const finish = () => {
    if (saved) return;
    saved = true;
    if (!ctx.query && !ctx.calls) return; // nothing a user asked (e.g. preflight)
    saveUsageTurn({
      turnId: ctx.turnId,
      ts: ctx.startedAt,
      clientId: ctx.clientId,
      app: ctx.app,
      userId: ctx.userId || "guest",
      userEmail: ctx.userEmail || "",
      sessionId: ctx.sessionId || "",
      searchMode: ctx.searchMode || "",
      query: ctx.query || "",
      route: ctx.route || "",
      responseTimeMs: Date.now() - ctx.startedAt,
      status: ctx.errorSeen || res.statusCode >= 400 ? "error" : "success",
      llmCalls: ctx.calls || 0,
    }).catch(() => {});
  };
  res.on("finish", finish);
  res.on("close", finish);
  return runWithUsageContext(ctx, () => handler());
}

/** Express middleware form for JSON routes (body already parsed). */
export function usageTurnMiddleware(extra = {}) {
  return (req, res, next) => runUsageTurn(req, res, () => next(), extra);
}

/**
 * Admin API for the LLM usage & cost dashboard.
 *
 *   GET  /api/admin/usage/overview          cards, time series, provider/model split, periods
 *   GET  /api/admin/usage/records           paginated per-call table
 *   GET  /api/admin/usage/users             per-user totals
 *   GET  /api/admin/usage/users/:userId     one user: summary, provider split, conversations
 *   GET  /api/admin/usage/conversations/:id one conversation: turns with their LLM calls
 *   GET  /api/admin/usage/export.csv        filtered calls as CSV
 *   GET  /api/admin/usage/pricing           rate card in use
 *   GET|PUT /api/admin/usage/settings       USD→INR rate (per admin scope)
 *
 * Common query: from, to (epoch ms), provider, model, user, granularity=day|week|month.
 * Usage is isolated per app: the AE admin (no clientId in the JWT) sees only AE,
 * a company admin (JWT clientId, e.g. Rochester) sees only its own app. Each app
 * reads its own MongoDB collections, so there is no way to mix them.
 */
import {
  byModel,
  byProvider,
  conversationRows,
  conversationTurns,
  filterOptions,
  periodTotals,
  summarize,
  timeSeries,
  toCsv,
  userRows,
  USAGE_TZ,
} from "./usageAnalytics.js";
import { PRICING_VERIFIED_AT, publicRateCard } from "./pricing.js";
import { findUsage, getUsageSettings, saveUsageSettings, usageCollectionName, usageStoreBackend } from "./usageStore.js";
import { appForClient } from "./usageContext.js";

const DAY = 86400_000;
const str = (v) => (typeof v === "string" ? v.trim() : "");

/** The one app this admin may see: AE admin → "ae", Rochester admin → "rochester". */
function appOf(req) {
  return appForClient(req.admin?.clientId ? String(req.admin.clientId) : "advanced-energy");
}

function parseQuery(req) {
  const q = req.query || {};
  // Rounded so the dashboard's parallel requests ask for the same window and
  // share one query (see findUsage).
  const now = Math.ceil(Date.now() / 10_000) * 10_000;
  const to = Number(q.to) > 0 ? Number(q.to) : now;
  const from = Number(q.from) > 0 ? Number(q.from) : to - 30 * DAY;
  return {
    app: appOf(req),
    from,
    to,
    provider: str(q.provider) && str(q.provider) !== "all" ? str(q.provider) : "",
    model: str(q.model) && str(q.model) !== "all" ? str(q.model) : "",
    user: str(q.user) && str(q.user) !== "all" ? str(q.user) : "",
    granularity: ["day", "week", "month"].includes(str(q.granularity)) ? str(q.granularity) : "day",
  };
}

function filters(f, { withTime = true, withCallDims = true } = {}) {
  const base = {};
  if (withTime) base.ts = { $gte: f.from, $lte: f.to };
  if (f.user) base.userId = f.user;
  const calls = { ...base };
  if (withCallDims && f.provider) calls.provider = f.provider;
  if (withCallDims && f.model) calls.model = f.model;
  return { calls, turns: base };
}

/** Turns follow call filters: with a provider/model filter only turns that used it count. */
async function load(f, opts) {
  const fl = filters(f, opts);
  const [calls, turnsAll] = await Promise.all([findUsage("calls", fl.calls, { app: f.app }), findUsage("turns", fl.turns, { app: f.app })]);
  const used = f.provider || f.model ? new Set(calls.map((c) => c.turnId)) : null;
  const turns = used ? turnsAll.filter((t) => used.has(t.turnId)) : turnsAll;
  return { calls, turns };
}

function attachQueries(calls, turns) {
  const q = new Map(turns.map((t) => [t.turnId, t.query]));
  return calls.map((c) => ({ ...c, query: q.get(c.turnId) || "" }));
}

function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      console.error("[usage] admin route error:", err);
      res.status(500).json({ error: err.message || "usage query failed" });
    }
  };
}

export function registerUsageRoutes(app, { adminAuthMiddleware }) {
  const auth = adminAuthMiddleware;

  app.get("/api/admin/usage/overview", auth, wrap(async (req, res) => {
    const f = parseQuery(req);
    const { calls, turns } = await load(f);
    // Today / this week / this month always use the live calendar, not the range.
    const now = Math.ceil(Date.now() / 10_000) * 10_000;
    const recentFrom = now - 32 * DAY;
    const recent = f.from <= recentFrom && f.to >= now
      ? calls.filter((c) => c.ts >= recentFrom)
      : await findUsage("calls", { ...filters({ ...f, from: recentFrom, to: now }).calls }, { app: f.app });
    // Without filters the option lists come from the rows already loaded.
    const unfiltered = !f.provider && !f.model && !f.user;
    const [optCalls, optTurns] = unfiltered ? [calls, turns] : await Promise.all([
      findUsage("calls", filters({ ...f, provider: "", model: "", user: "" }).calls, { app: f.app }),
      findUsage("turns", filters({ ...f, user: "" }).turns, { app: f.app }),
    ]);
    res.json({
      range: { from: f.from, to: f.to, granularity: f.granularity, timezone: USAGE_TZ },
      scope: { app: f.app, locked: true, collections: [usageCollectionName(f.app, "calls"), usageCollectionName(f.app, "turns")] },
      backend: usageStoreBackend(),
      summary: summarize(calls, turns),
      periods: periodTotals(recent),
      series: timeSeries(calls, f),
      byProvider: byProvider(calls),
      byModel: byModel(calls),
      options: filterOptions(optCalls, optTurns),
      settings: await getUsageSettings(f.app),
    });
  }));

  app.get("/api/admin/usage/records", auth, wrap(async (req, res) => {
    const f = parseQuery(req);
    const { calls, turns } = await load(f);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(200, Math.max(10, parseInt(req.query.pageSize, 10) || 50));
    const status = str(req.query.status);
    const filtered = status && status !== "all" ? calls.filter((c) => c.status === status) : calls;
    const slice = filtered.slice((page - 1) * pageSize, page * pageSize);
    res.json({ total: filtered.length, page, pageSize, records: attachQueries(slice, turns) });
  }));

  app.get("/api/admin/usage/users", auth, wrap(async (req, res) => {
    const f = parseQuery(req);
    const { calls, turns } = await load(f);
    res.json({ users: userRows(calls, turns) });
  }));

  app.get("/api/admin/usage/users/:userId", auth, wrap(async (req, res) => {
    const f = { ...parseQuery(req), user: String(req.params.userId) };
    const { calls, turns } = await load(f);
    const row = userRows(calls, turns)[0] || { userId: f.user, userEmail: "", conversations: 0, queries: 0, apiRequests: 0, costUsd: 0 };
    res.json({
      user: row,
      summary: summarize(calls, turns),
      series: timeSeries(calls, f),
      byProvider: byProvider(calls),
      byModel: byModel(calls),
      conversations: conversationRows(calls, turns),
    });
  }));

  app.get("/api/admin/usage/conversations/:sessionId", auth, wrap(async (req, res) => {
    const f = parseQuery(req);
    const id = String(req.params.sessionId);
    const sessionId = id === "(no conversation id)" ? "" : id;
    const base = { sessionId };
    if (f.user) base.userId = f.user;
    // A conversation is shown whole, regardless of the dashboard date range.
    const [calls, turns] = await Promise.all([
      findUsage("calls", { ...base, ...(f.provider ? { provider: f.provider } : {}), ...(f.model ? { model: f.model } : {}) }, { app: f.app, limit: 5000 }),
      findUsage("turns", base, { app: f.app, limit: 2000 }),
    ]);
    res.json({ sessionId: id, summary: summarize(calls, turns), byProvider: byProvider(calls), turns: conversationTurns(calls, turns) });
  }));

  app.get("/api/admin/usage/export.csv", auth, wrap(async (req, res) => {
    const f = parseQuery(req);
    const { calls, turns } = await load(f);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="llm-usage-${new Date(f.from).toISOString().slice(0, 10)}_${new Date(f.to).toISOString().slice(0, 10)}.csv"`);
    res.send(toCsv(attachQueries(calls, turns)));
  }));

  app.get("/api/admin/usage/pricing", auth, wrap(async (req, res) => {
    // Rates seen in the last 90 days count as "in use" next to the core tier set.
    const recent = await findUsage("calls", { ts: { $gte: Date.now() - 90 * DAY } }, { app: appOf(req), limit: 20_000 });
    const seen = [...new Set(recent.map((c) => c.pricingKey))];
    res.json({ verifiedAt: PRICING_VERIFIED_AT, currency: "USD", unit: "per 1M tokens; fees per request", rates: publicRateCard(seen) });
  }));

  app.get("/api/admin/usage/settings", auth, wrap(async (req, res) => {
    res.json({ settings: await getUsageSettings(appOf(req)) });
  }));

  app.put("/api/admin/usage/settings", auth, wrap(async (req, res) => {
    try {
      const settings = await saveUsageSettings(req.body || {}, req.admin?.email || "", appOf(req));
      res.json({ settings });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }));
}

/**
 * Super admin: one view of LLM usage & cost across EVERY company site
 * (Advanced Energy, Rochester, Miller MMIC, SEI / Stackpole, Littelfuse, plus any other
 * app that has <app>_usage_* collections in Milvus).
 *
 *   POST /api/super-admin/login               { email, password } → { token }
 *   GET  /api/super-admin/usage/overview      ?from&to&granularity&apps=ae,rochester
 *   GET  /api/super-admin/usage/export.csv    same filters, one row per LLM call (+ company)
 *
 * Reads the same per-app collections as the company admin portals — nothing
 * is copied or merged in storage; each company's data is read from its own
 * collections and combined only in this response.
 *
 * Credentials: SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD (falls back to the
 * platform ADMIN_EMAIL / ADMIN_PASSWORD when unset). The token carries
 * isSuperAdmin and is NOT accepted by the company admin routes.
 */
import jwt from "jsonwebtoken";
import {
  byModel,
  byProvider,
  periodTotals,
  summarize,
  timeSeries,
  toCsv,
  userRows,
  USAGE_TZ,
} from "./usageAnalytics.js";
import { findUsage, listUsageAppKeys, usageAppKey, usageStoreBackend } from "./usageStore.js";
import { appDataPrefix } from "../milvusDocStore.js";

const DAY = 86400_000;

/** Known sites: fixed order = fixed chart colour per company (never re-coloured by a filter). */
export const SUPER_ADMIN_COMPANIES = [
  { app: "ae", label: "Advanced Energy", short: "AE", site: "/" },
  { app: "rochester", label: "Rochester Electronics", short: "Rochester", site: "/company-sites/rocelec.html" },
  { app: "miller-mmic", label: "Miller MMIC", short: "Miller", site: "/company-sites/miller.html" },
  { app: "sei-electronics", label: "Stackpole (SEI)", short: "SEI", site: "/company-sites/sei.html" },
  { app: "litt_0259c6c4", label: "Littelfuse", short: "Littelfuse", site: "/company-sites/littlefuse.html" },
];

function superCredentials(env = process.env) {
  const email = String(env.SUPER_ADMIN_EMAIL || env.ADMIN_EMAIL || "").trim().toLowerCase();
  const password = String(env.SUPER_ADMIN_PASSWORD || env.ADMIN_PASSWORD || "");
  return email && password ? { email, password, dedicated: Boolean(env.SUPER_ADMIN_EMAIL && env.SUPER_ADMIN_PASSWORD) } : null;
}

/** All companies with usage data: the known sites first, then any discovered app. */
export async function superAdminCompanies() {
  const known = SUPER_ADMIN_COMPANIES.map((c) => ({ ...c, key: usageAppKey(c.app) }));
  // Known sites by collection prefix (miller-mmic → miller), so discovered keys do not repeat them.
  const seen = new Set(known.map((c) => appDataPrefix(c.key)));
  const extra = (await listUsageAppKeys())
    .filter((k) => !seen.has(k))
    .map((k) => ({ app: k, key: k, label: k.replace(/_/g, " ").replace(/\b\w/g, (m) => m.toUpperCase()), short: k, site: "" }));
  return [...known, ...extra];
}

function parseRange(q = {}) {
  const now = Date.now();
  const to = Number(q.to) > 0 ? Number(q.to) : now;
  const from = Number(q.from) > 0 ? Number(q.from) : to - 30 * DAY;
  const granularity = ["day", "week", "month"].includes(String(q.granularity)) ? String(q.granularity) : "day";
  return { from, to, granularity };
}

function wantedApps(q, companies) {
  const list = String(q.apps || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!list.length) return companies;
  const keys = new Set(list.map(usageAppKey));
  return companies.filter((c) => keys.has(c.key));
}

const tag = (rows, c) => rows.map((r) => ({ ...r, app: c.app, company: c.label }));

async function loadCompany(c, f) {
  const range = { ts: { $gte: f.from, $lte: f.to } };
  const [calls, turns, recent] = await Promise.all([
    findUsage("calls", range, { app: c.app }),
    findUsage("turns", range, { app: c.app }),
    findUsage("calls", { ts: { $gte: Date.now() - 32 * DAY } }, { app: c.app }),
  ]);
  return { calls, turns, recent };
}

function slimSeries(series) {
  return series.map((b) => ({ bucket: b.bucket, costUsd: b.costUsd, requests: b.requests, totalTokens: b.totalTokens }));
}

function superAuth(secret) {
  return (req, res, next) => {
    const h = String(req.headers.authorization || "");
    if (!h.startsWith("Bearer ")) return res.status(401).json({ error: "Super admin token required" });
    try {
      const d = jwt.verify(h.slice(7), secret);
      if (!d?.isSuperAdmin) return res.status(403).json({ error: "Super admin privileges required" });
      req.superAdmin = d;
      return next();
    } catch {
      return res.status(401).json({ error: "Invalid or expired super admin token" });
    }
  };
}

function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      console.error("[super-admin] route error:", err);
      res.status(500).json({ error: err.message || "super admin query failed" });
    }
  };
}

/**
 * Billable service of one call. Perplexity's Agent API reports the underlying
 * model ("openai/gpt-6.1-terra"), which reads like OpenAI — so group by the
 * API that was called, not the model string.
 */
export const SERVICES = [
  { id: "openai", label: "ChatGPT (OpenAI)" },
  { id: "perplexity_agent", label: "Perplexity Agent API" },
  { id: "perplexity_search", label: "Perplexity Search API" },
  { id: "serper", label: "Serper (Google search)" },
];
export function serviceOf(call = {}) {
  const p = String(call.provider || "").toLowerCase();
  const e = String(call.endpoint || "").toLowerCase();
  const m = String(call.model || "").toLowerCase();
  if (p === "openai") return "openai";
  if (p === "serper") return "serper";
  if (p === "perplexity") {
    if (e === "search" || m === "search-api") return "perplexity_search";
    if (e === "chat" || m.startsWith("sonar")) return "perplexity_sonar";
    return "perplexity_agent";
  }
  return p || "other";
}
const SERVICE_LABEL = { perplexity_sonar: "Perplexity Sonar (chat)", groq: "Groq", openrouter: "OpenRouter", other: "Other" };
export function serviceLabel(id) {
  return SERVICES.find((s) => s.id === id)?.label || SERVICE_LABEL[id] || id;
}

/** Calls / tokens / cost per service; the four main services are always listed (0 when unused). */
export function byService(calls = []) {
  const m = new Map(SERVICES.map((s) => [s.id, { service: s.id, label: s.label, requests: 0, errors: 0, totalTokens: 0, costUsd: 0, models: new Set() }]));
  for (const c of calls) {
    const id = serviceOf(c);
    if (!m.has(id)) m.set(id, { service: id, label: serviceLabel(id), requests: 0, errors: 0, totalTokens: 0, costUsd: 0, models: new Set() });
    const r = m.get(id);
    r.requests += 1;
    if (c.status && c.status !== "success") r.errors += 1;
    r.totalTokens += c.totalTokens || 0;
    r.costUsd += c.totalCostUsd || 0;
    if (c.model) r.models.add(c.model);
  }
  return [...m.values()].map((r) => ({ ...r, costUsd: Math.round(r.costUsd * 1e6) / 1e6, models: [...r.models] }));
}

/** Model rows tagged with their service (so "openai/gpt-6.1-terra" shows under Perplexity Agent API). */
function modelsWithService(calls) {
  const svcByKey = new Map();
  for (const c of calls) svcByKey.set(`${c.provider}|${c.model}`, serviceOf(c));
  return byModel(calls).map((r) => {
    const service = svcByKey.get(`${r.provider}|${r.model}`) || r.provider;
    return { ...r, service, serviceLabel: serviceLabel(service) };
  });
}

/** Pure aggregation (exported for tests). */
export function buildSuperOverview(companies, loaded, f) {
  const perCompany = companies.map((c, i) => {
    const { calls, turns, recent } = loaded[i];
    return {
      app: c.app,
      key: c.key,
      label: c.label,
      short: c.short,
      site: c.site,
      summary: summarize(calls, turns),
      periods: periodTotals(recent),
      series: slimSeries(timeSeries(calls, f)),
      byProvider: byProvider(calls),
      byService: byService(calls),
      byModel: modelsWithService(calls),
    };
  });
  const allCalls = loaded.flatMap((l, i) => tag(l.calls, companies[i]));
  const allTurns = loaded.flatMap((l, i) => tag(l.turns, companies[i]));
  const allRecent = loaded.flatMap((l) => l.recent);
  const queryOf = new Map(allTurns.map((t) => [`${t.app}|${t.turnId}`, t.query]));
  // userRows per company keeps a user's rows separate per site (accounts are per site).
  const users = companies
    .flatMap((c, i) => userRows(tag(loaded[i].calls, c), tag(loaded[i].turns, c)).map((u) => ({ ...u, app: c.app, company: c.label })))
    .sort((a, b) => b.costUsd - a.costUsd || b.queries - a.queries)
    .slice(0, 500);
  const recentQueries = allTurns
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 100)
    .map((t) => {
      const turnCalls = allCalls.filter((c) => c.app === t.app && c.turnId === t.turnId);
      return {
        ts: t.ts,
        app: t.app,
        company: t.company,
        userEmail: t.userEmail || "",
        userId: t.userId || "guest",
        query: t.query || queryOf.get(`${t.app}|${t.turnId}`) || "",
        searchMode: t.searchMode || "",
        responseTimeMs: t.responseTimeMs || 0,
        status: t.status || "",
        llmCalls: turnCalls.length,
        costUsd: Math.round(turnCalls.reduce((n, c) => n + (c.totalCostUsd || 0), 0) * 1e6) / 1e6,
        tokens: turnCalls.reduce((n, c) => n + (c.totalTokens || 0), 0),
      };
    });
  return {
    range: { ...f, timezone: USAGE_TZ },
    backend: usageStoreBackend(),
    companies: perCompany,
    combined: {
      summary: summarize(allCalls, allTurns),
      periods: periodTotals(allRecent),
      byProvider: byProvider(allCalls),
      byService: byService(allCalls),
      byModel: modelsWithService(allCalls),
    },
    users,
    recentQueries,
  };
}

export function registerSuperAdminRoutes(app, { jwtSecret }) {
  const auth = superAuth(jwtSecret);

  app.post("/api/super-admin/login", wrap(async (req, res) => {
    const creds = superCredentials();
    if (!creds) return res.status(503).json({ error: "Super admin is not configured (set SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD)." });
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    if (!email || !password) return res.status(400).json({ error: "Email and password are required" });
    if (email !== creds.email || password !== creds.password) return res.status(401).json({ error: "Invalid super admin credentials" });
    const token = jwt.sign({ email, isSuperAdmin: true, role: "super_admin" }, jwtSecret, { expiresIn: "12h" });
    return res.json({ token, admin: { email, role: "super_admin" } });
  }));

  app.get("/api/super-admin/usage/overview", auth, wrap(async (req, res) => {
    const f = parseRange(req.query);
    const companies = wantedApps(req.query, await superAdminCompanies());
    const loaded = await Promise.all(companies.map((c) => loadCompany(c, f)));
    const all = await superAdminCompanies();
    res.json({ ...buildSuperOverview(companies, loaded, f), availableCompanies: all.map(({ app, key, label, short, site }) => ({ app, key, label, short, site })) });
  }));

  app.get("/api/super-admin/usage/export.csv", auth, wrap(async (req, res) => {
    const f = parseRange(req.query);
    const companies = wantedApps(req.query, await superAdminCompanies());
    const rows = [];
    for (const c of companies) {
      const [calls, turns] = await Promise.all([
        findUsage("calls", { ts: { $gte: f.from, $lte: f.to } }, { app: c.app }),
        findUsage("turns", { ts: { $gte: f.from, $lte: f.to } }, { app: c.app }),
      ]);
      const q = new Map(turns.map((t) => [t.turnId, t.query]));
      for (const call of calls) rows.push({ ...call, app: c.label, query: q.get(call.turnId) || "" });
    }
    rows.sort((a, b) => b.ts - a.ts);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="all-companies-usage-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(toCsv(rows));
  }));
}

/** Aggregations for the admin usage dashboard (pure functions over call/turn docs). */

export const USAGE_TZ = process.env.USAGE_TIMEZONE || "Asia/Kolkata";

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: USAGE_TZ, year: "numeric", month: "2-digit", day: "2-digit" });

export function dayKey(ts) {
  return dayFmt.format(new Date(ts));
}

function addDays(key, n) {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday of the ISO week that contains local day `key`. */
function weekKey(key) {
  const d = new Date(`${key}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  return addDays(key, -dow);
}

export function bucketKey(ts, granularity = "day") {
  const k = dayKey(ts);
  if (granularity === "week") return weekKey(k);
  if (granularity === "month") return k.slice(0, 7);
  return k;
}

const r6 = (n) => Math.round(n * 1e6) / 1e6;

function emptyTotals() {
  return { requests: 0, errors: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, totalTokens: 0, inputCostUsd: 0, cachedCostUsd: 0, outputCostUsd: 0, requestFeeUsd: 0, costUsd: 0, latencyMs: 0 };
}

function addCall(t, c) {
  t.requests += 1;
  if (c.status === "error") t.errors += 1;
  t.inputTokens += c.inputTokens || 0;
  t.cachedTokens += c.cachedTokens || 0;
  t.outputTokens += c.outputTokens || 0;
  t.totalTokens += c.totalTokens || 0;
  t.inputCostUsd += c.inputCostUsd || 0;
  t.cachedCostUsd += c.cachedCostUsd || 0;
  t.outputCostUsd += c.outputCostUsd || 0;
  t.requestFeeUsd += c.requestFeeUsd || 0;
  t.costUsd += c.totalCostUsd || 0;
  t.latencyMs += c.latencyMs || 0;
  return t;
}

function finalize(t) {
  return {
    ...t,
    inputCostUsd: r6(t.inputCostUsd),
    cachedCostUsd: r6(t.cachedCostUsd),
    outputCostUsd: r6(t.outputCostUsd),
    requestFeeUsd: r6(t.requestFeeUsd),
    costUsd: r6(t.costUsd),
    avgLatencyMs: t.requests ? Math.round(t.latencyMs / t.requests) : 0,
  };
}

function groupBy(calls, keyFn) {
  const m = new Map();
  for (const c of calls) {
    const k = keyFn(c);
    if (!m.has(k)) m.set(k, emptyTotals());
    addCall(m.get(k), c);
  }
  return m;
}

function sortedGroups(calls, keyFn, name) {
  return [...groupBy(calls, keyFn).entries()]
    .map(([k, t]) => ({ [name]: k, ...finalize(t) }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);
}

/** Bucketed time series with empty buckets filled across [from, to]. */
export function timeSeries(calls, { from, to, granularity = "day" }) {
  const buckets = new Map();
  if (from && to && to - from <= 400 * 86400_000) {
    let k = dayKey(from);
    const end = dayKey(to);
    for (let i = 0; i < 400 && k <= end; i++, k = addDays(k, 1)) {
      const bk = granularity === "week" ? weekKey(k) : granularity === "month" ? k.slice(0, 7) : k;
      if (!buckets.has(bk)) buckets.set(bk, { totals: emptyTotals(), byProvider: {} });
    }
  }
  for (const c of calls) {
    const bk = bucketKey(c.ts, granularity);
    if (!buckets.has(bk)) buckets.set(bk, { totals: emptyTotals(), byProvider: {} });
    const b = buckets.get(bk);
    addCall(b.totals, c);
    b.byProvider[c.provider] = addCall(b.byProvider[c.provider] || emptyTotals(), c);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([bucket, b]) => ({
      bucket,
      ...finalize(b.totals),
      byProvider: Object.fromEntries(Object.entries(b.byProvider).map(([p, t]) => [p, { totalTokens: t.totalTokens, inputTokens: t.inputTokens, outputTokens: t.outputTokens, costUsd: r6(t.costUsd), requests: t.requests }])),
    }));
}

export function summarize(calls, turns) {
  const t = finalize(calls.reduce(addCall, emptyTotals()));
  const costByProvider = {};
  for (const c of calls) costByProvider[c.provider] = r6((costByProvider[c.provider] || 0) + (c.totalCostUsd || 0));
  const turnTimes = turns.filter((x) => x.responseTimeMs > 0);
  return {
    ...t,
    userQueries: turns.length,
    distinctUsers: new Set([...calls, ...turns].map((x) => x.userId || "guest")).size,
    conversations: new Set([...calls, ...turns].map((x) => x.sessionId).filter(Boolean)).size,
    avgResponseTimeMs: turnTimes.length ? Math.round(turnTimes.reduce((n, x) => n + x.responseTimeMs, 0) / turnTimes.length) : 0,
    costByProvider,
    estimatedCalls: calls.filter((c) => c.usageSource === "estimated").length,
    unpricedCalls: calls.filter((c) => c.costSource === "unpriced").length,
    avgCostPerQueryUsd: turns.length ? r6(t.costUsd / turns.length) : 0,
  };
}

export function periodTotals(calls, now = Date.now()) {
  const today = dayKey(now);
  const week = weekKey(today);
  const month = today.slice(0, 7);
  const out = { today: emptyTotals(), thisWeek: emptyTotals(), thisMonth: emptyTotals() };
  for (const c of calls) {
    const k = dayKey(c.ts);
    if (k === today) addCall(out.today, c);
    if (weekKey(k) === week) addCall(out.thisWeek, c);
    if (k.slice(0, 7) === month) addCall(out.thisMonth, c);
  }
  return { today: finalize(out.today), thisWeek: finalize(out.thisWeek), thisMonth: finalize(out.thisMonth), weekStart: week, month };
}

export function byProvider(calls) {
  return sortedGroups(calls, (c) => c.provider, "provider");
}

export function byModel(calls) {
  return [...groupBy(calls, (c) => `${c.provider}|${c.model}`).entries()]
    .map(([k, t]) => {
      const [provider, model] = k.split("|");
      return { provider, model, ...finalize(t) };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);
}

function providerSplit(calls) {
  const out = {};
  for (const c of calls) {
    const p = (out[c.provider] ||= { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    p.requests += 1;
    p.totalTokens += c.totalTokens || 0;
    p.inputTokens += c.inputTokens || 0;
    p.outputTokens += c.outputTokens || 0;
    p.costUsd = r6(p.costUsd + (c.totalCostUsd || 0));
  }
  return out;
}

export function userRows(calls, turns) {
  const users = new Map();
  const get = (x) => {
    const id = x.userId || "guest";
    if (!users.has(id)) users.set(id, { userId: id, userEmail: "", apps: new Set(), sessions: new Set(), turnIds: new Set(), calls: [], lastActiveTs: 0 });
    const u = users.get(id);
    if (x.userEmail && !u.userEmail) u.userEmail = x.userEmail;
    if (x.app) u.apps.add(x.app);
    if (x.sessionId) u.sessions.add(x.sessionId);
    u.lastActiveTs = Math.max(u.lastActiveTs, x.ts || 0);
    return u;
  };
  for (const t of turns) get(t).turnIds.add(t.turnId);
  for (const c of calls) {
    const u = get(c);
    u.calls.push(c);
    if (c.turnId) u.turnIds.add(c.turnId);
  }
  return [...users.values()]
    .map((u) => {
      const t = finalize(u.calls.reduce(addCall, emptyTotals()));
      return {
        userId: u.userId,
        userEmail: u.userEmail,
        apps: [...u.apps],
        conversations: u.sessions.size,
        queries: u.turnIds.size,
        apiRequests: t.requests,
        errors: t.errors,
        inputTokens: t.inputTokens,
        cachedTokens: t.cachedTokens,
        outputTokens: t.outputTokens,
        totalTokens: t.totalTokens,
        costUsd: t.costUsd,
        byProvider: providerSplit(u.calls),
        lastActiveTs: u.lastActiveTs,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);
}

export function conversationRows(calls, turns) {
  const convs = new Map();
  const get = (x) => {
    const id = x.sessionId || "(no conversation id)";
    if (!convs.has(id)) convs.set(id, { sessionId: id, firstTs: Infinity, lastTs: 0, turnIds: new Set(), calls: [], firstQuery: "", firstQueryTs: Infinity, app: x.app || "", searchModes: new Set() });
    const c = convs.get(id);
    c.firstTs = Math.min(c.firstTs, x.ts || Infinity);
    c.lastTs = Math.max(c.lastTs, x.ts || 0);
    if (x.searchMode) c.searchModes.add(x.searchMode);
    return c;
  };
  for (const t of turns) {
    const c = get(t);
    c.turnIds.add(t.turnId);
    if (t.query && t.ts < c.firstQueryTs) {
      c.firstQuery = t.query;
      c.firstQueryTs = t.ts;
    }
  }
  for (const call of calls) {
    const c = get(call);
    c.calls.push(call);
    if (call.turnId) c.turnIds.add(call.turnId);
  }
  return [...convs.values()]
    .map((c) => {
      const t = finalize(c.calls.reduce(addCall, emptyTotals()));
      return {
        sessionId: c.sessionId,
        app: c.app,
        firstQuery: c.firstQuery,
        firstTs: Number.isFinite(c.firstTs) ? c.firstTs : c.lastTs,
        lastTs: c.lastTs,
        queries: c.turnIds.size,
        apiRequests: t.requests,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        totalTokens: t.totalTokens,
        costUsd: t.costUsd,
        searchModes: [...c.searchModes],
        byProvider: providerSplit(c.calls),
      };
    })
    .sort((a, b) => b.lastTs - a.lastTs);
}

/** One conversation: its turns (newest first), each with the LLM calls it made. */
export function conversationTurns(calls, turns) {
  const byTurn = new Map();
  for (const c of calls) {
    const k = c.turnId || c.id;
    if (!byTurn.has(k)) byTurn.set(k, []);
    byTurn.get(k).push(c);
  }
  const rows = turns.map((t) => {
    const cs = (byTurn.get(t.turnId) || []).sort((a, b) => a.ts - b.ts);
    byTurn.delete(t.turnId);
    const tot = finalize(cs.reduce(addCall, emptyTotals()));
    return { ...t, ...pick(tot), calls: cs };
  });
  for (const [k, cs] of byTurn) {
    const tot = finalize(cs.reduce(addCall, emptyTotals()));
    rows.push({ turnId: k, ts: cs[0].ts, query: "", responseTimeMs: 0, status: cs.some((c) => c.status === "error") ? "error" : "success", ...pick(tot), calls: cs });
  }
  return rows.sort((a, b) => b.ts - a.ts);
}

function pick(t) {
  return { apiRequests: t.requests, inputTokens: t.inputTokens, cachedTokens: t.cachedTokens, outputTokens: t.outputTokens, totalTokens: t.totalTokens, costUsd: t.costUsd };
}

export function filterOptions(calls, turns) {
  const providers = new Set();
  const models = new Set();
  const users = new Map();
  const clients = new Set();
  for (const x of [...calls, ...turns]) {
    if (x.provider) providers.add(x.provider);
    if (x.model) models.add(`${x.provider}|${x.model}`);
    if (x.clientId) clients.add(x.clientId);
    const id = x.userId || "guest";
    if (!users.has(id) || (x.userEmail && !users.get(id))) users.set(id, x.userEmail || "");
  }
  return {
    providers: [...providers].sort(),
    models: [...models].sort().map((k) => {
      const [provider, model] = k.split("|");
      return { provider, model };
    }),
    users: [...users.entries()].map(([userId, userEmail]) => ({ userId, userEmail })).sort((a, b) => (a.userEmail || a.userId).localeCompare(b.userEmail || b.userId)),
    clients: [...clients].sort(),
  };
}

const CSV_COLUMNS = [
  ["ts", (c) => new Date(c.ts).toISOString()],
  ["client", (c) => c.clientId],
  ["user_id", (c) => c.userId],
  ["user_email", (c) => c.userEmail],
  ["conversation_id", (c) => c.sessionId],
  ["turn_id", (c) => c.turnId],
  ["query", (c) => c.query || ""],
  ["provider", (c) => c.provider],
  ["model", (c) => c.model],
  ["endpoint", (c) => c.endpoint],
  ["purpose", (c) => c.purpose || ""],
  ["search_mode", (c) => c.searchMode],
  ["input_tokens", (c) => c.inputTokens],
  ["cached_tokens", (c) => c.cachedTokens],
  ["output_tokens", (c) => c.outputTokens],
  ["total_tokens", (c) => c.totalTokens],
  ["input_cost_usd", (c) => c.inputCostUsd],
  ["cached_cost_usd", (c) => c.cachedCostUsd],
  ["output_cost_usd", (c) => c.outputCostUsd],
  ["request_fee_usd", (c) => c.requestFeeUsd],
  ["total_cost_usd", (c) => c.totalCostUsd],
  ["usage_source", (c) => c.usageSource],
  ["latency_ms", (c) => c.latencyMs],
  ["status", (c) => c.status],
  ["http_status", (c) => c.httpStatus],
];

export function toCsv(calls) {
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    // Leading = + - @ would run as a formula when opened in Excel.
    const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [CSV_COLUMNS.map(([h]) => h).join(",")];
  for (const c of calls) lines.push(CSV_COLUMNS.map(([, f]) => esc(f(c))).join(","));
  return lines.join("\n");
}

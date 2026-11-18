/**
 * Records token usage + cost for every outbound LLM / search API call.
 *
 * Wraps globalThis.fetch once per process. Calls to known providers (OpenAI,
 * Perplexity, Groq, OpenRouter) are timed, their usage is read from a clone of
 * the response (JSON or SSE stream) and saved with the current usage context
 * (user, conversation, client). Callers see the exact same Response; other
 * URLs pass through untouched.
 *
 * Streaming OpenAI-compatible calls get stream_options.include_usage so the
 * final chunk carries exact token counts (the chunk has `choices: []`, which
 * every stream parser here already skips). If usage is still missing (stream
 * aborted, provider without usage) tokens are estimated at ~4 chars/token and
 * the record is marked usageSource "estimated".
 */
import crypto from "node:crypto";
import { computeCost, findRate, normalizeModelName } from "./pricing.js";
import { getUsageContext } from "./usageContext.js";
import { saveUsageCall } from "./usageStore.js";

const INSTALLED = Symbol.for("ae.llmUsageTracker.installed");
const STREAM_USAGE_PROVIDERS = new Set(["openai", "groq", "openrouter"]);

export function classifyLlmUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl));
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const p = u.pathname.toLowerCase();
  if (host === "api.openai.com") {
    if (p.includes("/chat/completions")) return { provider: "openai", endpoint: "chat" };
    if (p.includes("/responses")) return { provider: "openai", endpoint: "responses" };
    if (p.includes("/embeddings")) return { provider: "openai", endpoint: "embeddings" };
    return null;
  }
  if (host === "api.perplexity.ai") {
    if (/^\/(v1\/)?search\/?$/.test(p)) return { provider: "perplexity", endpoint: "search" };
    if (p.includes("/chat/completions")) return { provider: "perplexity", endpoint: "chat" };
    if (p.includes("/agent") || p.includes("/responses")) return { provider: "perplexity", endpoint: "agent" };
    return null;
  }
  if (host === "google.serper.dev") return { provider: "serper", endpoint: "search" };
  if (host === "api.groq.com" && p.includes("/chat/completions")) return { provider: "groq", endpoint: "chat" };
  if (host === "openrouter.ai" && p.includes("/chat/completions")) return { provider: "openrouter", endpoint: "chat" };
  return null;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Normalise OpenAI chat / Responses / Perplexity usage shapes. */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const inputTokens = num(usage.prompt_tokens ?? usage.input_tokens);
  const outputTokens = num(usage.completion_tokens ?? usage.output_tokens);
  const cachedTokens = num(
    usage.prompt_tokens_details?.cached_tokens ??
      usage.input_tokens_details?.cached_tokens ??
      usage.input_tokens_details?.cache_read_input_tokens ??
      usage.cached_tokens
  );
  const reasoningTokens = num(
    usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens
  );
  let reportedCost = null;
  const c = usage.cost;
  if (typeof c === "number") reportedCost = { total: c };
  else if (c && typeof c === "object") {
    reportedCost = {
      total: c.total_cost ?? c.total,
      input: c.input_tokens_cost ?? c.input_cost,
      output: c.output_tokens_cost ?? c.output_cost,
      request: c.request_cost,
    };
  }
  if (!inputTokens && !outputTokens && !reportedCost) return null;
  return {
    inputTokens,
    outputTokens,
    cachedTokens: Math.min(cachedTokens, inputTokens),
    reasoningTokens,
    searchContextSize: usage.search_context_size || "",
    reportedCost,
  };
}

/**
 * Why a call was made, from its request body. Lets the dashboard explain a
 * turn's calls ("query rewrite" + "intent" + "answer") instead of N anonymous rows.
 */
export function classifyCallPurpose(kind, payload) {
  if (kind.endpoint === "search") return "web_search";
  if (kind.endpoint === "agent") return "deep_research";
  if (kind.endpoint === "embeddings") return "embedding";
  const msgs = Array.isArray(payload?.messages) ? payload.messages : [];
  const system = msgs
    .filter((m) => m?.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : ""))
    .join(" ");
  if (/^Rewrite the latest user question/i.test(system)) return "query_rewrite";
  if (/^You classify the LATEST user message|^You route messages for the Advanced Energy/i.test(system)) return "intent";
  if (/conversation-intelligence layer/i.test(system)) return "orchestrator";
  if (/^You format the final Rochester commerce answer/i.test(system)) return "answer";
  return payload?.stream ? "answer" : "helper";
}

function textOf(obj) {
  const ch = obj?.choices?.[0];
  return String(ch?.delta?.content || ch?.message?.content || ch?.text || obj?.delta || obj?.output_text || "");
}

function inspectPayload(obj, acc) {
  if (!obj || typeof obj !== "object") return;
  const usage = normalizeUsage(obj.usage) || normalizeUsage(obj.response?.usage);
  if (usage) acc.usage = usage;
  // Serper reports the credits a query consumed (2 when num > 10).
  if (Number.isFinite(Number(obj.credits)) && Number(obj.credits) > 0) acc.credits = Number(obj.credits);
  const model = obj.model || obj.response?.model;
  if (model) acc.model = model;
  acc.outputChars += textOf(obj).length;
  for (const item of obj.response?.output || obj.output || []) {
    if (item?.type && /search/.test(item.type)) acc.toolCalls.web_search = (acc.toolCalls.web_search || 0) + 1;
    if (item?.type && /fetch/.test(item.type)) acc.toolCalls.fetch_url = (acc.toolCalls.fetch_url || 0) + 1;
  }
}

async function readUsageFromResponse(res, acc) {
  const type = res.headers.get("content-type") || "";
  if (type.includes("text/event-stream")) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const handle = (line) => {
      if (!line.startsWith("data:")) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") return;
      try {
        inspectPayload(JSON.parse(raw), acc);
      } catch {
        /* partial or non-JSON line */
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      lines.forEach(handle);
    }
    handle(buf);
  } else {
    const text = await res.text();
    try {
      inspectPayload(JSON.parse(text), acc);
    } catch {
      acc.outputChars += text.length;
    }
  }
  return acc;
}

function parseRequestBody(body) {
  if (typeof body !== "string") return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function estimateInputChars(payload) {
  if (!payload) return 0;
  if (Array.isArray(payload.messages)) return payload.messages.reduce((n, m) => n + String(typeof m?.content === "string" ? m.content : JSON.stringify(m?.content || "")).length, 0);
  if (payload.input) return String(typeof payload.input === "string" ? payload.input : JSON.stringify(payload.input)).length;
  return String(payload.query || "").length;
}

function contextFields() {
  const ctx = getUsageContext();
  if (!ctx) {
    return { turnId: null, clientId: "system", app: "system", userId: "system", userEmail: "", sessionId: "", searchMode: "", route: "background" };
  }
  ctx.calls = (ctx.calls || 0) + 1;
  return {
    turnId: ctx.turnId,
    clientId: ctx.clientId,
    app: ctx.app,
    userId: ctx.userId || "guest",
    userEmail: ctx.userEmail || "",
    sessionId: ctx.sessionId || "",
    searchMode: ctx.searchMode || "",
    route: ctx.route || "",
  };
}

async function record({ kind, payload, startedAt, httpStatus, error, acc, who }) {
  const endpoint = kind.endpoint;
  let model = acc?.model || payload?.model || (endpoint === "search" ? "search-api" : endpoint === "agent" ? payload?.preset || "agent" : "");
  if (kind.provider === "perplexity" && endpoint === "search") model = "search-api";
  if (kind.provider === "serper") model = "serper-search";
  let usage = acc?.usage || null;
  let usageSource = usage ? (usage.reportedCost ? "provider_cost" : "provider") : "none";
  const ok = !error && httpStatus >= 200 && httpStatus < 300;
  if (!usage && ok && endpoint !== "search") {
    const inChars = estimateInputChars(payload);
    usage = {
      inputTokens: Math.ceil(inChars / 4),
      outputTokens: Math.ceil((acc?.outputChars || 0) / 4),
      cachedTokens: 0,
      reasoningTokens: 0,
      searchContextSize: "",
      reportedCost: null,
    };
    usageSource = "estimated";
  }
  usage = usage || { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, searchContextSize: "", reportedCost: null };
  const searchContextSize =
    usage.searchContextSize || payload?.web_search_options?.search_context_size || payload?.search_context_size || "low";
  // Agent responses report the routed model; fall back to the generic agent rate.
  const pricingModel =
    kind.provider === "perplexity" && endpoint === "agent" && !findRate("perplexity", model) ? "agent" : model;
  const cost = ok
    ? computeCost({
        provider: kind.provider,
        model: pricingModel,
        inputTokens: usage.inputTokens,
        cachedTokens: usage.cachedTokens,
        outputTokens: usage.outputTokens,
        searchContextSize,
        requestCount: acc?.credits || 1,
        toolCalls: acc?.toolCalls,
        reportedCost: usage.reportedCost,
      })
    : { inputCostUsd: 0, cachedCostUsd: 0, outputCostUsd: 0, requestFeeUsd: 0, totalCostUsd: 0, pricingKey: null, costSource: "not_billed" };
  const doc = {
    id: `call_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`,
    ts: startedAt,
    ...who,
    provider: kind.provider,
    endpoint,
    purpose: classifyCallPurpose(kind, payload),
    model: normalizeModelName(model) || "unknown",
    stream: Boolean(payload?.stream),
    inputTokens: usage.inputTokens,
    cachedTokens: usage.cachedTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    totalTokens: usage.inputTokens + usage.outputTokens,
    searchContextSize: kind.provider === "perplexity" ? searchContextSize : "",
    ...cost,
    usageSource,
    latencyMs: Date.now() - startedAt,
    status: ok ? "success" : "error",
    httpStatus: httpStatus || 0,
    error: error ? String(error).slice(0, 300) : "",
  };
  await saveUsageCall(doc);
  return doc;
}

export function installLlmUsageTracker() {
  if (globalThis[INSTALLED] || typeof globalThis.fetch !== "function") return;
  if (/^(0|false|off|no)$/i.test(String(process.env.LLM_USAGE_TRACKING ?? "1").trim())) return;
  const originalFetch = globalThis.fetch;
  globalThis[INSTALLED] = true;

  globalThis.fetch = async function trackedFetch(input, init) {
    const url = typeof input === "string" || input instanceof URL ? String(input) : input?.url;
    const kind = url ? classifyLlmUrl(url) : null;
    if (!kind) return originalFetch(input, init);

    const who = contextFields();
    let payload = parseRequestBody(init?.body);
    let nextInit = init;
    if (payload?.stream && STREAM_USAGE_PROVIDERS.has(kind.provider) && !payload.stream_options) {
      payload = { ...payload, stream_options: { include_usage: true } };
      nextInit = { ...init, body: JSON.stringify(payload) };
    }

    const startedAt = Date.now();
    let res;
    try {
      res = await originalFetch(input, nextInit);
    } catch (err) {
      record({ kind, payload, startedAt, httpStatus: 0, error: err?.name === "TimeoutError" ? "timeout" : err?.message || err, who }).catch(() => {});
      throw err;
    }
    if (!res.ok) {
      record({ kind, payload, startedAt, httpStatus: res.status, error: `HTTP ${res.status}`, who }).catch(() => {});
      return res;
    }
    let copy = null;
    try {
      copy = res.clone();
    } catch {
      copy = null;
    }
    (async () => {
      // Partial results survive a stream the caller aborted mid-way.
      const acc = { usage: null, model: "", outputChars: 0, toolCalls: {}, credits: 0 };
      try {
        if (copy) await readUsageFromResponse(copy, acc);
      } catch {
        /* aborted / truncated stream: keep what was read */
      }
      await record({ kind, payload, startedAt, httpStatus: res.status, error: "", acc, who });
    })().catch((err) => console.warn("[usage] record failed:", err?.message || err));
    return res;
  };
}

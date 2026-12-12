/**
 * LLM / search API rate card (USD). Token prices are per 1M tokens; request and
 * tool fees are per single request. Verified 2026-11-18 against
 * platform.openai.com pricing (via trackers) and docs.perplexity.ai/getting-started/pricing.
 *
 * Override or extend without code changes:
 *   LLM_PRICING_OVERRIDES='{"openai:gpt-4.1-mini":{"input":0.4,"cachedInput":0.1,"output":1.6}}'
 * Keys are "<provider>:<model prefix>"; the longest matching prefix wins.
 */

export const PRICING_VERIFIED_AT = "2026-11-18";

const BASE_RATES = {
  // OpenAI chat completions (Rochester synthesis default: gpt-4.1-mini)
  "openai:gpt-4.1-mini": { input: 0.4, cachedInput: 0.1, output: 1.6 },
  "openai:gpt-4.1-nano": { input: 0.1, cachedInput: 0.025, output: 0.4 },
  "openai:gpt-4.1": { input: 2.0, cachedInput: 0.5, output: 8.0 },
  "openai:gpt-4o-mini": { input: 0.15, cachedInput: 0.075, output: 0.6 },
  "openai:gpt-4o": { input: 2.5, cachedInput: 1.25, output: 10.0 },
  "openai:gpt-5-nano": { input: 0.05, cachedInput: 0.005, output: 0.4 },
  "openai:gpt-5-mini": { input: 0.25, cachedInput: 0.025, output: 2.0 },
  "openai:gpt-5": { input: 1.25, cachedInput: 0.125, output: 10.0 },

  // Perplexity Sonar chat completions: tokens + a per-request search fee that
  // depends on search_context_size (USD per request = per-1K fee / 1000).
  "perplexity:sonar-reasoning-pro": { input: 2.0, output: 8.0, requestFee: { low: 0.006, medium: 0.01, high: 0.014 } },
  "perplexity:sonar-pro": { input: 3.0, output: 15.0, requestFee: { low: 0.006, medium: 0.01, high: 0.014 } },
  "perplexity:sonar-deep-research": { input: 2.0, output: 8.0, requestFee: { low: 0.005, medium: 0.005, high: 0.005 } },
  "perplexity:sonar": { input: 1.0, output: 1.0, requestFee: { low: 0.005, medium: 0.008, high: 0.012 } },
  // Perplexity Search API (POST /search): $5 per 1K successful requests, no tokens.
  "perplexity:search-api": { input: 0, output: 0, requestFee: { low: 0.005, medium: 0.005, high: 0.005 } },
  // Perplexity Agent API: tokens at the routed model's rate + tool fees. The
  // response reports its own cost when available; this is the fallback.
  "perplexity:agent": { input: 0.25, cachedInput: 0.0625, output: 2.5, toolFees: { web_search: 0.0025, fetch_url: 0.0005 } },
  "perplexity:perplexity/sonar": { input: 0.25, cachedInput: 0.0625, output: 2.5 },

  // Serper (Google SERP API): standard-tier web search. Billed per credit
  // (1 per query, 2 when num > 10); $1.00 / 1K on the 50K pack, down to
  // $0.30 / 1K on large packs — set your plan via LLM_PRICING_OVERRIDES.
  "serper:serper-search": { input: 0, output: 0, requestFee: { low: 0.001, medium: 0.001, high: 0.001 } },

  // Groq (synthesis fallback when configured)
  "groq:openai/gpt-oss-120b": { input: 0.15, cachedInput: 0.075, output: 0.6 },
  "groq:openai/gpt-oss-20b": { input: 0.075, cachedInput: 0.0375, output: 0.3 },
  "groq:llama-3.3-70b-versatile": { input: 0.59, output: 0.79 },
  "groq:llama-3.1-8b-instant": { input: 0.05, output: 0.08 },
};

let cachedRates = null;

export function rateCard() {
  if (cachedRates) return cachedRates;
  let overrides = {};
  try {
    overrides = JSON.parse(process.env.LLM_PRICING_OVERRIDES || "{}") || {};
  } catch {
    console.warn("[usage] LLM_PRICING_OVERRIDES is not valid JSON; using built-in rates.");
  }
  cachedRates = { ...BASE_RATES, ...overrides };
  return cachedRates;
}

/** "gpt-4.1-mini-2025-04-14" → "gpt-4.1-mini"; keeps provider/model slugs intact. */
export function normalizeModelName(model = "") {
  return String(model || "")
    .trim()
    .toLowerCase()
    .replace(/-\d{4}-\d{2}-\d{2}$/, "")
    .replace(/-\d{8}$/, "");
}

export function findRate(provider, model) {
  const card = rateCard();
  const p = String(provider || "").toLowerCase();
  const m = normalizeModelName(model);
  let best = null;
  let bestLen = -1;
  for (const [key, rate] of Object.entries(card)) {
    const [kp, ...rest] = key.split(":");
    const km = rest.join(":");
    if (kp !== p) continue;
    if ((m === km || m.startsWith(`${km}-`) || m.startsWith(km)) && km.length > bestLen) {
      best = { key, ...rate };
      bestLen = km.length;
    }
  }
  return best;
}

const round = (n) => Math.round(n * 1e8) / 1e8;

/**
 * Cost for one upstream call. `reportedCost` (Perplexity returns usage.cost) wins
 * over the rate card because it is what the provider actually billed.
 */
export function computeCost({
  provider,
  model,
  inputTokens = 0,
  cachedTokens = 0,
  outputTokens = 0,
  searchContextSize = "",
  requestCount = 1,
  toolCalls = {},
  reportedCost = null,
}) {
  const rate = findRate(provider, model);
  const uncached = Math.max(0, inputTokens - cachedTokens);
  let inputCost = 0;
  let cachedCost = 0;
  let outputCost = 0;
  let requestFee = 0;
  if (rate) {
    inputCost = (uncached * (rate.input || 0)) / 1e6;
    cachedCost = (cachedTokens * (rate.cachedInput ?? rate.input ?? 0)) / 1e6;
    outputCost = (outputTokens * (rate.output || 0)) / 1e6;
    if (rate.requestFee) {
      const size = ["low", "medium", "high"].includes(searchContextSize) ? searchContextSize : "low";
      requestFee = (rate.requestFee[size] || 0) * requestCount;
    }
    if (rate.toolFees) {
      for (const [tool, n] of Object.entries(toolCalls || {})) requestFee += (rate.toolFees[tool] || 0) * (Number(n) || 0);
    }
  }
  let source = rate ? "rate_card" : "unpriced";
  if (reportedCost && Number.isFinite(Number(reportedCost.total)) && Number(reportedCost.total) > 0) {
    const total = Number(reportedCost.total);
    const ri = Number(reportedCost.input);
    const ro = Number(reportedCost.output);
    const rr = Number(reportedCost.request);
    if (Number.isFinite(ri)) inputCost = ri;
    if (Number.isFinite(ro)) outputCost = ro;
    if (Number.isFinite(rr)) requestFee = rr;
    if (Number.isFinite(ri) || Number.isFinite(ro)) cachedCost = Math.max(0, total - inputCost - outputCost - requestFee);
    else {
      // Only a total: keep our split proportions but match the billed total.
      const ours = inputCost + cachedCost + outputCost + requestFee;
      const k = ours > 0 ? total / ours : 0;
      if (k) {
        inputCost *= k;
        cachedCost *= k;
        outputCost *= k;
        requestFee *= k;
      } else requestFee = total;
    }
    source = "provider_reported";
  }
  return {
    inputCostUsd: round(inputCost),
    cachedCostUsd: round(cachedCost),
    outputCostUsd: round(outputCost),
    requestFeeUsd: round(requestFee),
    totalCostUsd: round(inputCost + cachedCost + outputCost + requestFee),
    pricingKey: rate?.key || null,
    costSource: source,
  };
}

/**
 * What the current tiers actually call (Rochester + AE):
 *   Standard = Serper + gpt-4.1-mini · Pro = RAG + Perplexity Search API + gpt-4.1-mini
 *   Max = Perplexity Agent API. Sonar / Groq rates stay available for overrides.
 */
export const CORE_PRICING_KEYS = ["openai:gpt-4.1-mini", "serper:serper-search", "perplexity:search-api", "perplexity:agent"];

export function publicRateCard(seenKeys = []) {
  const inUse = new Set([...CORE_PRICING_KEYS, ...seenKeys.filter(Boolean)]);
  return Object.entries(rateCard()).map(([key, r]) => {
    const [provider, ...rest] = key.split(":");
    return {
      key,
      inUse: inUse.has(key),
      provider,
      model: rest.join(":"),
      inputPer1M: r.input ?? null,
      cachedInputPer1M: r.cachedInput ?? null,
      outputPer1M: r.output ?? null,
      requestFee: r.requestFee || null,
      toolFees: r.toolFees || null,
    };
  });
}

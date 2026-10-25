/** Resolve LLM upstream settings from .env — swap providers without code changes. */

const OPENAI_KEY_ENV_KEYS = [
  "OPENROUTER_API_KEY",
  "SUPERDEV_API_KEY",
  "LLM_API_KEY",
  "VITE_OPENROUTER_API_KEY",
  "VITE_SUPERDEV_API_KEY",
  "VITE_LLM_API_KEY",
];

const PERPLEXITY_KEY_ENV_KEYS = ["VITE_PERPLEXITY_API_KEY", "PERPLEXITY_API_KEY"];

function firstEnv(readEnvVar, keys, initialEnv = {}) {
  for (const key of keys) {
    const fromFile = readEnvVar(key);
    if (fromFile) return fromFile;
    const fromInitial = initialEnv[key];
    if (fromInitial && String(fromInitial).trim()) return String(fromInitial).trim();
  }
  return "";
}

export function resolveLlmProvider(readEnvVar, initialEnv = {}) {
  const raw =
    readEnvVar("LLM_PROVIDER") ||
    initialEnv.LLM_PROVIDER ||
    process.env.LLM_PROVIDER ||
    "";
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "perplexity" || normalized === "pplx") return "perplexity";
  return "openai";
}

export function resolveLlmApiKey(readEnvVar, initialEnv = {}, provider = "openai") {
  const keys = provider === "perplexity" ? PERPLEXITY_KEY_ENV_KEYS : OPENAI_KEY_ENV_KEYS;
  return firstEnv(readEnvVar, keys, initialEnv);
}

export function resolveStandardModel(readEnvVar, initialEnv = {}) {
  return (
    readEnvVar("LLM_STANDARD_MODEL") ||
    initialEnv.LLM_STANDARD_MODEL ||
    readEnvVar("LLM_MODEL") ||
    initialEnv.LLM_MODEL ||
    "openai/gpt-oss-120b"
  );
}

export function resolveStandardChatUrl(readEnvVar, initialEnv = {}) {
  const url =
    readEnvVar("LLM_STANDARD_CHAT_URL") ||
    initialEnv.LLM_STANDARD_CHAT_URL ||
    readEnvVar("LLM_CHAT_URL") ||
    initialEnv.LLM_CHAT_URL ||
    "";
  return url.trim();
}

export function resolveSerperApiKey(readEnvVar, initialEnv = {}) {
  return firstEnv(readEnvVar, ["SERPER_API_KEY", "VITE_SERPER_API_KEY"], initialEnv);
}

export function resolveSerperSearchUrl(readEnvVar, initialEnv = {}) {
  return (
    readEnvVar("LLM_STANDARD_SEARCH_URL") ||
    initialEnv.LLM_STANDARD_SEARCH_URL ||
    readEnvVar("SERPER_SEARCH_URL") ||
    initialEnv.SERPER_SEARCH_URL ||
    "https://google.serper.dev/search"
  ).trim();
}

export function resolveTavilyApiKey(readEnvVar, initialEnv = {}) {
  return firstEnv(
    readEnvVar,
    ["TAVILY_API_KEY", "VITE_TAVILY_API_KEY", "Tvailly_API_KEY", "TVAILLY_API_KEY"],
    initialEnv
  );
}

export function resolveTavilySearchUrl(readEnvVar, initialEnv = {}) {
  return (
    readEnvVar("LLM_STANDARD_SEARCH_URL") ||
    initialEnv.LLM_STANDARD_SEARCH_URL ||
    readEnvVar("TAVILY_SEARCH_URL") ||
    initialEnv.TAVILY_SEARCH_URL ||
    "https://api.tavily.com/search"
  ).trim();
}

/** serper (default) | perplexity | tavily | groq-only — Standard tier search before Groq synthesis */
export function resolveStandardSearchProvider(readEnvVar, initialEnv = {}) {
  const raw = String(
    readEnvVar("LLM_STANDARD_SEARCH_PROVIDER") ||
      initialEnv.LLM_STANDARD_SEARCH_PROVIDER ||
      "serper"
  )
    .trim()
    .toLowerCase();
  if (raw === "perplexity" || raw === "pplx") return "perplexity";
  if (raw === "tavily") return "tavily";
  if (raw === "groq-only" || raw === "groq" || raw === "off") return "groq-only";
  return "serper";
}

export function resolveProSearchUrl(readEnvVar, initialEnv = {}) {
  return (
    readEnvVar("LLM_PRO_SEARCH_URL") ||
    initialEnv.LLM_PRO_SEARCH_URL ||
    "https://api.perplexity.ai/search"
  ).trim();
}

/** Optional Groq model override for Pro (same Search API + synthesis pipeline as Standard). */
export function resolveProSynthesisModel(readEnvVar, initialEnv = {}) {
  return (
    readEnvVar("LLM_PRO_SYNTHESIS_MODEL") ||
    initialEnv.LLM_PRO_SYNTHESIS_MODEL ||
    readEnvVar("LLM_PRO_MODEL") ||
    initialEnv.LLM_PRO_MODEL ||
    ""
  ).trim();
}

export function resolveLlmModel(readEnvVar, initialEnv = {}, searchMode = "standard") {
  if (searchMode === "standard") {
    return resolveStandardModel(readEnvVar, initialEnv);
  }
  if (searchMode === "agent") {
    return (
      readEnvVar("LLM_AGENT_MODEL") ||
      initialEnv.LLM_AGENT_MODEL ||
      readEnvVar("LLM_MODEL") ||
      initialEnv.LLM_MODEL ||
      "gpt-4o-mini"
    );
  }
  return readEnvVar("LLM_MODEL") || initialEnv.LLM_MODEL || "gpt-4o-mini";
}

export function resolveChatCompletionsUrl(readEnvVar, initialEnv = {}, searchMode = "standard") {
  if (searchMode === "standard") {
    return resolveStandardChatUrl(readEnvVar, initialEnv);
  }
  if (searchMode === "agent") {
    const agentUrl =
      readEnvVar("LLM_AGENT_CHAT_URL") ||
      initialEnv.LLM_AGENT_CHAT_URL ||
      readEnvVar("LLM_CHAT_URL") ||
      initialEnv.LLM_CHAT_URL;
    if (agentUrl) return agentUrl.trim();
  }
  const url = readEnvVar("LLM_CHAT_URL") || initialEnv.LLM_CHAT_URL || "";
  return url.trim();
}

export function missingLlmKeyMessage(provider = "openai") {
  if (provider === "perplexity") {
    return "Missing PERPLEXITY_API_KEY";
  }
  return "Missing LLM API key — set SUPERDEV_API_KEY or LLM_API_KEY in .env";
}

/** Catch common misconfigurations before calling upstream. */
export function validateChatCompletionsUrl(url) {
  const trimmed = String(url || "").trim();
  if (!trimmed) {
    return "Missing LLM_CHAT_URL — set the full …/chat/completions URL from your LLM provider";
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "LLM_CHAT_URL is not a valid URL";
  }
  const hostPath = `${parsed.hostname}${parsed.pathname}`.toLowerCase();
  if (hostPath.includes("serper.dev")) {
    return (
      "LLM_STANDARD_CHAT_URL points to Serper (/search), not an LLM. " +
      "Set SERPER_API_KEY for Standard search and keep LLM_STANDARD_CHAT_URL as Groq …/v1/chat/completions."
    );
  }
  if (hostPath.includes("tavily.com")) {
    return (
      "LLM_STANDARD_CHAT_URL points to Tavily (/search), which is a web search API — not an LLM. " +
      "Set TAVILY_API_KEY=tvly-… and LLM_STANDARD_SEARCH_PROVIDER=tavily for search, " +
      "and keep LLM_STANDARD_CHAT_URL as Groq/OpenRouter …/v1/chat/completions for answer synthesis."
    );
  }
  if (!/\/chat\/completions\/?$/i.test(parsed.pathname) && !/\/v1\/responses\/?$/i.test(parsed.pathname)) {
    return (
      "LLM_CHAT_URL should usually end with /v1/chat/completions (OpenAI-compatible). " +
      `Got: ${trimmed}`
    );
  }
  return "";
}

export function resolveSearchIncludeDomains(readEnvVar, initialEnv = {}) {
  const raw =
    readEnvVar("LLM_SEARCH_INCLUDE_DOMAINS") ||
    initialEnv.LLM_SEARCH_INCLUDE_DOMAINS ||
    "advancedenergy.com";
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** auto | groq | openrouter | off */
export function resolveWebSearchMode(readEnvVar, initialEnv = {}, { model = "", chatUrl = "" } = {}) {
  const raw = String(
    readEnvVar("LLM_WEB_SEARCH") || initialEnv.LLM_WEB_SEARCH || "auto"
  )
    .trim()
    .toLowerCase();
  if (raw === "off" || raw === "false" || raw === "0" || raw === "none") return "off";
  if (raw === "groq" || raw === "compound") return "groq";
  if (raw === "openrouter" || raw === "or") return "openrouter";
  if (/^groq\/compound/i.test(model)) return "groq";
  if (/openrouter\.ai/i.test(chatUrl)) return "openrouter";
  return "off";
}

export function buildWebSearchOptions(readEnvVar, initialEnv = {}, { model = "", chatUrl = "" } = {}) {
  const mode = resolveWebSearchMode(readEnvVar, initialEnv, { model, chatUrl });
  const maxRaw =
    readEnvVar("LLM_WEB_SEARCH_MAX_RESULTS") || initialEnv.LLM_WEB_SEARCH_MAX_RESULTS || "8";
  const maxResults = Math.min(25, Math.max(1, parseInt(maxRaw, 10) || 8));
  const maxTotalRaw =
    readEnvVar("LLM_WEB_SEARCH_MAX_TOTAL_RESULTS") ||
    initialEnv.LLM_WEB_SEARCH_MAX_TOTAL_RESULTS ||
    "15";
  const maxTotalResults = Math.min(50, Math.max(1, parseInt(maxTotalRaw, 10) || 15));
  return {
    mode,
    includeDomains: resolveSearchIncludeDomains(readEnvVar, initialEnv),
    engine: readEnvVar("LLM_WEB_SEARCH_ENGINE") || initialEnv.LLM_WEB_SEARCH_ENGINE || "parallel",
    parallelMode:
      readEnvVar("LLM_WEB_SEARCH_PARALLEL_MODE") ||
      initialEnv.LLM_WEB_SEARCH_PARALLEL_MODE ||
      "turbo",
    searchContextSize:
      readEnvVar("LLM_WEB_SEARCH_CONTEXT_SIZE") ||
      initialEnv.LLM_WEB_SEARCH_CONTEXT_SIZE ||
      "medium",
    maxResults,
    maxTotalResults,
    isOpenRouterUrl: /openrouter\.ai/i.test(chatUrl),
    isGroqCompound: /^groq\/compound/i.test(model),
  };
}

export function validateOpenRouterWebSetup(webOptions, chatUrl) {
  if (!webOptions || webOptions.mode !== "openrouter") return "";
  if (/openrouter\.ai/i.test(chatUrl)) return "";
  return (
    "LLM_WEB_SEARCH=openrouter requires OpenRouter chat URL " +
    "(LLM_CHAT_URL=https://openrouter.ai/api/v1/chat/completions)"
  );
}

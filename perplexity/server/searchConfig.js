/**
 * Platform search / payload helpers for the generic chat path (companies created in MongoDB).
 * Company assistants (Rochester, Advanced Energy, Miller, SEI, Littelfuse) have their own copies.
 */

/** Homepage / search / locale roots are not valid spec sources. */
export function isWeakRootUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    if (path === "/" || path === "") return true;
    if (/^\/(en|en-us|en-gb|de|fr|zh|ja)$/i.test(path)) return true;
    if (/\/search\/?$/i.test(path)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Server owns prompt + domain filter. Client-supplied system messages
 * and search_domain_filter are ignored. Model is left as-is so sonar-pro
 * can be set in the request or env later.
 */
export function normalizeSearchMode(mode) {
  const value = String(mode || "standard").trim().toLowerCase();
  if (
    value === "agent" ||
    value === "premium" ||
    value === "deep" ||
    value === "deep_research"
  ) {
    return "agent";
  }
  if (value === "pro" || value === "sonar" || value === "basic") {
    return "pro";
  }
  if (value === "standard" || value === "free") {
    return "standard";
  }
  return "standard";
}

/** OpenAI-compatible chat/completions — optional Groq Compound or OpenRouter web search. */
export function buildOpenAiChatPayload(
  requestPayload = {},
  model = "gpt-4.1-mini",
  webOptions = null
) {
  const incoming = Array.isArray(requestPayload.messages) ? requestPayload.messages : [];
  const nonSystem = incoming.filter((m) => m && m.role !== "system");
  const resolvedModel = model || requestPayload.model;
  const payload = {
    model: resolvedModel,
    messages: [{ role: "system", content: "" }, ...nonSystem],
    temperature: requestPayload.temperature ?? 0.2,
    stream: requestPayload.stream !== false,
    max_tokens: requestPayload.max_tokens || 4096,
  };

  if (!webOptions || webOptions.mode === "off") {
    return payload;
  }

  const domains = Array.isArray(webOptions.includeDomains)
    ? webOptions.includeDomains.filter(Boolean)
    : [];

  if (webOptions.mode === "groq" && webOptions.isGroqCompound) {
    payload.compound_custom = {
      tools: { enabled_tools: ["web_search"] },
    };
    if (domains.length) {
      payload.search_settings = { include_domains: domains };
    }
  }

  if (webOptions.mode === "openrouter" && webOptions.isOpenRouterUrl) {
    const parameters = {
      engine: webOptions.engine || "parallel",
      max_results: webOptions.maxResults || 8,
      search_context_size: webOptions.searchContextSize || "medium",
    };
    if (webOptions.maxTotalResults) {
      parameters.max_total_results = webOptions.maxTotalResults;
    }
    if (webOptions.engine === "parallel" && webOptions.parallelMode) {
      parameters.mode = webOptions.parallelMode;
    }
    if (domains.length) {
      parameters.allowed_domains = domains;
    }
    payload.tools = [{ type: "openrouter:web_search", parameters }];
  }

  return payload;
}


import { AE_DOMAINS } from "./aeSearchConfig.js";
import { isAllowedDomain } from "./clientConfig.js";

const DEFAULT_TAVILY_SEARCH_URL = "https://api.tavily.com/search";

/** Tavily Search API → same shape as Perplexity Search results for synthesis. */
export async function fetchTavilySearchResults({
  query,
  apiKey,
  searchUrl = DEFAULT_TAVILY_SEARCH_URL,
  domains = AE_DOMAINS,
  maxResults = 10,
}) {
  const res = await fetch(searchUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: Math.min(20, Math.max(1, maxResults)),
      ...(domains?.length ? { include_domains: [...domains] } : {}),
      search_depth: "advanced",
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Tavily Search API error (${res.status}): ${text || res.statusText}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Tavily Search API returned invalid JSON");
  }
  const raw = Array.isArray(data.results) ? data.results : [];
  return raw
    .map((item) => ({
      title: item.title || "",
      url: item.url || item.link || "",
      snippet: item.content || item.snippet || item.raw_content || "",
    }))
    .filter((item) => item.url && (!domains?.length || isAllowedDomain(item.url, domains)));
}

export { DEFAULT_TAVILY_SEARCH_URL };

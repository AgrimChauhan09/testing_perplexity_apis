const ROCHESTER_DOMAINS = ["rocelec.com"];
import { isAllowedDomain } from "../../../server/clientConfig.js";

const DEFAULT_TAVILY_SEARCH_URL = "https://api.tavily.com/search";

/** Tavily Search API → same shape as Perplexity Search results for synthesis. */
export async function fetchTavilySearchResults({
  query,
  apiKey,
  searchUrl = DEFAULT_TAVILY_SEARCH_URL,
  domains = ROCHESTER_DOMAINS,
  maxResults = 10,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(searchUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      api_key: apiKey,
      query: String(query || "").slice(0, 400),
      max_results: Math.min(20, Math.max(1, maxResults)),
      ...(domains?.length ? { include_domains: [...domains] } : {}),
      search_depth: "advanced",
      chunks_per_source: 5,
      // Candidate discovery may use page text to identify a product URL, but
      // downstream Rochester answers never treat this field as product truth.
      include_raw_content: "text",
    }),
    signal: AbortSignal.timeout(30_000),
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

/**
 * Discovery-only helper for the Rochester product pipeline.  It deliberately
 * returns URLs rather than snippets so callers cannot accidentally elevate
 * search-result text into product evidence.
 */
export async function discoverCandidates(options = {}) {
  const results = await fetchTavilySearchResults({
    ...options,
    domains: ["rocelec.com"],
    maxResults: options.maxResults || 12,
  });
  const seen = new Set();
  const urls = [];
  for (const result of results) {
    const url = String(result.url || "").trim();
    if (!/^https?:\/\/(?:www\.)?rocelec\.com\/part\//i.test(url)) continue;
    const key = url.replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    urls.push(url);
  }
  console.info("[Rochester discovery] " + JSON.stringify({ candidates: urls }));
  return urls;
}

export { DEFAULT_TAVILY_SEARCH_URL };

import { MILLER_DOMAINS } from "../prompts/millerSearchConfig.js";
import { isAllowedDomain } from "../../../server/clientConfig.js";

const DEFAULT_TAVILY_SEARCH_URL = "https://api.tavily.com/search";

/** Tavily Search API → same shape as Perplexity Search results for synthesis. */
export async function fetchTavilySearchResults({
  query,
  apiKey,
  searchUrl = DEFAULT_TAVILY_SEARCH_URL,
  domains = MILLER_DOMAINS,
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
      // downstream Miller MMIC answers never treat this field as product truth.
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


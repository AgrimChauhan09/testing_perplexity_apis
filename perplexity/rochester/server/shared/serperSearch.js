const ROCHESTER_DOMAINS = ["rocelec.com"];
import { isAllowedDomain } from "../../../server/clientConfig.js";

const DEFAULT_SERPER_SEARCH_URL = "https://google.serper.dev/search";

export function siteScopedQuery(query, domains = ROCHESTER_DOMAINS) {
  const q = String(query || "").trim();
  if (!q) return q;
  if (!Array.isArray(domains) || domains.length === 0) return q;
  const primary = domains[0] || "rocelec.com";
  if (/\bsite:\S+/i.test(q)) return q;
  return `${q} site:${primary}`;
}

function mapSerperOrganic(organic = [], domains = ROCHESTER_DOMAINS) {
  const mapped = organic
    .map((item) => ({
      title: item.title || "",
      url: item.link || item.url || "",
      snippet: item.snippet || item.description || "",
    }))
    .filter((item) => item.url && (!domains?.length || isAllowedDomain(item.url, domains)));

  if (mapped.length || !domains?.includes("rocelec.com")) return mapped;

  return organic
    .map((item) => ({
      title: item.title || "",
      url: item.link || item.url || "",
      snippet: item.snippet || item.description || "",
    }))
    .filter((item) => item.url);
}

/** One Serper request → organic rows (Perplexity-shaped). */
export async function serperOrganicSearch({
  q,
  apiKey,
  searchUrl = DEFAULT_SERPER_SEARCH_URL,
  domains = ROCHESTER_DOMAINS,
  maxResults = 10,
  timeoutMs = 20_000,
}) {
  const res = await fetch(searchUrl, {
    method: "POST",
    headers: {
      "X-API-KEY": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      q: String(q || "").trim(),
      num: Math.min(20, Math.max(1, maxResults)),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Serper Search API error (${res.status}): ${text || res.statusText}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Serper Search API returned invalid JSON");
  }
  return mapSerperOrganic(Array.isArray(data.organic) ? data.organic : [], domains);
}

export function mergeSerperHits(lists = [], { maxResults = 10 } = {}) {
  const seen = new Set();
  const merged = [];
  for (const list of lists) {
    for (const item of list || []) {
      const url = String(item.url || "").trim();
      if (!url || seen.has(url)) continue;
      seen.add(url);
      merged.push(item);
    }
  }
  return merged.slice(0, maxResults);
}

/**
 * Run several Google queries (Rochester uses this) and merge/dedupe hits.
 * `queries` are full Serper `q` strings (include site: yourself when needed).
 */
export async function fetchSerperSearchMulti({
  queries = [],
  apiKey,
  searchUrl = DEFAULT_SERPER_SEARCH_URL,
  domains = ROCHESTER_DOMAINS,
  maxResults = 10,
  maxQueries = 4,
}) {
  const unique = [...new Set(queries.map((q) => String(q || "").trim()).filter(Boolean))].slice(
    0,
    maxQueries
  );
  if (!unique.length) return [];

  const perQuery = Math.min(20, Math.max(maxResults, 6));
  const lists = await Promise.all(
    unique.map((q) =>
      serperOrganicSearch({
        q,
        apiKey,
        searchUrl,
        domains,
        maxResults: perQuery,
      }).catch(() => [])
    )
  );
  return mergeSerperHits(lists, { maxResults });
}

/** Serper Google Search → Perplexity-shaped results for Groq synthesis. */
export async function fetchSerperSearchResults({
  query,
  apiKey,
  searchUrl = DEFAULT_SERPER_SEARCH_URL,
  domains = ROCHESTER_DOMAINS,
  maxResults = 10,
  queries = null,
}) {
  if (Array.isArray(queries) && queries.length) {
    return fetchSerperSearchMulti({
      queries,
      apiKey,
      searchUrl,
      domains,
      maxResults,
    });
  }
  return serperOrganicSearch({
    q: siteScopedQuery(query, domains),
    apiKey,
    searchUrl,
    domains,
    maxResults,
  });
}

export { DEFAULT_SERPER_SEARCH_URL };

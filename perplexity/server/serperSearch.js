import { AE_DOMAINS } from "./aeSearchConfig.js";
import { isAllowedDomain } from "./clientConfig.js";

const DEFAULT_SERPER_SEARCH_URL = "https://google.serper.dev/search";

export function siteScopedQuery(query, domains = AE_DOMAINS) {
  const q = String(query || "").trim();
  if (!q) return q;
  const primary = domains[0] || "advancedenergy.com";
  if (/\bsite:\S+/i.test(q)) return q;
  return `${q} site:${primary}`;
}

/** Serper Google Search → Perplexity-shaped results for Groq synthesis. */
export async function fetchSerperSearchResults({
  query,
  apiKey,
  searchUrl = DEFAULT_SERPER_SEARCH_URL,
  domains = AE_DOMAINS,
  maxResults = 10,
}) {
  const res = await fetch(searchUrl, {
    method: "POST",
    headers: {
      "X-API-KEY": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      q: siteScopedQuery(query, domains),
      num: Math.min(20, Math.max(1, maxResults)),
    }),
    signal: AbortSignal.timeout(60_000),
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

  const organic = Array.isArray(data.organic) ? data.organic : [];
  const mapped = organic
    .map((item) => ({
      title: item.title || "",
      url: item.link || item.url || "",
      snippet: item.snippet || item.description || "",
    }))
    .filter((item) => item.url && isAllowedDomain(item.url, domains));

  if (mapped.length || !domains.includes("advancedenergy.com")) return mapped;

  return organic
    .map((item) => ({
      title: item.title || "",
      url: item.link || item.url || "",
      snippet: item.snippet || item.description || "",
    }))
    .filter((item) => item.url);
}

export { DEFAULT_SERPER_SEARCH_URL };

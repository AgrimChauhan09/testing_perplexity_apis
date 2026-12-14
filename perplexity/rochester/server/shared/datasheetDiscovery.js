import { extractPartCandidates, partPrefixKey, normalizePartKey } from "./partNumbers.js";
import { createTtlCache } from "./ttlCache.js";

const PDF_RE = /\.pdf(?:[?#]|$)/i;

// This work is on the answer's critical path. Keep it bounded so live search
// remains responsive; PDF text extraction belongs in an offline indexer.
const PAGE_FETCH_TIMEOUT_MS = 2_000;
const ENRICHMENT_DEADLINE_MS = 2_500;
const MAX_HTML_BYTES = 400_000;
const MAX_PAGES_CRAWLED = 4;

const datasheetCache = createTtlCache({ ttlMs: 900_000, maxEntries: 300 });

function normalizedUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return "";
  }
}

function isPdf(url) {
  return PDF_RE.test(String(url || ""));
}

function hostMatches(url, domains = []) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return domains.some((domain) => {
      const d = String(domain || "").toLowerCase().replace(/^\.+/, "");
      return Boolean(d) && (host === d || host.endsWith(`.${d}`));
    });
  } catch {
    return false;
  }
}

/** Read at most MAX_HTML_BYTES so a 300 KB app shell cannot stall the answer. */
async function fetchHtmlHead(url) {
  const response = await fetch(url, {
    headers: { Accept: "text/html,*/*" },
    signal: AbortSignal.timeout(PAGE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok || !/html/i.test(response.headers.get("content-type") || "")) {
    response.body?.cancel?.().catch(() => {});
    return "";
  }
  const reader = response.body?.getReader();
  if (!reader) return response.text();

  const decoder = new TextDecoder();
  let html = "";
  let bytes = 0;
  while (bytes < MAX_HTML_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    html += decoder.decode(value, { stream: true });
  }
  reader.cancel().catch(() => {});
  return html;
}

/** PDFs linked from pages the search already returned (server-rendered sites). */
async function linkedPdfsFromPages(results, allowedHosts) {
  const pages = results.filter((item) => !isPdf(item.url) && item.url).slice(0, MAX_PAGES_CRAWLED);
  const discovered = await Promise.all(
    pages.map(async (page) => {
      const cacheKey = `page|${allowedHosts.join(",")}|${page.url}`;
      try {
        return await datasheetCache.resolve(cacheKey, async () => {
          const html = await fetchHtmlHead(page.url);
          if (!html) return [];
          return [...html.matchAll(/(?:href|src)\s*=\s*["']([^"']+\.pdf(?:[?#][^"']*)?)["']/gi)]
            .map((match) => normalizedUrl(new URL(match[1], page.url).href))
            .filter((url) => url && hostMatches(url, allowedHosts))
            .slice(0, 2)
            .map((url) => ({
              title: `${page.title || "Product"} datasheet (PDF)`,
              url,
              snippet: "Linked official product datasheet.",
              sourceType: "datasheet",
              officialTechnicalPdf: true,
            }));
        });
      } catch {
        return [];
      }
    })
  );
  return discovered.flat();
}

/**
 * Rochester's part pages are client-rendered and their PDFs live on a separate
 * document CDN (rocelec.widen.net), so the only way to reach a datasheet is a
 * second search scoped to those hosts.
 */
export async function findDocumentDatasheets({
  query = "",
  documentDomains = [],
  fetchSearchResults = null,
  searchApiKey = "",
  searchUrl = "",
}) {
  // Program codes like TLS360 match unrelated Widen files; only real OPNs.
  const parts = extractPartCandidates(query, { max: 2 }).filter(
    (part) => normalizePartKey(part).length >= 8
  );
  if (!parts.length || !documentDomains.length || typeof fetchSearchResults !== "function") {
    return [];
  }

  const lookups = parts.slice(0, 2).map(async (part) => {
    const cacheKey = `doc|${documentDomains.join(",")}|${normalizePartKey(part)}`;
    try {
      return await datasheetCache.resolve(cacheKey, async () => {
        const hits = await fetchSearchResults({
          query: `${part} datasheet`,
          apiKey: searchApiKey,
          // An empty string would override the provider's default endpoint.
          searchUrl: searchUrl || undefined,
          domains: documentDomains,
          maxResults: 4,
        });
        const prefix = partPrefixKey(part);
        return (Array.isArray(hits) ? hits : [])
          .filter((hit) => hit?.url && hostMatches(hit.url, documentDomains))
          .filter((hit) => normalizePartKey(`${hit.title} ${hit.url}`).includes(prefix))
          .slice(0, 3)
          .map((hit) => ({
            title: hit.title || `${part} datasheet (PDF)`,
            url: hit.url,
            snippet: hit.snippet || `Official ${part} datasheet.`,
            sourceType: "datasheet",
            officialTechnicalPdf: true,
          }));
      });
    } catch {
      return [];
    }
  });

  return (await Promise.all(lookups)).flat();
}

/**
 * Attach official datasheet PDFs to live search results.
 *
 * `documentDatasheets` is started by the caller alongside the main site search
 * so the document-CDN lookup costs no extra wall time; only the page crawl,
 * which needs those results, runs here.
 */
export async function enrichWithDatasheets({
  results = [],
  domains = [],
  documentDomains = [],
  documentDatasheets = [],
  crawlLinkedPdfs = true,
}) {
  const seen = new Set();
  const merged = [];
  const add = (item) => {
    const url = normalizedUrl(item?.url || item?.link);
    if (url && !seen.has(url)) {
      seen.add(url);
      merged.push({ ...item, url });
    }
  };
  results.forEach(add);

  const allowedHosts = [...domains, ...documentDomains];
  const fromPages =
    crawlLinkedPdfs && merged.length
      ? await withDeadline(linkedPdfsFromPages(merged, allowedHosts), ENRICHMENT_DEADLINE_MS, [])
      : [];

  documentDatasheets.forEach(add);
  fromPages.forEach(add);
  return merged;
}

/** Enrichment is a bonus, never a reason to delay the answer. */
export function withDeadline(promise, ms, fallback) {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(fallback), ms);
      timer.unref?.();
    }),
  ]);
}

export function resetDatasheetCache() {
  datasheetCache.clear();
}

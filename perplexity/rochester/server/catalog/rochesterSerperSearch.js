/**
 * Rochester's storefront is thin in Google's index for natural-language queries.
 * One `site:rocelec.com` Serper call often returns zero hits while Perplexity
 * Search still finds /part/ URLs. We run a small set of Google-shaped queries
 * (family OPNs, /part/ scoped phrases) and merge them — same Groq pipeline as Pro.
 */
import { siteScopedQuery } from "../../../server/serperSearch.js";
import { fetchSerperSearchResults } from "../../../server/serperSearch.js";
import {
  buildParametricCatalogSearchTerms,
  catalogPartFromQuery,
  shouldRunParametricCatalogSearch,
} from "./rochesterCatalog.js";

const ROCHESTER_SITE = "rocelec.com";

function parseOutputVoltageVolts(query = "") {
  const m = String(query).match(/\b(\d+(?:\.\d+)?)\s*v\b/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 && n <= 48 ? n : null;
}

function partPathScopedQuery(term) {
  const t = String(term || "").trim();
  if (!t) return "";
  if (/\bsite:\S+/i.test(t)) return t;
  return `${t} site:${ROCHESTER_SITE}/part`;
}

/**
 * Google queries that tend to surface Salesforce /part/ pages Serper misses
 * on a single broad site: scope.
 */
export function buildRochesterSerperQueries(userQuery = "") {
  const q = String(userQuery || "").trim();
  const queries = new Set();
  if (!q) return [];

  queries.add(siteScopedQuery(q, [ROCHESTER_SITE]));

  const part = catalogPartFromQuery(q);
  if (part) {
    queries.add(siteScopedQuery(part, [ROCHESTER_SITE]));
    queries.add(partPathScopedQuery(part));
    if (/\bdatasheet\b|\bpdf\b/i.test(q)) {
      queries.add(`${part} datasheet site:${ROCHESTER_SITE}`);
    }
  }

  if (shouldRunParametricCatalogSearch(q)) {
    const volts = parseOutputVoltageVolts(q);
    const vLabel = volts != null ? String(volts).replace(/\.0$/, "") : "";
    if (vLabel && /\b(ldo|regulator|dropout|volt reg)\b/i.test(q)) {
      queries.add(partPathScopedQuery(`low dropout ${vLabel}V`));
      queries.add(partPathScopedQuery(`LDO ${vLabel}V`));
      queries.add(partPathScopedQuery(`IC VOLT REG ${vLabel}V`));
    }
    for (const term of buildParametricCatalogSearchTerms(q)) {
      queries.add(siteScopedQuery(term, [ROCHESTER_SITE]));
      queries.add(partPathScopedQuery(term));
    }
  }

  return [...queries].slice(0, 5);
}

/** Standard-tier Serper with Rochester multi-query expansion. */
export async function fetchRochesterSerperSearchResults(options = {}) {
  const { query, domains = [ROCHESTER_SITE], maxResults = 10, ...rest } = options;
  const queries = buildRochesterSerperQueries(query);
  if (queries.length <= 1) {
    return fetchSerperSearchResults({ query, domains, maxResults, ...rest });
  }
  return fetchSerperSearchResults({
    query,
    domains,
    maxResults,
    queries,
    ...rest,
  });
}

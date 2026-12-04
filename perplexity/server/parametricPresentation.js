/**
 * Perplexity-style parametric research presentation (structure + fallbacks).
 */
import {
  isDirectDatasheetPdfUrl,
  sanitizeCitationUrl,
} from "./common/answerHelpers.js";

function isRealVerifiedHit(r = {}) {
  return (
    r.parametricValidation?.tier === "verified" &&
    r.title &&
    !/note|match \(verified\)/i.test(r.title)
  );
}

function verifiedParametricHits(searchResults = []) {
  return (searchResults || []).filter(isRealVerifiedHit);
}

/** PDF URLs from verified RAG rows (manufacturer datasheets allowed). */
export function parametricRagCitationUrls(searchResults = []) {
  const urls = [];
  for (const hit of verifiedParametricHits(searchResults)) {
    const url = sanitizeCitationUrl(String(hit.url || hit.link || "").trim());
    if (url && isDirectDatasheetPdfUrl(url)) urls.push(url);
  }
  return [...new Set(urls)];
}

export function buildParametricDatasheetSourcesMarkdown(searchResults = []) {
  const lines = [];
  for (const hit of verifiedParametricHits(searchResults).slice(0, 3)) {
    const url = sanitizeCitationUrl(String(hit.url || "").trim());
    if (!url || !isDirectDatasheetPdfUrl(url)) continue;
    const mpn = String(hit.title || "Part").trim();
    lines.push(`- [${mpn} datasheet (PDF)](${url})`);
  }
  return lines.length ? lines.join("\n") : "";
}


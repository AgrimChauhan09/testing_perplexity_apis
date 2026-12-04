/**
 * Query planner — maps user intent to search + freshness strategy.
 *
 * User → Query Planner → (exact MPN | keyword commerce | index keyword) → rerank → live vs index → Groq
 */

import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  normalizePartKey,
} from "../../../server/partNumbers.js";
import { findIndexedProductByMpn, searchIndexedKeywords } from "../catalog/rochesterCrawlIndex.js";

const SPEC_RE =
  /\b(spec|specs|specification|datasheet|parameters?|electrical|pinout|voltage|current|package|rohs)\b/i;

export function planRochesterRetrieval(query = "", commercePlan = {}) {
  const raw = String(query || "").trim();
  const exactMpn =
    extractRequestedCatalogPart(raw) ||
    extractPartCandidates(raw, { max: 1 }).find((t) => normalizePartKey(t).length >= 6) ||
    "";

  const stockOnly = Boolean(commercePlan.stockOnly);
  const needsLiveStock =
    stockOnly || /\b(in\s+stock|available\s+now|only\s+show\s+in\s+stock)\b/i.test(raw);
  const needsLivePrice = Boolean(commercePlan.needsLivePrice || commercePlan.priceMaxUsd != null);
  const needsPageSpecs = SPEC_RE.test(raw) || Boolean(commercePlan.wantsSpecs);

  const strategies = [];
  if (exactMpn) strategies.push("exact_mpn");
  strategies.push("commerce_keyword");
  if (!exactMpn && raw.split(/\s+/).length >= 3) strategies.push("index_keyword");

  return {
    rawQuery: raw,
    exactMpn,
    strategies,
    stockOnly,
    needsLiveStock,
    needsLivePrice,
    needsPageSpecs,
    preferIndexedSpecs: needsPageSpecs && !needsLiveStock && !needsLivePrice,
    forceLivePage: needsLivePrice,
    commercePlan,
  };
}

export async function runIndexedSearchHints(retrievalPlan = {}) {
  const hints = { indexHits: [], strategy: null };
  if (retrievalPlan.exactMpn) {
    const row = await findIndexedProductByMpn(retrievalPlan.exactMpn);
    if (row) {
      hints.indexHits = [row];
      hints.strategy = "exact_mpn";
      return hints;
    }
  }
  if (!retrievalPlan.strategies?.includes("index_keyword")) return hints;
  const tokens = retrievalPlan.rawQuery
    .toLowerCase()
    .replace(/\brochester\b/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 4);
  const rows = await searchIndexedKeywords(tokens, 10);
  if (rows.length) {
    hints.indexHits = rows;
    hints.strategy = "index_keyword";
  }
  return hints;
}

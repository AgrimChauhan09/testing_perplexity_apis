/**
 * Refresh tiers for Rochester smart crawler (200k+ parts — never re-crawl everything).
 */

export const REFRESH_CLASS = {
  STATIC: "static",
  VOLATILE: "volatile",
  LIVE_ON_QUERY: "live-on-query",
};

/** Static specs / taxonomy / description — weekly refresh is enough. */
export const TTL_STATIC_SPEC_MS = Number(process.env.ROCHESTER_TTL_STATIC_MS) || 7 * 24 * 60 * 60 * 1000;

/** Stock label, price, promo flags — refresh often when indexed. */
export const TTL_VOLATILE_MS = Number(process.env.ROCHESTER_TTL_VOLATILE_MS) || 6 * 60 * 60 * 1000;

/** Sitemap URL registry — daily. */
export const TTL_SITEMAP_REGISTRY_MS = Number(process.env.ROCHESTER_TTL_SITEMAP_MS) || 24 * 60 * 60 * 1000;

export function classifyProductRefreshClass(product = {}) {
  const fields = product.fields || {};
  const stock = String(fields.StockingOptions__c?.value ?? fields.StockingOptions__c ?? "");
  if (/in stock/i.test(stock)) return REFRESH_CLASS.LIVE_ON_QUERY;
  return REFRESH_CLASS.STATIC;
}

/**
 * @param {object} record index row
 * @param {object} retrievalPlan from rochesterQueryPlanner
 */
export function shouldSkipPageCrawl(record, retrievalPlan = {}, now = Date.now()) {
  if (!record?.pageCrawledAt || !record.pageContentHash) return false;
  if (retrievalPlan.forceLivePage) return false;
  if (record._pendingApiChange) return false;
  const age = now - record.pageCrawledAt;
  if (retrievalPlan.needsLivePrice) {
    if (record.unitPriceUsd == null) return false;
    if (age > TTL_VOLATILE_MS) return false;
  }
  if (retrievalPlan.needsPageSpecs) {
    if (!record.specBlocks?.length) return false;
    if (age > TTL_STATIC_SPEC_MS) return false;
  }
  return true;
}

export function shouldUseIndexedSpecs(record, retrievalPlan = {}, now = Date.now()) {
  if (!record?.specBlocks?.length) return false;
  if (retrievalPlan.needsLiveStock || retrievalPlan.needsLivePrice) return false;
  if (retrievalPlan.needsPageSpecs && now - (record.pageCrawledAt || 0) > TTL_STATIC_SPEC_MS) return false;
  return now - (record.pageCrawledAt || 0) < TTL_STATIC_SPEC_MS;
}

export function shouldLiveVerifyStock(retrievalPlan = {}) {
  return Boolean(retrievalPlan.needsLiveStock || retrievalPlan.stockOnly);
}

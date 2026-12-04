/**
 * Rochester dynamic site crawler — same guest network waterfall as rocelec.com:
 *
 *   1. commerce.search.products  (searchTerm + pagination)
 *   2. commerce.products.bulk      (ids + attribute / selling-model flags)
 *   3. lwr.productPage             (optional render when guest API omits fields, e.g. unit price)
 *
 * Intent planning and hard filters stay in rochesterCommerceIntent / rochesterCatalogFilters;
 * this module owns fetch orchestration and enrichment scheduling (no per-query one-offs).
 */

import { isLwrPageCrawlEnabled } from "./rochesterPageExtract.js";
import { applySmartPagePolicy } from "./rochesterSmartCrawler.js";

const DEFAULT_HEADERS = {
  Accept: "application/json",
  "User-Agent": "RochesterElectronicsCrawler/1.0",
};

/** @type {import("./rochesterDynamicCrawler.js").RochesterCrawlManifest | null} */
let lastCrawlManifest = null;

/**
 * @typedef {{ step: string, ms?: number, count?: number, detail?: string, at: number }} CrawlStepLog
 * @typedef {{ query?: string, steps: CrawlStepLog[], pageEnrichment?: { scheduled: number, enriched: number } }} RochesterCrawlManifest
 */

export function getRochesterCrawlManifest() {
  return lastCrawlManifest;
}

export function resetRochesterCrawlManifest() {
  lastCrawlManifest = null;
}

export function isRochesterDynamicCrawlerEnabled(clientConfig = {}) {
  if (process.env.ROCHESTER_DYNAMIC_CRAWLER === "0") return false;
  if (process.env.ROCHESTER_DYNAMIC_CRAWLER === "1") return true;
  const catalog = clientConfig?.catalog || {};
  if (catalog.crawler === false) return false;
  return catalog.type === "salesforce-commerce";
}

function startManifest(query = "") {
  const manifest = { query: String(query || "").slice(0, 200), steps: [] };
  lastCrawlManifest = manifest;
  return manifest;
}

function logStep(manifest, step, meta = {}) {
  const entry = { step, at: Date.now(), ...meta };
  manifest.steps.push(entry);
  const bits = [step];
  if (meta.count != null) bits.push(`n=${meta.count}`);
  if (meta.ms != null) bits.push(`${meta.ms}ms`);
  if (meta.detail) bits.push(meta.detail);
  console.info("[Rochester crawler] " + bits.join(" "));
}

export async function crawlerFetchJson(url, fetchImpl = fetch, timeoutMs = 8_000) {
  const response = await fetchImpl(url, {
    headers: DEFAULT_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Rochester crawler HTTP ${response.status} for ${url}`);
  }
  return response.json();
}

/** Guest search box — matches Network tab `search/products`. */
export function commerceSearchProductsUrl(cfg, { searchTerm, page = 0, skipDecoration = true } = {}) {
  const params = new URLSearchParams({
    searchTerm: String(searchTerm || ""),
    page: String(Math.max(0, page)),
    includeQuantityRule: "false",
    skipDecoration: skipDecoration ? "true" : "false",
    language: "en-US",
    asGuest: "true",
    htmlEncode: "false",
  });
  return `${cfg.origin}/webruntime/api/services/data/${cfg.apiVersion}/commerce/webstores/${cfg.webstoreId}/search/products?${params}`;
}

/** Bulk product records — matches Network tab `products?ids=...`. */
/** Guest unit price — matches browser `pricing/products?productIds=...` (not in bulk product JSON). */
export function commerceProductPricingUrl(cfg, productIds = []) {
  const params = new URLSearchParams({
    productIds: productIds.filter(Boolean).join(","),
    language: "en-US",
    asGuest: "true",
  });
  return `${cfg.origin}/webruntime/api/services/data/${cfg.apiVersion}/commerce/webstores/${cfg.webstoreId}/pricing/products?${params}`;
}

/** Per-product pricing includes volume breaks. The bulk productIds call does not. */
export function commerceProductPricingDetailUrl(cfg, productId) {
  const params = new URLSearchParams({
    language: "en-US",
    asGuest: "true",
    htmlEncode: "false",
  });
  return `${cfg.origin}/webruntime/api/services/data/${cfg.apiVersion}/commerce/webstores/${cfg.webstoreId}/pricing/products/${encodeURIComponent(productId)}?${params}`;
}

export function commerceBulkProductsUrl(cfg, productIds = []) {
  const params = new URLSearchParams({
    ids: productIds.filter(Boolean).join(","),
    includeAttributeSetInfo: "true",
    includeQuantityRule: "true",
    includeProductSellingModels: "true",
    includeGroupByAttributeVariationInfo: "true",
    language: "en-US",
    asGuest: "true",
    htmlEncode: "false",
  });
  return `${cfg.origin}/webruntime/api/services/data/${cfg.apiVersion}/commerce/webstores/${cfg.webstoreId}/products?${params}`;
}

/**
 * @param {object} cfg catalogConfig()
 * @param {string} term
 */
export async function crawlCommerceSearchPage(
  cfg,
  term,
  fetchImpl,
  timeoutMs,
  page = 0,
  manifest = null
) {
  const url = commerceSearchProductsUrl(cfg, { searchTerm: term, page });
  const t0 = Date.now();
  const data = await crawlerFetchJson(url, fetchImpl, timeoutMs);
  const products = data?.productsPage?.products || [];
  const total = Number(data?.productsPage?.total) || 0;
  if (manifest) {
    logStep(manifest, "commerce.search.products", {
      ms: Date.now() - t0,
      count: products.length,
      detail: `term=${String(term).slice(0, 40)} page=${page} total≈${total}`,
    });
  }
  return { products, total };
}

/**
 * @param {object} cfg
 * @param {string[]} productIds
 */
/**
 * @returns {Promise<Array<{ productId: string, unitPrice: string, success?: boolean }>>}
 */
function pricingRowHasTiers(row) {
  return Array.isArray(row?.priceAdjustment?.priceAdjustmentTiers) && row.priceAdjustment.priceAdjustmentTiers.length > 0;
}

/** Sellable stock on the buy box (availableToFulfill), not raw TotalInventory__c onHand. */
export async function fetchSellableStockUnits(cfg, productId, fetchImpl, timeoutMs) {
  const id = String(productId || "").trim();
  if (!id) return null;
  const url = `${cfg.origin}/webruntime/api/apex/execute?language=en-US&asGuest=true&htmlEncode=false`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { ...DEFAULT_HEADERS, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      namespace: "",
      classname: "B2BInventoryController",
      method: "getProductInventoryDetails",
      isContinuation: false,
      cacheable: false,
      params: { mapParams: { productId: id } },
    }),
  });
  if (!response.ok) return null;
  const data = await response.json();
  return sellableUnitsFromInventoryResponse(data?.returnValue);
}

/**
 * Units the buy box can fulfil. The API omits `totalInventoryToFulFill` when
 * nothing is sellable (it then sends hasInventory:false / totalInventory:0 and
 * per-location availableToFulfill:0 while onHand is fully reserved) — that is
 * 0, not "unknown", or callers fall back to the stale TotalInventory__c field.
 */
export function sellableUnitsFromInventoryResponse(returnValue) {
  const stock = returnValue?.stockResponse;
  if (!stock || typeof stock !== "object") return null;
  const num = (v) => (v == null || v === "" ? NaN : Number(v));
  const direct = num(stock.totalInventoryToFulFill);
  if (Number.isFinite(direct) && direct >= 0) return direct;
  const locations = Object.values(stock.availabilityByLocation || {});
  const perLocation = locations.map((l) => num(l?.availableToFulfill)).filter((n) => Number.isFinite(n) && n >= 0);
  if (perLocation.length) return perLocation.reduce((a, b) => a + b, 0);
  const total = num(stock.totalInventory);
  if (Number.isFinite(total) && total >= 0) return total;
  if (stock.hasInventory === false) return 0;
  return null;
}

export async function enrichProductsWithSellableStock(
  cfg,
  products,
  fetchImpl,
  timeoutMs,
  manifest = null
) {
  const list = Array.isArray(products) ? products.filter((p) => p?.id) : [];
  if (!list.length) return list;
  const sorted = [...list].sort((a, b) => {
    const ia = Number(a?.fields?.TotalInventory__c?.value ?? a?.fields?.TotalInventory__c ?? 0);
    const ib = Number(b?.fields?.TotalInventory__c?.value ?? b?.fields?.TotalInventory__c ?? 0);
    return ib - ia;
  });
  const cap = Math.min(sorted.length, 12);
  const t0 = Date.now();
  const pairs = await Promise.all(
    sorted.slice(0, cap).map(async (product) => {
      const units = await fetchSellableStockUnits(cfg, product.id, fetchImpl, timeoutMs).catch(() => null);
      return [product.id, units];
    })
  );
  const byId = new Map(pairs.filter(([, units]) => units != null));
  if (manifest && byId.size) {
    logStep(manifest, "commerce.apex.inventory", {
      ms: Date.now() - t0,
      count: byId.size,
      detail: `ids=${byId.size}`,
    });
  }
  if (!byId.size) return list;
  return list.map((product) => {
    const units = byId.get(product.id);
    return units == null ? product : { ...product, _sellableStockUnits: units };
  });
}

export async function crawlCommerceGuestPricing(cfg, productIds, fetchImpl, timeoutMs, manifest = null) {
  const ids = [...new Set(productIds.filter(Boolean))];
  if (!ids.length) return [];
  const chunkSize = 40;
  const rows = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const url = commerceProductPricingUrl(cfg, chunk);
    const t0 = Date.now();
    const data = await crawlerFetchJson(url, fetchImpl, timeoutMs).catch(() => ({}));
    const lineItems = data?.pricingLineItemResults || [];
    rows.push(...lineItems.filter((r) => r?.success !== false && r?.productId));
    if (manifest) {
      logStep(manifest, "commerce.pricing.products", {
        ms: Date.now() - t0,
        count: lineItems.length,
        detail: `ids=${chunk.length}`,
      });
    }
  }

  // Bulk pricing returns one unit price. Volume breaks live on the per-product call.
  const tierCap = 8;
  const missing = rows.filter((row) => row?.productId && !pricingRowHasTiers(row)).slice(0, tierCap);
  if (!missing.length) return rows;
  const t1 = Date.now();
  const details = await Promise.all(
    missing.map(async (row) => {
      const url = commerceProductPricingDetailUrl(cfg, row.productId);
      const data = await crawlerFetchJson(url, fetchImpl, timeoutMs).catch(() => null);
      return data?.productId ? data : null;
    })
  );
  const byId = new Map(details.filter(Boolean).map((row) => [row.productId, row]));
  if (manifest) {
    logStep(manifest, "commerce.pricing.product", {
      ms: Date.now() - t1,
      count: byId.size,
      detail: `tierDetails=${missing.length}`,
    });
  }
  if (!byId.size) return rows;
  return rows.map((row) => byId.get(row.productId) || row);
}

export async function crawlCommerceBulkProducts(cfg, productIds, fetchImpl, timeoutMs, manifest = null) {
  const ids = [...new Set(productIds.filter(Boolean))];
  if (!ids.length) return [];
  const chunkSize = 20;
  const out = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const url = commerceBulkProductsUrl(cfg, chunk);
    const t0 = Date.now();
    const data = await crawlerFetchJson(url, fetchImpl, timeoutMs);
    const rows = (data?.products || []).filter((row) => row?.id && row.success !== false);
    out.push(...rows);
    if (manifest) {
      logStep(manifest, "commerce.products.bulk", {
        ms: Date.now() - t0,
        count: rows.length,
        detail: `ids=${chunk.length}`,
      });
    }
  }
  return out;
}

/**
 * Decide which LWR enrichments to run based on plan + missing API fields (generic).
 */
export function buildPageEnrichmentPlan(plan = {}, products = [], retrievalPlan = null) {
  const reasons = [];
  const rp = retrievalPlan || {};
  if (
    plan.needsLivePrice ||
    plan.priceMaxUsd != null ||
    rp.needsLivePrice ||
    plan.explicitProductCount
  ) {
    reasons.push("unit_price");
  }
  if (plan.wantsSpecs || rp.needsPageSpecs) {
    reasons.push("spec_blocks");
  }
  if (!reasons.length) return { needed: false, reasons: [], cap: 0 };

  const cap = Math.max((plan.desiredProductCount || 5) + 6, 12);
  return { needed: true, reasons, cap: Math.min(cap, products.length || cap) };
}

/**
 * Step 3 — render /part/ pages when guest commerce JSON lacks required fields.
 */
export async function enrichCrawledProducts(products = [], { cfg, plan, partPageUrlFn, manifest, retrievalPlan } = {}) {
  const list = Array.isArray(products) ? products : [];
  const enrichPlan = buildPageEnrichmentPlan(plan, list, retrievalPlan);
  if (!enrichPlan.needed || !list.length) return list;

  const m = manifest || lastCrawlManifest || startManifest(plan?.rawQuery);
  logStep(m, "lwr.productPage.schedule", {
    count: enrichPlan.cap,
    detail: `reasons=${enrichPlan.reasons.join(",")}`,
  });

  if (!isLwrPageCrawlEnabled()) {
    logStep(m, "lwr.productPage.skip", {
      detail: "set ROCHESTER_LWR_CRAWL=1 (or ROCHESTER_CRAWL_PRICES=1) and npm install playwright",
    });
    m.pageEnrichment = { scheduled: enrichPlan.cap, enriched: 0 };
    return list;
  }

  const pool = list.slice(0, enrichPlan.cap);
  const t0 = Date.now();
  const enriched = await applySmartPagePolicy(pool, {
    retrievalPlan: retrievalPlan || {
      needsLivePrice: Boolean(plan.needsLivePrice || plan.priceMaxUsd != null),
      needsPageSpecs: Boolean(plan.wantsSpecs),
      forceLivePage: Boolean(plan.needsLivePrice || plan.priceMaxUsd != null),
    },
    partPageUrlFn,
    manifest: m,
  });
  const withPrice = enriched.filter((p) => p._livePagePriceUsd != null).length;
  const withSpecs = enriched.filter((p) => p._pageSpecBlocks?.length).length;
  logStep(m, "lwr.productPage.done", {
    ms: Date.now() - t0,
    count: withPrice,
    detail: `scraped=${pool.length} specs=${withSpecs}`,
  });
  m.pageEnrichment = { scheduled: enrichPlan.cap, enriched: withPrice, specs: withSpecs };

  const byId = new Map(list.map((p) => [p.id, p]));
  for (const p of enriched) {
    if (p?.id) byId.set(p.id, p);
  }
  return [...byId.values()];
}

/** Begin a crawl trace for one user question (call once per retrieval). */
export function beginRochesterCrawlTrace(query, clientConfig = {}) {
  if (!isRochesterDynamicCrawlerEnabled(clientConfig)) return null;
  return startManifest(query);
}

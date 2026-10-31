import {
  crawlCommerceSearchPage,
} from "../../perplexity/server/rochesterDynamicCrawler.js";
import { readCatalogField } from "../../perplexity/server/rochesterCatalogExtract.js";
import { logDebug, logInfo, logWarn } from "./logger.js";
import { SEARCH_PAGE_SIZE } from "./config.js";

function partPageUrl(cfg, product) {
  const code = readCatalogField(product?.fields, "ProductCode");
  const slug = product.urlName || (product.id && code ? `${product.id}-${code}` : product.id);
  if (!slug) return "";
  return `${cfg.origin}${cfg.productPath}${slug}`;
}

/**
 * Discover Salesforce Commerce product IDs from guest search (category-style listing).
 * Paginates until `limit` unique IDs or no more pages.
 */
export async function discoverProductIds({
  cfg,
  searchTerm,
  limit,
  fetchImpl = fetch,
  timeoutMs,
  maxPages = 50,
}) {
  const term = String(searchTerm || "").trim();
  if (!term) throw new Error("searchTerm is required for product discovery");

  const discovered = [];
  const seenIds = new Set();
  let totalReported = null;
  let page = 0;
  let emptyStreak = 0;

  logInfo("Starting product discovery", { searchTerm: term, limit });

  while (discovered.length < limit && page < maxPages) {
    let products = [];
    let total = 0;
    try {
      const pageResult = await crawlCommerceSearchPage(
        cfg,
        term,
        fetchImpl,
        timeoutMs,
        page,
        null
      );
      products = pageResult.products || [];
      total = pageResult.total || 0;
      if (totalReported == null) totalReported = total;
    } catch (err) {
      logWarn("Search page failed", { page, error: err.message });
      break;
    }

    if (!products.length) {
      emptyStreak += 1;
      if (emptyStreak >= 2) break;
      page += 1;
      continue;
    }
    emptyStreak = 0;

    for (const row of products) {
      const id = String(row?.id || "").trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const opn =
        readCatalogField(row?.fields, "ProductCode") ||
        String(row?.name || "").trim() ||
        "";
      discovered.push({
        productId: id,
        manufacturerOpn: opn,
        manufacturer: readCatalogField(row?.fields, "Manufacturer__c"),
        productUrl: partPageUrl(cfg, row) || "",
        discoveryPage: page,
      });
      if (discovered.length >= limit) break;
    }

    logDebug("Discovery page", {
      page,
      pageCount: products.length,
      collected: discovered.length,
      totalApprox: totalReported,
    });

    if (products.length < SEARCH_PAGE_SIZE) break;
    page += 1;
  }

  logInfo("Discovery complete", {
    searchTerm: term,
    productsDiscovered: discovered.length,
    pagesScanned: page + 1,
    catalogueTotalApprox: totalReported,
  });

  return {
    searchTerm: term,
    totalApprox: totalReported,
    pagesScanned: page + 1,
    products: discovered,
  };
}

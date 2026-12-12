/**
 * Smart crawl orchestration: index sync, skip unchanged LWR pages, live verify stock.
 */

import {
  mergePageExtractIntoIndex,
  readIndexedProduct,
  upsertIndexFromCommerceProduct,
} from "./rochesterCrawlIndex.js";
import {
  shouldLiveVerifyStock,
  shouldSkipPageCrawl,
  shouldUseIndexedSpecs,
} from "./rochesterCrawlPolicy.js";
import { enrichProductsWithLivePageData, isLwrPageCrawlEnabled } from "./rochesterPageExtract.js";

export async function indexCommerceProductBatch(products = [], partPageUrlFn) {
  const rows = [];
  for (const product of products) {
    const url = partPageUrlFn ? partPageUrlFn(product) : "";
    rows.push(await upsertIndexFromCommerceProduct(product, url));
  }
  return rows;
}

/**
 * Apply freshness policy per product; optional LWR fetch when needed.
 */
export async function applySmartPagePolicy(products = [], { retrievalPlan, partPageUrlFn, manifest } = {}) {
  const list = Array.isArray(products) ? [...products] : [];
  if (!list.length) return list;

  const skipIds = new Set();
  const needPage = [];

  for (const product of list) {
    const record = await readIndexedProduct(product.id);
    if (record && shouldUseIndexedSpecs(record, retrievalPlan)) {
      product._pageSpecBlocks = record.specBlocks;
      product._indexedSpecs = true;
    }
    if (record && shouldSkipPageCrawl(record, retrievalPlan)) {
      skipIds.add(product.id);
      if (record.unitPriceUsd != null && product.fields) {
        product.fields.UnitPrice__c = { value: String(record.unitPriceUsd) };
        product._livePagePriceUsd = record.unitPriceUsd;
      }
      if (record.priceTiers?.length) product._livePagePriceTiers = record.priceTiers;
      continue;
    }
    needPage.push(product);
  }

  if (manifest) {
    manifest.smartCrawl = {
      skipped: skipIds.size,
      scheduled: needPage.length,
      liveStock: shouldLiveVerifyStock(retrievalPlan),
    };
  }

  if (!needPage.length || !isLwrPageCrawlEnabled()) return list;

  const enriched = await enrichProductsWithLivePageData(list, partPageUrlFn, { skipIds });
  for (const product of enriched) {
    if (product._pageExtract) {
      await mergePageExtractIntoIndex(product.id, product._pageExtract);
    } else if (product._pageSpecBlocks || product._livePagePriceUsd) {
      await mergePageExtractIntoIndex(product.id, {
        unitPriceUsd: product._livePagePriceUsd,
        priceTiers: product._livePagePriceTiers,
        availabilityText: product._liveAvailabilityText,
        specBlocks: product._pageSpecBlocks,
        contentHash: product._pageContentHash,
        specText: (product._pageSpecBlocks || []).map((b) => b.text).join("\n"),
      });
    }
  }
  return enriched;
}

/**
 * Background index maintenance: sitemap discovery + stale page refresh batches.
 */

import { syncRochesterSitemapDiscovery } from "./rochesterSitemapCrawler.js";
import {
  getRochesterIndexStats,
  mergePageExtractIntoIndex,
  readIndexedProduct,
} from "./rochesterCrawlIndex.js";
import { TTL_VOLATILE_MS } from "./rochesterCrawlPolicy.js";
import { fetchProductPageBundle } from "./rochesterPageExtract.js";

export async function runRochesterIndexMaintenance(options = {}) {
  const discover = await syncRochesterSitemapDiscovery({
    maxUrlsPerRun: options.maxSitemapUrls ?? (Number(process.env.ROCHESTER_SITEMAP_BATCH) || 2500),
  });

  let pageRefreshed = 0;
  const enrichCap = options.maxPageRefresh ?? (Number(process.env.ROCHESTER_PAGE_REFRESH_BATCH) || 8);
  if (options.refreshVolatilePages && enrichCap > 0) {
    const stats = await getRochesterIndexStats();
    // Light pass: only refresh already-known products with stale volatile data (caller may expand later).
    const now = Date.now();
    for (let i = 0; i < enrichCap; i++) {
      const sampleId = options.sampleProductIds?.[i];
      if (!sampleId) break;
      const row = await readIndexedProduct(sampleId);
      if (!row?.url || now - (row.pageCrawledAt || 0) < TTL_VOLATILE_MS) continue;
      const bundle = await fetchProductPageBundle(row.url);
      await mergePageExtractIntoIndex(row.productId, bundle);
      pageRefreshed += 1;
    }
  }

  const stats = await getRochesterIndexStats();
  return {
    discover,
    pageRefreshed,
    stats,
  };
}

export { getRochesterIndexStats };

/**
 * End-to-end Rochester retrieval: planner → search hints → commerce (caller) → smart crawl → validation prep.
 */

import { planRochesterRetrieval, runIndexedSearchHints } from "../intent/rochesterQueryPlanner.js";
import { indexCommerceProductBatch, applySmartPagePolicy } from "../catalog/rochesterSmartCrawler.js";
import { getRochesterCrawlManifest } from "../catalog/rochesterDynamicCrawler.js";

export async function beginRochesterRetrieval(query, commercePlan, clientConfig) {
  const retrievalPlan = planRochesterRetrieval(query, commercePlan);
  const indexHints = await runIndexedSearchHints(retrievalPlan);
  const manifest = getRochesterCrawlManifest();
  if (manifest) {
    manifest.retrievalPlan = {
      strategies: retrievalPlan.strategies,
      exactMpn: retrievalPlan.exactMpn || null,
      indexHits: indexHints.indexHits?.length || 0,
      needsLiveStock: retrievalPlan.needsLiveStock,
      needsLivePrice: retrievalPlan.needsLivePrice,
      needsPageSpecs: retrievalPlan.needsPageSpecs,
    };
  }
  console.info(
    "[Rochester pipeline] " +
      JSON.stringify({
        strategies: retrievalPlan.strategies,
        index: indexHints.strategy,
        liveStock: retrievalPlan.needsLiveStock,
        livePrice: retrievalPlan.needsLivePrice,
        pageSpecs: retrievalPlan.needsPageSpecs,
      })
  );
  return { retrievalPlan, indexHints };
}

export async function finalizeRochesterRetrieval(products, { retrievalPlan, partPageUrlFn }) {
  await indexCommerceProductBatch(products, partPageUrlFn);
  const manifest = getRochesterCrawlManifest();
  return applySmartPagePolicy(products, { retrievalPlan, partPageUrlFn, manifest });
}

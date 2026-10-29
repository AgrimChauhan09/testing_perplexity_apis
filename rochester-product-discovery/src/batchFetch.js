import { crawlCommerceBulkProducts } from "../../perplexity/server/rochesterDynamicCrawler.js";
import { mapCommerceProduct } from "./fetchProducts.js";
import { logInfo, logWarn } from "./logger.js";

const BULK_CHUNK = 20;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Fetch commerce details in batches with optional resume skip + progress callback.
 */
export async function fetchCommerceProductsBatched({
  cfg,
  productIds,
  fetchImpl = fetch,
  timeoutMs,
  batchSize = 100,
  delayMs = 80,
  skipIds = new Set(),
  onBatch,
}) {
  const pending = productIds.filter((id) => id && !skipIds.has(id));
  const failedIds = [];
  const products = [];

  logInfo("Batched commerce fetch starting", {
    total: productIds.length,
    toFetch: pending.length,
    skippedAlready: skipIds.size,
    batchSize,
  });

  for (let i = 0; i < pending.length; i += batchSize) {
    const slice = pending.slice(i, i + batchSize);
    let rows = [];
    let lastErr = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        rows = await crawlCommerceBulkProducts(cfg, slice, fetchImpl, timeoutMs, null);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        logWarn("Batch fetch failed", {
          offset: i,
          size: slice.length,
          attempt,
          error: err.message,
        });
        await sleep(Math.min(2000, 250 * attempt));
      }
    }
    if (lastErr) {
      failedIds.push(...slice);
      if (delayMs > 0) await sleep(delayMs);
      continue;
    }

    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of slice) {
      const row = byId.get(id);
      if (!row) {
        failedIds.push(id);
        continue;
      }
      products.push(mapCommerceProduct(cfg, row));
    }

    if (onBatch) {
      await onBatch({
        batchIndex: Math.floor(i / batchSize),
        fetchedSoFar: products.length,
        failedIds: [...failedIds],
        lastBatchProducts: slice.map((id) => byId.get(id)).filter(Boolean).map((r) => mapCommerceProduct(cfg, r)),
      });
    }

    if (delayMs > 0 && i + batchSize < pending.length) await sleep(delayMs);
  }

  return { products, failedIds: [...new Set(failedIds)] };
}

export { BULK_CHUNK };

import { crawlCommerceBulkProducts } from "../../perplexity/server/rochesterDynamicCrawler.js";
import {
  catalogFamilyKey,
  readCatalogField,
} from "../../perplexity/server/rochesterCatalogExtract.js";
import { normalizeRochesterDatasheetUrl } from "../../perplexity/server/rochesterDatasheetUrl.js";
import { logInfo, logWarn } from "./logger.js";

function partPageUrl(cfg, product) {
  const code = readCatalogField(product?.fields, "ProductCode");
  const slug = product.urlName || (product.id && code ? `${product.id}-${code}` : product.id);
  if (!slug) return "";
  return `${cfg.origin}${cfg.productPath}${slug}`;
}

function seriesFromProduct(product) {
  const generic = readCatalogField(product?.fields, "ProductGeneric__c");
  if (generic) return generic;
  const fam = catalogFamilyKey(product);
  if (fam) return fam;
  const code = readCatalogField(product?.fields, "ProductCode");
  if (!code) return "";
  const m = code.match(/^([A-Za-z0-9][A-Za-z0-9._-]{1,12})/);
  return m ? m[1] : code.slice(0, 12);
}

export function mapCommerceProduct(cfg, product) {
  const fields = product?.fields || {};
  const productId = String(product?.id || "").trim();
  const productName =
    readCatalogField(fields, "ProductCode") ||
    String(product?.name || "").trim() ||
    "";
  const datasheetRaw = readCatalogField(fields, "DataSheetURL__c");
  const datasheetUrl = normalizeRochesterDatasheetUrl(datasheetRaw);

  return {
    productId,
    productName,
    series: seriesFromProduct(product),
    manufacturer: readCatalogField(fields, "Manufacturer__c"),
    productGeneric: readCatalogField(fields, "ProductGeneric__c"),
    description: readCatalogField(fields, "Description"),
    datasheetUrl,
    datasheetUrlRaw: datasheetRaw,
    productUrl: partPageUrl(cfg, product),
    commerceSuccess: product?.success !== false,
  };
}

/**
 * Bulk-fetch full commerce records for discovered IDs (chunked by shared crawler).
 */
export async function fetchCommerceProductsByIds({
  cfg,
  productIds,
  fetchImpl = fetch,
  timeoutMs,
}) {
  const ids = [...new Set(productIds.filter(Boolean))];
  if (!ids.length) return { products: [], failedIds: [] };

  logInfo("Fetching commerce product details", { count: ids.length });

  const failedIds = [];
  let rows = [];
  try {
    rows = await crawlCommerceBulkProducts(cfg, ids, fetchImpl, timeoutMs, null);
  } catch (err) {
    logWarn("Bulk product fetch failed", { error: err.message });
    return { products: [], failedIds: ids, error: err.message };
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    if (!byId.has(id)) failedIds.push(id);
  }

  const products = rows
    .filter((r) => r?.id)
    .map((r) => mapCommerceProduct(cfg, r));

  const bulkFailed = products.filter((p) => !p.commerceSuccess).map((p) => p.productId);
  for (const id of bulkFailed) {
    if (!failedIds.includes(id)) failedIds.push(id);
  }

  logInfo("Commerce fetch complete", {
    requested: ids.length,
    returned: products.length,
    failed: failedIds.length,
  });

  return { products, failedIds };
}

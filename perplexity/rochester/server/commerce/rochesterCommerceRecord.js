import { readCatalogField } from "../catalog/rochesterCatalogExtract.js";
import {
  formatCatalogStockStatus,
  productUnitPriceUsd,
  normalizeRochesterPriceTiers,
} from "../catalog/rochesterCatalogFilters.js";
import { fetchRochesterCatalogProducts } from "../catalog/rochesterCatalog.js";
import { normalizePartKey } from "../../../server/partNumbers.js";

/** Guest API tierUnitPrice matches the rocelec.com pricing table; prefer over scraped live tiers. */
export function pickAuthoritativePriceTiers(product = {}) {
  const guest = normalizeRochesterPriceTiers(product._guestPriceTiers || []);
  const live = normalizeRochesterPriceTiers(product._livePagePriceTiers || []);
  if (guest.length) return guest;
  return live;
}

export function productToCommerceRecord(product) {
  const fields = product?.fields || {};
  const tiers = pickAuthoritativePriceTiers(product);
  const sellable = product._sellableStockUnits;
  const sellableNum =
    sellable != null && Number.isFinite(Number(sellable)) ? Math.floor(Number(sellable)) : null;
  return {
    partNumber: readCatalogField(fields, "ProductCode") || String(product?.name || "").trim(),
    manufacturer:
      readCatalogField(fields, "ManufacturerName__c") ||
      readCatalogField(fields, "Manufacturer__c") ||
      "",
    unitPriceUsd: productUnitPriceUsd(product),
    priceTiers: tiers,
    sellableUnits: sellableNum,
    totalInventoryRaw: readCatalogField(fields, "TotalInventory__c"),
    availability: formatCatalogStockStatus(fields, { sellableUnits: sellable }),
    stockingOptions: readCatalogField(fields, "StockingOptions__c"),
    currency: "USD",
    datasheetUrl: readCatalogField(fields, "DataSheetURL__c"),
    source: "rochester-commerce-api",
    fetchedAt: new Date().toISOString(),
  };
}

export async function loadRochesterCommerceRecord({
  partNumber = "",
  clientConfig = {},
  fetchImpl = fetch,
  bypassCache = false,
  timeoutMs,
} = {}) {
  const part = String(partNumber || "").trim();
  if (!part) return null;
  const products = await fetchRochesterCatalogProducts({
    query: part,
    clientConfig,
    fetchImpl,
    bypassCache,
    timeoutMs,
  });
  if (!products.length) return null;
  const want = normalizePartKey(part);
  const hit =
    products.find((p) => normalizePartKey(readCatalogField(p.fields, "ProductCode")) === want) ||
    products[0];
  return productToCommerceRecord(hit);
}

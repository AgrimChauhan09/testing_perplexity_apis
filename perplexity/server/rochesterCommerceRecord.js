import { readCatalogField } from "./rochesterCatalogExtract.js";
import {
  formatCatalogStockStatus,
  productUnitPriceUsd,
  normalizeRochesterPriceTiers,
} from "./rochesterCatalogFilters.js";
import { fetchRochesterCatalogProducts } from "./rochesterCatalog.js";
import { normalizePartKey } from "./partNumbers.js";

function unitPriceDecimalPlaces(value) {
  const s = String(value ?? "").trim();
  if (!s || !Number.isFinite(Number(s))) return 0;
  const frac = s.includes(".") ? s.split(".")[1] : "";
  return frac.replace(/0+$/, "").length;
}

/** Guest pricing API often rounds to 2dp; rocelec.com part pages keep 3–4dp. */
export function pickAuthoritativePriceTiers(product = {}) {
  const guest = normalizeRochesterPriceTiers(product._guestPriceTiers || []);
  const live = normalizeRochesterPriceTiers(product._livePagePriceTiers || []);
  if (!live.length) return guest;
  if (!guest.length) return live;
  const liveMax = Math.max(...live.map((t) => unitPriceDecimalPlaces(t.unitPrice)));
  const guestMax = Math.max(...guest.map((t) => unitPriceDecimalPlaces(t.unitPrice)));
  return liveMax > guestMax ? live : guest;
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

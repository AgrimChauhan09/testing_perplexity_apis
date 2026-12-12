/**
 * Rochester rows in the company-site market-pricing widget (GET /api/market-pricing/lookup
 * with client_id=rochester-electronics): Rochester's own live catalogue line next to the
 * distributor listings.
 */
import { getClientConfig } from "../../../server/clientConfig.js";
import { mpnMatch, suffixDifference } from "../../../server/marketPricingProviders.js";
import { fetchRochesterCatalogProducts, fetchRochesterCatalogRowsByIds } from "../catalog/rochesterCatalog.js";
import { partKey, profileFromCatalogProduct } from "../catalog/rochesterPartIndex.js";

/** Rochester's own live catalogue lines (price + stock) for a part; [] on failure. */
export async function rochesterOwnListing(partNumber) {
  try {
    return await ownListing(partNumber);
  } catch (err) {
    console.warn("[Market pricing] Rochester catalogue lookup failed:", err?.message || err);
    return [];
  }
}

async function ownListing(partNumber) {
  const clientConfig = getClientConfig("rochester-electronics");
  const products = await fetchRochesterCatalogProducts({ query: partNumber, clientConfig }).catch(() => []);
  const want = partKey(partNumber);
  const exact = products.map(profileFromCatalogProduct).filter((p) => partKey(p.mpn) === want || partKey(p.mpn).startsWith(want)).slice(0, 3);
  if (!exact.length) return [];
  const { rows } = await fetchRochesterCatalogRowsByIds({ productIds: exact.map((p) => p.productId), clientConfig });
  const pick = (s, label) => (String(s || "").match(new RegExp(`^${label}:\\s*(.+)$`, "mi")) || [])[1]?.trim() || "";
  return rows
    .filter((r) => r.sourceType === "catalog")
    .map((r) => ({
      distributor: "Rochester Electronics",
      manufacturerPartNumber: pick(r.snippet, "Manufacturer OPN") || partNumber,
      availability: `${pick(r.snippet, "Total inventory on hand") || "0"} in stock`,
      unitPrice: pick(r.snippet, "Unit price"),
      priceTiers: pick(r.snippet, "Price tiers"),
      url: r.url,
      source: "rochester_catalog",
    }));
}

/** Puts the Rochester row (exact MPN first, suffix variants labelled) in front of the distributor rows. */
export function applyRochesterMarketRows(result, own, partNumber) {
  // One Rochester row in the fixed supplier schema: the exact MPN first; a suffix variant
  // (MAX708SEUA+ next to MAX708SEUA) is labelled, never mixed in as a second unlabeled row.
  const matched = own
    .map((r) => ({ ...r, matchStatus: mpnMatch(r.manufacturerPartNumber, partNumber) }))
    .filter((r) => r.matchStatus)
    .sort((a, b) => (a.matchStatus === "exact" ? 0 : 1) - (b.matchStatus === "exact" ? 0 : 1) || parseInt(b.availability) - parseInt(a.availability));
  // Main row: the EXACT requested MPN only; suffix variants (MAX708SEUA+, -G, V2.1) are
  // listed separately as "Variant — not exact requested MPN".
  const toRow = (r) => ({
    supplier: "Rochester Electronics",
    mpn: r.manufacturerPartNumber,
    stock: parseInt(r.availability) || 0,
    stockText: r.availability || "Not available",
    unitPrice: r.unitPrice && !/not\s*shown/i.test(r.unitPrice) ? r.unitPrice : "Not available",
    priceBreaks: r.priceTiers || "Not available",
    leadTime: (parseInt(r.availability) || 0) > 0 ? "In stock" : "Not available",
    url: r.url,
  });
  const exactRow = matched.find((r) => r.matchStatus === "exact");
  const variantRows = matched
    .filter((r) => r.matchStatus !== "exact")
    .map((r) => ({ ...toRow(r), matchStatus: "Variant — not exact requested MPN", difference: suffixDifference(partNumber, r.manufacturerPartNumber).text }));
  const roch = exactRow
    ? { ...toRow(exactRow), matchStatus: "Exact", variants: variantRows }
    : { supplier: "Rochester Electronics", matchStatus: "No exact MPN match", variants: variantRows };
  result.suppliers = [roch, ...(result.suppliers || [])];
  result.stock = [...own, ...(result.stock || [])];
  result.enabledProviders = ["Rochester Electronics", ...(result.enabledProviders || [])];
  return result;
}

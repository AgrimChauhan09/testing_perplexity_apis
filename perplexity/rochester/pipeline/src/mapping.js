/**
 * Build product → datasheet rows and deduplicated datasheet index.
 */
export function buildProductDatasheetMapping(products = []) {
  return products.map((p) => ({
    productId: p.productId,
    productName: p.productName,
    series: p.series,
    manufacturer: p.manufacturer,
    datasheetUrl: p.datasheetUrl || null,
    productUrl: p.productUrl || null,
  }));
}

export function buildUniqueDatasheets(products = []) {
  const byUrl = new Map();

  for (const p of products) {
    const url = String(p.datasheetUrl || "").trim();
    if (!url) continue;
    if (!byUrl.has(url)) {
      byUrl.set(url, {
        datasheetUrl: url,
        numberOfProducts: 0,
        products: [],
        series: [],
      });
    }
    const entry = byUrl.get(url);
    entry.numberOfProducts += 1;
    entry.products.push({
      productId: p.productId,
      productName: p.productName,
      series: p.series,
      manufacturer: p.manufacturer,
    });
    if (p.series && !entry.series.includes(p.series)) entry.series.push(p.series);
  }

  return [...byUrl.values()].sort(
    (a, b) => b.numberOfProducts - a.numberOfProducts || a.datasheetUrl.localeCompare(b.datasheetUrl)
  );
}

export function buildSummary({
  discovered,
  withProductId,
  fetched,
  withDatasheet,
  uniqueDatasheets,
  failedProducts,
}) {
  const sharing = uniqueDatasheets.filter((d) => d.numberOfProducts > 1);
  const productsSharing = sharing.reduce((n, d) => n + d.numberOfProducts, 0);

  return {
    productsDiscovered: discovered,
    productsWithProductId: withProductId,
    productsSuccessfullyFetched: fetched,
    productsWithDatasheet: withDatasheet,
    uniqueDatasheets: uniqueDatasheets.length,
    productsSharingDatasheets: productsSharing,
    datasheetGroupsWithMultipleProducts: sharing.length,
    failedProducts: failedProducts.length,
    failedProductIds: failedProducts,
  };
}

export function printSummary(summary) {
  console.log("");
  console.log("========== Rochester Product Discovery POC Summary ==========");
  console.log(`Products discovered:              ${summary.productsDiscovered}`);
  console.log(`Products with Product ID:         ${summary.productsWithProductId}`);
  console.log(`Products successfully fetched:    ${summary.productsSuccessfullyFetched}`);
  console.log(`Products with datasheet:          ${summary.productsWithDatasheet}`);
  console.log(`Unique datasheets:                ${summary.uniqueDatasheets}`);
  console.log(
    `Products sharing datasheets:      ${summary.productsSharingDatasheets} (across ${summary.datasheetGroupsWithMultipleProducts} datasheet URLs)`
  );
  console.log(`Failed products:                  ${summary.failedProducts}`);
  if (summary.failedProductIds?.length) {
    console.log(`Failed product IDs (sample):      ${summary.failedProductIds.slice(0, 8).join(", ")}`);
  }
  console.log("=============================================================");
  console.log("");
}

import path from "node:path";
import {
  buildProductDatasheetMapping,
  buildSummary,
  buildUniqueDatasheets,
  printSummary,
} from "./mapping.js";
import { logInfo } from "./logger.js";

export async function writeJson(filePath, data) {
  const fs = await import("node:fs/promises");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
  logInfo("Wrote artifact", { file: filePath });
}

export async function writeOutputs({
  outDir,
  products,
  runMeta,
  failedProductIds = [],
}) {
  const productDatasheetMapping = buildProductDatasheetMapping(products);
  const uniqueDatasheets = buildUniqueDatasheets(products);
  const withDatasheet = products.filter((p) => p.datasheetUrl).length;
  const fetchedOk = products.filter(
    (p) => p.commerceSuccess !== false && !p.fetchError
  ).length;

  const summary = buildSummary({
    discovered: runMeta.productsDiscovered ?? products.length,
    withProductId: products.filter((p) => p.productId).length,
    fetched: fetchedOk,
    withDatasheet,
    uniqueDatasheets,
    failedProducts: failedProductIds,
  });

  const meta = { ...runMeta, summary, durationMs: Date.now() - (runMeta._startedMs || Date.now()) };

  await writeJson(path.join(outDir, "products.json"), { meta, products });
  await writeJson(path.join(outDir, "product_datasheet_mapping.json"), {
    meta,
    mapping: productDatasheetMapping,
  });
  await writeJson(path.join(outDir, "unique_datasheets.json"), {
    meta,
    datasheets: uniqueDatasheets,
  });

  /** Flat list of every unique datasheet URL (sorted A–Z) for downstream use. */
  const urlList = uniqueDatasheets
    .map((d) => d.datasheetUrl)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  await writeJson(path.join(outDir, "datasheet_urls_az.json"), {
    meta: { count: urlList.length, generatedAt: new Date().toISOString() },
    urls: urlList,
  });

  printSummary(summary);
  return { summary, uniqueDatasheets };
}

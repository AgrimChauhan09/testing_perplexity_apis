/**
 * Extract datasheet URLs for Manufacturer = Rochester Electronics (REI) only.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  filterRochesterElectronicsProducts,
  isRochesterElectronicsManufacturer,
} from "./filterRochesterManufacturer.js";
import { logInfo } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const DEFAULT_PRODUCTS = path.join(ROOT, "output", "full-catalog", "products.json");
const OUT_DIR = path.join(ROOT, "output", "rochester-manufacturer");

async function main() {
  const input = process.argv[2]
    ? path.resolve(process.argv[2])
    : DEFAULT_PRODUCTS;

  const raw = await fs.readFile(input, "utf8");
  const { products: all = [] } = JSON.parse(raw);
  const rei = filterRochesterElectronicsProducts(all);

  const mapping = [];
  const urlSet = new Set();
  for (const p of rei) {
    const url = String(p.datasheetUrl || "").trim();
    mapping.push({
      productId: p.productId,
      productName: p.productName,
      series: p.series,
      manufacturer: p.manufacturer,
      datasheetUrl: url || null,
      productUrl: p.productUrl || null,
    });
    if (url) urlSet.add(url);
  }

  const urls = [...urlSet].sort((a, b) => a.localeCompare(b));

  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(
    path.join(OUT_DIR, "rochester_manufacturer_products.json"),
    JSON.stringify(
      {
        filter: "Manufacturer = Rochester Electronics (REI)",
        productCount: rei.length,
        withDatasheetUrl: mapping.filter((m) => m.datasheetUrl).length,
        uniqueDatasheetUrls: urls.length,
        products: rei,
      },
      null,
      2
    ),
    "utf8"
  );
  await fs.writeFile(
    path.join(OUT_DIR, "rochester_manufacturer_datasheet_mapping.json"),
    JSON.stringify({ mapping }, null, 2),
    "utf8"
  );
  await fs.writeFile(
    path.join(OUT_DIR, "rochester_manufacturer_datasheet_urls.json"),
    JSON.stringify(
      { meta: { count: urls.length, filter: "Rochester Electronics (REI)" }, urls },
      null,
      2
    ),
    "utf8"
  );

  logInfo("Rochester manufacturer extract done", {
    products: rei.length,
    uniqueDatasheets: urls.length,
    outDir: OUT_DIR,
  });

  console.log(`
Rochester Electronics (REI) only:
  Products:              ${rei.length}
  With datasheet URL:    ${mapping.filter((m) => m.datasheetUrl).length}
  Unique datasheet URLs: ${urls.length}

Output: ${OUT_DIR}
`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

export { isRochesterElectronicsManufacturer, filterRochesterElectronicsProducts };

/**
 * Discover Texas Instruments SKUs on rocelec.com (commerce search + bulk fetch),
 * extract datasheet URLs, download PDFs into Texus_datasheets/.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
dotenv.config({ path: path.join(ROOT, ".env") });
dotenv.config({ path: path.join(ROOT, "..", "perplexity", ".env"), override: false });

import { buildCatalogConfig, DEFAULT_TIMEOUT_MS } from "./config.js";
import { discoverProductIds } from "./discover.js";
import { fetchCommerceProductsByIds } from "./fetchProducts.js";
import { filterTexasInstrumentsProducts } from "./filterTexasInstrumentsManufacturer.js";
import { logInfo, logWarn } from "./logger.js";
import { downloadTexasInstrumentsPdfs } from "./downloadTexasInstrumentsDatasheets.js";

const PDF_DIR = path.join(ROOT, "Texus_datasheets");
const OUT_DIR = path.join(ROOT, "output", "ti-manufacturer");

/** Search terms that surface TI rows on the Rochester guest catalogue (same as site search). */
const SEARCH_TERMS = ["Texas Instruments", "TIS"];

function parseArgs(argv) {
  const opts = {
    maxPages: 3500,
    skipDownload: false,
    downloadOnly: false,
    limitPerTerm: Infinity,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--max-pages" && argv[i + 1]) opts.maxPages = Number(argv[++i]) || opts.maxPages;
    else if (a === "--skip-download") opts.skipDownload = true;
    else if (a === "--download-only") opts.downloadOnly = true;
    else if (a === "--limit" && argv[i + 1]) opts.limitPerTerm = Number(argv[++i]) || opts.limitPerTerm;
  }
  return opts;
}

async function discoverAllTiIds(cfg, opts) {
  const byId = new Map();
  for (const searchTerm of SEARCH_TERMS) {
    logInfo("TI discovery search", { searchTerm, maxPages: opts.maxPages });
    const discovery = await discoverProductIds({
      cfg,
      searchTerm,
      limit: opts.limitPerTerm,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxPages: opts.maxPages,
    });
    for (const row of discovery.products || []) {
      if (!row.productId) continue;
      if (!byId.has(row.productId)) byId.set(row.productId, row);
    }
    logInfo("TI discovery pass complete", {
      searchTerm,
      passCount: discovery.products?.length || 0,
      uniqueIds: byId.size,
      catalogueTotalApprox: discovery.totalApprox,
    });
  }
  return [...byId.values()];
}

async function writeExtractArtifacts(products) {
  const ti = filterTexasInstrumentsProducts(products);
  const mapping = ti.map((p) => ({
    productId: p.productId,
    productName: p.productName,
    series: p.series,
    manufacturer: p.manufacturer,
    datasheetUrl: p.datasheetUrl || null,
    productUrl: p.productUrl || null,
  }));

  const urlSet = new Set();
  for (const row of mapping) {
    if (row.datasheetUrl) urlSet.add(row.datasheetUrl);
  }
  const urls = [...urlSet].sort((a, b) => a.localeCompare(b));

  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(
    path.join(OUT_DIR, "ti_manufacturer_products.json"),
    JSON.stringify(
      {
        filter: "Manufacturer = Texas Instruments (TIS)",
        productCount: mapping.length,
        withDatasheetUrl: mapping.filter((m) => m.datasheetUrl).length,
        uniqueDatasheetUrls: urls.length,
        products: ti,
      },
      null,
      2
    ),
    "utf8"
  );
  await fs.writeFile(
    path.join(OUT_DIR, "ti_manufacturer_datasheet_mapping.json"),
    JSON.stringify({ mapping }, null, 2),
    "utf8"
  );
  await fs.writeFile(
    path.join(OUT_DIR, "ti_manufacturer_datasheet_urls.json"),
    JSON.stringify(
      { meta: { manufacturer: "Texas Instruments (TIS)", count: urls.length }, urls },
      null,
      2
    ),
    "utf8"
  );

  return { mapping, urls, tiCount: ti.length };
}

async function main() {
  const opts = parseArgs(process.argv);
  const cfg = buildCatalogConfig();

  if (opts.downloadOnly) {
    const urlsFile = path.join(OUT_DIR, "ti_manufacturer_datasheet_urls.json");
    await downloadTexasInstrumentsPdfs({ urlsFile, pdfDir: PDF_DIR });
    return;
  }

  const discovered = await discoverAllTiIds(cfg, opts);
  logInfo("Fetching commerce details for discovered IDs", { count: discovered.length });

  const ids = discovered.map((d) => d.productId).filter(Boolean);
  const batchSize = 100;
  const allProducts = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    const chunk = ids.slice(i, i + batchSize);
    const { products, failedIds } = await fetchCommerceProductsByIds({
      cfg,
      productIds: chunk,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    allProducts.push(...products);
    if (failedIds?.length) {
      logWarn("Bulk fetch partial failures", { failed: failedIds.length, batch: i / batchSize });
    }
    logInfo("Fetch batch", { done: Math.min(i + batchSize, ids.length), total: ids.length });
  }

  const { urls, tiCount } = await writeExtractArtifacts(allProducts);
  console.log(`
Texas Instruments (Rochester catalogue):
  Discovered IDs:     ${discovered.length}
  TI rows after filter: ${tiCount}
  Unique datasheet URLs: ${urls.length}
  Artifacts: ${OUT_DIR}
  PDF folder: ${PDF_DIR}
`);

  if (!opts.skipDownload && urls.length) {
    await downloadTexasInstrumentsPdfs({
      urlsFile: path.join(OUT_DIR, "ti_manufacturer_datasheet_urls.json"),
      pdfDir: PDF_DIR,
    });
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

/**
 * Build TI-only datasheet URL list from Rochester catalogue artifacts (POC).
 * Phase 2: download PDFs. Phase 3: chunk + embed (separate pipeline).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MANUFACTURER } from "./config.js";
import { filterProducts } from "./manufacturerFilter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");

const DEFAULT_INPUTS = [
  path.join(ROOT, "..", "perplexity", "rochester", "pipeline", "output", "full-catalog", "products.json"),
  path.join(ROOT, "..", "perplexity", "rochester", "pipeline", "output", "product_datasheet_mapping.json"),
];

function parseArgs(argv) {
  const opts = { input: "", limit: 0, outDir: path.join(ROOT, "output") };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--input" && argv[i + 1]) opts.input = path.resolve(argv[++i]);
    else if (a === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]) || 0;
    else if (a === "--output-dir" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
  }
  return opts;
}

async function firstExisting(paths) {
  for (const p of paths) {
    try {
      await fs.access(p);
      return p;
    } catch {
      /* try next */
    }
  }
  return "";
}

function normalizeRecords(raw) {
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.products)) return raw.products;
  if (Array.isArray(raw.mapping)) {
    return raw.mapping.map((row) => ({
      productId: row.productId,
      productName: row.productName,
      series: row.series,
      manufacturer: row.manufacturer,
      datasheetUrl: row.datasheetUrl,
      productUrl: row.productUrl,
    }));
  }
  return [];
}

async function main() {
  const opts = parseArgs(process.argv);
  const inputPath =
    opts.input || (await firstExisting(DEFAULT_INPUTS)) || DEFAULT_INPUTS[0];

  let raw;
  try {
    raw = JSON.parse(await fs.readFile(inputPath, "utf8"));
  } catch (e) {
    console.error(`Could not read catalogue input: ${inputPath}`);
    console.error(e.message);
    process.exitCode = 1;
    return;
  }

  const all = normalizeRecords(raw);
  let filtered = filterProducts(all, MANUFACTURER);
  if (opts.limit > 0) filtered = filtered.slice(0, opts.limit);

  const mapping = filtered.map((p) => ({
    productId: p.productId || p.id,
    productName: p.productName || p.name || p.ProductCode,
    series: p.series || "",
    manufacturer: p.manufacturer,
    datasheetUrl: String(p.datasheetUrl || p.datasheet || "").trim() || null,
    productUrl: p.productUrl || p.url || null,
  }));

  const urlSet = new Set();
  for (const row of mapping) {
    if (row.datasheetUrl) urlSet.add(row.datasheetUrl);
  }
  let urls = [...urlSet].sort((a, b) => a.localeCompare(b));
  if (opts.limit > 0) urls = urls.slice(0, opts.limit);

  await fs.mkdir(opts.outDir, { recursive: true });
  const prefix = MANUFACTURER.id.replace(/-/g, "_");
  await fs.writeFile(
    path.join(opts.outDir, `${prefix}_datasheet_mapping.json`),
    JSON.stringify(
      {
        meta: {
          manufacturer: MANUFACTURER.displayName,
          filter: MANUFACTURER.catalogCodes,
          sourceCatalog: inputPath,
          productCount: mapping.length,
          uniqueDatasheetUrls: urls.length,
        },
        mapping,
      },
      null,
      2
    ),
    "utf8"
  );
  await fs.writeFile(
    path.join(opts.outDir, "datasheet_urls.json"),
    JSON.stringify(
      { meta: { manufacturer: MANUFACTURER.displayName, count: urls.length }, urls },
      null,
      2
    ),
    "utf8"
  );

  console.log(`
${MANUFACTURER.displayName} extract:
  Source:     ${inputPath}
  Products:   ${mapping.length}
  Unique PDF URLs: ${urls.length}
  Output:     ${opts.outDir}
`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

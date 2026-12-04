import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildCatalogConfig,
  DEFAULT_PRODUCT_LIMIT,
  DEFAULT_TIMEOUT_MS,
} from "./config.js";
import { discoverProductIds } from "./discover.js";
import { fetchCommerceProductsByIds } from "./fetchProducts.js";
import { fetchCommerceProductsBatched } from "./batchFetch.js";
import { loadCheckpoint, saveCheckpoint } from "./checkpoint.js";
import { discoverAllProductsFromSitemaps } from "./sitemap.js";
import { writeOutputs } from "./finalizeArtifacts.js";
import { logError, logInfo } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUTPUT = path.join(__dirname, "..", "output");

function parseArgs(argv) {
  const opts = {
    mode: "search",
    searchTerm: "LDO",
    limit: DEFAULT_PRODUCT_LIMIT,
    outputDir: DEFAULT_OUTPUT,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxPages: 50,
    full: false,
    resume: false,
    batchSize: 100,
    delayMs: 80,
    checkpointEvery: 5,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mode") opts.mode = String(argv[++i] || opts.mode);
    else if (a === "--search-term" || a === "--category") {
      opts.searchTerm = argv[++i] || opts.searchTerm;
    } else if (a === "--limit") {
      const n = Number(argv[++i]);
      opts.limit = Number.isFinite(n) ? n : opts.limit;
    } else if (a === "--full") {
      opts.full = true;
      opts.limit = Infinity;
    } else if (a === "--resume") opts.resume = true;
    else if (a === "--output-dir") {
      opts.outputDir = path.resolve(argv[++i] || opts.outputDir);
    } else if (a === "--timeout-ms") {
      opts.timeoutMs = Number(argv[++i]) || opts.timeoutMs;
    } else if (a === "--max-pages") {
      opts.maxPages = Number(argv[++i]) || opts.maxPages;
    } else if (a === "--batch-size") {
      opts.batchSize = Number(argv[++i]) || opts.batchSize;
    } else if (a === "--delay-ms") {
      opts.delayMs = Number(argv[++i]) || opts.delayMs;
    } else if (a === "--help" || a === "-h") opts.help = true;
  }
  if (opts.mode === "sitemap" && !argv.includes("--limit") && opts.full) {
    opts.limit = Infinity;
  }
  return opts;
}

function printHelp() {
  console.log(`
Rochester Product Discovery POC

  node src/run.js [options]

Modes:
  --mode search          Paginated commerce search (POC default)
  --mode sitemap         All /part/ URLs from product sitemaps (full catalogue)

Options:
  --full                 With --mode sitemap: no product cap (entire sitemap index)
  --resume               Continue from output/checkpoint.json
  --search-term, --category <term>   Search mode only. Default: LDO
  --limit <n>            Max products (search mode default: ${DEFAULT_PRODUCT_LIMIT})
  --output-dir <path>    Default: ./output
  --batch-size <n>       Commerce bulk fetch batch (default: 100)
  --delay-ms <ms>        Pause between batches (default: 80)
  --timeout-ms <ms>      HTTP timeout (default: ${DEFAULT_TIMEOUT_MS})

Full catalogue example:
  node src/run.js --mode sitemap --full --output-dir ./output/full-catalog

Environment:
  ROCHESTER_WEBSTORE_ID, ROCHESTER_ORIGIN, LOG_LEVEL=debug|info|warn|error
`);
}

async function runSearchMode(opts, cfg, startedAt) {
  const effectiveLimit =
    opts.limit === Infinity || opts.limit <= 0 ? DEFAULT_PRODUCT_LIMIT : opts.limit;

  const discovery = await discoverProductIds({
    cfg,
    searchTerm: opts.searchTerm,
    limit: effectiveLimit,
    timeoutMs: opts.timeoutMs,
    maxPages: opts.maxPages,
  });

  const discoveredRows = discovery.products;
  const ids = discoveredRows.map((r) => r.productId).filter(Boolean);

  const { products: commerceProducts, failedIds } = await fetchCommerceProductsByIds({
    cfg,
    productIds: ids,
    timeoutMs: opts.timeoutMs,
  });

  const byId = new Map(commerceProducts.map((p) => [p.productId, p]));
  const products = discoveredRows.map((d) => {
    const detail = byId.get(d.productId);
    if (detail) {
      return {
        ...detail,
        discovery: {
          searchTerm: discovery.searchTerm,
          discoveryPage: d.discoveryPage,
          listingManufacturerOpn: d.manufacturerOpn,
          listingManufacturer: d.manufacturer,
          listingProductUrl: d.productUrl,
        },
      };
    }
    return {
      productId: d.productId,
      productName: d.manufacturerOpn || "",
      series: "",
      manufacturer: d.manufacturer || "",
      datasheetUrl: "",
      productUrl: d.productUrl,
      fetchError: "commerce_bulk_missing",
      discovery: { searchTerm: discovery.searchTerm, discoveryPage: d.discoveryPage },
    };
  });

  const failedUnique = [
    ...new Set([...failedIds, ...products.filter((p) => p.fetchError).map((p) => p.productId)]),
  ];

  await writeOutputs({
    outDir: opts.outputDir,
    products,
    failedProductIds: failedUnique,
    runMeta: {
      _startedMs: startedAt,
      startedAt: new Date(startedAt).toISOString(),
      mode: "search",
      searchTerm: discovery.searchTerm,
      catalogueTotalApprox: discovery.totalApprox,
      pagesScanned: discovery.pagesScanned,
      productsDiscovered: discoveredRows.length,
      config: {
        origin: cfg.origin,
        webstoreId: cfg.webstoreId,
        apiVersion: cfg.apiVersion,
        productLimit: effectiveLimit,
      },
    },
  });
}

async function runSitemapMode(opts, cfg, startedAt) {
  const out = opts.outputDir;
  const checkpointPath = path.join(out, "checkpoint.json");
  const discoveredPath = path.join(out, "discovered_sitemap_products.json");

  let checkpoint = { processedIds: new Set(), products: [], failedIds: [], meta: {} };
  if (opts.resume) {
    checkpoint = await loadCheckpoint(checkpointPath);
    logInfo("Resumed checkpoint", {
      processed: checkpoint.processedIds.size,
      products: checkpoint.products.length,
    });
  }

  let discoveredRows = [];
  try {
    const cached = await fs.readFile(discoveredPath, "utf8");
    const parsed = JSON.parse(cached);
    discoveredRows = parsed.products || [];
    logInfo("Loaded cached sitemap discovery", { count: discoveredRows.length });
  } catch {
    const discovery = await discoverAllProductsFromSitemaps({
      origin: cfg.origin,
      limit: opts.full ? Infinity : opts.limit > 0 ? opts.limit : Infinity,
    });
    discoveredRows = discovery.products;
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(
      discoveredPath,
      JSON.stringify(
        {
          discoveredAt: new Date().toISOString(),
          count: discoveredRows.length,
          sitemapUrls: discovery.sitemapUrls,
          products: discoveredRows,
        },
        null,
        2
      ),
      "utf8"
    );
  }

  const ids = discoveredRows.map((r) => r.productId).filter(Boolean);
  const byIdExisting = new Map(checkpoint.products.map((p) => [p.productId, p]));

  let batchesSinceSave = 0;
  await fetchCommerceProductsBatched({
    cfg,
    productIds: ids,
    timeoutMs: opts.timeoutMs,
    batchSize: opts.batchSize,
    delayMs: opts.delayMs,
    skipIds: checkpoint.processedIds,
    onBatch: async ({ lastBatchProducts, failedIds: batchFailed }) => {
      for (const p of lastBatchProducts) {
        const disc = discoveredRows.find((d) => d.productId === p.productId);
        byIdExisting.set(p.productId, {
          ...p,
          productUrl: p.productUrl || disc?.productUrl || "",
          discovery: { mode: "sitemap", productUrl: disc?.productUrl || "" },
        });
        checkpoint.processedIds.add(p.productId);
      }
      checkpoint.products = [...byIdExisting.values()].sort((a, b) =>
        (a.productName || "").localeCompare(b.productName || "", "en", { sensitivity: "base" })
      );
      checkpoint.failedIds = [
        ...new Set([...(checkpoint.failedIds || []), ...(batchFailed || [])]),
      ];
      batchesSinceSave += 1;
      if (batchesSinceSave >= opts.checkpointEvery) {
        batchesSinceSave = 0;
        checkpoint.meta = {
          discovered: ids.length,
          fetched: checkpoint.products.length,
        };
        await saveCheckpoint(checkpointPath, checkpoint);
        logInfo("Checkpoint saved", {
          fetched: checkpoint.products.length,
          total: ids.length,
        });
      }
    },
  });

  checkpoint.meta = { discovered: ids.length, fetched: checkpoint.products.length };
  await saveCheckpoint(checkpointPath, checkpoint);

  const fetchedIds = new Set(checkpoint.products.map((p) => p.productId));
  const failedUnique = [
    ...new Set([
      ...checkpoint.failedIds,
      ...ids.filter((id) => !fetchedIds.has(id)),
    ]),
  ];

  await writeOutputs({
    outDir: out,
    products: checkpoint.products,
    failedProductIds: failedUnique,
    runMeta: {
      _startedMs: startedAt,
      startedAt: new Date(startedAt).toISOString(),
      mode: "sitemap",
      productsDiscovered: ids.length,
      config: {
        origin: cfg.origin,
        webstoreId: cfg.webstoreId,
        apiVersion: cfg.apiVersion,
        fullCatalog: Boolean(opts.full),
        batchSize: opts.batchSize,
      },
    },
  });
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    return;
  }

  const cfg = buildCatalogConfig();
  const startedAt = Date.now();

  logInfo("Rochester product discovery run", {
    mode: opts.mode,
    full: opts.full,
    limit: opts.full ? "all" : opts.limit,
    outputDir: opts.outputDir,
  });

  if (opts.mode === "sitemap") {
    await runSitemapMode(opts, cfg, startedAt);
  } else {
    await runSearchMode(opts, cfg, startedAt);
  }
}

main().catch((err) => {
  logError("POC run failed", { error: err.message, stack: err.stack });
  process.exitCode = 1;
});

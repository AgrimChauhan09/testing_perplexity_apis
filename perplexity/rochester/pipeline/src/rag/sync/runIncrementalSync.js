#!/usr/bin/env node
/**
 * Incremental Rochester commerce → PDF → chunk → embed → testpack_datasheets_poc
 *
 * Manual:
 *   node src/rag/sync/runIncrementalSync.js
 *   node src/rag/sync/runIncrementalSync.js --dry-run --sitemap-limit 500
 *   node src/rag/sync/runIncrementalSync.js --product-id 01t4w00000PQOLyAAP
 *
 * Env:
 *   ROCHESTER_SYNC_SITEMAP_LIMIT=0     (0 = full sitemap, default)
 *   ROCHESTER_SYNC_RECONCILE_SIZE=200  existing SKUs checked per run for datasheet URL/hash changes
 *   ROCHESTER_SYNC_INTERVAL_MS         used by runScheduledSync.js
 *   RAG_VECTOR_COLLECTION / RAG_VECTOR_PATH  same as rag:ingest:testpack
 */
import "../loadEnv.js";
import { runIncrementalSync } from "./incrementalProductSync.js";

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    skipReconcile: false,
    sitemapLimit: undefined,
    productId: "",
    profile: "testpack",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--skip-reconcile") opts.skipReconcile = true;
    else if (a === "--profile" && argv[i + 1]) opts.profile = argv[++i];
    else if (a === "--sitemap-limit" && argv[i + 1]) {
      opts.sitemapLimit = Number(argv[++i]);
    } else if (a === "--product-id" && argv[i + 1]) opts.productId = argv[++i];
    else if (a === "--help" || a === "-h") opts.help = true;
  }
  if (opts.sitemapLimit == null || Number.isNaN(opts.sitemapLimit)) {
    const envLimit = Number(process.env.ROCHESTER_SYNC_SITEMAP_LIMIT || 0);
    opts.sitemapLimit = envLimit > 0 ? envLimit : undefined;
  }
  return opts;
}

function printHelp() {
  console.log(`
Incremental product sync → local vector index (testpack_datasheets_poc)

  node src/rag/sync/runIncrementalSync.js [options]

Options:
  --dry-run                 Log decisions only (no PDF/index writes)
  --skip-reconcile          Only process brand-new sitemap IDs
  --sitemap-limit <n>       Cap sitemap IDs per run (POC / dev)
  --product-id <commerceId> Process one Salesforce product id
  --profile testpack        RAG profile (default testpack)

Scheduled worker:
  node src/rag/sync/runScheduledSync.js
`);
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    return;
  }
  await runIncrementalSync({
    dryRun: opts.dryRun,
    skipReconcile: opts.skipReconcile,
    sitemapLimit: opts.sitemapLimit,
    productId: opts.productId || undefined,
    profile: opts.profile,
  });
}

main().catch((err) => {
  console.error("[sync] fatal", err);
  process.exitCode = 1;
});

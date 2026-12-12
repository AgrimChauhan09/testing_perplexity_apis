# Rochester incremental RAG sync

Commerce API → product registry → PDF → chunk → embed → **`testpack_datasheets_poc`**.

## Registry

`output/rag/sync/product_registry.json` stores per-SKU state:

`productId`, `productName`, `manufacturer`, `series`, `datasheetUrl`, `datasheetHash`, `lastSeenAt`, `lastProcessedAt`, `embeddingStatus`, `vectorCollection`, `documentId`, …

## Duplicate protection

- Skip when `embeddingStatus=embedded` and `datasheetUrl` + on-disk PDF **SHA-256** unchanged.
- New sitemap IDs only → full pipeline.
- Existing SKUs: rotating reconcile batch (`ROCHESTER_SYNC_RECONCILE_SIZE`, default 200) refreshes commerce metadata and detects datasheet changes without re-scanning 200k+ every hour.
- On datasheet change: delete indexed chunks for old/new `documentId`, re-download, re-chunk, upsert.

## Manual run

From `rochester-product-discovery/`:

```bash
npm run rag:sync:incremental
npm run rag:sync:incremental:dry -- --sitemap-limit 100
npm run rag:sync:one -- --product-id 01t4w00000PQOLyAAP
```

## Cron / schedule

**Option A — Node daemon**

```bash
npm run rag:sync:daemon
```

Set `ROCHESTER_SYNC_INTERVAL_MS=21600000` (6h).

**Option B — system cron (recommended)**

```cron
0 */6 * * * cd /path/to/rochester-product-discovery && npm run rag:sync:incremental >> logs/sync.log 2>&1
```

## Test one product

Use a known commerce id (from catalogue URL slug before `-MPN`):

```bash
node src/rag/sync/runIncrementalSync.js --product-id 01t4w00000PQOLyAAP
```

Dry-run sitemap delta without writes:

```bash
node src/rag/sync/runIncrementalSync.js --dry-run --sitemap-limit 50
```

## Env

Same vector-index + embedding vars as `npm run rag:ingest:testpack`. Optional:

- `ROCHESTER_SYNC_SITEMAP_LIMIT` — cap IDs per run (dev)
- `ROCHESTER_SYNC_RECONCILE_SIZE` — existing SKU update checks per run
- `ROCHESTER_SYNC_TIMEOUT_MS` — commerce/PDF timeout

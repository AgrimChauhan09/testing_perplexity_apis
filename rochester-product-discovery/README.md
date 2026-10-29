# Rochester Product Discovery POC

Standalone pipeline (does not modify `perplexity/` chatbot code):

1. Guest commerce **search/products** listing (paginated) → Salesforce Commerce **product IDs**
2. **products?ids=** bulk API → `DataSheetURL__c` and metadata
3. JSON artifacts under `output/`

Reuses `perplexity/server/rochesterDynamicCrawler.js`, `rochesterCatalogExtract.js`, and `rochesterDatasheetUrl.js`.

## Run locally

From the repo root:

```bash
cd rochester-product-discovery
node src/run.js --search-term LDO --limit 40
```

Or use npm scripts:

```bash
cd rochester-product-discovery
npm run discover:ldo
npm run discover:amplifiers
```

### Options

| Flag | Description |
|------|-------------|
| `--search-term` / `--category` | Commerce search term (acts as category-style product listing). Default: `LDO` |
| `--limit` | Number of products to discover (POC: 20–50). Default: `40` |
| `--output-dir` | Where to write JSON. Default: `./output` |
| `--timeout-ms` | Request timeout. Default: `12000` |

### Outputs

- `output/products.json` — full product records + discovery metadata
- `output/product_datasheet_mapping.json` — compact Product → Datasheet mapping
- `output/unique_datasheets.json` — deduplicated datasheet URLs with product lists

## Phase 2 — Download & validate PDFs

Input: `output/full-catalog/datasheet_urls_az.json` (unique URLs).

```bash
cd rochester-product-discovery
npm run download:datasheets          # all URLs, resume-safe
npm run download:datasheets:smoke    # first 20 URLs
```

Artifacts:

- `datasheets/<sha256>.pdf` — one file per URL (hash of URL)
- `output/datasheet_download_results.json` — per-URL status
- `output/datasheet_download_summary.json` — counts + total bytes
- `output/datasheet_download_state.json` — resume checkpoint (do not delete mid-run)

Options: `--concurrency 8`, `--no-resume`, `--limit N`, `--input <path>`.

## Phase 3 — RAG prep (95 REI PDFs, no embeddings yet)

Processes only `rochester_datasheets/`:

```bash
npm run rag:prepare
```

Pipeline: PDF extract (per page) → clean → section detect → section-aware chunks (~500–1000 tokens) → join `rochester_manufacturer_datasheet_mapping.json`.

Outputs under `output/rag/`:

| File | Purpose |
|------|---------|
| `chunks.jsonl` | One chunk per line (ready for embedding ingest) |
| `chunks.json` | Same chunks as array |
| `extracted/*.json` | Per-PDF cleaned pages + section index |
| `scanned_or_failed_pdfs.json` | Image-only or unreadable PDFs |
| `pipeline_summary.json` | Run stats |

Next phase (not run yet): `src/rag/embedAndIndex.js` — embeddings + vector DB + test query.

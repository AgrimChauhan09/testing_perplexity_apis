# Rochester Product Discovery POC

Datasheet discovery + ingest pipeline (formerly `rochester-product-discovery`):

1. Guest commerce **search/products** listing (paginated) → Salesforce Commerce **product IDs**
2. **products?ids=** bulk API → `DataSheetURL__c` and metadata
3. JSON artifacts under `output/`

Reuses `perplexity/rochester/server/catalog/rochesterDynamicCrawler.js`, `catalog/rochesterCatalogExtract.js`, and `answer/rochesterDatasheetUrl.js`.

## Run locally

From the repo root:

```bash
cd perplexity/rochester/pipeline
node src/run.js --search-term LDO --limit 40
```

Or use npm scripts:

```bash
cd perplexity/rochester/pipeline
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
cd perplexity/rochester/pipeline
npm run download:datasheets          # all URLs, resume-safe
npm run download:datasheets:smoke    # first 20 URLs
```

Artifacts:

- `datasheets/<sha256>.pdf` — one file per URL (hash of URL)
- `output/datasheet_download_results.json` — per-URL status
- `output/datasheet_download_summary.json` — counts + total bytes
- `output/datasheet_download_state.json` — resume checkpoint (do not delete mid-run)

Options: `--concurrency 8`, `--no-resume`, `--limit N`, `--input <path>`.

## Phase 3 — v1 RAG (PDF → text → chunks → local vector index → Groq)

Production retrieval uses the Milvus v2 collections (`src/rag/milvus/`); this v1 flow is offline only.

Same pipeline for each manufacturer folder. Embedding default: **Xenova/all-MiniLM-L6-v2**. Answer synthesis in `perplexity/` uses **OpenAI GPT-5.4 mini** with `ROCHESTER_RETRIEVAL_MODE=datasheet_rag`.

| Profile | PDF folder | Mapping | Vector collection |
|---------|------------|---------|-------------------|
| `rei` (default) | `rochester_datasheets/` | `output/rochester-manufacturer/...` | `rochester_datasheets_poc` |
| `ti` | `Texus_datasheets/` | `output/ti-manufacturer/...` | `ti_datasheets_poc` |
| `nsc` | `National_Semiconductor/` | `output/nsc-manufacturer/...` | `nsc_datasheets_poc` |
| `onsemi` | `onsemi_datasheets/` | `output/onsemi-manufacturer/...` | `onsemi_datasheets_poc` |

Flow: **PDF → pdf.js text extract → (Tesseract OCR sidecar if scanned) → clean → section chunks → Xenova embeddings → local vector index → hybrid retrieval → GPT-5.4 mini.**

Low-text / image PDFs: set `RAG_AUTO_OCR=1` (default). OCR writes `{hash}.ocr.txt` next to the PDF (text only; diagram speckle filtered). Disable with `RAG_AUTO_OCR=0` or `--skip-auto-ocr`.

```bash
# Texas Instruments (example)
npm run rag:prepare:ti
npm run rag:ingest:ti          # local index under output/vector_db/
npm run rag:ingest:ti:reset    # wipe collection first

# Rochester REI
npm run rag:prepare
npm run rag:ingest
```

Optional env (project `.env` or `perplexity/.env`): `RAG_VECTOR_COLLECTION`, `RAG_OCR_RENDER_SCALE`, `RAG_OCR_MAX_PAGES`, `RAG_OCR_MIN_CONFIDENCE`.

Outputs under `output/rag/` or `output/rag/ti/`:

| File | Purpose |
|------|---------|
| `chunks.jsonl` | Chunks for embedding ingest |
| `extracted/*.json` | Per-PDF cleaned pages |
| `scanned_or_failed_pdfs.json` | Low-text PDFs (OCR attempted when enabled) |
| `pipeline_summary.json` | Run stats |

Test retrieval: `npm run rag:query -- "LM317 dropout voltage"` (uses `RAG_VECTOR_COLLECTION` from env).

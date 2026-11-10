# Vectorless RAG POC (Rochester + TI datasheets)

No embeddings, no vector DB, no Chroma/Qdrant/Pinecone. Retrieval uses **OpenSearch BM25** plus exact MPN keyword matching on local datasheet chunks.

## Scope

| PDF source | Path |
|------------|------|
| Rochester (REI) | `rochester-product-discovery/rochester_datasheets` (~109) |
| Texas Instruments | `rochester-product-discovery/Texus_datasheets` (~2015) |

The existing chat UI is unchanged: `perplexity/company-sites/rocelec.html`. Only backend retrieval switches when env is set.

## Architecture

```
Chat UI (rocelec.html)
  → Express (perplexity/server)
  → Conversation intelligence (rochesterVectorlessIntelligence.js)
  → Query orchestrator (vectorlessOrchestrator.js)
  → OpenSearch (products + datasheet_chunks indexes)
  → LLM answer synthesis (existing proSearchTier / Groq flow)
```

## Quick start

### 1. OpenSearch (Docker)

From `rochester-product-discovery`:

```bash
npm run vectorless:opensearch:up
```

OpenSearch: `http://localhost:9200` (Dashboards optional: `npm run vectorless:opensearch:up -- --dashboards` → port `5601`)

### Low space on **C:** (keep data on **D:**)

| What | Where |
|------|--------|
| PDFs, chunks, ingest state | Already on `D:\testing_apis_perplexity\...` |
| **OpenSearch index files** | `D:\testing_apis_perplexity\rochester-product-discovery\data\opensearch\` (bind mount) |
| Docker **images** (still default C:) | Move once: **Docker Desktop → Settings → Resources → Disk image location → `D:\Docker`** (or any folder on D:) |

Custom data path:

```powershell
$env:OPENSEARCH_DATA_DIR="D:\testing_apis_perplexity\rochester-product-discovery\data\opensearch"
npm run vectorless:opensearch:up
```

Without moving Docker’s disk image, you still need **~1.2–1.5 GB free on C:** for the OpenSearch image one time. After that, index growth is mainly on **D:**.

### 2. PDF → chunks (reuse existing section-aware pipeline)

```bash
npm run vectorless:prepare:rei-ti
```

Smoke test (3 PDFs per profile):

```bash
npm run vectorless:prepare:rei-ti:smoke
```

Chunking honors datasheet sections (Electrical Characteristics, Absolute Maximum Ratings, etc.) via `detectSections.js`. Outputs `output/rag/chunks.jsonl` (REI) and `output/rag/ti/chunks.jsonl` (TI).

### 3. Ingest into OpenSearch

```bash
npm install
npm run vectorless:ingest
```

Incremental re-runs skip unchanged chunks (`output/vectorless/ingestion_state.json`). Full rebuild:

```bash
npm run vectorless:ingest:reset
```

### 4. Enable vectorless mode in Perplexity server

In `perplexity/.env`:

```env
ROCHESTER_RETRIEVAL_MODE=vectorless_rag
OPENSEARCH_DATASHEET_URL=http://localhost:9200
RAG_DATASHEET_MANUFACTURERS=rei,ti
```

Restart the Express server; the Rochester widget uses BM25 evidence instead of Chroma vectors.

### 5. CLI retrieval test

```bash
npm run vectorless:query -- "LM317 output current 500mA"
```

## OpenSearch indexes

| Index | Purpose |
|-------|---------|
| `rochester_products` | MPN-level metadata (when catalog mapping is present on chunks) |
| `rochester_datasheet_chunks` | Section-aware chunks with page, MPN, manufacturer, BM25 `searchable_text` |

MPN fields use `keyword` + lowercase normalizer (hyphens/slashes preserved).

## Ingestion reliability

- Duplicate chunk IDs skipped in source
- Idempotent bulk index (`_id` = `chunk_id` / `mpn`)
- Incremental ingest via content hashes
- Failed profiles logged in `output/vectorless/ingestion_summary.json`
- `--reset` drops indexes and state

## Conversation intelligence

`perplexity/server/rochesterVectorlessIntelligence.js` builds a **search plan** per turn:

- Intent (exact part, parametric, comparison, follow-up, theory)
- Entities (MPN, manufacturer, voltage, current, quantity from thread state)
- Strategies: exact MPN → BM25 → parametric product search

Follow-ups like “which one has lower power?” scope to `priorRecommendedMpns` in `rochesterConversationState.js`.

## Notes

- Parametric numeric filters on the product index only apply when structured voltage/current were extracted into product docs (Phase 1 relies primarily on BM25 over spec sections).
- Full ~2k PDF prepare can take hours; use `--limit-docs` for dev.
- Hybrid Chroma mode remains available with `ROCHESTER_RETRIEVAL_MODE=datasheet_rag`.

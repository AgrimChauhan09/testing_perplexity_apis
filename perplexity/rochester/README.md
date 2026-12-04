# Rochester Electronics

Everything that is specific to the Rochester Electronics assistant (rocelec.com) lives in
this folder. A change here affects Rochester only: no other company imports anything from
`rochester/server/`.

The app is deployed as one service (`node server/index.js`). The platform reaches Rochester only
through `server/index.js` (registered in `perplexity/server/companies.js`: `handleChat`,
`registerRoutes`, `prepareMarketRows`) and the client registry entry in `server/config/rochesterClientConfig.js`.
The other companies (`advanced-energy/`, `miller/`, `sei/`, `littelfuse/`) are laid out the same way.

Shared platform infrastructure (users, sessions, plans, usage / cost tracking, Chroma
connection, the `/api/datasheet/view` PDF route) stays in `perplexity/server/`.

## Layout

```
rochester/
├── server/                 Rochester chat backend
│   ├── index.js            company entry used by the platform (server/companies.js)
│   ├── chat/               tiers, tool modes, Pro answer pipeline
│   │   ├── rochesterChatHandler.js   Standard / Pro / Max (Agent API) / tool modes
│   │   ├── rochesterProTier.js       retrieval → evidence → LLM synthesis → validation
│   │   └── rochesterTools.js         product recommendation / cross reference / market pricing rephrasing
│   ├── prompts/            system prompt, turn instructions, synthesis rules
│   ├── intent/             turn understanding: intent classifier, constraints, product memory, follow-ups
│   ├── catalog/            live rocelec.com catalogue (Salesforce Commerce API), part index, crawlers
│   ├── commerce/           stock / price / quote intent and presentation
│   ├── rag/                datasheet RAG (Milvus default, Chroma legacy), parametric RAG, part finder, site index
│   ├── answer/             deterministic answers, validation, datasheet links, presentation
│   ├── core/               orchestrator, pipeline debug logging (ROCHESTER_PIPELINE_DEBUG=1)
│   ├── routes/             HTTP routes (admin index, datasheet-RAG API, market-pricing row)
│   ├── config/             client registry entry (domains, catalogue, prompt, collections)
│   └── shared/             Rochester's own copies of generic helpers (part numbers, conversation
│                           context, answer finalize/sanitize, LLM provider config, web search)
├── pipeline/               datasheet ingest + retrieval library (Milvus v2, Docling, crawlers)
├── data/                   runtime data (part meta, site index, datasheet mapping) + local crawl output
├── scripts/                part-index builders, site crawl/index, test/eval scripts
└── tests/                  node:test files
```

## Retrieval modes

`ROCHESTER_RETRIEVAL_MODE` (or `rochester_retrieval_mode` from the widget):

- `milvus_rag` (default): Zilliz / Milvus v2 hybrid (bge dense + BM25), MPN-filtered.
- `datasheet_rag`: legacy Chroma hybrid retrieval.

The OpenSearch vectorless mode was removed.

## Common commands (from `perplexity/`)

```bash
npm run rochester:site:crawl    # crawl rocelec.com policy / KB pages → rochester/data/rochester_site
npm run rochester:site:docs     # download linked documents
npm run rochester:site:index    # build rochester/data/rochester_site_index.json.gz
node rochester/scripts/rochesterMarkExtraDocs.mjs   # mark parts with ingested extra datasheets
```

Pipeline commands (ingest, audit, Milvus) are in `pipeline/README.md` and `pipeline/package.json`.

## Data files

Tracked (needed at runtime): `data/rochester_part_meta.json.gz`, `data/rochester_site_index.json.gz`,
`data/rochester_datasheet_mapping.json`. Everything else in `data/` is local crawl output
(see `.gitignore`); parts live in MongoDB (`rochester_part_profiles`).

## Note on `pipeline/`

`pipeline/` is the former `rochester-product-discovery` project. Besides Rochester's own ingest it is
the shared **offline** ingest toolkit (Docling, v2 prepare / audit, Milvus ingest) used by the
`ae:*`, `miller:*`, `sei:*` and `littelfuse:*` npm scripts; their crawlers live in each company's
`pipeline/` folder and their PDFs in each company's `datasheets/`. No company's live chat imports it:
each has its own copy of the Milvus search code (`<company>/server/milvus-lib`).

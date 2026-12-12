# Advanced Energy

Everything specific to the Advanced Energy assistant (advancedenergy.com) lives in this folder. A change here
affects Advanced Energy only: no other company imports anything from `advanced-energy/`.

The app is deployed as one service (`node server/index.js`). The platform (`perplexity/server`)
reaches this company only through `server/index.js` (registered in `perplexity/server/companies.js`
for client_id `advanced-energy`) and the client registry entry in `server/config/aeClientConfig.js`.
Users, sessions, plans, usage / cost tracking and the `/api/datasheet/view` route stay shared platform code.

## Layout

```
advanced-energy/
├── server/
│   ├── index.js        company entry: handleChat, warmUp, prepareMarketRows
│   ├── chat/           aeChatHandler.js (Standard / Pro / Max / tool modes), aeProTier.js (Pro answer pipeline), aeTools.js
│   ├── prompts/        system prompts and answer rules (aeSearchConfig.js, aePromptRules.js)
│   ├── intent/         turn classification, conversation / document index
│   ├── rag/            Milvus retrieval, spec grounding, sources, EOL, product finder, competitor cross reference
│   ├── commerce/       stock lookup
│   ├── config/         client registry entry, RAG profile (brand, Milvus target, mapping file)
│   ├── shared/         this company's own copies of the generic answer helpers
│   └── milvus-lib/     this company's copy of the Milvus search / embedding code
├── pipeline/           crawlers for this company's datasheets (ingest runs from rochester/pipeline)
├── data/               runtime lookup data
├── datasheets/         crawled PDFs + mapping / catalog JSON (local only, git-ignored)
├── scripts/            eval scripts
└── tests/              node:test files
```

Environment knobs use the `AE_` prefix first, then the `AE_` name (e.g. `AE_MILVUS_TOP_K`).

## Advanced Energy–only features

- End-of-life replacement lookup (`server/rag/aeEolLookup.js`, data `data/ae_eol_products.json`)
- Product finder (requirements → category → datasheet-verified match, `server/rag/aeProductFinder.js`)
- Competitor cross reference (`server/rag/aeCompetitorXref.js`)
- Product pages as official evidence (`server/rag/aeProductPages.js`, data `data/ae_product_pages.json`)
- "Advanced Energy (direct)" row in the market-pricing widget (`server/index.js` → `prepareMarketRows`)

`data/` is rebuilt by `pipeline/buildAeSiteDocs.js` (`npm run ae:site:build` in `rochester/pipeline`).

## Ingest

Crawling and ingest commands are `ae:*` scripts in `perplexity/rochester/pipeline/package.json`
(the shared offline ingest toolkit: Docling, v2 prepare / audit, Milvus ingest). They read and write
`advanced-energy/datasheets`. The live chat never imports `rochester/`.

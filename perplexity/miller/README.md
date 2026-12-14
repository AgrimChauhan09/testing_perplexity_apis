# Miller MMIC

Everything specific to the Miller MMIC assistant (millermmic.com) lives in this folder. A change here
affects Miller MMIC only: no other company imports anything from `miller/`.

The app is deployed as one service (`node server/index.js`). The platform (`perplexity/server`)
reaches this company only through `server/index.js` (registered in `perplexity/server/companies.js`
for client_id `miller-mmic`) and the client registry entry in `server/config/millerClientConfig.js`.
Users, sessions, plans, usage / cost tracking and the `/api/datasheet/view` route stay shared platform code.

## Layout

```
miller/
├── server/
│   ├── index.js        company entry: handleChat, warmUp
│   ├── chat/           millerChatHandler.js (Standard / Pro / Max / tool modes), millerProTier.js (Pro answer pipeline), millerTools.js
│   ├── prompts/        system prompts and answer rules (millerSearchConfig.js, millerPromptRules.js)
│   ├── intent/         turn classification, conversation / document index
│   ├── rag/            Milvus retrieval, spec grounding, sources
│   ├── commerce/       stock lookup
│   ├── config/         client registry entry, RAG profile (brand, Milvus target, mapping file)
│   ├── shared/         this company's own copies of the generic answer helpers
│   └── milvus-lib/     this company's copy of the Milvus search / embedding code
├── pipeline/           crawlers for this company's datasheets (ingest runs from rochester/pipeline)
├── datasheets/         crawled PDFs + mapping / catalog JSON (local only, git-ignored)
├── scripts/            eval scripts
└── tests/              node:test files
```

Environment knobs use the `MILLER_` prefix first, then the `AE_` name (e.g. `MILLER_MILVUS_TOP_K`).

## Ingest

Crawling and ingest commands are `miller:*` scripts in `perplexity/rochester/pipeline/package.json`
(the shared offline ingest toolkit: Docling, v2 prepare / audit, Milvus ingest). They read and write
`miller/datasheets`. The live chat never imports `rochester/`.

## Environment

Milvus: `MILLER_MILVUS_URI`, `MILLER_MILVUS_TOKEN` (optional `MILLER_MILVUS_COLLECTION`, `MILLER_MILVUS_SEARCH_COLLECTIONS`). Tuning knobs use the `MILLER_` prefix only.

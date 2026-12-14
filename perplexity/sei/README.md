# SEI / Stackpole Electronics

Everything specific to the SEI / Stackpole Electronics assistant (seielect.com) lives in this folder. A change here
affects SEI / Stackpole Electronics only: no other company imports anything from `sei/`.

The app is deployed as one service (`node server/index.js`). The platform (`perplexity/server`)
reaches this company only through `server/index.js` (registered in `perplexity/server/companies.js`
for client_id `sei-electronics`) and the client registry entry in `server/config/seiClientConfig.js`.
Users, sessions, plans, usage / cost tracking and the `/api/datasheet/view` route stay shared platform code.

## Layout

```
sei/
├── server/
│   ├── index.js        company entry: handleChat, warmUp
│   ├── chat/           seiChatHandler.js (Standard / Pro / Max / tool modes), seiProTier.js (Pro answer pipeline), seiTools.js
│   ├── prompts/        system prompts and answer rules (seiSearchConfig.js, seiPromptRules.js)
│   ├── intent/         turn classification, conversation / document index
│   ├── rag/            Milvus retrieval, spec grounding, sources
│   ├── commerce/       stock lookup
│   ├── config/         client registry entry, RAG profile (brand, Milvus target, mapping file)
│   ├── shared/         this company's own copies of the generic answer helpers
│   └── milvus-lib/     this company's copy of the Milvus search / embedding code
├── pipeline/           crawlers for this company's datasheets (ingest runs from rochester/pipeline)
├── datasheets/         crawled PDFs + mapping / catalog JSON (local only, git-ignored)
└── tests/              node:test files
```

Environment knobs use the `SEI_` prefix first, then the `AE_` name (e.g. `SEI_MILVUS_TOP_K`).

## Ingest

Crawling and ingest commands are `sei:*` scripts in `perplexity/rochester/pipeline/package.json`
(the shared offline ingest toolkit: Docling, v2 prepare / audit, Milvus ingest). They read and write
`sei/datasheets`. The live chat never imports `rochester/`.

## Environment

Milvus: `SEI_MILVUS_URI`, `SEI_MILVUS_TOKEN` (optional `SEI_MILVUS_COLLECTION`, `SEI_MILVUS_SEARCH_COLLECTIONS`). Tuning knobs use the `SEI_` prefix only.

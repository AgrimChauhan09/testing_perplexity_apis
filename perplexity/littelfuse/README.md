# Littelfuse

Everything specific to the Littelfuse assistant (littelfuse.com) lives in this folder. A change here
affects Littelfuse only: no other company imports anything from `littelfuse/`.

The app is deployed as one service (`node server/index.js`). The platform (`perplexity/server`)
reaches this company only through `server/index.js` (registered in `perplexity/server/companies.js`
for client_id `litt_0259c6c4 (aliases littelfuse / littlefuse)`) and the client registry entry in `server/config/lfClientConfig.js`.
Users, sessions, plans, usage / cost tracking and the `/api/datasheet/view` route stay shared platform code.

## Layout

```
littelfuse/
├── server/
│   ├── index.js        company entry: handleChat, warmUp, rewriteSessionMessages
│   ├── chat/           lfChatHandler.js (Standard / Pro / Max / tool modes), lfProTier.js (Pro answer pipeline), lfTools.js
│   ├── prompts/        system prompts and answer rules (lfSearchConfig.js, lfPromptRules.js)
│   ├── intent/         turn classification, conversation / document index
│   ├── rag/            Milvus retrieval, spec grounding, sources
│   ├── commerce/       stock lookup
│   ├── config/         client registry entry, RAG profile (brand, Milvus target, mapping file)
│   ├── shared/         this company's own copies of the generic answer helpers
│   └── milvus-lib/     this company's copy of the Milvus search / embedding code
├── pipeline/           crawlers for this company's datasheets (ingest runs from rochester/pipeline)
├── data/               runtime lookup data
├── datasheets/         crawled PDFs + mapping / catalog JSON (local only, git-ignored)
├── scripts/            eval scripts
```

Environment knobs use the `LITTELFUSE_` prefix first, then the `AE_` name (e.g. `LITTELFUSE_MILVUS_TOP_K`).

## Littelfuse-only features

- Live littelfuse.com links for archived / dead document URLs (`server/rag/lfUrls.js`, data `data/lfLiveUrls.json`);
  stored threads are rewritten the same way (`server/index.js` → `rewriteSessionMessages`)
- Technical resources (app notes, white papers, guides) and document turns (`server/rag/lfDocumentTurns.js`)
- Requirement checks and part-number handling (`server/rag/lfRequirementCheck.js`, `server/rag/lfPartNumbers.js`)

## Ingest

Crawling and ingest commands are `littelfuse:*` scripts in `perplexity/rochester/pipeline/package.json`
(the shared offline ingest toolkit: Docling, v2 prepare / audit, Milvus ingest). They read and write
`littelfuse/datasheets`. The live chat never imports `rochester/`.

## Environment

Milvus: `LITTELFUSE_MILVUS_URI`, `LITTELFUSE_MILVUS_TOKEN` (optional `LITTELFUSE_MILVUS_COLLECTION`, `LITTELFUSE_MILVUS_SEARCH_COLLECTIONS`). Tuning knobs use the `LITTELFUSE_` prefix only.

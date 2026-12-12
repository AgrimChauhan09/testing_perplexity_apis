# Rochester Electronics

Rochester's assistant (rocelec.com) is a Python service: FastAPI + LangChain / LangGraph.
This folder **is** the Python package `rochester`; no JS is left for Rochester's chat.

```bash
# from perplexity/
pip install -r rochester/requirements.txt
python -m uvicorn rochester.main:app --host 0.0.0.0 --port 8090
```

The Node platform (`node server/index.js`) keeps users, sessions, plans and the React widget. It reaches
Rochester only through `server/rochesterProxy.js`, registered in `server/companies.js`. That module forwards the chat
SSE, the datasheet-RAG API, the admin index routes and the market-pricing rows to this service.

Proxy environment variables (`perplexity/.env`):

| Variable | Purpose |
|---|---|
| `ROCHESTER_PY_URL` | Where the service runs. Default: `http://127.0.0.1:8090` |
| `ROCHESTER_PY_INTERNAL_TOKEN` | Shared secret. Python trusts the plan and user headers only when this is present. |

Usage and cost for every LLM and search call (OpenAI, Perplexity, Serper, Groq) are recorded here, in `usage/`.
The rows go to the same Milvus collections that the admin "Usage & Cost" dashboard reads: `rochester_usage_calls`
and `rochester_usage_turns`.

## Layout

```
rochester/
├── main.py           FastAPI app (installs the usage tracker, mounts routes/)
├── env.py            .env loading, path roots
├── lc/               LangGraph chat graph (classify → retrieve → deterministic → generate → finalize), LLMs, retriever
├── chat/             SSE handler (Standard / Pro / Max), Pro-turn shortcuts, tool modes, synthesis payload
├── prompts/          system prompt, turn instructions, synthesis rules
├── intent/           intent classifier, constraints, product memory, follow-ups
├── catalog/          live rocelec.com catalogue (Salesforce Commerce API), part index, crawl index
├── commerce/         stock / price / quote intent, commerce tools, market rows
├── rag/              datasheet RAG (Milvus hybrid), parametric RAG, part finder, site index, live spec tables
├── rag_lib/          retrieval library (part numbers, product scope, Milvus search)
├── answer/           deterministic answers, validation, datasheet links, presentation
├── core/             orchestrator, pipeline debug logging (ROCHESTER_PIPELINE_DEBUG=1)
├── routes/           HTTP routes (chat, datasheet-RAG API, admin index, market rows)
├── usage/            LLM / search usage & cost: pricing, httpx tracker, Milvus store, turn context
├── embeddings/ milvus/ shared/ util/ node_platform/ config/
├── data/             runtime data (part meta, site index, datasheet mapping)
├── scripts/          site crawl (Python), smoke scripts
├── tests/eval/       eval banks + results (xlsx / json)
└── pipeline/         SHARED offline ingest toolkit (Node): datasheets, Docling, Milvus ingest
```

## pipeline/ is shared

`pipeline/` is still Node because the `ae:*`, `miller:*`, `sei:*` and `littelfuse:*` ingest scripts run from it
(see `pipeline/package.json`). Rochester's own ingest and data-build JS tools were removed:

- the `rest:*`, `reinew:*` and `mfrnew:*` scripts
- `tools/batch`, `tools/rei_new`, `tools/mfr_new`
- the part-index builders in `scripts/`
- the site-index builder

They are still in git history. Port them to Python before the next Rochester ingest.

## Data files

Tracked runtime files:

- `data/rochester_part_meta.json.gz`
- `data/rochester_site_index.json.gz`
- `data/rochester_datasheet_mapping.json`

Everything else in `data/` is local crawl output (see `.gitignore`).

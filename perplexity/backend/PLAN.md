# JS → Python backend migration (decided 2026-12-11)

Whole backend moves to Python (FastAPI + LangChain/LangGraph). React frontend (`src/`, `company-sites/*.js`) stays JS.
A JS module is deleted only after its Python replacement is verified (fn_parity / live check).

## Layout
- `backend/perplexity_backend/` — platform (replaces `perplexity/server/`): app, auth, plans, sessions, usage, tickets,
  market pricing, datasheet view, static serving of `dist/` + `company-sites/`, company registry.
- `<company>/` — each company is itself a Python package (replaces `<company>/server/`), e.g. `perplexity/rochester` (run `python -m uvicorn rochester.main:app` from perplexity/). Rochester JS removed 2026-12-11; the Node platform reaches it through `server/rochesterProxy.js`.
- `<company>/py/.../pipeline` — ingest (replaces `<company>/pipeline/`).

## Status
| Area | JS lines | Python | JS deleted |
|---|---|---|---|
| Rochester RAG core (Milvus hybrid, verified docs) | — | done, 5/5 parity | no |
| Rochester leaf modules | 34.6k | in progress (fn_parity leaf1 18/18, batch2 46/46) | no |
| Rochester system prompt + router + synthesis payload | — | done (batch3_prompt 72/72, batch4_payload 11/11; generated consts) | no |
| Rochester guards: rag rows, evidence match/near-miss, validateRochesterAnswer, evidence safeguards, datasheet links, finalizeGroundedSearchAnswer, whole-datasheet pass | — | done (batch5 3/3, batch6 14/15*, batch7 2/2, batch8 5/5) | no |
| Rochester LangChain/LangGraph flow | — | datasheet route = Pro tier (part-scoped RAG query, variant/grade notes, validate + finalize); commerce/policy/parametric pending | — |
| Platform `/api/perplexity/chat` SSE | 1k | live for Rochester datasheet Qs (token stream + signed citations + display_text, 2026-12-11) | no |
| Platform auth/plans/sessions/usage/tickets | ~3k | todo | no |
| Rochester pipeline (ingest) | 21k | todo | no |
| AE / Miller / SEI / Littelfuse | ~76k | todo (likely one shared stack + profiles) | no |

## Run
    cd perplexity/backend && uvicorn perplexity_backend.app:app --port 3002

\* batch6: the near-miss commerce brief differs until product-memory stage 2 (`tryAnswerProcurementFromCatalogResults`) is ported.

## Open gaps on the datasheet route (2026-12-11)
- DONE: catalogue merge for the named part (catalog/catalog.py, fn_parity batch9 8/8) + commerce route
  (commerce_record, commerce_tools, turn_commerce_intent, conversation_entity_resolve, core/orchestrator.py on
  LangChain bind_tools; graph node `commerce`: orchestrator → else live catalogue search → generate → finalize).
- Commerce gaps: deterministic answers stage 2 (product list / availability / not-found templates), product memory
  stage 2 (orchestrator memory text is empty until then), commerce_quote (ROCHESTER_COMMERCE_DETERMINISTIC=1 path).
- Perplexity fallback on weak RAG evidence, selected-PDF / spec-table routes, parametric presentation, product memory stage 2.

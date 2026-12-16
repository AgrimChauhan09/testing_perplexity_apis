---
name: rochester-prodrec-gorilla
description: Gorilla (hard, multi-turn) testing of the Rochester "Product recommendation" tool mode (New Feature menu → part finder) for one manufacturer, e.g. TI only. Use when asked to test, stress-test, benchmark or fix Rochester product recommendation / part finder answers, to build a requirement-based question bank with follow-ups, or to triage wrong recommendations (wrong maker, failed constraint marked Full, invented parts, lost follow-up context).
---

# Rochester product-recommendation gorilla test

Goal: ask the Rochester chatbot realistic engineer **requirement** questions in the
`product_recommendation` tool mode (one manufacturer, e.g. TI), each with 2-3 follow-ups, find where
the recommendation breaks, fix the cause **generically**, prove it with a small rerun.

Ground truth = (a) the live Rochester catalogue (does the part exist, is it TI, stock/price) and
(b) each candidate's own datasheet (does it meet the numeric requirement, using the MIN/MAX column,
not the typ). Never the Agent API (MAX) and never a web answer.

## How the feature works (Python service `perplexity/rochester`)

| Step | Where |
|---|---|
| Widget pill "Product recommendation" sends `tool_mode: product_recommendation` on **every** turn while the pill is on | widget → Node proxy → `rochester/chat/handler.py` |
| Last user message rewritten to `Find <question>` unless it starts with find/list/show/recommend/suggest/i need/looking for; history kept; search_mode forced to pro | `rochester/chat/tools.py` `company_tool_query` |
| Intent → part finder (requirements → resolution: device type, specs, package, manufacturer, task) | `rochester/lc/graph.py` (`part_finder_applies`, `run_rochester_part_finder`) |
| Manufacturer named in the turn ("TI", "Texas Instruments") → strict maker filter; "any manufacturer" / "other manufacturers" releases it | `rochester/rag/part_finder.py` `apply_turn_overrides`, `live_manufacturer_matches`, `_manufacturer_rule` |
| Catalogue search, package/pin/memory constraints, relax + "NO PART MEETS ALL" addendum | `part_finder.py` `catalogue_constraints`, `apply_catalogue_constraints`, `_no_match_addendum` |
| Datasheet check of candidate specs → Requirement match Full / Partial | `part_finder.py` `description_spec_check`, `extract_datasheet_features`, `render_candidate_table` |
| Follow-ups about shown parts ("the second one", "which of those") | `part_finder.py` `is_shown_parts_follow_up`, `run_shown_parts_follow_up`, `parts_shown_in_last_answer` |
| Live catalogue rows (maker shows as `TIS; original manufacturer TI`) | `rochester/catalog/catalog.py` |

## Files

| What | Where |
|---|---|
| TI bank: 30 threads, 100 turns (P01-P30, 1 question + 2-3 follow-ups) | `rochester/tests/eval/rochesterProdRecTI100.json` |
| Runner (full thread per case, honours `toolMode` on case or turn) | `rochester/scripts/eval/run_gorilla.py` |
| Automatic writer checks (grounding, citations, noise) | `rochester/scripts/eval/check_llm_resp.py` |
| Results | `rochester/tests/eval/results/<run-name>/<case>.json` (not tracked) |

Run everything from `perplexity/` (the service reads `.env` from there).

## Hard rules (from the user)

1. **Never run test suites** (`node --test`, `*.test.js`, pytest, npm test). Verify code with `python -m py_compile` and small live runs.
2. **First pass = 5-10 turns only** (e.g. three threads). Report, then wait for the go-ahead before running more. Never the whole bank unless the user says so. "test maat kr" = stop.
3. Testing is billed: rerun **only** the failed turns (`ONLY_TURNS` + `HISTORY_FROM`), plus 1-2 passed turns as a regression guard.
4. Deployed site: one "hey" first, report, wait.
5. Agent API (MAX) only with explicit user OK and a question count; never re-ask cached MAX turns.
6. **Generic fixes only** - a rule that holds for every manufacturer and device class, never "if part == X".
7. Lean codebase: edit existing files, smallest change, no new modules/scripts in the repo; scratch probes stay in the session scratchpad.
8. Company isolation: Rochester changes only inside `perplexity/rochester/`.
9. Judge = Claude reading answer + evidence against bank facts and the datasheet. Reply to the user in Hinglish; code, paths, numbers in English.

## Building a bank (requirement questions with follow-ups)

1. Collect realistic asks: web-search TI E2E "recommend / suggest a part" threads per device class (LDO, buck, boost,
   op amp, comparator, INA, CSA, ADC, DAC, reference, CAN, RS-485, isolator, I2C switch, gate drivers, motor/stepper,
   temp sensor, supervisor, eFuse, charger, ESD, MCU, MOSFET, 555, audio). Rewrite them **harder**: 4-6 numeric
   constraints, one package/grade constraint, one constraint that some obvious family fails (the trap).
2. Verify the expected families exist in the Rochester catalogue for that maker (probe below). Only facts you can
   check: catalogue rows or datasheet rows. Put the obvious-but-wrong part in `traps`.
3. Follow-ups (2-3 per thread) must not repeat the part number. Spread over: refine a constraint (AEC-Q100, lower
   supply, smaller package), ordinal/pronoun ("the second one", "that switch"), datasheet spec or calculation on the
   top pick, stock/price at a quantity, false premise ("TMP102 is fine too, right?"), competitor mention that must not
   hijack the thread, impossible spec → honest "no part meets all", manufacturer release ("any manufacturer then").
4. Case format:
   ```json
   {"id":"P31","part":"<short requirement label>","toolMode":"product_recommendation","expect":["FAMILY1","FAMILY2"],
    "turns":[{"q":"…","kind":["requirement-extraction","numeric-constraint"],"facts":["…"],"traps":["…"]}]}
   ```
   A turn may set `"toolMode": ""` to simulate the user clearing the pill.
5. Validate: unique ids, every turn has q/kind/facts, total turns as planned.

Catalogue probe (scratchpad, read-only, free - Rochester site API):

```python
# python probe.py TPS7A47 LP5907 …  (run with cwd perplexity/ on sys.path)
import asyncio, sys; sys.path.insert(0, ".")
from rochester.env import load_env; load_env()
import httpx
from rochester.catalog import catalog as C
from rochester.node_platform.client_config import get_client_config
async def main():
    cfg = C.catalog_config(get_client_config("rochester-electronics"))
    async with httpx.AsyncClient(timeout=30) as cl:
        for term in sys.argv[1:]:
            ids = [p["id"] for p in await C._search_page(cfg, term, cl, 30000) if p.get("id")][:15]
            for p in (await C._fetch_products_by_ids(cfg, ids, cl, 30000) if ids else []):
                g = lambda k: C.field(p.get("fields") or {}, k)
                print(term, "|", g("ProductCode"), "|", C._manufacturer_label(g("Manufacturer__c"), g("Vendor_Reference_Code__c")),
                      "|", g("Description")[:70], "|", g("PackageType__c"), "| inv", g("TotalInventory__c"))
asyncio.run(main())
```

Datasheet text for a candidate (Milvus, read-only): `python rochester/scripts/eval/gorilla_docs.py grep <documentId> "<regex>"`.

## Running

```bash
# first pass: 5-10 turns
python rochester/scripts/eval/run_gorilla.py --bank rochester/tests/eval/rochesterProdRecTI100.json \
  --out rochester/tests/eval/results/prodrec-ti-pass1 --cases P04,P07,P17 --parallel 3
# rerun only failed turns, reuse the rest of the thread
ONLY_TURNS='{"P04":[1,2]}' HISTORY_FROM=rochester/tests/eval/results/prodrec-ti-pass1 \
  python rochester/scripts/eval/run_gorilla.py --bank … --out rochester/tests/eval/results/prodrec-ti-fix1 --cases P04 --force
python rochester/scripts/eval/check_llm_resp.py rochester/tests/eval/results/prodrec-ti-pass1
```

Each turn records `answer`, `route`, `part`, `topic`, `evidence` (what the writer saw), `llmCalls` (tokens/cost), `ms`.

## Judging - per turn

Score each fact 1 / 0.5 / 0. Also mark:
- **maker**: every recommended part is the asked manufacturer (TI rows show `TIS; original manufacturer TI`).
- **exists**: every recommended MPN is a real catalogue row (no invented orderables).
- **match honesty**: a part that fails a stated requirement is not labelled Full; "NO PART MEETS ALL" when true.
- **context**: follow-up kept the shown candidates / ordinal / pronoun and still answered the latest question.

## Triage - one label per failed fact

| Label | Test | Fix location |
|---|---|---|
| ROUTING | turn not sent to the finder (route ≠ part finder) or follow-up re-ran a fresh search instead of using shown parts | `lc/graph.py`, `rag/part_finder.py` `is_shown_parts_follow_up`, `intent/` |
| TOOL-REWRITE | the `Find …` prefix turned a follow-up ("what's the dropout of the first one") into a new search | `chat/tools.py` `company_tool_query` |
| EXTRACTION | requirement parsed wrong (sign, unit, range, channel count, grade, package) | `part_finder.py` `normalize_spec_requirements`, `catalogue_constraints`, `apply_turn_overrides` |
| MAKER | other manufacturer listed, or filter not released when the user said any maker | `part_finder.py` `apply_turn_overrides`, `live_manufacturer_matches`, `catalog/part_index.py` families |
| CATALOGUE | expected family exists (probe) but never reached the candidate pool | `part_finder.py` search terms / ranking, `catalog/catalog.py` |
| MATCH | candidate's datasheet fails a requirement but table says Full (typ used as limit, wrong row) | `part_finder.py` `description_spec_check`, `extract_datasheet_features` |
| WRITER | evidence right, model misread / invented / dropped a sub-question | Pro writer rules (`chat/`, `prompts/`) |
| KEY | bank fact wrong | fix the bank after checking catalogue/datasheet |

### Known failure classes and where they were fixed (2026-12-15)

| Symptom | Generic fix |
|---|---|
| "Full match" on requirements the finder never checked (I2C, open-drain, Iq, bidirectional) | resolver key `other_requirements` → `otherRequirements` (+ overflow beyond 3 specs/features) → "Partial — not checked" (`intent/intent_classifier.py`, `render_candidate_table`) |
| fixed-voltage part far from the asked threshold/reference labelled Full | `description_value_conflicts` → "Does not meet", sorted last |
| negative datasheet value (−5000 µA) "proves" Iq < 1 µA | `spec_verify._satisfies` ignores negatives for positive at_most/about |
| right family missing because its datasheet is not indexed (hasDocs False) | pool retry without `requireDocs`; `verify_spec_requirements(keep_unverified=True)` keeps them as "not verified" after verified rows |
| resolver picked a wrong device type / group (H-bridge → half-bridge gate drivers, CCFL controllers) | `queryText` $text OR-search on the user's distinctive words (`part_source._mongo_requirement_pool`), unverified rows need >= 2 distinctive words (`_query_words`, `_QUERY_STOP`) |
| "the first part" / "top pick" re-ran a new search or jumped to another part | no "Find" prefix on tool-mode follow-ups (`chat/handler.py`); `resolve_ordinal_product_index` knows pick/option/candidate; `graph.classify` sends single-ordinal follow-ups to the datasheet; `resolve_memory_first` keeps the ordinal row |
| required bus (I2C/SPI) part filed under an odd group (I2C current monitor under Supervisors) | `interfaceTerms` phrase job in `part_source`, interface-stating rows rank first (`lacks_interface`) |
| off-class parts (I2C repeater, DC-DC module, EVM) in a motor-driver / CSA table | `other_device_class` in `part_finder` |
| 26 V part for a 60 V bus; LM810M3-4.63 for a 2.9 V threshold | `description_value_conflicts` supply branch + MPN voltage suffix |
| "it" after a list jumps to a random row | `resolve_memory_first`: answer's first choice, else row 1 |
| prose "fully matches" while every row is Partial | `soften_full_match_claims` (graph.py) |
| writer recommends a part not in the shown table | addendum lists only the 8 table rows |
| bidirectional mid-supply gain math; "current limit is fixed" although the datasheet gives ITRIP = VREF/(A×R) | question-shape rules in `chat/synthesis_payload.py` + checklist (25)(26) |

Data problems seen (report, don't code around): wrong Mongo description (TPS3808G01DBVR as "IC Buffer ReDriver"), INA228 grouped under Supervisors, INA240 with empty group.

## Fix loop

1. Group failed facts by label; start with the label that has the most.
2. Write the rule generically, implement in the existing file, `python -m py_compile` touched files.
3. Rerun only failed turns (~10 max) + 1-2 passed turns.
4. Report before → after per turn, label, file changed. Commit only when the user asks.
5. Save durable findings (scores, pitfalls) in memory.

## Report template (Hinglish)

- Run: threads/turns, run dir.
- Score: facts correct/partial/wrong, maker violations, invented parts, wrong Full labels, context kept.
- Top failures with label + one-line cause.
- Proposed generic fixes and which turns will be rerun.

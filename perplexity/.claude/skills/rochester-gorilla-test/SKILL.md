---
name: rochester-gorilla-test
description: Gorilla (adversarial, hard, multi-turn) testing of the Rochester datasheet RAG (perplexity/rochester, datasheets in Milvus). Use when asked to stress-test, gorilla-test or benchmark the Rochester chatbot on hard datasheet questions, to build new hard question banks from the Milvus datasheets, to find gaps in RAG instructions, or to triage and fix failing Rochester answers.
---

# Rochester gorilla testing

Goal: hit the Rochester Pro + Milvus RAG with hard, realistic engineer questions (multi-turn,
calculations, traps), find where it breaks, fix the cause **generically**, and prove the fix
with a small rerun. Ground truth is the datasheet text that is indexed in Milvus, not a web
answer and not the Agent API (MAX).

## Files

| What | Where |
|---|---|
| 100-turn gorilla bank (18 datasheets × 5-6 turns) | `rochester/tests/eval/rochesterGorilla100.json` |
| 29-turn extension (G19-G23) | `rochester/tests/eval/rochesterGorilla29new.json` |
| TI-only 100-turn bank (G24-G43, 20 TI datasheets × 5 turns) | `rochester/tests/eval/rochesterGorillaTI100.json` |
| Infineon-only 100-turn bank (G44-G63, 20 Infineon datasheets × 5 turns) | `rochester/tests/eval/rochesterGorillaInfineon100.json` |
| Older hard bank (25 × 4) | `rochester/tests/eval/rochesterHard20.json` |
| Runner (one child process per case, full thread) | `rochester/scripts/eval/runHard20.mjs --bank … --mode rag --out … --cases G01,G02` |
| LLM judge (gpt-4.1, cached per turn) | `rochester/scripts/eval/judgeHard20.mjs --bank … --run <dir>` |
| Pro vs MAX pairwise compare | `rochester/scripts/eval/compareProMax.mjs` |
| Dump datasheets from Milvus | `rochester/scripts/eval/gorilla/dumpMilvusDocs.mjs` |
| Read a dump quickly | `rochester/scripts/eval/gorilla/condenseDump.mjs` |
| Results | `rochester/tests/eval/results/<run-name>/` (one `<case>.json` per case) |

Run every script from the `perplexity/` folder (the handler reads `.env` from cwd).

## Hard rules (from the user)

1. **Never run test suites** (`node --test`, `*.test.js`, npm test). Verify code with `node --check` and live runs.
2. **First pass = 5-10 turns only** (e.g. two 5-turn cases). Report, then wait before running more. Never run the whole bank unless the user says so. If the user says "test maat kr", stop.
3. **Deployed site**: send one "hey" first, report, wait for go-ahead before any batch.
4. **Agent API (MAX / deep_research)** is expensive: at most 15 questions, only for turns where RAG failed critically. Do not rerun MAX results that exist.
5. **Fixes are generic**, never part-specific ("sirf iss part ke liye nahi"). A fix for one datasheet must be stated as a rule that also holds for other parts.
6. **Company isolation**: change Rochester only inside `perplexity/rochester/`. No imports between company folders.
7. Synthesis model stays **gpt-4.1-mini** unless the user says otherwise.
8. Judge with the datasheet as truth. The user prefers **Claude as the judge** (read the answer against the bank facts yourself); gpt-4.1 judge is lenient - use it only as a quick first score.
9. Reply to the user in Hinglish; keep code, paths and numbers in English.
10. **Keep the codebase lean** ("code base faltu na ho"): change only the files the fix really needs, with the
    smallest edit that works, inside existing files. Do **not** create a new source file, helper module,
    script or test unless there is no reasonable existing place for the code - and say why first.
    No refactors, renames, formatting churn or "while I'm here" cleanups. Scratch work (probes, eval
    banks, run scripts, backups) goes in the session scratchpad, never in the repo. Code fixes only when
    a failure repeats or is serious; if answers are already right, leave the code alone.

## Instruction coverage - what a gorilla bank must exercise

Every new bank should spread its turns over these behaviours (the `kind` field on each turn).
They map to the writer rules in `rochester/server/chat/rochesterProTier.js`
(DATASHEET ANSWER CHECKLIST, `datasheetQuestionShapeRules`, computeTail) and to routing in
`rochester/server/intent/` + `rochester/server/rag/`.

| Behaviour | Example trap |
|---|---|
| min / typ / max column reading; typ is never "guaranteed" | quoting the typ as worst case |
| right table / row by condition (supply, temperature, grade, package, mode) | 15 V row on a 5 V question; 2.7 V row on a 5 V question |
| over-temperature vs 25 °C limits; drift referenced to 25 °C | 25 °C RDS(on) used at 150 °C |
| calculations: formula → numbers → result → units check | refusing to compute; µ/m slip |
| garbled / image-only formulas (PDF text broken) | RT = 206033/f^1.0888 printed as "R (k ) =T W 206033 f (kHz)SW 1.0888" |
| derating (above a knee temperature) | derating from 25 °C when the knee is 90 °C |
| abs-max vs recommended operating range | "13 V is fine" because abs max is 15 V |
| yes/no must agree with the numbers | "No" next to an in-range value |
| plural asks cover every row (rising + falling, both supplies, typ + max) | only the rising threshold |
| grade / variant / suffix rows; ordering-code decode | B-grade part answered with A-grade row; PW package given PWP current |
| package column (θJA per package) | DGQ θJA for a DRC part |
| headline vs table (front page "typ" vs table max) | 4.0 pF quoted as typical |
| footnote conditions (VOUT ≤ 2.5 V → VIN min 2.7 V; process letter "A" → 5 ms) | ignoring the footnote |
| false premise in the question | "32 V range means 28 V is OK" |
| not stated / honesty | inventing a fixed-5 V table that is not in the indexed sheet |
| datasheet identity (catalogue links a part to another device's / family sheet) | LM2596S-5.0 → adjustable-only onsemi sheet; NE555PWG4 → DIP/SOP-only sheet |
| follow-ups keep the part and the table chosen earlier; pronouns ("this part", "that setting") | follow-up answered for another part or another grade |
| register / code math (two's complement, address pins, LSB) | wrong hex |

## Building a new bank (questions with follow-ups)

1. List indexed documents (read-only):
   `node rochester/scripts/eval/gorilla/dumpMilvusDocs.mjs --list <scratch>/docs.json`
2. Pick **distinct datasheets** (one case per datasheet, never two cases on one document_id),
   spread over device classes: power (buck, LDO, eFuse, PWM controller), MOSFET/IGBT,
   gate driver, op-amp / isolated amp, ADC / DAC, reference, sensor, interface (RS-485, CAN, I2C),
   memory, logic, optocoupler, ESD/TVS, timer, motor driver, MCU. Prefer parts whose ordering code
   encodes a grade / package / voltage, and include 1-2 identity traps (part linked to a family or
   other-variant sheet). Skip parts already in existing banks.
3. Dump them: `… dumpMilvusDocs.mjs --docs <scratch>/docs.json --parts "A,B,C" --out <scratch>/dump`
   and read each with `condenseDump.mjs <file> 18000 "typical characteristics|layout"`; `grep` the dump
   for formulas and worked examples (search "Equation", "=", "Example").
4. Write 5-6 turns per datasheet: turn 0 names the exact ordering code and is a multi-part design
   question; turns 1-5 are follow-ups that **do not repeat the part number** ("this part", "same shunt",
   "that setting"), each adding a new trap from the coverage table. Every fact must be checkable in the
   dumped text (cite the row/condition in the fact); put tolerance in the fact when a calculation is
   approximate. Add `traps` for the most likely wrong answer.
5. Case format (append to the bank, ids `G19…`):
   ```json
   {"id":"G19","part":"<exact ordering code>","doc":"<maker doc id/rev>","documentId":"<milvus document_id>",
    "turns":[{"q":"…","kind":["calculation","follow-up"],"facts":["…"],"traps":["…"]}]}
   ```
6. Validate: `node -e "…"` that ids are unique, documentIds are distinct, every turn has q/facts/kind.

## Running

```bash
# first pass: 5-10 turns only (two 5-turn cases)
node rochester/scripts/eval/runHard20.mjs --bank tests/eval/rochesterGorilla100.json \
  --mode rag --out rochester/tests/eval/results/gorilla-pass1 --cases G05,G18 --parallel 2
node rochester/scripts/eval/judgeHard20.mjs --bank tests/eval/rochesterGorilla100.json \
  --run rochester/tests/eval/results/gorilla-pass1
```

- A case already complete in `--out` is skipped; `--force 1` reruns it.
- Rerun only some turns, reusing the rest of the thread from an earlier run:
  `EVAL_ONLY_TURNS='{"G05":[2,3]}' EVAL_HISTORY_FROM=<old run dir> node … --out <new dir> --cases G05 --force 1`
- Each turn records `answer`, `citations`, `ms`, HTTP call counts, `fallback`, `retrievalLogs` and
  `synthesisPrompt` (the exact evidence the writer saw).

### Pro vs MAX comparison

MAX (Agent API) credits are scarce: **MAX answers are cached once and reused** - never re-ask MAX
for a turn that is already in the cache. The cache is tracked in git (results/ is not):
`rochester/tests/eval/maxCache/gorilla100/<case>.json` (G05, G07, G10, G18 done on 2026-12-10).
Filling more of it is a paid run: ask the user first, with the number of questions.

```bash
# fills only missing / failed cases; stops itself when the provider reports no credits
node rochester/scripts/eval/runHard20.mjs --bank tests/eval/rochesterGorilla100.json \
  --mode max --out rochester/tests/eval/maxCache/gorilla100 --cases G01,G03 --parallel 2
```

The runner treats a case as done only when every turn has a non-empty answer and no error; a
failed turn stops that case (exit 2), a credit / quota error stops the whole run (exit 3), and the
same command resumes later. Then compare Pro runs against the cache:

```bash
node rochester/scripts/eval/judgeHard20.mjs --bank tests/eval/rochesterGorilla100.json --run <pro dir>
node rochester/scripts/eval/judgeHard20.mjs --bank tests/eval/rochesterGorilla100.json --run <max dir>
node rochester/scripts/eval/compareProMax.mjs --bank tests/eval/rochesterGorilla100.json --pro <pro dir> --max rochester/tests/eval/maxCache/gorilla100
```

Then self-judge (Claude) every turn against the bank facts, per turn: Pro score, MAX score, who
won, why. MAX is not the truth - where MAX is wrong against the datasheet, say so. Fix Pro losses
with the triage below; never rerun MAX.

## Triage - one label per failed fact

Read `synthesisPrompt` before blaming anything:

| Label | Test | Typical fix location |
|---|---|---|
| ROUTING | wrong intent / wrong part / follow-up lost the part (see `retrievalLogs` QUERY_ROUTE, FOLLOWUP_RESOLVED) | `rochester/server/intent/`, `shared/conversationContext.js`, `conversationEntities.js` |
| IDENTITY | evidence came from another device's / variant's datasheet | `rag/rochesterMilvusRag.js` verifiedPartDocumentIds, `shared/partNumbers.js` |
| RETRIEVAL | fact exists in the dump but not in `synthesisPrompt` | `rag/rochesterMilvusRag.js` (aspect search, featureHeadChunks, formula-constant retrieval), `rochesterRetrievalPipeline.js` |
| TABLE | evidence present but columns/conditions mislabeled (stacked Docling rows, merged cells, MIN=TYP=MAX duplication) | `rag/rochesterTableConditions.js`, `answer/rochesterMinTypMaxRepair.js` |
| WRITER | evidence correct and labelled, model misread / refused / mis-computed | checklist + `datasheetQuestionShapeRules` in `chat/rochesterProTier.js` |
| INGEST | text missing or garbled in Milvus itself | re-ingest that document (Docling on broken pages) - ask the user first |
| KEY | the bank fact is wrong | fix the bank after re-checking the dump/PDF |

### Known failure classes and where they were fixed (2026-12-10)

| Symptom | Generic fix |
|---|---|
| "RS-485" / "AEC-Q100" / "IEC 61000" treated as a second part → invented comparison | `isStandardDesignator` in `shared/partNumbers.js` |
| sub-row without its VCC / TA read under another supply | `carryRowConditions` in `rag/rochesterTableConditions.js` |
| per-package rating of another package (PW vs PWP) | `orderablePackageNote` (asked MPN's package from the orderable table) |
| catalogue maker ≠ datasheet publisher (TI NE555PWG4 on a Fairchild sheet) | `answer/rochesterDatasheetPublisher.js` → DATASHEET IDENTITY note |
| single value under the wrong min/typ/max label | `findMinTypMaxContradictions` + one correction pass (only when found) |
| pin questions miss the pin's functional-description prose | `pinChunks` (`ROCHESTER_PIN_SEARCH=0` disables) |
| "guaranteed … at 100 mA for 15 V supplies" rewritten as a pricing disclaimer | validator keeps sentences with electrical values |
| two-column front page interleaved (Features + Description on one line) | INGEST: `twoColumnReadingOrder` in `pipeline/src/rag/extractPdf.js`; corpus-wide re-ingest with `pipeline/scripts/columnReingest.mjs` (select → download → check → mapping → per-collection prepare/audit/ingest) |
| follow-up naming a component / comparison part ("can I use a 1N5400?", "how is the UC3845 different?") hijacks the active part for the rest of the thread | `isSecondaryPartMention` / `extractSubjectPartCandidates` (`shared/partNumbers.js`), used by `resolveCompanyTopicFromMessages`, `isStandaloneTopicAnchor` and ProTier |
| register values (0xF380, 0x0100) taken as part numbers | `NUMERIC_LITERAL_RE` in `pushPartToken` |
| rewriter shortens the ordering code to the family ("TL431") → other makers' sheets | ProTier keeps the user's part when the rewrite is its prefix; topic resolver expands family shorthand to the earlier full code |
| design follow-up without a part ("I want the converter to start at 18 V…") reset the topic | `isStandaloneTopicAnchor` guard: no part + prior part + (back-reference or value with unit) + no discovery verb → continues |
| A-grade column quoted for a B-grade part; M/N grade rows for a base part | `gradeSiblingNote` → ASKED PART GRADE line + checklist rule (15) |
| circuit current / iterated RDS(on) / register hex not worked out | checklist rules (16) (17) in `rochesterProTier.js` |
| "Min.Min.Min.Min." headers (overlaid text layers) → rows unlabelled; Min above its own Typ | `collapseRepeatedHeaderWords` / `flagMinAboveTyp` in `rag/rochesterTableConditions.js` |

Triage helper: `node rochester/scripts/eval/gorilla/triage.mjs <runDir>` marks each non-correct fact WRITER (its numbers were in the evidence) or RETRIEVAL (they were not).

## Fix loop

1. Group failures by label; pick the label with the most failed facts.
2. Write the generic rule, implement it in the existing file that owns that behaviour (rule 10: no new
   files, minimal diff), `node --check` every touched file.
3. Rerun **only** the failed turns (`EVAL_ONLY_TURNS`), max ~10 turns, and also 1-2 turns that passed
   before (regression guard).
4. Report per turn: before → after, label, file changed. Commit only when the user asks.
5. Record durable findings (new pitfalls, scores) in memory `rochester-hard20-eval`.

## Report template (to the user, Hinglish)

- Run: which cases/turns, run dir.
- Score: facts correct / partial / missing / wrong, traps hit, intent kept.
- Top failures with label + one-line cause.
- Proposed generic fixes, and what will be rerun.

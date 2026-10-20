# Rochester conversational test — first 11 runs (vs test plan)

## Excel output

- **Filled workbook:** `docs/Rochester_Conversational_Search_Test_Plan_filled.xlsx`
- **Column:** Run Log → **Response transcript / evidence**
- **Populated from:** `result.txt` for Test IDs **1–7 and 10**
- **Left blank (you will re-run):** **8, 9, 11** — notes column marked accordingly

Re-run filler after updating `result.txt`:

```bash
python scripts/fill_rochester_run_log.py
```

## Read Me rules you were following

| Instruction | Implication for the bot |
|-------------|-------------------------|
| Fresh conversation per test | Each of the 25 rows is an isolated `sess_*` thread — do not bleed parts across tests. |
| Context setup | Follow-ups must keep the active MPN / prior recommendation (tests 1–2, 4–7, 10). |
| Discovery cases | Specs are filters, not guarantees Rochester stocks a match — answer from catalogue + say when a spec is unverified (test 7 −40°C). |
| Lifecycle 11–14 | Need real EPN + no invented long-term guarantees (test 11 follow-up failed empty). |
| First pass subset | Prioritize quality on tests **1, 3, 7, 11, 12, 16, 20, 21, 22, 24** when tuning. |

## Scorecard (11 runs, qualitative)

| Test | Topic | Result | Main gap |
|------|--------|--------|----------|
| **1** | STM32 stock + 2k qty | **Pass** | Good continuity; stray citations (HMC635) — ranking noise. |
| **2** | Same part, case + datasheet | **Pass** | Narrow datasheet turn works. |
| **3** | NB6L295 typo | **Partial** | Turn 1–2 refused instead of suggesting **NB6L295MMNTXG**; turn 3 found XG — fix: near-miss catalogue + prompt. |
| **4** | STM806 pricing | **Pass** | Contradiction called out (0 vs 6091 stock) — acceptable per “verify” rule. |
| **5** | P1010 split shipment | **Pass** | No false guarantee on second shipment. |
| **6** | Low-power MCU discovery | **Partial** | Good flash pushback; **“Only show parts available now”** fell back to snippet dump — availability follow-up + context. |
| **7** | 3.3 V LDO 500 mA | **Partial** | 2nd try good table; 1st false negative; −40°C / dropout answers thin on datasheet fields. |
| **8** | Op-amp + RRII | **Fail** | Multiple **empty Groq** turns → widget placeholder (narrow follow-up condenser bug — **fixed**). |
| **9** | MOSFET 24 V / 5 A | **Partial** | Reasonable list; **Ron @ Vgs** follow-up empty (**fixed** with same bug). |
| **10** | Processor + package | **Partial** | Jumped to MD8251 without asking original MPN (test plan wants ask-first). |
| **11** | EOL help | **Partial** | Opening good; **10k/yr for 5 years** follow-up empty — procurement/lifecycle narrow (**fixed** + retry). |

## Why “The search service completed without returning answer text…”

1. **Groq stream** sometimes sends no `delta.content` (reasoning-only / TPM retry).
2. **Server** built a fallback answer but **narrow follow-up** `condenseNarrowFollowUpAnswer` stripped **everything** when the text started with `##` → **empty `display_text`** → widget placeholder.
3. **Fixes shipped:** keep body when condense would be empty; read `delta.reasoning`; always emit `display_text` when final text exists.

## Remaining work (tests 12–25 + re-runs 8, 9, 11)

- **12–14:** Lifecycle / drop-in / no redesign — need MPN in setup column + strict “no drop-in without evidence”.
- **15–19:** Replication / TLS360 / policies — more site/KB retrieval.
- **20–25:** Cross-ref, compare, multilingual, refusal boundaries (per sheet).

## Code changes in this pass

- `groundedAnswerFinalize.js` — narrow follow-up no longer zeroes answers.
- `proSearchTier.js` — Groq reasoning delta + reliable `display_text`.
- `conversationContext.js` — “only show in stock now” as threaded follow-up.
- `rochesterCatalog.js` — relaxed prefix match for typos (NB6L295…).
- `rochesterPrompt.js` — in-stock filter + near-miss OPN instructions.
- `scripts/fill_rochester_run_log.py` — Excel export for Perplexity checks.

# Advanced Energy Search — Cost & Model Comparison (Demo Brief)

**Purpose:** Compare **Perplexity Sonar** (current reference) with alternative stacks we evaluated on **28 Sep 2026** — costs, trade-offs, POC test results, and why cheap chat-only models do not replace Perplexity without a **web search layer**.

**POC test report (5 Medical queries):** `reports/medical_gpt_oss_120b_vs_perplexity_5cases.xlsx`

---

## 1. Executive summary 

| Finding | Detail |
|--------|--------|
| **Goal** | Reduce cost vs Perplexity while keeping **Perplexity-like** answers (live web, **advancedenergy.com**, citations, medical/product accuracy). |
| **What we tested** | **Answer B** = local AE backend with **`openai/gpt-oss-120b` (Groq, no web)** vs **Answer A** = **Perplexity Sonar**; **Judge** = Perplexity Sonar (semantic meaning, not word match). |
| **POC outcome** | **0 PASS / 5 FAIL**, **avg similarity 15.6%** (threshold 70%). Not a pipeline bug — **missing live web** on Answer B. |
| **Cheapest viable path** | **OpenRouter + Parallel web search (~$0.001/search) + cheap LLM** (e.g. Gemini 3.5 Flash-Lite), with **`allowed_domains: advancedenergy.com`**. |
| **Groq Compound** | Was the closest **single-API** Groq option (web + domain filter); we moved away due to **availability / discontinuation concerns** and tested **gpt-oss-120b** instead. |

---

## 2. Perplexity Sonar (baseline)

### Pricing (typical production query)

Sonar bills on **two axes**:

| Component | Sonar (low search context) | Sonar (high search context) |
|-----------|----------------------------|-----------------------------|
| Input tokens | ~$1 / 1M | ~$1 / 1M |
| Output tokens | ~$1 / 1M | ~$1 / 1M |
| **Web search fee** | **~$5 / 1,000 requests** (~**$0.005**/query) | **~$12 / 1,000** (~**$0.012**/query) |

**Example query** (~3,000 input + ~1,500 output tokens, **low** search):

| Line item | Approx cost |
|-----------|-------------|
| Input tokens | ~$0.003 |
| Output tokens | ~**$0.0015** |
| Search (low) | ~**$0.005** |
| **Total** | **~$0.0095 / query** |

> Search fee often dominates short queries — token price alone is misleading.

### Advantages

- **One API**: chat + live web + citations in one call.
- **`search_domain_filter`** (e.g. `advancedenergy.com`) built in.
- Strong fit for **AE product / medical / compliance** Q&A with sources.
- Already integrated in our app and in **`agent_ae_test`** as reference (Answer A).

### Disadvantages

- **Highest all-in cost** among options we modeled (mainly **per-request search**).
- Vendor lock-in to Perplexity pricing and API shape.
- Deep Research / Agent tiers cost more (not used in this POC).

### Use in our stack

- **Production reference** today.
- **POC**: Perplexity generates **Answer A** and acts as **LLM judge** (second Perplexity call per test case).

---

## 3. Options we evaluated (A–Z)

### 3.1 Groq — `openai/gpt-oss-120b` (what Answer B used in POC)

| | |
|--|--|
| **Role tested** | Replace Perplexity for **answer generation** via local `/api/perplexity/chat` + `.env` `LLM_MODEL=openai/gpt-oss-120b`. |
| **Web search** | **None** (plain chat completion). |
| **Paid token pricing (approx)** | ~**$0.15 / 1M input**, ~**$0.60 / 1M output**. |
| **Free tier limits (typical)** | ~30 req/min, **1,000 req/day**, **8K tokens/min**, **200K tokens/day** (per Groq console). |

**Example query (tokens only, no search):**

| Line item | Approx cost |
|-----------|-------------|
| Input 3K | ~$0.00045 |
| Output 1.5K | ~$0.0009 |
| Search | **$0** |
| **Total** | **~$0.00135 / query** |

**vs Perplexity Sonar (low, ~$0.0095):** tokens-only stack looks **~85–86% cheaper**, but **does not include web** — **not apples-to-apples** for Perplexity-like answers.

| Advantages | Disadvantages |
|------------|----------------|
| Very fast inference; free tier for dev | **No live AE web** → wrong/hallucinated series (LCM/LPP vs NCF/MINT/SLB) |
| Cheap paid tokens | POC **15.6% avg** vs Perplexity reference |
| Simple OpenAI-compatible URL | Same Groq org **TPM** shared if judge also uses Groq → **429 rate limits** we hit in early runs |

---

### 3.2 Groq — `openai/gpt-oss-20b`

| | |
|--|--|
| **Role** | Cheaper / lighter Groq chat (judge or chat experiments). |
| **Web search** | **None**. |
| **Paid token pricing (approx)** | ~**$0.075 / 1M input**, ~**$0.30 / 1M output** (~**half of 120B** on tokens). |

**vs Perplexity (token portion only):** even lower than 120B; **same “no web” disadvantage**.

| Advantages | Disadvantages |
|------------|----------------|
| Lowest Groq OSS token cost | Not Perplexity-parity without search layer |
| Good for judge to save TPM vs 120B | Weaker reasoning than 120B for long AE answers |

---

### 3.3 Groq — `groq/compound` / `groq/compound-mini` (discontinued / deprecated path)

| | |
|--|--|
| **Role discussed** | **Single Groq API** with **built-in web search** + **`search_settings.include_domains: ["advancedenergy.com"]`**. |
| **Status in our project** | Planned and **partially wired in server** (`LLM_WEB_SEARCH=auto`, `search_settings`); team **stopped using Compound** for production tests due to **model availability / discontinuation** and moved POC to **gpt-oss-120b**. |
| **Tool pricing (when Compound was documented)** | Basic web search ~**$5 / 1,000** (~same order as Sonar **low** search); Advanced search ~**$8 / 1,000** + underlying model tokens (e.g. GPT-OSS 120B ~$0.15/$0.60 per 1M). |
| **Free tier (typical)** | Lower **daily request cap** than plain 120B (e.g. ~**250 req/day** on Compound vs ~1,000 on 120B — verify in Groq console). |

**Example (one basic search + tokens, rough):**

| Line item | Approx cost |
|-----------|-------------|
| Basic web search | ~$0.005 |
| Tokens (similar to 120B) | ~$0.001–0.002 |
| **Total** | **~$0.006–0.007 / query** |

**vs Perplexity Sonar (low ~$0.0095):** roughly **~25–40% lower** all-in **when Compound works** — closer parity **with web**, unlike plain 120B.

| Advantages | Disadvantages |
|------------|----------------|
| One vendor, one API call | **Discontinued / unstable** in our timeline — risk for demos |
| Domain-scoped search (AE) | Search fee still ~Sonar-low tier |
| Uses strong backend models | Free tier stricter; streaming/tool format differs from Sonar |

---

### 3.4 OpenRouter + Parallel search + cheap LLM (recommended cost path)

**Architecture:** Not one “model name” — **combo**:

| Piece | Setting |
|-------|---------|
| Chat URL | `https://openrouter.ai/api/v1/chat/completions` |
| Web tool | `openrouter:web_search`, engine **`parallel`** (turbo/fast ~**$0.001 / search**) |
| AE domain | `allowed_domains: ["advancedenergy.com"]` |
| Server | Implemented in `perplexity/server` via env (`LLM_WEB_SEARCH`, `LLM_SEARCH_INCLUDE_DOMAINS`) |

#### LLM options on OpenRouter (after **Gemini 2.5 Flash-Lite** retirement **20 Oct 2026**)

| Model (OpenRouter slug) | Input / 1M | Output / 1M | Notes |
|-------------------------|------------|-------------|--------|
| **`google/gemini-2.5-flash-lite`** | ~$0.10 | ~$0.40 | **Retiring Oct 20, 2026** — do not build long-term on this |
| **`google/gemini-3.5-flash-lite`** | ~$0.30 | ~$2.50 | **Recommended cost default** post-retirement |
| **`google/gemini-3.8-flash`** | ~$0.75 | ~$3.75 | **~1.5–2×** token cost vs 3.5 Lite; better reasoning if POC scores stay low |

**Example query (~3K in, ~1.5K out, 1× Parallel search):**

| Stack | Search | Tokens (approx) | **Total / query** | **vs Sonar low (~$0.0095)** |
|-------|--------|-----------------|-------------------|-----------------------------|
| Parallel + **2.5 Flash-Lite** | $0.001 | ~$0.0009 | **~$0.002** | **~79% lower** (legacy; retiring) |
| Parallel + **3.5 Flash-Lite** | $0.001 | ~$0.004 | **~$0.006** | **~37% lower** |
| Parallel + **3.8 Flash** | $0.001 | ~$0.008 | **~$0.009** | **~5% lower** (similar total, better model) |
| **Perplexity Sonar (low)** | ~$0.005 | ~$0.0045 | **~$0.0095** | baseline |

> **Important:** Gemini **native** web on OpenRouter can be **~$14 / 1K searches** — use **Parallel engine explicitly**, not native-only routing.

| Advantages | Disadvantages |
|------------|----------------|
| **Cheapest search** in our matrix (~80% vs Sonar search line) | OpenRouter account + **credits** |
| Swap **model in `.env` only** | Request needs **`tools`** (server adds this when URL is OpenRouter) |
| Official **domain filter** for AE | Two billing surfaces (OR credits + model tokens) |
| 3.5 Lite balances cost vs 3.8 quality | Must migrate off **2.5 Lite** before Oct 2026 |

---

### 3.5 Other paths mentioned (not full POC)

| Option | Why we did not use as Answer B in the 5-query POC |
|--------|-----------------------------------------------------|
| **Serper** (`google.serper.dev/search`) | **Search API only**, not chat — caused **403** when used as `LLM_CHAT_URL`. |
| **SuperDev API key** | **Not a hosted LLM** — BYOK browser extension; key must come from Groq/OpenRouter/etc. |
| **Plain Perplexity on OpenRouter** (`perplexity/sonar`) | Same product class; **not cheaper** than direct Perplexity. |
| **Sonar + `search_context_size: low`** | Stays on Perplexity; **~40% lower search fee** vs high — cost trim, not vendor removal. |

---

## 4. Side-by-side cost table (one typical AE query)

Assumptions: **~3,000 input tokens**, **~1,500 output tokens**, **one web search** where applicable.

| # | Stack | Est. cost / query | vs Perplexity Sonar (low) | Live web + AE domain | Perplexity-like quality (POC) |
|---|--------|-------------------|----------------------------|----------------------|-------------------------------|
| 1 | **Perplexity Sonar (low)** | **~$0.0095** | baseline (0%) | Yes | Reference |
| 2 | **Perplexity Sonar (high)** | **~$0.0165** | +~74% **more expensive** | Yes | Richer search context |
| 3 | **Groq gpt-oss-120b (chat only)** | **~$0.0014** | **~85% lower** (tokens only) | **No** | **Failed POC (15.6% avg)** |
| 4 | **Groq gpt-oss-20b (chat only)** | **~$0.0008** | **~92% lower** (tokens only) | **No** | Not run; same web gap as 120B |
| 5 | **Groq Compound-mini + AE domain** | **~$0.006–0.007** | **~30–40% lower** | Yes (when available) | Not re-run in final 5-case sheet; **deprecated path** |
| 6 | **OR Parallel + 3.5 Flash-Lite** | **~$0.006** | **~37% lower** | Yes | **Next test recommended** |
| 7 | **OR Parallel + 3.8 Flash** | **~$0.009** | **~5% lower** | Yes | Quality fallback |
| 8 | **OR Parallel + 2.5 Flash-Lite** | **~$0.002** | **~79% lower** | Yes | **Retires Oct 20, 2026** |

**Percent “cheaper”** = `(Sonar_low - Option) / Sonar_low × 100%` on these rough totals.

---

## 5. POC test methodology (`agent_ae_test`)

| Item | Configuration |
|------|----------------|
| **Questions** | **Medical** segment, first **5** from `AE_POC_TestCases (1).xlsx` |
| **Answer A** | Perplexity **`sonar`**, `advancedenergy.com` domain filter |
| **Answer B** | Local AE **`http://localhost:3001`** → **`openai/gpt-oss-120b`** (Groq), **no web** |
| **Judge** | Perplexity **`sonar`** — **context/meaning** score 0–100, PASS if ≥ **70%** |
| **Report** | `reports/medical_gpt_oss_120b_vs_perplexity_5cases.xlsx` |

### Results summary

| Metric | Value |
|--------|--------|
| Cases | 5 |
| PASS | 0 |
| FAIL | 5 |
| ERROR | 0 |
| **Avg context similarity** | **15.6%** |
| Scoring method | `llm_judge_perplexity_context_semantic` |

### Per-question scores

| Test ID | Topic (short) | Score | Verdict |
|---------|----------------|-------|---------|
| 1 | IEC 60601-1 compliant AC-DC supplies | 18% | FAIL |
| 2 | Configurable PSU for infusion pump / monitor | 18% | FAIL |
| 3 | MOPP / MOOP requirements | 18% | FAIL |
| 4 | CF-rated redundant PSU | 12% | FAIL |
| 5 | IEC 60601-1-11 portable / home healthcare | 12% | FAIL |

### What the judge consistently reported

- Reference cites **NCF, SLB, MINT, Excelsys, SL Power**, etc.
- **gpt-oss-120b** answers often cite **LCM, LPP, Paramount** and details **not aligned** with the Perplexity reference → treated as **wrong context / hallucination** without live AE retrieval.

---

## 6. Engineering work done today (implementation)

| Area | Change |
|------|--------|
| **Generic LLM env** | `SUPERDEV_API_KEY`, `LLM_CHAT_URL`, `LLM_MODEL`, `LLM_PROVIDER` |
| **Web + AE domain** | `LLM_WEB_SEARCH=auto`, `LLM_SEARCH_INCLUDE_DOMAINS=advancedenergy.com`; Groq **`search_settings`** + OpenRouter **`openrouter:web_search`** in server payload |
| **Model precedence** | Server uses **`.env` model** over client `"sonar"` (fix for Groq 404) |
| **Test agent** | `ae_client.py` no longer sends hardcoded `model: sonar`; judge uses **Perplexity when `JUDGE_PROVIDER=perplexity`** |
| **Misconfig guard** | Block using Serper URL as chat completions |

---

## 7. Demo talking points (for stakeholders)

1. **We cannot remove Perplexity from the answer path and keep Sonar-quality output using only a cheap chat model** — POC proves it (**15.6% similarity**).
2. **Cost savings require splitting the problem:** cheap **search** (Parallel ~$0.001) + cheap **LLM** (Gemini 3.5 Lite), not “free chat.”
3. **Groq 120B** is excellent for **cost and speed** as **chat**, not as **Perplexity replacement**.
4. **Groq Compound** was the right Groq-shaped answer but **discontinued / high risk** for long-term demos.
5. **Next demo step:** OpenRouter + **Gemini 3.5 Flash-Lite** + Parallel, re-run the **same 5 Medical** tests; if scores &lt; 70%, try **3.8 Flash** (similar total $ to Sonar, better reasoning).
6. **Gemini 2.5 Flash-Lite:** plan migration before **20 Oct 2026**.

---

## 8. Suggested `.env` snippets for next demo

**OpenRouter (recommended next POC):**

```env
LLM_PROVIDER=openai
LLM_API_KEY=sk-or-v1-...
LLM_CHAT_URL=https://openrouter.ai/api/v1/chat/completions
LLM_MODEL=google/gemini-3.5-flash-lite
LLM_WEB_SEARCH=auto
LLM_SEARCH_INCLUDE_DOMAINS=advancedenergy.com
LLM_WEB_SEARCH_ENGINE=parallel
LLM_WEB_SEARCH_PARALLEL_MODE=turbo
```

**Groq chat-only (what failed parity POC):**

```env
LLM_CHAT_URL=https://api.groq.com/openai/v1/chat/completions
LLM_MODEL=openai/gpt-oss-120b
LLM_WEB_SEARCH=off
```

**Groq Compound (historical / if re-enabled on Groq):**

```env
LLM_MODEL=groq/compound-mini
LLM_WEB_SEARCH=auto
LLM_SEARCH_INCLUDE_DOMAINS=advancedenergy.com
```

**Perplexity baseline:**

```env
LLM_PROVIDER=perplexity
PERPLEXITY_API_KEY=pplx-...
```

---

## 9. Document info

| Field | Value |
|-------|--------|
| **Date** | 28 September 2026 |
| **Project paths** | `perplexity/` (AE app), `agent_ae_test/` (comparison agent) |
| **POC artifact** | `agent_ae_test/reports/medical_gpt_oss_120b_vs_perplexity_5cases.xlsx` |
| **Disclaimer** | Dollar figures are **estimates** from public pricing pages; verify in Perplexity, Groq, and OpenRouter consoles before budgeting. |

---

*End of demo brief.*

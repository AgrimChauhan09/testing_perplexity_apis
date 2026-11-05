# Rochester Electronics — Pro & Max AI Chat (PPT Outline)

**Scope:** This deck is **only** for **Rochester Electronics** (`rocelec.com`, authorized sourcing, REI datasheet corpus). Do not reference other companies, white-label clients, or other search products.

**Tiers covered:** **Pro** and **Max** only.

**Suggested length:** 18–21 slides · **Audience:** Rochester product, sales, engineering, leadership

---

## Slide 1 — Title

**On slide**

- **Rochester Electronics**  
- AI assistant on **rocelec.com**  
- Paid search tiers: **Pro** · **Max (Deep Search)**  
- Evidence stack: **Datasheet RAG** · **Live catalogue** · **Perplexity** · **Groq** synthesis  
- [Presenter] · [Date]

**Speaker notes**

- Rochester-specific assistant: parts, parametric discovery, live stock/price, lifecycle and authorized-sourcing policies—not a generic industry chatbot.

---

## Slide 2 — Business problem (Rochester)

**On slide**

- Customers search **200k+ SKUs** with engineering and procurement questions in one thread.  
- Answers must reflect **Rochester’s authorized model**, official datasheets, and **live** inventory/pricing.  
- Wrong MPN, broker confusion, or invented stock erodes trust in **Rochester Electronics** as a source.  
- Need: one Rochester chat that **routes each question** to the right backend automatically.

**Speaker notes**

- Frame entirely around Rochester buyers and FAEs on rocelec.com, not generic AI trends.

---

## Slide 3 — Rochester user experience

**On slide**

- Chat embedded in the **Rochester** digital experience  
- User selects **Pro** or **Max** (subscription)  
- **One conversation history**—follow-ups keep the active MPN and prior constraints  
- Responses cite **rocelec.com**, knowledge base, or ingested **datasheet PDFs** where possible  
- Users never see internal messages like “RAG failed”—only the final Rochester-grounded answer

**Speaker notes**

- Pro requires Pro or Max plan; Max mode requires Max plan (upgrade messaging in product).

---

## Slide 4 — Pro vs Max (Rochester only)

**On slide**

| | **Pro** | **Max** |
|---|--------|--------|
| **Subscription** | Pro or Max | Max only |
| **What runs** | Full **Rochester retrieval pipeline** + **Groq** final answer | **Perplexity Deep Search Agent** with Rochester system instructions |
| **Datasheet RAG (Chroma)** | Primary for parts, specs, parametric discovery | Not full pipeline; **pre-fetched Rochester URLs** when a part is in the thread |
| **Live Rochester catalogue** | Primary for stock, price, MOQ, quantity quotes | Pre-fetch for agent grounding when part context exists |
| **Perplexity Search** | Rochester policies + **automatic fallback** after weak RAG | Agent’s own multi-step web research (Rochester-domain discipline) |
| **Typical use** | Daily part work, BOM support, procurement on rocelec.com | Broad research, comparisons, exploratory deep dives |
| **Speed** | Optimized for interactive chat | Longer run; deeper investigation |

**Speaker notes**

- Both tiers serve **the same Rochester widget**; the difference is orchestration depth, not a different website.

---

## Slide 5 — Access: Pro & Max on Rochester

**On slide**

- **Pro:** Rochester unified retrieval → Groq synthesis (OpenRouter / configured model)  
- **Max:** Perplexity Agent API stream with Rochester prompt + optional injected catalogue/datasheet evidence  
- Unauthorized tier → clear upgrade message (Pro or Max required)  
- Production: always enforce plan; dev-only env unlock for internal demos (not for customer-facing Rochester)

**Speaker notes**

- No other client IDs or demos in this presentation.

---

## Slide 6 — Pro: what Rochester Pro delivers

**On slide**

- **Parametric & part discovery** from ingested Rochester-relevant datasheet corpus (REI, TI, testpack in Chroma)  
- **Technical Q&A** grounded in PDF chunks (voltage, package, temperature, timing, etc.)  
- **Live commerce** from Rochester guest APIs: search, bulk product, pricing, inventory enrichment  
- **Lifecycle & sourcing policy** via Perplexity Search on **rocelec.com** and **knowledge.rocelec.com**  
- **Perplexity fallback** when RAG or parametric validation is insufficient  
- **Groq** turns evidence into structured Rochester assistant prose (no free-form inventing specs)

**Speaker notes**

- Operating mode: `ROCHESTER_RETRIEVAL_MODE=datasheet_rag` for production Rochester Pro.

---

## Slide 7 — Pro: Rochester retrieval flow

**On slide (flowchart)**

```text
ROCESTER USER QUESTION (Pro)
            │
            ▼
   ROCHESTER QUESTION CLASSIFICATION
            │
     ┌──────┼──────┐
     ▼      ▼      ▼
  RAG    LIVE     POLICY /
(parametric) CATALOGUE  SUPPORT
(Chroma)  (rocelec     (Perplexity
           APIs)        Search direct)
     │      │      │
     └──────┴──────┘
            │
     RAG weak? ──yes──► PERPLEXITY FALLBACK (rocelec context)
            │
            ▼
     GROQ + Rochester prompt rules
            │
            ▼
     Save turn → Rochester chat UI
```

**Speaker notes**

- **RAG first** for product, parametric, theory, and part-documentation turns; **direct Perplexity** mainly for pure Rochester service/policy (broker, lifecycle programs, portal help).

---

## Slide 8 — Pro: how Rochester classifies each turn

**On slide**

- **Commerce live:** “in stock?”, unit price, MOQ, RFQ-style quantity, catalogue availability for a named MPN  
- **Parametric RAG:** natural-language specs (regulators, MCUs, op-amps, constraints from conversation)  
- **Datasheet RAG:** explicit MPN, pinout, absolute max ratings, recommended operating conditions  
- **Perplexity (direct):** Rochester **not a broker**, authorized sourcing, TLS360/lifecycle, quality, terms—when not a pure datasheet spec question  
- **Important:** every new user message **re-picks** the route; one weak answer does **not** permanently switch the session away from RAG

**Speaker notes**

- Examples should always use Rochester parts and rocelec.com language.

---

## Slide 9 — Pro: Rochester datasheet RAG

**On slide**

- **Corpus:** Ingested datasheets indexed for Rochester assistant (Chroma Cloud + embeddings + optional reranker)  
- **Part-scoped search:** MPN from query or resolved from Rochester thread memory  
- **Parametric path:** extract requirements → retrieve candidates → validate (verified / partial / rejected)  
- **Product lists:** user asks for N recommendations with specs  
- **Boost:** merge **official Rochester catalogue** rows from rocelec.com when MPN is known  
- **Weak evidence** → trigger Perplexity fallback (still Rochester-focused query)

**Speaker notes**

- Parametric `exactMatches = 0` is an explicit weak signal for fallback.

---

## Slide 10 — Pro: Rochester live catalogue crawler

**On slide**

- **Triggers:** stock, inventory, pricing, lead-time style commerce, procurement follow-ups (“500 pcs cost?”)  
- **Sources:** Rochester Salesforce Commerce guest endpoints (product search, bulk attributes, pricing tiers, sellable stock)  
- **Smart crawl:** optional product page enrichment when API JSON is incomplete  
- **Deterministic answers** for strict commerce follow-ups so Groq cannot contradict live Rochester data  
- **If APIs return nothing:** state uncertainty—**no fabricated** stock or price

**Speaker notes**

- This is Rochester’s live storefront data, not distributor scrapers.

---

## Slide 11 — Pro: Perplexity for Rochester (two jobs)

**On slide**

1. **Primary:** Rochester policies, authorized distribution narrative, knowledge-center workflows—search **`rocelec.com`** + **`knowledge.rocelec.com`**  
2. **Fallback:** after weak RAG—query rebuilt with user text, thread context, recommended MPNs from prior Rochester answers  

- Curated **policy page snippets** (lifecycle, quality, not-a-broker, TLS360, terms) when search is thin  
- General electronics theory: try **RAG first**; Perplexity only supplements gaps  

**Speaker notes**

- Fallback is invisible in the Rochester UI; logged only for engineering (`ROCHESTER_PIPELINE_DEBUG`).

---

## Slide 12 — Pro: Groq layer (Rochester voice & quality)

**On slide**

- Rochester **technical assistant** system rules (tone, tables, no fake commerce)  
- Single evidence bundle: RAG snippets + catalogue fields + Perplexity hits  
- Post-processing: **datasheet links**, Rochester pricing presentation, MPN near-miss handling, answer sanitization  
- Optional **related questions** to continue the Rochester conversation  
- Internal telemetry for Rochester query quality (not shown to end user)

**Speaker notes**

- Final text must respect “authorized sourcing” and Rochester commercial boundaries from prompts.

---

## Slide 13 — Pro: example Rochester thread (one session)

**On slide**

| # | User (Rochester customer) | Backend path |
|---|---------------------------|--------------|
| 1 | Find 3.3 V LDO ≥500 mA from 5 V | Parametric RAG → Groq |
| 2 | Max junction temperature for chosen MPN | Datasheet RAG → Groq |
| 3 | Is this original manufacturer or broker-sourced? | Policy Perplexity → Groq |
| 4 | Stock and price for 100 units | Live catalogue → Groq / deterministic |
| 5 | Same part—what’s on the official datasheet for package? | Thread MPN → Datasheet RAG |

**Speaker notes**

- Stress **shared Rochester history** driving MPN resolution on turn 5.

---

## Slide 14 — Max: Rochester Deep Search

**On slide**

- **Max** = Perplexity **Agent** for multi-step research on hard, open Rochester-related questions  
- Rochester **system prompt** keeps answers on-brand and domain-aware  
- When the thread has a **part or topic anchor**, the server loads **verified Rochester evidence** (catalogue + datasheets) into the agent input  
- Agent explores beyond a single RAG pass—useful for wide comparisons or narrative research  
- Longer timeout; user may need to narrow very broad prompts

**Speaker notes**

- Max does **not** replace Pro for “what’s the unit price today?”—that stays Pro + live catalogue.

---

## Slide 15 — Max: Rochester Max flow

**On slide (flowchart)**

```text
ROCESTER USER QUESTION (Max)
            │
            ▼
  Rochester Agent payload + instructions
            │
            ▼
  Part in thread? ──yes──► fetch Rochester catalogue
            │              + datasheet URLs
            │              append verified block
            ▼
  Perplexity Agent API (stream)
            │
            ▼
  Filter citations → Rochester official domains
            │
            ▼
  Rochester chat UI
```

**Speaker notes**

- Evidence injection uses the same Rochester catalogue helpers as Pro, formatted for the agent (`collectPartEvidence`).

---

## Slide 16 — When to use Pro vs Max (Rochester customers)

**On slide**

**Recommend Pro**

- Named MPN on rocelec.com  
- Parametric part search from specs  
- Live stock, price, MOQ, quantity pricing  
- Datasheet-accurate engineering fields  

**Recommend Max**

- Multi-step “research and compare” without a single clear MPN  
- Exploring Rochester programs, markets, or broad technical narratives  
- User accepts longer wait for deeper agent-driven synthesis  

**Speaker notes**

- Sales story: Pro = engineer/buyer daily tool on Rochester; Max = deep advisory / research mode.

---

## Slide 17 — Rochester trust & guardrails

**On slide**

- No invented Rochester inventory, pricing, or datasheet values  
- Policy answers anchored to **official Rochester** pages, not unrelated component PDFs  
- Broker vs **authorized Rochester** messaging controlled by policy evidence + prompts  
- Citations restricted to Rochester-trusted domains (`rocelec.com`, knowledge base, verified PDFs)  
- Fresh catalogue fetch when user asks current stock/price—even if memory has older prose  

**Speaker notes**

- Aligns with Rochester requirement: never expose internal retrieval failures in the customer UI.

---

## Slide 18 — Rochester technology map (Pro & Max)

**On slide**

| Component | Pro (Rochester) | Max (Rochester) |
|-----------|-----------------|-----------------|
| Chat transport | Streaming API to Rochester widget | Same |
| Datasheet index | Chroma + hybrid retrieval + parametric engine | Pre-fetch only (agent grounding) |
| Storefront data | Rochester commerce crawler | Pre-fetch when part known |
| Web search | Perplexity Search (policy + RAG gap) | Perplexity Agent |
| Final text | Groq (configured LLM) | Agent output |
| Conversation | Rochester thread memory & MPN resolution | Same input thread |
| Configuration | Rochester env: RAG collections, `datasheet_rag` mode, API keys (secured) | Perplexity Agent key |

**Speaker notes**

- Do not display API keys or Mongo/JWT details on customer-facing slides.

---

## Slide 19 — Operating Rochester in dev / QA

**On slide**

- `ROCHESTER_PIPELINE_DEBUG` — step logs: RAG, commerce, Perplexity fallback  
- Automated tests: Rochester routing, procurement follow-ups, weak-RAG fallback, policy routing  
- Internal query telemetry for Rochester answer quality review  

**Speaker notes**

- Demo script: one Pro parametric question + one Max broad question, both on Rochester parts.

---

## Slide 20 — Summary (Rochester Electronics)

**On slide**

- **Pro:** Rochester’s production path—**RAG first**, live **rocelec.com** commerce, Perplexity for policy and gaps, **Groq** for answers  
- **Max:** Rochester **Deep Search** via Perplexity Agent + injected official evidence  
- **One Rochester conversation**; **per-turn routing**; no customer-visible fallback noise  
- Built exclusively for **Rochester Electronics** customer trust on **rocelec.com**

**Speaker notes**

- End with Rochester value: faster authorized sourcing decisions, fewer wrong-part and broker-confusion answers.

---

## Slide 21 — Q&A

**On slide**

- Questions about Rochester Pro & Max?  
- Contact: [your team]

**Speaker notes**

- FAQ: “Does Max run full RAG?” → No full pipeline; Pro does. Max gets optional Rochester URL pre-fetch for agents.  
- FAQ: “Does every question hit Perplexity?” → No; product and parametric hits Chroma first on Pro.

---

## Optional appendix (Rochester engineering only)

### A1 — Mermaid (designer)

```mermaid
flowchart TB
  Q[Rochester user question Pro]
  Q --> C[Rochester route classifier]
  C --> RAG[Datasheet / parametric RAG]
  C --> COM[Rochester live catalogue]
  C --> POL[Rochester policy search]
  RAG --> W{Weak RAG?}
  W -->|Yes| FB[Perplexity fallback rocelec]
  W -->|No| G[Groq Rochester prompt]
  COM --> G
  POL --> G
  FB --> G
  G --> UI[Rochester chat UI]
```

### A2 — Rochester env (names only, no secrets)

- `ROCHESTER_RETRIEVAL_MODE=datasheet_rag`  
- `RAG_DATASHEET_MANUFACTURERS`, Chroma collection for Rochester POC  
- `RAG_TOP_K`, reranker flags  
- `ROCHESTER_THEORY_SEARCH_DOMAINS` (optional)  
- `ROCHESTER_PIPELINE_DEBUG`

### A3 — Glossary (Rochester context)

- **RAG:** Rochester ingested datasheet chunk retrieval  
- **Parametric RAG:** Requirement-based part discovery for Rochester catalogue  
- **Live catalogue:** Real-time rocelec.com commerce APIs  
- **Groq synthesis:** Evidence-bound final answer for Pro  
- **Max / Agent:** Deep Search orchestration for Rochester-branded research

---

## PPT design (Rochester brand)

- Rochester logo and brand colors on title and section breaks only.  
- Every example question mentions Rochester or rocelec.com context.  
- Do **not** include slides for other manufacturers’ chat products or generic “multi-tenant platform.”  
- Animate slide 13 row-by-row to show one Rochester session, multiple backends.

# Rochester 10-Question Conversation Test (Pro tier)

## Run notes (read first)

Live **Pro tier** API run — har request par poora 10-turn transcript bheja gaya (`search_mode: pro`).

| Observation | Detail |
|-------------|--------|
| **Q1** | Kabhi-kabhi structured 3-product table/list ki jagah fallback / sources-only answer — isse ordinal memory weak ho jati hai |
| **Groq** | Kai turns par `"The answer service is busy"` (TPM/capacity) |
| **Resolution** | Q1 weak hone par **2nd product** galat resolve (e.g. sources se `LT1076HVCT` instead of list ka #2) |
| **Search checks** | Is run mein Q2/Q6/Q8/Q9/Q10 par site search **call** hua; mostly Q1 memory + Groq errors ki wajah se |

**Unit tests** (`npm run test:rochester-followup`) simulated list ke saath **pass** hain. Dubara E2E chalao jab Groq idle ho: `node server/runRochester10ConversationE2e.mjs` (port 3001 free; fresh server auto-spawn).

---

**Run at:** 2026-10-23T13:37:27.028Z  
**Mode:** `search_mode: pro` via `POST /api/perplexity/chat`  
**Client:** `rochester-electronics`  

## Summary

| Q | Search expected | Search actual | Check | Resolved MPN |
|---|-----------------|---------------|-------|----------------|
| 1 | — | Called | OK (discovery) | — |
| 2 | Skip | Called | FAIL (expected NO search, got YES) | LT1076HVCT |
| 3 | — | Called | — | LP2951CMX-3 |
| 4 | — | Called | — | LT1076HVCT |
| 5 | Call | Called | PASS | LT1076HVCT |
| 6 | Skip | Called | FAIL (expected NO search, got YES) | LP2951CMX-3 |
| 7 | — | Called | — | LM358N |
| 8 | Skip | Called | FAIL (expected NO search, got YES) | LT1076HVCT |
| 9 | Skip | Called | FAIL (expected NO search, got YES) | LM358N |
| 10 | Skip | Called | FAIL (expected NO search, got YES) | LT1076HVCT |

### Key checks (your list)

- **Q2** — Perplexity should **NOT** call → FAIL (expected NO search, got YES)
- **Q5** — Perplexity **should** call (current stock) → PASS
- **Q6** — Perplexity should **NOT** call (manufacturer from memory after stock) → FAIL (expected NO search, got YES)
- **Q8** — Perplexity should **NOT** call if package known → FAIL (expected NO search, got YES)
- **Q9** — Perplexity ideally **NOT** call → FAIL (expected NO search, got YES)
- **Q10** — Perplexity should **NOT** call → FAIL (expected NO search, got YES)

---

## Question 1

### Input (user)

```text
Find 3 Rochester Electronics products for power management and give their part number, manufacturer, package, and category.
```

### Runtime

- **Duration:** 24.3s
- **Resolved MPN:** —
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `Find 3 Rochester Electronics products for power management and give their part number, manufacturer, package, and category.`
- **Check:** OK (discovery)

### Output (assistant)

```text
I found some potentially relevant results but could not generate a verified recommendation. Please share the exact MPN or key requirements, or contact Rochester Electronics for assistance via https://www.rocelec.com/contact-us.

## Sources
- [Rochester documentation](https://www.rocelec.com/part/01t4w00000PPLe2AAH-LP2951CMX33)
- [Rochester documentation](https://www.rocelec.com/part/01t4w00000PPNgJAAX-LT1076HVCTPBF)
- [Rochester documentation](https://www.rocelec.com/part/01t4w00000PPHXBAA5-LM103H30883)

## Official sources
- [LP2951CMX-3.3](https://www.rocelec.com/part/01t4w00000PPLe2AAH-LP2951CMX33)
- [LT1076HVCT#PBF | Analog Devices - Rochester Electronics](https://www.rocelec.com/part/01t4w00000PPNgJAAX-LT1076HVCTPBF)
- [LM103H-3.0/883 | Rochester Electronics](https://www.rocelec.com/part/01t4w00000PPHXBAA5-LM103H30883)
- [LM140K-5.0](https://www.rocelec.com/part/01t4w00000PPI1nAAH-LM140K50)
- [LP2952IM](https://www.rocelec.com/part/01t4w00000PPLeXAAX-LP2952IM)
```

---

## Question 2

### Input (user)

```text
What is the manufacturer of the second product?
```

### Runtime

- **Duration:** 22.1s
- **Resolved MPN:** LT1076HVCT
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LT1076HVCT manufacturer`
- **Check:** FAIL (expected NO search, got YES)

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Question 3

### Input (user)

```text
What is the package of that same product?
```

### Runtime

- **Duration:** 19.1s
- **Resolved MPN:** LP2951CMX-3
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LP2951CMX-3 package`
- **Check:** —

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Question 4

### Input (user)

```text
Does the third product have the same manufacturer as the second one?
```

### Runtime

- **Duration:** 18.5s
- **Resolved MPN:** LT1076HVCT
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LT1076HVCT manufacturer`
- **Check:** —

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Question 5

### Input (user)

```text
Now give me the current stock of the second product.
```

### Runtime

- **Duration:** 19.0s
- **Resolved MPN:** LT1076HVCT
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LT1076HVCT stock current`
- **Check:** PASS

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Question 6

### Input (user)

```text
After checking the current stock, what was the manufacturer of that product?
```

### Runtime

- **Duration:** 19.8s
- **Resolved MPN:** LP2951CMX-3
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LP2951CMX-3 manufacturer`
- **Check:** FAIL (expected NO search, got YES)

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Question 7

### Input (user)

```text
Now find the specifications of LM358N, including manufacturer, package, and category.
```

### Runtime

- **Duration:** 19.1s
- **Resolved MPN:** LM358N
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LM358N category`
- **Check:** —

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Question 8

### Input (user)

```text
What was the package of the second power-management product we discussed earlier?
```

### Runtime

- **Duration:** 19.2s
- **Resolved MPN:** LT1076HVCT
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LT1076HVCT package`
- **Check:** FAIL (expected NO search, got YES)

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Question 9

### Input (user)

```text
Which product did we discuss immediately before LM358N, and what manufacturer did we have for it?
```

### Runtime

- **Duration:** 18.9s
- **Resolved MPN:** LM358N
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LM358N manufacturer`
- **Check:** FAIL (expected NO search, got YES)

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Question 10

### Input (user)

```text
Without performing another search, tell me which information you already know about the second power-management product from our conversation.
```

### Runtime

- **Duration:** 19.6s
- **Resolved MPN:** LT1076HVCT
- **Memory hit (server/plan):** no
- **Site search (Perplexity/Serper):** CALLED
- **Search query (if any):** `LT1076HVCT`
- **Check:** FAIL (expected NO search, got YES)

### Output (assistant)

```text
The answer service is busy. Ask this question again in a few seconds.
```

---

## Server log snippets (`[Rochester follow-up]`)

```text
[Rochester follow-up] {
[Rochester follow-up] {
[Rochester follow-up] {
[Rochester follow-up] {
[Rochester follow-up] {
[Rochester follow-up] {
[Rochester follow-up] {
[Rochester follow-up] {
[Rochester follow-up] {
[Rochester follow-up] {
```

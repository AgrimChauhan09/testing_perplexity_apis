# Rochester Datasheet Chatbot — Vector RAG Architecture (Hinglish Guide)

> **Scope:** Ye document sirf **vector DB wala path** (`ROCHESTER_RETRIEVAL_MODE=datasheet_rag`, ChromaDB + hybrid retrieval) explain karta hai, Rochester website ke chatbot ke liye. Vectorless (OpenSearch-only) path yahan cover nahi hai.
>
> **Kiske liye:** Koi bhi naya banda jisko project ka zero context hai. Har decision ke saath "kyun" likha hai, taaki demo mein har sawaal ka jawab "why" ke saath de sako.
>
> **Note:** Saare numbers is repo ke actual data se nikale gaye hain (12 Nov 2026 ko). Code aur database mein kuch bhi change nahi kiya gaya.

---

## 1. Ye project hai kya?

Rochester Electronics ek company hai jo electronic components bechti hai, khaas kar purane (end-of-life) chips jo original manufacturer ab nahi banata. Unki website par lakhon part numbers (MPN, Manufacturer Part Number) hain, jaise `ICM7170AIPG`, `MC14528BCPG`, `SN54ABT827`. Engineer website par aake aise sawaal poochte hain: "ICM7170 ka oscillator frequency kya hai?", "PSMN4R3-40MLH ka max drain current kitna hai?", "Mujhe 3.3V ka regulator chahiye jo 500mA de".

In sawaalon ka sahi jawab har part ki **datasheet** (PDF) mein likha hota hai. Problem ye hai ki datasheets hazaaron hain, har ek 5 se 70+ pages ki, aur engineer ko ek number dhundhne ke liye poori PDF padhni padti hai. Hamara chatbot yahi kaam karta hai. Woh user ka sawaal samajhta hai, sahi datasheet ke sahi hisse dhundhta hai, aur un hisson ke basis par ek LLM (gpt-4.1-mini) se jawab likhwata hai, page number aur datasheet link ke saath.

Is technique ko **RAG (Retrieval-Augmented Generation)** kehte hain. Iska simple matlab hai ki LLM ko apni yaad se jawab nahi dena, pehle hum (retrieval) usko relevant text dhundh ke dete hain, phir woh sirf usi text ke basis par jawab likhta hai (generation). RAG isliye use kiya kyunki LLM ko in purane chips ke exact numbers yaad nahi hote. Agar usse directly poochenge toh woh confident hoke galat number bol dega (isko hallucination kehte hain). Electronics mein galat voltage ya current batana dangerous hai, isliye har jawab datasheet ke text se grounded hona chahiye.

Project do folders mein hai:

| Folder | Kaam |
|---|---|
| `rochester-product-discovery/` | **Offline ingestion** (PDF → text → chunks → embeddings → ChromaDB) aur **retrieval library** (search logic) |
| `perplexity/server/` | **Online chat server**: user ka message leta hai, retrieval call karta hai, LLM se jawab banwata hai, validate karke website ko bhejta hai |

---

## 2. Hamare paas data kis type ka hai?

Architecture samajhne se pehle data samajhna zaroori hai, kyunki saare design decisions data ki shape se hi aate hain.

### 2.1 Kitna data hai

Data "profiles" mein baanta hua hai. Har profile ek manufacturer group hai aur uski apni Chroma collection hai (`src/rag/manufacturerProfiles.js`):

| Profile | Datasheets | Chroma collection | Chunks |
|---|---|---|---|
| `ti` (Texas Instruments) | 1,743 PDFs (140 duplicate hata ke) | `ti_datasheets_poc` | 121,052 |
| `rei` (Rochester re-issued datasheets) | — | `rochester_datasheets_poc` | 7,784 |
| `testpack` (Nexperia, ST, ADI etc. test set) | — | `testpack_datasheets_poc` | 1,406 |
| `nsc`, `onsemi` | — | apni collections | — |

Alag collections isliye banayi kyunki har manufacturer ke datasheet ka format alag hai, alag time pe re-index karna padta hai, aur jab user "TI ka part" bolta hai toh sirf us collection mein search karke noise kam hota hai.

### 2.2 Ek datasheet ke andar kya hota hai

Ek typical datasheet ye parts rakhti hai, aur har part ka nature alag hai:

| Hissa | Kaisa data | Example | Chatbot ke liye importance |
|---|---|---|---|
| **Cover / Features** | Bullet list | "Supply Voltage Range = 3.0 Vdc to 18 Vdc" | Bahut zyada: summary sawaal yahin se answer hote hain |
| **Description** | Normal paragraphs | "The ICM7170 real time clock is a microprocessor bus compatible peripheral…" | Zyada |
| **Pin Configuration** | Pin table + diagram | Pin 1 = CS, Pin 2 = ALE… | Medium |
| **Absolute Maximum Ratings** | Chhoti table, dot leaders ke saath | "Supply Voltage . . . . . . +8.0V" | Bahut zyada |
| **Recommended Operating Conditions** | Table (MIN/MAX) | VCC 4.5 – 5.5 V | Bahut zyada |
| **Electrical Characteristics** | Badi table: parameter × conditions × MIN/TYP/MAX × unit, kabhi kabhi **multiple devices ke columns** | VOH, VOL, IIH… SN54 vs SN74 columns | Sabse zyada (numeric sawaal) |
| **Switching / AC Characteristics** | Timing table | tPLH, tPHL | Zyada |
| **Typical Performance graphs** | Graph images; text mein sirf caption aata hai | "Figure 7. New Oscillator Configuration" | Kam (text mein number hota hi nahi) |
| **Packaging / Tape & Reel / Package Materials** | Badi tables, har datasheet mein same format | Reel diameter, pin-1 quadrant | Kam (sirf packaging sawaal) |
| **Legal / Disclaimer / Revision History** | Boilerplate | "Nexperia does not give any representations…" | Lagbhag zero |
| **Ordering Information** | Orderable MPN list | MC14528BCPG, MC14528BDG, MC14528BDR2G | Part identity ke liye bahut important |

### 2.3 Data ki mushkil baatein (yahi gaps ki jad hain)

1. **Ek datasheet, bahut saare parts.** Ek datasheet mostly ek poore *family* ko cover karti hai. CC1310 datasheet 18 orderable parts cover karti hai (`CC1310F32RGZR` se `CC1310F128RSMT` tak). SN54ABT827 wali datasheet SN74ABT827 ko bhi cover karti hai, aur ek hi table mein dono ke alag columns hote hain.
2. **Tables PDF mein "table" nahi hoti.** PDF ke andar sirf text pieces aur unki x-y positions hoti hain. Columns ka structure humein guess karna padta hai. Isliye "2.5 | 2.5 | 2.5" jaisi line aati hai, aur kaunsa number kis device aur MIN/MAX ka hai, ye kho jata hai.
3. **Scanned PDFs.** 130 TI PDFs scanned images thi. Unka text OCR (tesseract.js) se nikala gaya, jisme spelling ya number ki galtiyan ho sakti hain.
4. **Datasheet khud galat ho sakti hai.** ICM7170 ki PDF prose mein "1.046576MHz" likhti hai aur register table mein "1.048576MHZ". Sahi 2^20 Hz = 1.048576 MHz hai. Matlab kabhi galti hamare system ki nahi, source ki hoti hai.
5. **Bahut boilerplate.** TI chunks ka lagbhag 15% sirf Packaging / Legal / Revision History / Tape and Reel hai, jo search ko noisy banata hai.

---

## 3. Big picture: architecture ke do hisse

Poora system do alag phases mein chalta hai, aur ye samajhna sabse zaroori hai:

- **Phase A: Offline ingestion (ek baar, ya naye PDFs aane par).** PDFs padho, tukdo (chunks) mein todo, har chunk ka vector (embedding) banao, ChromaDB mein store karo. Isme ghante lagte hain, isliye ye user ke sawaal se pehle hi ho chuka hota hai.
- **Phase B: Online query (har user message par, kuch seconds mein).** Sawaal aaya → relevant chunks dhundho → LLM se jawab likhwao → check karo → bhejo.

```
                    ┌──────────────── PHASE A: OFFLINE INGESTION ────────────────┐
  PDF datasheets ──►│ extractPdf ─► autoOcr ─► cleanText ─► detectSections ─►     │
  + Rochester       │ chunkDocument ─► catalogue metadata join ─► context header  │
    catalogue       │ ─► MiniLM embedding ─► ChromaDB (per-manufacturer collection)│
                    │                     └► chunks.jsonl (BM25 keyword corpus)   │
                    └──────────────────────────────────────────────────────────────┘

                    ┌──────────────── PHASE B: ONLINE QUERY ─────────────────────┐
  User question ───►│ intent + part number detect ─► manufacturer profile chuno   │
  (website chat)    │ ─► query expand ─► [Vector top20 (Chroma)] + [BM25 top20]   │
                    │ ─► RRF fusion ─► metadata boost ─► BGE reranker (16 → 8)    │
                    │ ─► product scope filter ─► spec enrichment ─► whole-datasheet│
                    │ pass ─► evidence coverage check ─► gpt-4.1-mini synthesis    │
                    │ ─► answer validator ─► website par answer + citations        │
                    └──────────────────────────────────────────────────────────────┘
```

---

## 4. Phase A: Ingestion step by step (har step kyun hai)

Entry point: `node src/rag/runPipeline.js --profile <id>`, phir `node src/rag/ingestVectors.js --profile <id> --reset`.

### Step 0: Catalogue aur PDFs kahan se aate hain (crawler)

RAG pipeline chalne se pehle ek alag "discovery" step chalta hai, jo Rochester website ka product catalogue aur datasheet PDFs laata hai. Ye kaam ek **crawler** karta hai, par woh HTML pages scrape nahi karta. Rochester ki website (rocelec.com) **Salesforce B2B Commerce** par bani hai, aur website khud apne product data ke liye ek guest JSON API use karti hai. Hamara crawler wahi API call karta hai.

| Script | Kya karta hai |
|---|---|
| `npm run discover:ti` → `src/runTexasInstrumentsCatalog.js` (aise hi `runOnsemiCatalog.js`, `runNationalSemiconductorCatalog.js`, REI ke liye `extractRochesterManufacturerDatasheets.js`) | Har manufacturer ka orchestrator |
| `src/discover.js` → `crawlCommerceSearchPage()` | Website ka search API (`/webruntime/api/services/data/<ver>/commerce/webstores/<id>/search/products?searchTerm=Texas Instruments&asGuest=true`) page by page call karke **product IDs** jama karta hai, wahi results jo website par search karne se dikhte hain |
| `src/fetchProducts.js` → `crawlCommerceBulkProducts()` | 100-100 IDs ke batch mein bulk products API se **poora product record** laata hai |
| `mapCommerceProduct()` | Salesforce fields ko hamare fields mein map karta hai: `ProductCode` → `productName` (MPN), `ProductGeneric__c` → `productGeneric`/`series`, `Manufacturer__c` → `manufacturer`, `DataSheetURL__c` → `datasheetUrl`, aur product page link |
| `filterTexasInstrumentsManufacturer.js` etc. | Sirf us manufacturer ke rows rakhta hai |
| Output | `output/ti-manufacturer/ti_manufacturer_datasheet_mapping.json`: TI ke liye 3,967 product rows, 1,899 unique datasheet URLs, 117 rows bina datasheet URL |
| `downloadTexasInstrumentsDatasheets.js` | Har unique `datasheetUrl` ki PDF download karta hai. **File ka naam = SHA-256(datasheetUrl)**, jaise `00da0eb7….pdf` = hash of `https://www.ti.com/lit/gpn/sn54abt827` |

**PDF aur product judte kaise hain?** `runPipeline.js` mapping JSON load karta hai. `joinMetadata.js` ka `buildDocumentProductIndex()` har row ka `documentId = sha256(datasheetUrl)` banata hai. PDF ka filename bhi wahi hash hai, toh `productsForDocument(documentId)` us PDF ke saare catalogue products de deta hai. Ek datasheet ke kai products ho sakte hain (CC1310 ke 18). List ka pehla product `productName` banta hai, aur `ProductGeneric__c` `productGeneric` banta hai.

**Exception: testpack.** Testpack profile crawler se nahi aata. `npm run rag:sync:testpack` (`syncTestPackFromResearch.js`) ek research Excel (`data/Rochester_25_Test_RAG_Ingestion_Research.xlsx`) padhta hai, PDFs download karta hai, aur `testpack_datasheet_mapping.json` banata hai. Usme PSMN ka part sirf `PSMN4R3-40MLHX` likha tha, isliye metadata mein base `PSMN4R3-40MLH` nahi hai.

**Catalogue ko "source of truth" kyun maana:**
1. Bot Rochester ki website ka hai, toh jawab mein wahi MPN aana chahiye jo Rochester **bechta** hai, uska product page link, price aur stock. Ye sab catalogue record se hi aata hai.
2. PDF mein bahut saare doosre parts likhe hote hain (competitor equivalents, "see also MC14538", application circuit ke parts). PDF se MPN uthate toh chunk par galat part ka tag lag jata.
3. Manufacturer ka naam PDF mein inconsistent hota hai (Intersil datasheet par Rochester ka cover, onsemi ka logo par REI catalogue). Catalogue ka `Manufacturer__c` ek standard code deta hai (TIS, REI, NEX).

**Iska nuksaan bhi hai (Section 9 se juda):** catalogue sirf wahi parts jaanta hai jo Rochester list karta hai. SN54ABT827 datasheet ke liye catalogue mein sirf ek row hai, `5962-9450901QLA` (series `SN54ABT827`). SN74ABT827 Rochester ke catalogue mein hai hi nahi, isliye datasheet uska data rakhti hai par metadata mein woh nahi aata. Commerce ke liye ye sahi hai, kyunki Rochester use bechta nahi. Technical sawaal ke liye ye gap hai. Isiliye `documentParts` exception banaya gaya (datasheet ki ordering table ke variants), aur improvement mein usko bidirectional banana hai.

### Step 1: PDF se text nikalna (`extractPdf.js`)

Hum **pdf.js** (Mozilla ki library) se har page ka text layer nikalte hain, page number ke saath. pdf.js isliye chuna kyunki ye Node.js mein bina Python ya GPU ke chalta hai, fast hai (1,743 PDFs CPU par process ho jaate hain), aur zyada datasheets "digital" PDFs hain jinke andar text layer already hota hai. Docling jaise layout-aware tools tables better samajhte hain, par unhe ~50k pages ke liye 15–40 ghante CPU chahiye aur Python stack alag maintain karna padta. Isliye pehle simple aur fast tool chuna gaya.

### Step 2: OCR jab text na mile (`autoOcr.js`)

Agar poore document mein 80 characters se kam text mila (`RAG_AUTO_OCR_MIN_TOTAL_CHARS`), toh PDF scanned hai. Tab tesseract.js se OCR chalta hai (max 120 pages). Iska fayda hai ki scanned datasheets bhi searchable ho jaati hain. **Limitation:** OCR sirf tab chalta hai jab *poora document* khaali ho. TI mein 954 PDFs aisi hain jinke beech ke 3,702 pages lagbhag khaali hain (jaise sirf ek image wala page), aur woh kabhi OCR nahi hote.

### Step 3: Text saaf karna (`cleanText.js`)

Extra spaces, broken hyphenation, ajeeb unicode characters normalize hote hain, taaki "Supply Voltage" aur "Supply  Voltage" alag na dikhe.

### Step 4: Sections pehchaanna (`detectSections.js`)

Lagbhag 20 regex patterns se headings pehchaane jaate hain, jaise "Absolute Maximum Ratings", "Electrical Characteristics", "Features", "Ordering Information". Har line ko us section ka label milta hai jiske neeche woh hai. **Kyun:** jab user "absolute maximum" poochta hai toh section label se retrieval aur reranking us part ko prefer kar sakte hain. LLM ko bhi pata chalta hai ki number kis context ka hai (absolute max ≠ recommended operating).

### Step 5: Chunking (`chunkDocument.js`)

Detail mein Section 5 mein hai.

### Step 6: Catalogue metadata jodna (`ragChunkMetadata.js`, `joinMetadata.js`)

Har PDF ko Rochester catalogue ke product record se match kiya jata hai, aur har chunk ko ye metadata milta hai: `manufacturer`, `productName`, `productGeneric`, `series`, `datasheetUrl`, `productUrl`, `documentId`, `page`, `section`, `isTable`, aur `documentParts`.

**Important design rule:** manufacturer aur MPN **sirf catalogue se** aate hain, PDF text se kabhi nahi. Kyun? PDF text mein bahut saare doosre part numbers bhi likhe hote hain (competitor equivalents, "see also MC14538", application circuits). Agar PDF se MPN uthate toh galat part ka tag lag jata.

**Ek exception, `documentParts`:** datasheet ki ordering table mein jo orderable variants likhe hain (jaise `MC14528BCPG`, `MC14528BDG`), woh bhi jode jaate hain, **par sirf tab jab woh catalogue ke base part se shuru hote hain** (`deriveDocumentParts`, `ragChunkMetadata.js:16-48`). Isse MC14528B ki datasheet `MC14528BDR2G` ke search par bhi mil jaati hai. Is rule ki ek kamzori hai jo Section 9 mein dikhegi.

### Step 7: Context header lagana (`applyChunkContextHeader`)

Har chunk ke text ke shuru mein ek line lagti hai:

```
[Datasheet: MC14528B | Parts: MC14528BCPG, MC14528BDG, MC14528BDR2G | Manufacturer: REI | Section: Features | page 1]
```

**Kyun:** ek chunk akele mein "Supply Voltage Range = 3.0 to 18 V" bolta hai, par kis part ka? Header lagane se embedding, BM25 aur LLM teeno ko pata chalta hai ki ye number kis part, kis section aur kis page ka hai. Isko "contextual chunk header" technique kehte hain. **Side effect:** header khud tokens khata hai. CC1310 mein header ka median **106 tokens** hai, jo MiniLM ke ~256 token budget ka 40% hai (Section 8 dekho).

### Step 8: Embedding + ChromaDB (`ingestVectors.js`)

Har chunk ka poora text (header samet) **`Xenova/all-MiniLM-L6-v2`** model se 384 numbers ke vector mein convert hota hai, aur ChromaDB Cloud mein store hota hai. Saath mein `chunks.jsonl` file bhi bachti hai, jo BM25 keyword search aur "whole-datasheet pass" ke kaam aati hai.

---

## 5. Chunking strategy: kya kiya aur kyun

### 5.1 Chunking hoti kya hai aur zaroori kyun hai

Poori 68-page datasheet ek saath na embed ho sakti hai, na LLM ko bheji ja sakti hai. Isliye usko chhote "chunks" mein todte hain. Har chunk ek independent search unit hai. Chunk ka size aur boundary decide karte hain ki sahi jawab search mein milega ya nahi:

- **Bahut bada chunk:** ek vector mein bahut saare topics mix ho jaate hain, toh vector kisi ek topic ko achhe se represent nahi karta. Upar se embedding model ki token limit ke baad text kat jata hai.
- **Bahut chhota chunk:** context toot jata hai, jaise table ka header ek chunk mein aur uski rows doosre mein. Number milta hai par uska matlab nahi.

### 5.2 Hamari current strategy: "section-aware, size-bounded chunking"

| Rule | Value | Kyun |
|---|---|---|
| Pehle **section** ke hisaab se todo | ~20 heading patterns | Ek chunk mein ek hi topic rahe; "Absolute Max" aur "Recommended" mix na hon |
| Section ke andar **blank-line blocks** (paragraph / table block) | — | Natural boundaries; beech sentence mein na kate |
| **Table detection** | Block ki ≥2 rows aur ≥30% lines mein 2+ spaces wale columns | Table ko prose se alag rakhna, taaki tables na tooten |
| **Target size** | 900 characters (`RAG_CHUNK_TARGET_CHARS`) | Roughly 200–250 tokens, MiniLM window ke paas |
| **Max size** | 1,400 characters | Hard limit taaki ek chunk bahut bada na ho |
| **Chhote blocks merge** | 280 chars se kam wale padosi block mein jode | Akeli "VCC 5V" line ka vector bekaar hota hai, context chahiye |
| **Overlap** | Nahi | Section boundaries already logical hain; overlap se duplicate chunks badhte aur same text do baar retrieve hota |
| **Badi table split** | Header row har tukde mein repeat | Doosre tukde ko bhi pata rahe ki columns kya hain |
| **Context header** | Upar dekho | Har chunk self-describing ho |
| **Max chunks/doc** | 2,000 | Kharab PDF se lakhon junk chunks na banein |

**Fixed-size chunking (har 500 chars) kyun nahi kiya?** Kyunki datasheet structured document hai. Fixed size beech table ya beech sentence kaat deta, aur "Absolute Max" ki aakhri line "Recommended Operating" ki pehli line ke saath ek chunk mein aa jaati. Number ka context galat ho jata.

**Semantic chunking (embedding similarity se boundary) kyun nahi?** Datasheet tables mein lines semantically ek jaisi dikhti hain (sab numbers), toh semantic chunker boundaries galat lagata. Har line embed karna 50k pages par mehnga bhi tha.

### 5.3 Ye strategy "har datasheet ke liye alag" nahi hai

Demo mein seedha bolna: **ek hi generic rule-based strategy saare datasheets par lagti hai.** Har datasheet ke liye manually alag settings nahi lagayi gayi (1,700+ PDFs par ye possible bhi nahi). Strategy ko *datasheet ke common structure* (sections + tables) ke hisaab se design kiya gaya. Neeche 5 real datasheets dikha rahe hain ki yahi strategy kahan achha kaam karti hai aur kahan toot-ti hai. Yahi improvement ka roadmap banata hai.

---

## 6. Paanch real datasheets: kya hua aur kyun

Ye numbers `output/rag/*/chunks.jsonl` se nikale gaye hain, aur tokens real MiniLM tokenizer se gine gaye hain.

### 6.1 ICM7170: Real-time clock (REI, 15 pages, 52 chunks)

**Datasheet mein kya hai:** RTC chip. Features, description, absolute max table, electrical specs, register tables, oscillator circuit ka detailed description, aur figures.

**Chunker ne kya kiya:**
- Sections mile: Features 3, Applications 2, Absolute Max 6, **Pin Configuration 18**, "FIGURE 7. NEW OSCILLATOR CONFIGURATION" 4, "FIGURE 8. ORIGINAL OSCILLATOR CONFIGURATION" 8, Mechanical 5.
- 9 table chunks detect hue. 52 mein se 36 chunks 256 tokens se bade hain (median 285, max 511). Header median 73 tokens.

**Kya achha raha:** Absolute Maximum Ratings ek clean table chunk bana (`Supply Voltage . . . +8.0V`, `Storage Temperature -65oC to 150oC`). "ICM7170 absolute max supply" jaise sawaal yahin se sahi answer hote hain.

**Kya galat hua aur kyun:**
- "Detailed Description / Oscillator" ka koi regex pattern nahi hai, isliye woh text pichle detected heading **"Pin Configuration"** ke neeche label ho gaya (18 chunks!). Oscillator ka sawaal karne par section label galat signal deta hai.
- Figure captions ("FIGURE 8 …") ko heading samajh liya gaya, toh 12 chunks ka section naam ek figure caption hai.
- Source PDF khud 1.046576 aur 1.048576 dono likhti hai. Retrieval sahi chunk laaya tha (rank #1), par LLM ko do conflicting numbers mile.

**Is type ke liye kya suitable hai:** numbered/bold heading detection (sirf regex nahi), figure captions ko "figure" element banana (section nahi), aur register tables ko row-wise serialize karna.

### 6.2 MC14528B: Dual monostable multivibrator (REI/onsemi, 9 pages, 19 chunks)

**Datasheet mein kya hai:** Chhoti, achhi tarah structured onsemi datasheet: Features, max ratings, electrical aur switching characteristics, ordering info.

**Chunker ne kya kiya:** Sections clean mile (Features, Recommended Operating Conditions, Electrical 2, Switching 2, Ordering Information 3, Mechanical 3). `documentParts` = `MC14528B, MC14528BCPG, MC14528BDG, MC14528BDR2G`. Header median 52 tokens.

**Kya achha raha:** Ye hamari strategy ka "best case" hai. Ordering table se saare orderable variants mil gaye, toh user `MC14528BDG` poochhe ya `MC14528B`, dono same datasheet tak pahunchte hain. Features chunk mein "Supply Voltage Range = 3.0 Vdc to 18 Vdc" seedha mil jata hai.

**Kya galat hua:** 0 table chunks detect hue. Electrical characteristics table prose ki tarah treat hui, kyunki uski columns 2+ spaces se separated nahi thi. 19 mein se 11 chunks 256 tokens se upar hain.

**Is type ke liye kya suitable hai:** Current strategy kaafi hai. Bas token-aware sizing aur better table detection chahiye.

### 6.3 PSMN4R3-40MLH: N-channel MOSFET (Nexperia, testpack, 12 pages, 28 chunks)

**Datasheet mein kya hai:** Power MOSFET. Quick reference table (VDS, ID, Ptot, RDSon), limiting values, thermal, static/dynamic characteristics, graphs, legal pages.

**Chunker ne kya kiya:**
- Sections: **Applications 7**, Ordering Information 4, Thermal 8, Legal 5. "Limiting values" aur "Static characteristics" ke liye koi pattern nahi tha, isliye Limiting values ko "Ordering Information" ka label mil gaya.
- 0 table chunks detect hue (Nexperia tables single-space separated hain). Ek chunk 949 tokens ka bana.
- `documentParts` = **sirf `PSMN4R3-40MLHX`**. Base part `PSMN4R3-40MLH` nahi hai (vajah Section 9 mein).

**Ek real chunk dekho:**
```
[Datasheet: PSMN4R3-40MLHX | Manufacturer: NEX | Section: Applications | page 1]
3. Applications
• Secondary side synchronous rectification
• DC-to-DC converters ...
4. Quick reference data
Table 1. Quick reference data
Symbol Parameter Conditions Min Typ Max Unit
VDS drain-source voltage 25 °C ≤ Tj ≤ 175 °C - - 40 V
ID drain current VGS = 10 V; Tmb = 25 °C; Fig. 2 [1] - - 95 A
...
- 3.4 4.3 mΩRDSon drain-source on-state
```
Dikkatein: (1) Applications list aur quick reference table ek chunk mein mix hain, aur section label "Applications" hai. (2) `mΩRDSon` mein unit aur symbol jud gaye. (3) Table columns (Min/Typ/Max) ka matlab sirf "- - 95" se guess karna padta hai.

**Is type ke liye kya suitable hai:** Synonym mapping ("Limiting values" → Absolute Maximum Ratings), table rows ko labels ke saath serialize karna, fused tokens split karna, Legal ko boilerplate tag karna, aur part identity fix (base + orderable dono).

### 6.4 SN54ABT827: 10-bit buffer (TI, 19 pages, 30 chunks)

**Datasheet mein kya hai:** Ek datasheet jo **SN54ABT827 aur SN74ABT827 dono** cover karti hai. Electrical characteristics table mein dono devices ke alag MIN/MAX columns hain. Aakhir mein TI ke standard Packaging / Tape & Reel / Package Materials pages hain.

**Chunker ne kya kiya:**
- Sections achhe mile (Absolute Max, Recommended, Electrical 3, Switching). 7 table chunks bane.
- Par 30 mein se **12 chunks sirf Packaging / Tape-and-Reel / Package Materials** hain, aur 2 Legal.
- Catalogue `productName` = `5962-9450901QLA` (military SMD number). `documentParts` = `SN54ABT827, 5962-9450901QLA`. **SN74ABT827 kahin metadata mein nahi hai**, jabki 23 chunks ke text mein woh likha hai.

**Electrical table ka real chunk:**
```
PARAMETER | TEST CONDITIONS
TA = 25°C | SN54ABT827 | SN74ABT827
MIN TYP† | MAX | MIN | MAX | MIN | MAX
VIK | VCC = 4.5 V, | II = −18 mA | −1.2 | −1.2 | −1.2 | V
VCC = 4.5 V, | IOH = −3 mA | 2.5 | 2.5 | 2.5
VOH
```
"2.5 | 2.5 | 2.5" mein kaunsa SN54 ka MIN hai aur kaunsa SN74 ka, ye text se nahi pata chalta. LLM ko guess karna padta hai.

**Is type ke liye kya suitable hai:** Multi-device tables ke liye **row serialization with column labels** (`VOH | VCC=4.5V, IOH=-3mA | SN54ABT827 MIN 2.5 V | SN74ABT827 MIN 2.5 V`), sibling parts ko `documentParts` mein lana, aur packaging pages ko default search se bahar rakhna.

### 6.5 CC1310: Sub-1 GHz wireless MCU (TI, 68 pages, 155 chunks)

**Datasheet mein kya hai:** Badi, complex datasheet. Arm Cortex-M3 MCU + radio, 18 orderable parts, 3 package variants (RGZ / RHB / RSM), kai pages ki electrical characteristics, RF specs, aur detailed description.

**Chunker ne kya kiya:**
- Sections: **"5 Pin Diagram – RGZ Package": 64 chunks**, Applications 29, Revision History 7, "5 Pin Diagram – RGZ Package ....... 12" 2 (table of contents line!), PACKAGING 6, Package Information 10.
- **0 table chunks** detect hue, jabki is datasheet mein darjano spec tables hain.
- 155 mein se **130 chunks 256 tokens se upar** (median 342, max 1,059). Header median **106 tokens**, kyunki 18 parts mein se 8 header mein likhe jaate hain.

**Kya galat hua aur kyun:**
- TI ki numbered headings ("7.5 Electrical Characteristics") hamare regex se match nahi hui, toh pin diagram ke baad ka **poora 64-chunk content (electrical specs, RF specs, description) "Pin Diagram" label ke neeche** chala gaya.
- Table of contents ki line ("5 Pin Diagram … 12") ko bhi heading maan liya.
- Header itna bada hai ki ek 342-token chunk ka 1/3 hissa sirf part list hai. Isse vector ka "meaning" part list ki taraf jhuk jata hai, actual spec ki taraf nahi.

**Is type ke liye kya suitable hai:** Font-size / numbering based heading tree, TOC filter, chhota header (parts ko metadata mein rakho, text mein nahi), token-aware sizing, aur shayad table-heavy pages ke liye Docling pilot.

### 6.6 Paanch datasheets ka summary

| Datasheet | Type | Strategy kaam kari? | Main problem | Suitable approach |
|---|---|---|---|---|
| MC14528B | Chhoti, clean onsemi | ✅ Achha | Table detect nahi hui | Current + token sizing |
| ICM7170 | Medium RTC, figures | ⚠️ Partial | Section mislabel, figure caption = section | Heading tree + figure elements |
| PSMN4R3-40MLH | Nexperia MOSFET | ⚠️ Partial | Synonym headings missing, fused tokens, part identity | Synonym map + row serialization + identity fix |
| SN54ABT827 | TI multi-device | ⚠️ Partial | Column labels lost, sibling part missing, 40% packaging | Row serialization + sibling parts + boilerplate tag |
| CC1310 | Badi TI MCU | ❌ Kamzor | 64 chunks galat section, 0 tables, huge header | Layout-aware headings + small header + Docling pilot |

---

## 7. Phase B: User query aane par background mein kya hota hai

Ek example lete hain: user website par likhta hai **"What is the oscillator frequency of ICM7170?"**

### Step 1: Server message leta hai

Website ka chat widget `/api/perplexity/chat` par request bhejta hai (`client_id: rochester-electronics`). `proSearchTier.js` decide karta hai ki ye commerce sawaal hai (price, stock), policy sawaal hai, ya technical/datasheet sawaal. Datasheet sawaal hai toh `rochesterDatasheetRag.js` → `searchDatasheetRag()` call hota hai. Mode `datasheet_rag` hai toh vector path chalta hai (`searchDatasheetRagCore`, line ~479).

### Step 2: Sawaal samajhna (intent + part number)

- `extractQueryMpn()` sawaal se part number nikalta hai → `ICM7170`.
- `classifyProductionQueryIntent()` sawaal ko classify karta hai: **general theory** ("what is a MOSFET?", RAG ki zaroorat nahi), **part-specific** (ek part ke baare mein), **comparison** (A vs B), ya **parametric search** ("3.3V regulator chahiye").
- Conversation history se constraints aur manufacturer filter nikalte hain (`mergeConversationConstraints`, `buildRochesterConversationState`), taaki follow-up sawaal ("aur iska package?") pichle part se jude rahein.
- Agar manufacturer hint hai ("TI ka") toh sirf us profile ki collection search hogi. Warna saari profiles parallel mein search hongi.

**Kyun:** theory sawaal par datasheet search karna waste hai aur galat chunks laata hai. Comparison mein har part ko alag retrieve karna padta hai, warna ek part ke chunks doosre ko dabba dete hain.

### Step 3: Query expansion (`expandQueryForSpecs`)

Sawaal ke peeche fixed words jode jaate hain: *"recommended operating conditions electrical characteristics supply voltage temperature package MHz V"*. **Irada** ye tha ki spec tables zyada match hon. **Problem** (RCA mein mila): ye har part sawaal ko ek jaisa bana deta hai, aur BM25 mein galat chunks (jaise Nexperia ka legal disclaimer) upar le aata hai. Ye improvement list mein hai.

### Step 4: Do tarah ka search, parallel mein (`retrieval/pipeline.js`)

| Search | Kaise kaam karta hai | Kis mein achha | Kis mein kamzor |
|---|---|---|---|
| **Vector search (Chroma)** | Sawaal ka MiniLM vector banta hai; Chroma sabse "close" 20 chunk vectors deta hai (cosine similarity) | Meaning: "oscillator frequency" ≈ "crystal 32.768 kHz clock" | Exact part numbers, exact numbers |
| **BM25 keyword search** (`chunks.jsonl` par) | Classic search engine scoring: kaunse chunk mein sawaal ke words kitni baar aur kitne rare hain | Exact tokens: `ICM7170`, `VOH`, `tPLH` | Synonyms, paraphrase |

**Dono kyun?** Electronics sawaalon mein dono chahiye: "oscillator frequency" meaning se milta hai, aur "ICM7170" exact string se. Isko **hybrid retrieval** kehte hain.

### Step 5: RRF fusion (`rrf.js`)

Do alag ranked lists ko ek mein jodne ke liye **Reciprocal Rank Fusion** use hota hai: har chunk ka score = Σ 1/(60 + rank). Jo chunk dono lists mein upar hai, woh sabse upar aata hai. **Kyun RRF?** Vector similarity (0–1) aur BM25 score (0–30+) alag scale par hain, unko seedha add nahi kar sakte. RRF sirf rank use karta hai, toh scaling ka jhanjhat khatam. Top 30 aage jaate hain.

### Step 6: Metadata boost (`metadataBoost.js`)

Agar chunk ka metadata requested part se match karta hai toh score badhta hai (+0.12 metadata match, +0.08 productName, +0.06 text mein part). Agar chunk kisi aur part ka hai toh score ghatta hai (−0.25). Manufacturer filter match karne par +0.15, warna −0.35. Spec numbers wale chunks ko `numericSpecScore` se thoda extra milta hai.

### Step 7: BGE reranker (`bgeReranker.js`)

Top 16 candidates par **`Xenova/bge-reranker-base`** (cross-encoder) chalta hai. Ye sawaal aur chunk ko *saath mein* padhkar relevance score deta hai, jo embedding comparison se zyada accurate hai par slow hai. Isliye sirf 16 par chalta hai, aur final top 8 nikalte hain. Multiple collections hon toh pehle sab merge hote hain, phir ek baar rerank hota hai.

### Step 8: Product scope filter (`productContextFilter.js`)

Jo chunk clearly kisi *doosre* part ka hai (jaise ICM7170 sawaal par ICM7242 ka chunk), woh drop hota hai. **Kyun:** ek datasheet ka number doosre part ke jawab mein aana sabse khatarnak galti hai.

### Step 9: Spec enrichment + whole-datasheet pass

- `enrichHitsWithDocumentSpecs`: jo datasheet mili hai, usi ke 5 tak extra spec-heavy chunks (Recommended Operating, Electrical) jode jaate hain.
- `withPartDocumentEvidence` → `ensurePartDocumentEvidence`: sawaal ke important words (need terms) check hote hain. Agar retrieved chunks mein woh nahi hain, toh **sirf us part ki datasheet ke andar** dobara search hota hai. Ye "safety net" hai jab vector search sahi chunk miss kar de.
- `evidenceCoverage` report banti hai: sawaal ke kitne terms evidence mein mile.

### Step 10: Weak evidence check

`isWeakRochesterDatasheetRagEvidence` decide karta hai ki evidence kaafi hai ya nahi. Kam hai toh web fallback ya "not verified in retrieved sources" type jawab jata hai.

### Step 11: LLM synthesis (gpt-4.1-mini)

`buildProSynthesisPayload` ek system prompt (~21k characters, Rochester ke rules: sirf evidence se bolo, page cite karo, unit ke saath number do…) + conversation history + top chunks LLM ko bhejta hai. Temperature 0.2 hai taaki jawab consistent rahe. **Kyun gpt-4.1-mini:** sasta, fast, aur grounded summarization ke liye kaafi achha. Model `LLM_STANDARD_MODEL` env se swap ho sakta hai.

### Step 12: Answer validation (`rochesterAnswerValidate.js`)

LLM ka jawab check hota hai: datasheet link sahi part ka hai ya nahi, galat part ka naam toh nahi aa gaya, "near-miss" case (user ne exact part nahi, milta-julta likha) mein clarification hai ya nahi. Phir citations ke saath website par jata hai.

### Poore flow ka chhota summary

> Sawaal → part pehchano → vector (meaning) + BM25 (exact words) se 20+20 chunks → RRF se jodo → part metadata se boost → BGE se 16 mein se best 8 → doosre part ke chunks hatao → usi datasheet se aur spec chunks jodo → kuch missing ho toh poori datasheet mein dhundho → LLM se likhwao → validate → bhejo.

---

## 8. Embedding model: kya use kiya, kyun, aur kya problem karta hai

### 8.1 Kya hai

**`Xenova/all-MiniLM-L6-v2`**: sentence-transformers ka chhota model (6 layers, ~22M parameters), Transformers.js (ONNX) par **local CPU** par chalta hai, aur har text ka **384-dimension** vector deta hai. Same runtime reranker bhi use karta hai.

### 8.2 Kyun chuna

1. **Free aur local:** koi API cost nahi; 1.3 lakh chunks embed karne ka bill zero.
2. **Fast on CPU:** server par GPU nahi hai.
3. **Data bahar nahi jata.**
4. **Chhota vector (384):** Chroma storage aur search sasta.
5. Proof-of-concept ke liye industry ka standard starting model.

### 8.3 Ye kya problems create karta hai (real measurements ke saath)

**Problem 1: Token window chhota hai, aur hamare chunks bade hain.** Model ~256 tokens ke liye configure/train hua hai (sentence-transformers `max_seq_length = 256`). Tokenizer 512 par hard cut karta hai. 256 ke baad ka text vector mein kamzor represent hota hai, aur 512 ke baad bilkul nahi aata.

| Corpus | Chunks > 256 tokens | Table chunks > 256 |
|---|---|---|
| TI | 66% | 85% |
| REI | 70% | 90% |
| testpack | 68% | — |

Matlab table ki aakhri rows (jahan aksar wahi number hota hai jo user poochh raha hai) ka vector mein asar kam ho jata hai. Chars mein 900/1,400 ka target rakha tha, par datasheet text (symbols, numbers, units) English se zyada tokens banata hai, toh 900 chars ≈ 280+ tokens ho jaate hain.

**Problem 2: Header budget kha jata hai.** CC1310 mein header median 106 tokens, REI mein 88. Yani 256 ke budget ka 35–40% sirf "Datasheet / Parts / Manufacturer" mein chala gaya.

**Problem 3: Part numbers ka koi "meaning" nahi hota model ke liye.** Real MiniLM tokenizer ka output:

```
PSMN4R3-40MLH  => ps ##m ##n ##4 ##r ##3 - 40 ##ml ##h
SN74ABT827     => s ##n ##7 ##4 ##ab ##t ##8 ##27
CC1310F128RGZ  => cc ##13 ##10 ##f ##12 ##8 ##rg ##z
1.048576 MHz   => 1 . 04 ##85 ##7 ##6 mhz
```

Model general English par train hua hai. Uske liye `SN74ABT827` aur `SN54ABT827` lagbhag same tukde hain, aur `PSMN4R3` ka koi matlab nahi. Isliye **vector search part number se sahi datasheet nahi dhundh sakta.** Woh "kis tarah ka text hai" (spec table jaisa) dhundhta hai, "kis part ka hai" nahi. Numbers bhi tukdon mein toot-te hain, toh "95 A" aur "59 A" vector mein lagbhag same dikhte hain.

**Problem 4: Domain knowledge kam hai.** "RDS(on)", "VOH", "tPLH" jaise symbols model ke liye rare tokens hain (`rd ##s ( on )`). Engineering synonyms ("limiting values" = "absolute maximum ratings") model achhe se nahi jodta.

**Problem 5: Tables ke liye bana hi nahi.** Model sentences ke liye train hua hai, "2.5 | 2.5 | 2.5" jaisi lines ke liye nahi.

**Conclusion jo demo mein bolna hai:** embedding model "kaunsa *topic*" dhundhne mein theek hai, "kaunsa *part*" aur "kaunsa *number*" dhundhne mein kamzor. Isliye architecture mein part identity ka kaam **metadata filter + BM25** ko dena chahiye, vector ko nahi. Model badalna akela solution nahi hai. Part numbers kisi bhi general embedding model ke liye mushkil hain.

---

## 9. "ChromaDB mein part hai, phir bhi bot bolta hai ki ye part nahi hai": kyun?

Ye demo ka sabse important sawaal hoga. Vector path mein iske **6 real causes** hain, code se verify kiye hue:

### Cause 1: Chroma search mein part ka filter hi nahi lagta (sabse bada)

`vector/vectorStore.js:217` ka `query()` sirf embedding aur `nResults` bhejta hai, **koi `where` filter nahi**:

```js
this.collection.query({ queryEmbeddings: [embedding], nResults: topK, include: [...] })
```

Matlab "PSMN4R3-40MLH ka ID kya hai?" ka vector **121,052 TI chunks + baaki collections** ke saamne compare hota hai, aur top 20 aate hain. Upar Section 8 ke hisaab se MiniLM part number samajhta nahi. Toh top 20 mein aksar *doosre MOSFETs* ke "drain current" chunks aa jaate hain, jo sawaal ke "meaning" ke close hain. Phir Step 8 ka product scope filter in sabko "doosre part ka" bol ke hata deta hai. Agar BM25 bhi us part ko top 20 mein nahi laaya, toh **results khaali** reh jaate hain, aur bot bolta hai "not found / not verified". Data Chroma mein tha, par search ne us tak pahuncha hi nahi.

### Cause 2: `documentParts` sirf "lambe" variants accept karta hai

`deriveDocumentParts` (`ragChunkMetadata.js:41`) ka rule hai: datasheet ka token tabhi part list mein judega jab woh catalogue base se **shuru ho aur lamba ho** (`key.startsWith(b) && key.length > b.length`). Ulta case reject ho jata hai:

| Catalogue mein | Datasheet mein likha | Result |
|---|---|---|
| `PSMN4R3-40MLHX` | `PSMN4R3-40MLH` (chhota base) | ❌ Reject. User `PSMN4R3-40MLH` poochhe toh metadata match nahi |
| `CC1310F128RGZR` | `CC1310F128RGZ` | ❌ Reject |
| `SN54ABT827` | `SN74ABT827` (sibling, alag prefix) | ❌ Reject. 23 chunks mein likha hai par metadata mein nahi |

Har doc ke pehle 60 chunks scan kiye toh ye issue TI mein ~100 cases mein mila, testpack mein 4 aur REI mein 1.

### Cause 3: Validator sahi jawab ko "closest match" se replace kar deta hai

`rochesterDeterministicAnswers.js:1064` `shouldReplaceWithNearMissEvidenceAnswer`: agar requested part (`PSMN4R3-40MLH`) evidence ke listed part (`PSMN4R3-40MLHX`) se exact match nahi karta, toh LLM ka sahi jawab hata ke "closest match PSMN4R3-40MLHX…" template aa jata hai. Isse bachne ki shart hai ki jawab mein `## Technical overview` heading ho aur woh ≥400 chars ka ho, par follow-up (facet) turns ke instructions ye heading mana karte hain. RCA mein prove hua: sahi PSMN4R3-40MLH jawab validator ne replace kar diya, aur X-suffix wala pass ho gaya. User ko lagta hai "bot ko part nahi pata".

### Cause 4: Catalogue ka productName kuch aur hai

SN54ABT827 doc ka `productName` = `5962-9450901QLA` (military SMD number). `metadataMatchesPart` productName / generic / series / fileName check karta hai, aur prefix match `sn74ab` ≠ `sn54ab` fail hota hai. Toh SN74ABT827 ka sawaal us doc ke chunks ko metadata se "apna" nahi maanta. Sirf jin chunks ke text mein SN74ABT827 likha hai woh bachte hain, aur woh vector top 20 mein aaye hi nahi.

### Cause 5: Query expansion BM25 ko bigaadta hai

Har part sawaal mein "recommended operating conditions electrical characteristics supply voltage temperature package MHz V" judta hai. BM25 ke liye ye 10+ words part number se zyada weight le lete hain, toh *koi bhi* spec table (kisi bhi part ki) upar aa jaati hai, aur actual part ka chunk neeche chala jata hai.

### Cause 6: Rerank pool chhota hai aur chunks noisy hain

Sirf top 16 rerank hote hain. Agar sahi chunk RRF mein 17th par tha toh reranker usko dekhta hi nahi. Upar se 15% boilerplate (packaging, legal) aur galat section labels pool ki jagah kha jaate hain.

### Ek line mein jawab

> "Data Chroma mein hai, par hamara search pehle **meaning** se dhundhta hai aur baad mein **part** check karta hai. Embedding model part numbers nahi samajhta, toh sahi part ke chunks top 20 tak pahunchte hi nahi. Upar se part-alias rules aur validator kuch sahi parts ko 'near miss' bol dete hain. Fix ye hai ki **pehle part resolve karo, phir sirf us datasheet ke andar meaning se dhundho.**"

### 9.1 Real test: part datasheet mein hai, par Rochester catalogue mein nahi

12 Nov 2026 ko vector mode (`datasheet_rag`) mein do sawaal chalaye: real Chroma retrieval aur real `validateRochesterAnswer`, LLM ki jagah ek sahi jawab de kar. Kuch bhi likha ya badla nahi gaya.

| | Case A: `SN74ABT827` | Case B: `PSMN4R3-40MLH` |
|---|---|---|
| Catalogue mein | Bilkul nahi (sirf SN54 ke SMD numbers `5962-9450901QLA/QKA`) | Sirf `PSMN4R3-40MLHX` (X suffix ke saath) |
| Datasheet mein | Haan, SN54ABT827 datasheet mein columns aur text | Haan, datasheet ka naam hi `PSMN4R3-40MLH.pdf` hai |
| Retrieval (Chroma + BM25 + whole-datasheet pass) | ✅ 8 chunks, sab mein "SN74ABT827" likha hai (Electrical, Recommended, Abs Max, Switching) | ✅ 9 chunks, sab sahi datasheet ke |
| `resolveEvidencePartMatch` | `listedPart = ""` → near-miss nahi | `listedPart = PSMN4R3-40MLHX`, `exact = false` → **near-miss** |
| Validator | ✅ Sahi jawab waise ka waisa gaya | ❌ `near_miss_evidence_override`: sahi jawab hata ke *"We do not list PSMN4R3-40MLH exactly on Rochester's catalogue… closest match is PSMN4R3-40MLHX"* |

**Conclusion:** ChromaDB ne apna kaam kiya, data dono cases mein sahi aaya. "Available nahi hai, similar ye hai" wala reply **retrieval ke baad ke validator** se aata hai. Woh commerce identity ("Rochester exactly yahi MPN bechta hai?") aur technical identity ("datasheet is part ko document karti hai?") ko mix kar deta hai. Jab requested part kisi catalogue part ka prefix/suffix hota hai (PSMN4R3-40MLH ↔ PSMN4R3-40MLHX), toh usko "typo" maan liya jata hai, chahe datasheet ke har chunk mein woh part likha ho. Ulta, jo part catalogue se bilkul alag dikhta hai (SN74 vs SN54), woh bach jata hai.

**Ek asli limit bhi hai (Case C):** Chroma mein sirf wahi PDFs hain jinka link kisi catalogue product ke `DataSheetURL__c` mein hai. Agar `xyz` ki datasheet kisi bhi Rochester product se linked nahi hai, toh woh PDF download hi nahi hui, aur Chroma mein data hai hi nahi. Tab "not found" sahi jawab hai, aur web fallback hi option hai.

**Sahi handling kaisi honi chahiye:**
1. Har turn par do alag sawaal pucho: **technical** ("kya kisi indexed datasheet ke text mein ye MPN likha hai?") aur **commerce** ("kya Rochester exactly yahi MPN list karta hai?").
2. Agar retrieved chunks mein requested MPN verbatim likha hai → **documented part**. Near-miss kabhi nahi. Technical jawab do.
3. Commerce ko ek alag note banao, jawab ki jagah nahi: *"Ye data PSMN4R3-40MLH datasheet se hai. Rochester par ye family PSMN4R3-40MLHX (orderable, tape-and-reel suffix) ke naam se listed hai: [link]."* SN74 jaisa case ho toh: *"Rochester ye exact part list nahi karta. Same datasheet ka SN54ABT827 (5962-9450901QLA) available hai."*
4. Near-miss template sirf tab: requested MPN kisi chunk mein nahi likha, **aur** catalogue mein ek dominant milta-julta part hai (real typo, jaise `PSMN4R3-40MLK`).

**Fix lag gaya (12 Nov 2026):** `resolveDocumentedFamilyMatch` (`perplexity/server/rochesterDeterministicAnswers.js`) mein naya tier `kind: "documented"` joda gaya: agar user ka MPN **same datasheet ke ≥2 retrieved chunks** ke text mein exact token ki tarah likha hai, toh woh documented part hai, near-miss nahi. ≥2 ki shart isliye hai ki "please see MC14538B" jaisa ek baar ka mention documentation nahi hota. `ragHitsToSearchResults` ab har result par `partTokens` rakhta hai, jo poore chunk text se nikalte hain, kyunki snippet trim ho sakta hai. LLM ko "MPN RELATIONSHIP" note jata hai: datasheet se jawab do, "unavailable/typo" mat bolo, ek line mein Rochester ka listed part batao, aur multi-device tables mein sirf requested part ki values do. Real Chroma retrieval par test kiya: PSMN4R3-40MLH aur SN74ABT827 dono ke sahi jawab ab validator se pass hote hain, aur asli typo (`PSMN4R3-40ML`) abhi bhi near-miss hai. Tests: `perplexity/server/rochesterDocumentedPartMatch.test.js`.

---

## 10. Ek part search karne par multi-part datasheet mein kya hota hai

Maan lo user `MC14528BDG` poochhta hai (datasheet ka generic `MC14528B` hai):

1. `extractQueryMpn` → `MC14528BDG`.
2. Vector + BM25 search. BM25 header ki `Parts: …MC14528BDG…` line match karta hai, toh MC14528B datasheet ke chunks upar aate hain.
3. Metadata boost: `documentParts` mein `MC14528BDG` hai → +0.12.
4. Scope filter: chunk MC14528B family ka hai, toh rakha jata hai.
5. LLM ko datasheet ke chunks milte hain, aur woh MC14528B ki specs se jawab deta hai, yeh batate hue ki MC14528BDG isi datasheet ka SOIC orderable variant hai.

**Ye tab kaam karta hai** jab part `documentParts` ya header mein ho. **Tab toot-ta hai** jab:
- part base/sibling ho (Cause 2 aur 4: PSMN4R3-40MLH, SN74ABT827);
- header mein sirf pehle 8 parts aate hain (`slice(0, 8)`), toh CC1310 ke 18 mein se 10 parts header mein nahi hain (metadata mein hain, par BM25 text par chalta hai);
- table mein multiple devices ke columns hon. Tab sahi datasheet milti hai, par galat column ka number aa sakta hai (SN54 vs SN74).

---

## 11. Accuracy gap kaise bharein: architecture-level improvements

Order **impact ÷ effort** ke hisaab se hai. Har cheez "kyun" ke saath.

### Priority 1: Part-first retrieval (sabse bada fix)

**Kya:** Query time par pehle part resolve karo (catalogue + `documentParts` + aliases), us part ke `documentId`(s) nikalo, phir Chroma query mein `where: { documentId: { $in: [...] } }` filter lagao. Vector search sirf us datasheet ke chunks mein meaning dhundhe.

**Kyun:** Cause 1 khatam ho jata hai. 1.2 lakh chunks ki jagah 30–150 chunks mein search hoga, aur MiniLM ka "part nahi samajhta" wala weakness irrelevant ho jata hai. Ye industry ka standard pattern hai: **metadata pre-filter + semantic search**. Chroma `where` filter natively support karta hai.

### Priority 2: Part identity resolver (bidirectional aliases)

**Kya:** `deriveDocumentParts` ko dono directions mein relation banana sikhao (orderable ↔ base ↔ sibling), guards ke saath (≥6 chars, suffix difference ≤4, ordering/marking table mein mila ho ya ≥2 baar aaya ho). Ek single `resolvePartIdentity()` function: exact catalogue → datasheet mein documented → prefix/suffix relation → tab jaake near-miss.

**Kyun:** Cause 2 aur 4. PSMN4R3-40MLH, CC1310F128RGZ, SN74ABT827 sab sahi datasheet par map honge.

### Priority 3: Validator fix

**Kya:** Near-miss override sirf tab chale jab resolver bole "near_miss". `## Technical overview` / 400-char wala rule hatao.

**Kyun:** Cause 3. Abhi sahi jawab bhi replace ho raha hai. Ye pure logic bug hai, chhota fix hai.

### Priority 4: Query expansion hatao ya intent-specific banao

**Kya:** Fixed padding hatao. Sirf tab specific terms jodo jab sawaal mein woh intent ho (jaise "max voltage" → "absolute maximum ratings").

**Kyun:** Cause 5. BM25 ka focus wapas part number aur actual sawaal par aayega.

### Priority 5: Better chunking (element-aware, token-aware)

| Change | Kya | Kis datasheet ko fayda |
|---|---|---|
| Token-aware sizing | Real MiniLM tokenizer se gino: ~180 body tokens, 230 max (header samet) | Sab (66–70% chunks abhi oversized) |
| Chhota header | `[PSMN4R3-40MLH \| Limiting values \| p2]` (~15–20 tokens); full part list metadata + BM25 field mein | CC1310, REI |
| Heading tree | Numbering (`7.5`), font size/bold (pdf.js deta hai) + synonym map ("Limiting values" → Absolute Max) | CC1310, PSMN, ICM7170 |
| TOC + figure filter | Dot-leader lines drop; figure caption = figure element | CC1310, ICM7170 |
| Table row serialization | Har row: parameter \| symbol \| conditions \| device \| MIN/TYP/MAX \| unit | SN54ABT827, PSMN, CC1310 |
| Fused token fix | `mΩRDSon` → `mΩ` + `RDSon`; `95 AID` → `95 A` + `ID` | PSMN (Nexperia) |
| Boilerplate tag | Packaging / Legal / Revision → `contentClass: boilerplate`, default search se bahar | SN54ABT827 (40%), TI (15%) |
| Per-page OCR | Khaali pages ko alag se OCR karo | 954 TI PDFs, 3,702 pages |

### Priority 6: Parent-child (small-to-big) retrieval

**Kya:** Search chhote chunks (ek table ke 3–8 rows) par karo, par LLM ko unka "parent" (poora sub-section / poori table, ~1,200 tokens tak) bhejo.

**Kyun:** Chhote chunk ka vector precise hota hai, aur bade parent se LLM ko poora context milta hai (table header page 2 par, rows page 3 par). Ye chunking fix ke **baad** karna chahiye, pehle nahi.

### Priority 7: Structured spec records (numeric sawaalon ke liye)

**Kya:** Har spec table row ko JSON record bhi banao: `{mpn, param, symbol, min, typ, max, unit, conditions, page}`.

**Kyun:** "max Tj kya hai", "kya ID 100A hai" jaise sawaal exact lookup se answer honge, aur chunk sirf citation ke liye use hoga. Galat number ki problem ka sabse direct ilaaj yahi hai.

### Priority 8: Embedding model upgrade (evaluation ke baad)

Options, sab code mein already supported providers se (`embeddings/xenova.js`, `embeddings/openaiCompatible.js`):

| Model | Token window | Dimension | Fayda | Nuksaan |
|---|---|---|---|---|
| all-MiniLM-L6-v2 (abhi) | 256 | 384 | Free, fast, local | Chhota window, part numbers nahi samajhta |
| bge-small-en-v1.5 | 512 | 384 | 2× window, retrieval benchmarks par better, local | Re-embed sab chunks |
| bge-base-en-v1.5 / gte-base | 512 | 768 | Aur better quality | 2–3× slow, 2× storage |
| OpenAI text-embedding-3-small | 8,191 | 1,536 | Bahut bada window, strong | API cost, data bahar jata hai |

**Kyun abhi nahi:** RCA mein test-replay mein gold chunks pehle se #1 par aa rahe the (ICM7170, PSMN cases). Galti retrieval ke baad ke steps (filter, validator, prompt) mein thi. Model badalne se pehle Priority 1–4 karo, phir eval se measure karo ki model badalne se kitna fayda hai.

### Priority 9: Evaluation harness (sabse zaroori process change)

**Kya:** ~60 labeled sawaal (numeric, descriptive, follow-up, multi-part, typo), **end-to-end** test: retrieval → LLM → validator. Metrics: gold chunk top-5 / top-8, numeric exact-match, "not found" false negatives, boilerplate share.

**Kyun:** Abhi `run25TestSuite.js` sirf hybrid retrieval test karta hai. Validator aur LLM kabhi test nahi hote, isliye Cause 3 jaisa bug pakda nahi gaya. Bina eval ke koi bhi "improvement" sirf andaaza hai.

### Gap → Fix summary

| Gap jo user ko dikhta hai | Root cause | Fix |
|---|---|---|
| "Ye part available nahi hai" (jabki hai) | No metadata filter; alias rules; validator | P1 + P2 + P3 |
| Galat part ka number | Multi-device tables, cross-part chunks | P5 (row serialization) + P1 |
| Galat number (sahi part) | Truncated chunks, lost column labels | P5 + P7 |
| Jawab mein legal / packaging text | Boilerplate + query padding | P4 + P5 (boilerplate tag) |
| Scanned datasheet se kuch nahi milta | Page-level OCR missing | P5 (per-page OCR) |
| Follow-up mein context toot-ta hai | Validator + prompt rules | P3 + prompt cleanup |

---

## 12. Datasheet type ke hisaab se suitable approaches

| Datasheet type | Example | Recommended approach |
|---|---|---|
| Chhoti, clean, text-layer PDF | MC14528B | Current section chunking + token-aware sizing; zyada change nahi |
| Badi MCU / RF datasheet | CC1310 | Heading tree (numbering + font), chhota header, parent-child, Docling pilot table pages ke liye |
| Multi-device table wali (SN54/SN74) | SN54ABT827 | Row serialization with device + MIN/MAX labels; sibling parts in `documentParts` |
| Power discrete (MOSFET, diode) | PSMN4R3-40MLH | Synonym headings (Limiting values), fused-token fix, structured spec records |
| Register / timing heavy (RTC, memory) | ICM7170 | Register table rows as records, figure-caption filter, Detailed Description detection |
| Scanned / old PDFs | 130 TI scans | Per-page OCR, OCR confidence metadata, LLM ko "OCR source" warning |
| Rochester re-issued (cover page + original) | REI profile | Rochester cover notice ko boilerplate tag; original manufacturer sections normal |

---

## 13. Demo ke liye: sir ke possible sawaal aur "why" jawab

**Q: RAG kyun, seedha LLM se kyun nahi?**
LLM ko in purane chips ke exact numbers yaad nahi. Woh confident hoke galat bolega. RAG har number ko datasheet ke page se ground karta hai, aur citation deta hai.

**Q: Vector DB ke liye ChromaDB kyun?**
Managed cloud option hai, metadata filtering support karta hai, JS client hai (hamara poora stack Node hai), aur POC scale (1.3 lakh chunks) ke liye kaafi hai.

**Q: Sirf vector search kyun nahi, BM25 kyun joda?**
Embedding model part numbers aur symbols (VOH, tPLH) nahi samajhta. Tokenizer `SN74ABT827` ko `s ##n ##7 ##4 ##ab…` mein tod deta hai. BM25 exact string match karta hai. Dono ka combination (hybrid) dono weaknesses cover karta hai.

**Q: RRF kya hai aur kyun?**
Do alag scale ke scores ko jodne ka simple, robust tareeka. Sirf rank use hota hai, score nahi, toh tuning ki zaroorat nahi.

**Q: Reranker kyun? Retrieval already hai na?**
Embedding sawaal aur chunk ko alag alag encode karti hai. Cross-encoder dono ko saath padhta hai, isliye zyada accurate hai. Slow hai, isliye sirf top 16 par chalta hai.

**Q: Chunk size 900 chars kyun?**
MiniLM ~256 tokens tak achha kaam karta hai. Socha tha 900 chars ≈ 225 tokens. Measure kiya toh datasheet text dense hai aur 66–70% chunks 256 se upar nikle. Isliye next step token-based sizing hai, char-based nahi.

**Q: Overlap kyun nahi diya?**
Hum section aur paragraph boundaries par todte hain, toh sentence beech mein nahi kat-ta. Overlap se duplicate retrieval aur zyada storage hota. Badi table split par header repeat karte hain, jo overlap ka kaam karta hai.

**Q: Har chunk mein header kyun?**
Taaki chunk akele mein bhi bataye ki kis part, section aur page ka hai. Nuksaan: tokens khata hai. Isliye plan hai ki header chhota karein aur part list metadata mein rakhein.

**Q: Manufacturer/MPN PDF se kyun nahi uthate?**
PDF mein competitor parts aur "see also" parts likhe hote hain. Catalogue hi source of truth hai. Sirf ordering table ke variants accept karte hain.

**Q: Chroma mein part hai toh "nahi hai" kyun bolta hai?**
Section 9 dekho. Short answer: search pehle meaning se hota hai, bina part filter ke, aur model part numbers nahi samajhta. Fix: part-first retrieval with Chroma `where` filter + alias resolver + validator fix.

**Q: Embedding model badal dein toh sab theek ho jayega?**
Nahi. Test replay mein sahi chunk already #1 par aa raha tha. Galti filter, validator aur prompt mein thi. Model upgrade (bge-small, 512 tokens) chunking aur part-filter ke baad, eval ke saath karenge.

**Q: Parent-child chunking abhi kyun nahi kiya?**
Pehle base chunks sahi hone chahiye (sections, tables, size). Galat chunks ka parent bhi galat hoga. Ye Priority 6 hai.

**Q: Docling kyun nahi use kiya?**
Docling tables better samajhta hai, par CPU par 50k pages ke liye 15–40 ghante aur alag Python stack chahiye. Plan: 20–30 table-heavy datasheets par pilot karke measure karo, phir decide karo.

**Q: Kaise pata chalega improvement hua?**
End-to-end eval harness: 60 labeled sawaal, gold chunk rank, numeric exact match, false "not found" rate. Har change se pehle aur baad compare.

---

## 14. Glossary (naye bande ke liye)

| Term | Matlab |
|---|---|
| **MPN** | Manufacturer Part Number, jaise `MC14528BCPG` |
| **Generic / base part** | Family ka naam, jaise `MC14528B`; orderable variants mein package/reel suffix judta hai |
| **Chunk** | Datasheet ka chhota tukda jo ek search unit hai |
| **Embedding / vector** | Text ko numbers ki list (384 numbers) mein badalna, taaki "meaning" compare ho sake |
| **Token** | Model ke liye text ka chhota tukda (word ya word-piece); `PSMN4R3` = 6 tokens |
| **ChromaDB** | Vector database: vectors store karta hai aur closest vectors dhundhta hai |
| **BM25** | Keyword search algorithm: rare words ke exact match ko zyada score deta hai |
| **Hybrid retrieval** | Vector + keyword search dono saath |
| **RRF** | Reciprocal Rank Fusion: do ranked lists jodne ka formula, 1/(k + rank) |
| **Reranker / cross-encoder** | Model jo sawaal + chunk saath padhkar relevance score deta hai |
| **Metadata filter** | Search se pehle chunks ko fields (documentId, part) se limit karna |
| **Hallucination** | LLM ka confident hokar galat ya bana-banaya jawab dena |
| **Grounding** | Jawab ko retrieved source text se bandhna, citation ke saath |
| **Boilerplate** | Har datasheet mein repeat hone wala bekaar text (legal, packaging) |
| **OCR** | Scanned image se text nikalna (tesseract.js) |
| **Parent-child chunking** | Chhote chunks search ke liye, bada parent LLM ko context ke liye |
| **Near-miss** | User ne exact part nahi, milta-julta part likha (typo ya variant) |

---

## 15. Important files (quick reference)

| File | Kaam |
|---|---|
| `rochester-product-discovery/src/rag/runPipeline.js` | Ingestion entry point |
| `src/rag/extractPdf.js`, `autoOcr.js`, `cleanText.js` | PDF → text, OCR |
| `src/rag/detectSections.js` | Section headings (regex) |
| `src/rag/chunkDocument.js` | Chunking rules (900/1400/280, tables) |
| `src/rag/ragChunkMetadata.js` | Catalogue metadata, `documentParts`, context header |
| `src/rag/ingestVectors.js`, `embeddings/xenova.js` | MiniLM embedding → Chroma |
| `src/rag/vector/vectorStore.js` | Chroma query (no `where` filter, line ~217) |
| `src/rag/ragOrchestrator.js` | Intent routing, comparison, part-scoped query |
| `src/rag/multiManufacturerRetrieve.js` | Multiple collections parallel + merge + rerank |
| `src/rag/retrieval/pipeline.js` | Vector + BM25 → RRF → boost → rerank → filter |
| `src/rag/retrieval/specEnrichment.js` | Query expansion, extra spec chunks |
| `src/rag/retrieval/productContextFilter.js` | Cross-part chunk filter |
| `src/rag/retrieval/documentScopedSearch.js` | Whole-datasheet safety-net pass |
| `perplexity/server/rochesterDatasheetRag.js` | Server-side RAG entry (`searchDatasheetRag`) |
| `perplexity/server/proSearchTier.js` | Prompt payload, routing |
| `perplexity/server/rochesterAnswerValidate.js`, `rochesterDeterministicAnswers.js` | Answer validation, near-miss logic |

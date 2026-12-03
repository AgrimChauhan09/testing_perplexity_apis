/**
 * Advanced Energy datasheet RAG on Milvus (separate Zilliz cluster + collection
 * `ae_datasheet_chunks_v2`, filled by rochester-product-discovery `npm run ae:*`).
 *
 * Mode per request: payload.ae_retrieval_mode / retrieval_mode
 * ("milvus_rag" | "web"), else env AE_RETRIEVAL_MODE, default "milvus_rag".
 * "milvus_rag" = datasheet chunks from Milvus FIRST, then the usual
 * advancedenergy.com web search results; "web" = web search only (old path).
 */
import fs from "node:fs";

import { extractPartCandidates } from "./partNumbers.js";
import { aeDocumentIndex, aeDocumentsForModel } from "./aeConversation.js";
import { currentRagProfile, profileEnv } from "./ragProfile.js";
import { cleanLittelfuseDocName, isArchivedLittelfuseCopy, isJunkLittelfuseDoc, liveLittelfuseUrl } from "./lfUrls.js";

const RAG_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;

let modPromise = null;
function milvusModule() {
  if (!modPromise) modPromise = import(RAG_MILVUS_URL);
  return modPromise;
}

export const AE_RETRIEVAL_MODES = ["milvus_rag", "web"];

export function resolveAeRetrievalMode(requestPayload = {}, env = process.env) {
  const raw = String(
    requestPayload.ae_retrieval_mode ?? requestPayload.retrieval_mode ?? requestPayload.rochester_retrieval_mode ?? env.AE_RETRIEVAL_MODE ?? "milvus_rag"
  )
    .trim()
    .toLowerCase();
  if (["web", "off", "none", "perplexity", "search"].includes(raw)) return "web";
  return "milvus_rag";
}

/**
 * AE model names are often typed with a space ("LCM 300", "NCF 425"); the
 * datasheets print them joined. Join letter-prefix + number pairs so BM25 and
 * the MPN filter see the real token.
 */
export function normalizeAeQuery(query = "") {
  const original = String(query).replace(/\s+/g, " ").trim();
  const joined = joinAeModelNames(original);
  if (joined === original) return original;
  // Keep the user's wording (datasheets print "Trek 610E" spaced too) and add
  // the joined model tokens so BM25 / the MPN filter can match either form.
  const have = new Set(original.toUpperCase().split(/\s+/));
  const extra = joined
    .split(/\s+/)
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter((t) => /[A-Z]{2,}\d/.test(t) && !have.has(t.toUpperCase()));
  return extra.length ? `${original} ${[...new Set(extra)].join(" ")}` : original;
}

function joinAeModelNames(query = "") {
  return String(query)
    // Not when the number continues ("Trek 20/20C-HS", "IGA 6/23", "5.2").
    .replace(/\b([A-Za-z]{2,6})[\s-]+(\d{2,5}[A-Za-z]{0,3})\b(?![/.\d-])/g, (m, a, b, off, str) => {
      // A value with its unit ("fuse 24 V", "diode 600 W") is not a model name ("FUSE24").
      if (/^\d+$/.test(b) && /^\s*(?:[kmµuμn]?(?:v|a|w|j|hz|Ω|ohms?|f|h)(?:ac|dc|rms)?|°c|%|volts?|amps?|watts?)\b/i.test(str.slice(off + m.length))) return m;
      // Keep ordinary words + numbers ("over 300", "class 2") untouched.
      if (/^(over|under|than|class|type|ip|iec|en|ul|mil|std|vita|at|to|of|for|and|with|up|from|watt|watts|volt|volts|series|model|page)$/i.test(a)) return m;
      // Parameter / comparison words before a value ("power 1500 W", "below 710 V") are not model names.
      if (/^(power|voltage|current|capacitance|tolerance|resistance|rating|rated|below|above|least|most|less|more|clamping|hold|trip|energy|frequency|temperature|input|output|maximum|minimum|max|min|peak|pulse|surge|between|around|about|approx|only|value|size)$/i.test(a)) return m;
      return `${a.toUpperCase()}${b.toUpperCase()}`;
    })
    .replace(/\s+/g, " ")
    .trim();
}

// Series names of the ingested AE datasheets (crawler mapping) → exact match
// against the query's words: "TREK 20/20C-HS" → "Trek 20/20C-HS".
// One index per RAG profile (AE series names, Miller part numbers …).
const BRANDS = /^(trek|ultravolt|impac|mikron|luxtron|thyro)\s+/i;
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const seriesIndexes = new Map();
function aeSeriesIndex(profile = currentRagProfile()) {
  let seriesIndex = seriesIndexes.get(profile.id);
  if (seriesIndex) return seriesIndex;
  seriesIndex = new Map();
  try {
    // Crawler mapping when present, else the Milvus-built document index (deploy).
    const rows = aeDocumentIndex(profile);
    // Not loaded yet (Milvus index still warming): do not cache an empty index.
    if (rows.length) seriesIndexes.set(profile.id, seriesIndex);
    for (const r of rows) {
      const name = String(r.series || r.productName || "").trim();
      if (!name) continue;
      // Short or digit-less keys ("a", "hva", "omni") would match ordinary words.
      const add = (k) => {
        if (k.length >= 4 && /\d/.test(k) && !seriesIndex.has(k)) seriesIndex.set(k, name);
      };
      add(keyOf(name));
      add(keyOf(name.replace(BRANDS, ""))); // "610E" for "Trek 610E"
      add(keyOf(name.replace(/\s+series\b.*$/i, ""))); // "Impac IGA 6/23"
      add(keyOf(name.replace(BRANDS, "").replace(/\s+series\b.*$/i, ""))); // "IGA 6/23"
      // SEI: digit-less catalogue series ("CSR", "RMCF", "RNCP") of every shared
      // PDF. 3+ characters only — 2-letter keys ("tr", "sm") would match words.
      for (const s of Array.isArray(r.allSeries) ? r.allSeries : []) {
        const k = keyOf(s);
        if (k.length >= 3 && !seriesIndex.has(k)) seriesIndex.set(k, s);
      }
    }
  } catch (err) {
    console.warn(`[${profile.logTag} RAG] series index unavailable:`, err?.message || err);
  }
  return seriesIndex;
}

// A bare number next to a unit or after a parameter word is a rating, not a
// numeric catalogue series: "Input Voltage 440 V" must not pick Littelfuse "440".
const UNIT_WORD = /^(v|vac|vdc|vrms|kv|mv|a|ma|ka|ua|w|kw|mw|f|uf|nf|pf|mf|mfd|hz|khz|mhz|ghz|ohm|ohms|kohm|mohm|c|degc|h|uh|mh|nh|s|ms|us|mm|cm|in|inch|j|percent|pcs|pieces|units|hp|db|dbm|amps?|volts?|watts?|farads?|microfarads?)$/;
const PARAM_WORD = /^(voltage|volt|volts|current|capacitance|tolerance|power|rating|rated|resistance|temperature|temp|frequency|energy|inductance|input|output|value|of|is|at|than|max|min|maximum|minimum|about|around|under|over)$/;
function numericRatingAt(words, i, n) {
  const span = words.slice(i, i + n + 1).join("");
  if (!/^\d+$/.test(span)) return false;
  return UNIT_WORD.test(words[i + n + 1] || "") || PARAM_WORD.test(words[i - 1] || "");
}

/** Catalogue series named in the query (1-4 consecutive words joined), longest match. */
export function aeCatalogSeries(query = "") {
  const index = aeSeriesIndex();
  if (!index.size) return "";
  const words = String(query).split(/\s+/).map(keyOf).filter(Boolean);
  let best = "";
  let bestLen = 0;
  for (let i = 0; i < words.length; i++) {
    let joined = "";
    for (let n = 0; n < 4 && i + n < words.length; n++) {
      joined += words[i + n];
      const hit = index.get(joined);
      if (hit && joined.length > bestLen && !numericRatingAt(words, i, n)) {
        best = hit;
        bestLen = joined.length;
      }
    }
  }
  if (best || currentRagProfile().id !== "littelfuse") return best;
  // Littelfuse series datasheets cover parts named series + code
  // ("3425L200/60" → 3425L, "SMCJ15A" → SMCJ): longest series key (>= 4 chars)
  // that starts a query word. Other profiles keep exact matching only.
  for (const w of words) {
    // Part numbers only ("maximum" must not become the MAXI fuse series): the word
    // has a digit, and the series key either has one or is followed by one.
    if (!/\d/.test(w)) continue;
    for (let n = w.length - 1; n >= 4; n--) {
      const key = w.slice(0, n);
      if (!/\d/.test(key) && !/^\d/.test(w.slice(n))) continue;
      const hit = index.get(key);
      if (hit && n > bestLen) {
        best = hit;
        bestLen = n;
        break;
      }
    }
  }
  return best;
}

/** A series name from the query ("LCM300", "MINT1275", "NCF425"), if any. */
export function aeRequestedSeries(query = "") {
  const fromCatalog = aeCatalogSeries(query);
  if (fromCatalog) return fromCatalog;
  const q = normalizeAeQuery(query);
  // Standards / ratings look like model names ("IP67", "EN55032", "UL60950").
  const notSeries = /^(IP|IEC|EN|UL|CSA|MIL|VITA|ISO|CISPR|FCC|CE|RS|USB|PMBUS|DC|AC|AWG|TUV|CB|SEMI|STD|DO|RTCA|IPC|ROHS|REACH|ANSI|ETSI|NEMA)[-\s]?(STD)?[-\s]?\d/i;
  for (const m of q.matchAll(/\b([A-Z]{2,6}\d{2,5}[A-Z]{0,3})\b/g)) {
    if (!notSeries.test(m[1])) return m[1];
  }
  // A requirement value ("32V", "20A", "600W", "5mΩ") is never a series: as the MPN
  // filter it scoped "automotive fuse 20 A 32 V DC" to one shunt document.
  const cand = extractPartCandidates(q, { max: 3 }).find((c) => !notSeries.test(String(c).toUpperCase()) && !isValueUnitToken(c));
  return cand || "";
}

/** Value + unit tokens: "32V", "32VDC", "20A", "600W", "2.5mA", "10kA", "5mΩ", "125°C". */
const VALUE_UNIT_TOKEN_RE =
  /^[±+]?\d+(?:[.,]\d+)?(?:-\d+(?:\.\d+)?)?\s*(?:v(?:ac|dc|rms)?|kv|mv|a(?:ac|dc)?|ma|ka|ua|µa|w|kw|mw|j|kj|mj|hz|khz|mhz|ghz|Ω|ohms?|mΩ|kΩ|mohms?|kohms?|uf|µf|μf|nf|pf|mh|uh|µh|nh|°c|degc|mm|cm|ms|us|µs|ns|db|lux|%|pcs)$/i;
export function isValueUnitToken(token = "") {
  return VALUE_UNIT_TOKEN_RE.test(String(token).replace(/\s+/g, ""));
}

function pageLabel(r) {
  const p = Number(r.page);
  const e = Number(r.page_end);
  if (!Number.isFinite(p) || p <= 0) return "";
  return Number.isFinite(e) && e > p ? `pp. ${p}-${e}` : `p. ${p}`;
}

export function isSiteRoot(url = "") {
  try {
    return /^\/?$/.test(new URL(String(url)).pathname);
  } catch {
    return false;
  }
}

// manufacturer_key of the non-datasheet AE rows (see buildAeSiteDocs.js).
export const AE_SITE_KEY = "advanced_energy_site";
export const AE_EOL_KEY = "advanced_energy_eol";
const AE_SITE_KEYS = new Set([AE_SITE_KEY, AE_EOL_KEY, "advanced_energy_product_page"]);

/**
 * Support / policy / company questions (warranty, terms, RMA / repair, ordering,
 * privacy, code of conduct, quality / ISO, sustainability, EOL policy, acquisitions …).
 * Product spec words that look similar ("return loss", "delivers 300 W", UL / CE
 * certification, the TREK / TEGAM product brands) are not policy.
 */
export const AE_POLICY_QUESTION_RE =
  /\b(?:warrant\w*|guarantee\w*|terms?\s+(?:and|&)\s+conditions|t\s*&\s*c|terms\s+of\s+(?:sale|purchase|use|service)|conditions\s+of\s+(?:sale|purchase|supply)|returns?\s+(?:policy|process|material)|return\s+(?:a|my|the)\s+\w+|rma|repairs?|repair\s+services?|refurbish\w*|calibration\s+(?:service|program|plan)s?|service\s+(?:plans?|cent(?:er|re)s?|contracts?|requests?|locations?|offerings?)|field\s+service|total\s+service\s+plan|trade[-\s]?in|used\s+equipment|retrofit\w*|upgrades?\s+(?:service|program)|shipping|payment\s+terms|invoic\w*|order(?:ing)?\s+(?:support|process|status|online)|online\s+order\w*|how\s+(?:to|do\s+i|can\s+i)\s+(?:buy|order|purchase)|buy\s+online|online\s+store|authori[sz]ed\s+distributors?|sales\s+(?:office|contact|representative|rep)s?|technical\s+support|tech\s+support|customer\s+(?:support|service|experience)|contact\s+(?:ae|advanced\s+energy|support|sales)|privacy|personal\s+data|gdpr|cookies?\s+policy|code\s+of\s+(?:conduct|ethics|ethical\s+conduct)|ethic(?:s|al)\b|supplier\s+code|slavery|human\s+trafficking|conflict\s+minerals?|responsible\s+minerals?|ehs\b|environmental,?\s+health|sustainab\w*|esg\b|carbon\s+(?:neutral|footprint|emissions?)|quality\s+(?:policy|management|system|assurance|manual)|corporate\s+quality|iso\s*-?\s*(?:9001|13485|14001|45001|17025)|iso\s+(?:certif\w*|accredit\w*)|decontaminat\w*|tolerance\s+conformity|decision\s+rules?|eol\s+(?:policy|process|program|notice|notification)s?|end[-\s]of[-\s]life\s+(?:policy|process|program|support|notice|notification)s?|last[-\s]time[-\s]buy\s+(?:policy|process|program)|acquisitions?|acquired\s+(?:companies|brands|technolog\w*)|headquarter\w*|leadership\s+team|\bceo\b|careers?|job\s+openings?|trademarks?|company\s+(?:history|overview|profile|information)|about\s+(?:ae|advanced\s+energy)|who\s+is\s+advanced\s+energy|when\s+was\s+advanced\s+energy)\b/i;

// Contact / sales / samples / support hours / where to buy — only the support pages
// answer these ("24/5 live chat", "Find a Partner", "Online Order Support"); the
// datasheet footers gave an e-mail and the writer listed five unrelated PDFs.
export const AE_CONTACT_QUESTION_RE =
  /\b(?:samples?|talk\s+(?:to|with)\s+(?:sales|someone|somebody|a\s+(?:person|human)|an?\s+(?:expert|engineer|representative|agent))|speak\s+(?:to|with)\s+(?:sales|someone|somebody|an?\s+\w+)|contact\w*|get\s+in\s+touch|reach\s+(?:ae|advanced\s+energy|sales|support|someone|you)|phone\s+(?:number|support)|e-?mail\s+(?:address|support)|live\s+chat|chat\s+support|support\s+(?:hours|available|availability)|(?:what|which)\s+hours|business\s+hours|opening\s+hours|24\s*[x×/*]\s*[57]|(?:request|get|need)\s+(?:a\s+)?quot(?:e|ation)|rfq|where\s+(?:can\s+i|to|do\s+i|should\s+i)\s+(?:buy|purchase|order)|distributors?|partners?\s+(?:and|&)\s+distributors|buy\s+(?:directly|direct|online|from\s+(?:ae|advanced\s+energy))|purchase\s+(?:directly|online))\b|\b(?:buy|purchase|order)\b[^?]{0,50}\b(?:online|directly|direct\s+from)\b|\bonline\s+store\b/i;

// Overview / theory questions with no model number: what AE offers, product types and
// families, applications and industries, standard vs custom, OCP / M-CRPS concepts …
// The product-category, application and support pages (crawl_ae_site.py --sitemap)
// answer them; the datasheet search alone returned unrelated sheets.
const AE_OVERVIEW_RE =
  /\b(?:what|which)\b[^?]{0,60}\b(?:types?|kinds?|categor(?:y|ies)|products?|solutions?|services?|families|portfolio|technolog(?:y|ies)|offer\w*|provide\w*|supports?|makes?|manufactur\w*|sells?)\b|\bhow\s+(?:does|is|can|do)\s+(?:ae|advanced\s+energy)\b|\b(?:ae|advanced\s+energy)(?:['’]s)?\s+(?:offer\w*|solutions?|products?|portfolio|support\w*|involvement|capabilit\w*)\b|\bapplications?\b|\bindustr(?:y|ies)\b|\bmanufacturing\b|\bmarkets?\b|\bdifference\s+between\b[^?]{0,60}\b(?:standard|custom|configurable|modular|rack)\b|\bwhat\s+(?:is|are)\s+(?:an?\s+|the\s+)?(?:m-?crps|crps|ocp|orv3|open\s+rack|configurable|modular|custom|modified)\b|\bdocumentation\b|\bdocuments?\s+(?:are\s+)?(?:available|exist)\b|\bsupport\s+services\b|\bpower\s+range\b/i;

/**
 * "policy" (support / terms / contact), "overview" (what AE offers, applications,
 * product types — no model named), or "" (product / technical question).
 */
export function aeSiteQuestionKind(query = "", intent = null) {
  const q = String(query || "");
  if (isAePolicyQuestion(q, intent) || (AE_CONTACT_QUESTION_RE.test(q) && !["pinout", "comparison", "troubleshooting"].includes(intent?.intent))) return "policy";
  const named = (intent?.products || []).filter(Boolean).length || aeRequestedSeries(q);
  // "How should a customer handle an end-of-life AE product?" (no model) — EOL support page;
  // a named model goes to the EOL table lookup (aeEolLookup.js) before this.
  if (!named && /\bend[-\s]of[-\s]life\b|\beol\b|\bdiscontinued\b|\bobsolete\b|\blast[-\s]time[-\s]buy\b|\bltb\b/i.test(q)) return "policy";
  if (!named && AE_OVERVIEW_RE.test(q) && !["pinout", "comparison", "troubleshooting", "recommendation"].includes(intent?.intent)) return "overview";
  return "";
}

// manufacturer_key of the category / application / support pages and the series pages
export const AE_PAGE_KEYS = [AE_SITE_KEY, "advanced_energy_product_page"];

/** Query wording the pages use: "24x5" → "24/5 live chat", "sample" → sales support. */
export function expandAeSiteQuery(q = "") {
  let s = String(q || "");
  if (/\b24\s*[x×*]\s*([57])\b/i.test(s)) s += " 24/5 live chat support hours technical support team";
  if (/\bsamples?\b|\btalk\s+to\s+sales|\bsales\b/i.test(s)) s += " sales technical support contact find a partner distributors";
  if (/\b(?:hours|chat|phone|call)\b/i.test(s)) s += " live chat support";
  if (/\b(?:buy|purchase|order)\b[^?]{0,30}\b(?:online|directly|direct)\b|\bonline\s+store\b/i.test(s)) s += " online store how to buy online order support";
  return s;
}

// Per-product UL / CSA / TUV / CB certificates, REACH / RoHS declarations and CoCs
// (crawled from category pages) — evidence only when compliance is asked.
export const AE_CERT_ASKED_RE = /\b(?:certificat\w*|certif(?:ied|ication)|declarations?|compliance|compliant\s+with|rohs|reach|ul|csa|tuv|t[üu]v|cb\s+scheme|iec\s*\d+|en\s*\d+|conformity|coc)\b/i;
export function isCertificateDoc(r) {
  return /\b(?:certificate|declaration|coc|conformity|ul\/csa|tuv|t[üu]v|rohs|reach)\b/i.test(String(r?.docName || ""));
}

export function isAePolicyQuestion(query = "", intent = null) {
  const q = String(query || "").replace(/\breturn\s+loss\b/gi, "");
  if (!AE_POLICY_QUESTION_RE.test(q)) return false;
  // A spec question that only mentions a datasheet warranty line stays a product
  // question when the classifier calls it a pinout / comparison / troubleshooting turn.
  return !["pinout", "comparison", "troubleshooting"].includes(intent?.intent);
}

/** Milvus row → search-result row (formatSearchResultsBlock / citations shape). */
export function aeMilvusRowToSearchResult(r) {
  const series = r.product_generic || r.product_name || currentRagProfile().brand;
  const where = [r.section_path || r.section, pageLabel(r)].filter(Boolean).join(", ");
  // The chunk header names the real document kind ("[CSV2000 technical
  // reference | Advanced Energy | …]") — a TRN page is not "the datasheet".
  let docName = (String(r.text || "").match(/^\[([^|\]]+?)\s+\|/) || [])[1]?.trim() || `${series} datasheet`;
  // Littelfuse: legacy /media links are 404 — use the live (or archived) copy.
  let url = r.datasheet_url || "";
  if (currentRagProfile().id === "littelfuse") {
    url = liveLittelfuseUrl(url);
    docName = cleanLittelfuseDocName(docName);
    if (url && isArchivedLittelfuseCopy(url)) docName = `${docName} (archived copy)`;
  }
  // advancedenergy.com support / policy pages and the EOL database (buildAeSiteDocs.js):
  // not product datasheets — no "series product page" link, PDF only when it is one.
  const siteRow = AE_SITE_KEYS.has(String(r.manufacturer_key || ""));
  const isPdf = !siteRow || /\.pdf(?:$|[?#])/i.test(url);
  return {
    title: `${docName}${where ? ` — ${where}` : ""}`,
    docName,
    where,
    // Product (series) page — shown next to the PDF. A bare site root (SEI has no
    // per-series page URL) is not a product page.
    productUrl: siteRow || isSiteRoot(r.product_url) ? "" : r.product_url || "",
    url,
    snippet: String(r.text || "").trim(),
    sourceType: siteRow ? "official_page" : "datasheet",
    officialTechnicalPdf: isPdf,
    ...(siteRow ? { aeSitePage: true, isPdf } : {}),
    aeMilvus: true,
    retrievalBackend: "milvus",
    documentId: r.document_id || null,
    chunkId: r.chunk_id || null,
    page: r.page ?? null,
    series,
    isTable: Boolean(r.is_table),
    score: typeof r.distance === "number" ? r.distance : null,
  };
}

// Spec values with units in a question ("10 µF", "3%", "440 V"). A value after
// "below / under / max of / at least …" is a bound, not an exact cell value.
// Units a Littelfuse question may state: V / kV / mV, A / mA / kA, W / kW, J, Hz…GHz,
// Ω / mΩ / kΩ (RDS(on), shunts), µF…pF, µH / mH (inductors), °C (temperature), %.
const SPEC_VALUE_RE = /(\d+(?:\.\d+)?)\s*(µf|μf|uf|mfd|microfarads?|nf|pf|%|kv|mv|v(?:ac|dc|rms)?|volts?|ka|ma|a|amps?|kw|mw|w|watts?|ghz|mhz|khz|hz|mΩ|kΩ|mohms?|kohms?|ohms?|Ω|mh|µh|μh|uh|nh|j|joules?|°c|degc)(?![a-z])/gi;
const BOUND_BEFORE_RE = /(below|under|less\s+than|lower\s+than|smaller\s+than|at\s+most|up\s+to|not\s+exceeding|no\s+more\s+than|max(?:imum)?\s+of|above|over|more\s+than|greater\s+than|higher\s+than|at\s+least|min(?:imum)?\s+of|<=?|≤|>=?|≥)\s*$/i;
// Ranges ("between 3–6%", "10-20 µF", "12 to 24 V", "between 10 and 20 uF") are a
// min + max bound, never two exact values.
const RANGE_RE = new RegExp(
  String.raw`(?:between\s+)?(\d+(?:\.\d+)?)\s*(?:µf|μf|uf|%|v(?:ac|dc)?|a|ma|w|hz|ohms?|Ω)?\s*(?:–|—|-|to|and)\s*(\d+(?:\.\d+)?)\s*(µf|μf|uf|mfd|nf|pf|%|v(?:ac|dc)?|volts?|a|amps?|ma|w|watts?|hz|ohms?|Ω|j|ka)(?![a-z])`,
  "gi"
);
export function querySpecRequirements(query = "") {
  let q = String(query);
  const eq = [];
  const bounds = [];
  const withUnit = [];
  const ranges = [];
  q = q.replace(RANGE_RE, (whole, lo, hi, unit) => {
    // "12V-24V" style is still a range; a part-like "CAP-10/440" never reaches here (needs a unit after)
    const a = Number(lo);
    const b = Number(hi);
    if (!(a < b)) return whole;
    ranges.push({ min: String(a), max: String(b), unit });
    bounds.push({ value: String(a), op: "min" }, { value: String(b), op: "max" });
    return " ".repeat(whole.length);
  });
  // Dual values ("25+5 µF"): both sections are exact values.
  q = q.replace(/(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)\s*(µf|μf|uf|mfd)(?![a-z])/gi, (whole, a, b, unit) => {
    for (const v of [a, b]) {
      const num = String(Number(v));
      if (!eq.includes(num)) {
        eq.push(num);
        withUnit.push({ value: num, unit });
      }
    }
    return " ".repeat(whole.length);
  });
  for (const m of q.matchAll(SPEC_VALUE_RE)) {
    const num = String(Number(m[1]));
    const b = q.slice(Math.max(0, m.index - 24), m.index).match(BOUND_BEFORE_RE);
    if (b) {
      const op = /below|under|less|lower|smaller|most|up\s+to|exceed|no\s+more|max|<|≤/i.test(b[1]) ? "max" : "min";
      if (!bounds.some((x) => x.value === num)) bounds.push({ value: num, op });
    } else if (!eq.includes(num)) {
      eq.push(num);
      withUnit.push({ value: num, unit: m[2] });
    }
  }
  return { eq, bounds, withUnit, ranges };
}

// Series-level ratings ("1500 W" peak pulse power, "50 kA") are printed in the
// features text as value + unit, not in every table row.
const SERIES_LEVEL_UNIT_RE = /^(w|watts?|kw|j|joules?|ka)$/i;

/**
 * Littelfuse: documents of the asked product type whose text prints a series-level
 * rating the user asked for ("TVS … peak pulse power 1500 W" → the 1500 W series:
 * SMCJ, 1.5SMC …), for a scoped vector search. [] when none / too many.
 */
async function lfSeriesRatingDocs(query, { target } = {}) {
  const typeRx = lfProductTypePattern(query);
  if (!typeRx) return [];
  const { withUnit = [] } = querySpecRequirements(query);
  const ratings = withUnit.filter((x) => SERIES_LEVEL_UNIT_RE.test(x.unit) && x.value.length >= 2);
  if (!ratings.length) return [];
  const typed = aeDocumentIndex().filter((d) => d.sha256 && typeRx.test(String(d.localPdfStem || "").toLowerCase()));
  if (!typed.length) return [];
  const { findDocumentsWithTextMilvus } = await milvusModule();
  let ids = null;
  for (const r of ratings) {
    const u = r.unit.toLowerCase().startsWith("w") ? "W" : r.unit.toLowerCase().startsWith("j") ? "J" : "kA";
    const found = await findDocumentsWithTextMilvus([`${r.value}${u}`, `${r.value} ${u}`], {
      target,
      documentIds: typed.map((d) => d.sha256).slice(0, 400),
    });
    const set = new Set(found);
    ids = ids ? new Set([...ids].filter((x) => set.has(x))) : set;
  }
  const out = [...(ids || [])];
  return out.length && out.length <= 50 ? out : [];
}
export function querySpecValues(query = "") {
  const { eq, bounds } = querySpecRequirements(query);
  return [...new Set([...eq, ...bounds.map((b) => b.value)])];
}

function rowNumbers(line) {
  return line
    .split("|")
    .flatMap((c) => {
      // Dual capacitor cell "35+1" holds two values.
      const dual = c.trim().match(/^(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)\s*(?:[a-zµμ]{0,4})$/i);
      if (dual) return [dual[1], dual[2]];
      return [(c.trim().match(/^[±+]?(\d+(?:\.\d+)?)\s*(?:%|[a-zµμΩ ]{0,6})$/i) || [])[1]];
    })
    .filter(Boolean)
    .map((n) => String(Number(n)));
}

/** Table lines ("a | b | c") whose cells hold every value (a cell "10", "3%", "440 V ac"). */
export function tableRowMatchesValues(text = "", values = []) {
  return bestMatchingRow(text, values) !== null;
}
function bestMatchingRow(text = "", values = [], bounds = []) {
  if (values.length < 2) return null;
  let best = null;
  for (const line of String(text).split("\n")) {
    if (!line.includes("|")) continue;
    const list = rowNumbers(line);
    // The asked values are the row's leading ratings (Ihold | Itrip | Vmax …): a "2"
    // in the 8th numeric column is some other parameter.
    const lead = new Set(list.slice(0, values.length + 3));
    if (!values.every((v) => lead.has(v))) continue;
    const nums = new Set(list);
    // A bound written as the exact limit ("below 710 V" → a 710 V cell) ranks first.
    const score = bounds.filter((b) => nums.has(b.value)).length;
    if (!best || score > best.score) best = { line, score };
  }
  return best;
}

/**
 * Littelfuse parametric questions ("varistor 275 V AC, 350 V DC, clamping below
 * 710 V"): vector search finds similar tables (BA/BB 275 | 369 V) but not the
 * rows with those numbers. Find chunks whose text holds every exact value
 * (Milvus LIKE), keep those with ONE table row carrying all of them, prefer the
 * asked product type, and put them in front.
 */
async function addSpecRowChunks(query, rows, { target, max = 4 } = {}) {
  const { eq, bounds } = querySpecRequirements(query);
  const values = eq.length >= 2 ? eq : eq.length === 1 && bounds.length ? [eq[0], bounds[0].value] : [];
  if (values.length < 2) return rows;
  const { findChunksContainingAllMilvus } = await milvusModule();
  const typeRx = lfProductTypePattern(query);
  const typedIds = typeRx
    ? aeDocumentIndex()
        .filter((d) => d.sha256 && typeRx.test(String(d.localPdfStem || "").toLowerCase()))
        .map((d) => d.sha256)
    : [];
  // A named type with no indexed documents: nothing to add.
  if (typeRx && !typedIds.length) return rows;
  const cands = await findChunksContainingAllMilvus(values, { target, limit: 400, documentIds: typedIds.slice(0, 400) });
  const have = new Set(rows.map((r) => r.chunkId));
  let matched = cands
    .map((c) => ({ c, row: bestMatchingRow(c.text, values, bounds) }))
    .filter((x) => x.row && !have.has(x.c.chunk_id));
  if (typeRx) {
    // already scoped to the type's documents
  } else {
    // No product type named: only documents the vector search already found.
    const docs = new Set(rows.map((r) => r.documentId));
    matched = matched.filter((x) => docs.has(x.c.document_id));
  }
  matched.sort((a, b) => b.row.score - a.row.score);
  const perDoc = new Map();
  const extra = [];
  for (const x of matched) {
    const n = perDoc.get(x.c.document_id) || 0;
    if (n >= 2) continue;
    perDoc.set(x.c.document_id, n + 1);
    const r = aeMilvusRowToSearchResult(x.c);
    if (r.snippet) extra.push(r);
    if (extra.length >= max) break;
  }
  if (!extra.length) return rows;
  return [...extra, ...rows];
}

const ROW_QUERY_STOPWORDS = new Set(
  ("the and for with from that this which what who how suggest recommend need want find give show list part parts " +
    "product products series datasheet input output voltage current rated rating value values type types color colour " +
    "lens size please any some one can could would should littelfuse about between under over less more than").split(" ")
);

/**
 * Selection questions with ONE number + attributes ("indicator light, 24 V DC,
 * red lens"): vector search found the right datasheet but only some of its table
 * chunks — the PL-624-R row (24V DC | Red) sat in a sibling chunk, and the writer
 * mislabeled a 12 V part as 24 V. Read every chunk of the top retrieved
 * documents and put first the chunks whose ONE table row carries all asked
 * numbers and the most asked words. Milvus only — no mapping file.
 */
// Unit → pattern of how a datasheet prints it ("32V", "32 VDC", "32 Volt", "600 W", "50 kA", "5 mΩ").
function unitPattern(unit = "") {
  const u = String(unit).toLowerCase();
  if (/^(ka)$/.test(u)) return "ka";
  if (/^(ma)$/.test(u)) return "ma";
  if (/^(kv)$/.test(u)) return "kv";
  if (/^(mv)$/.test(u)) return "mv";
  if (/^v|^volt/.test(u)) return "v(?:ac|dc|rms|olts?)?";
  if (/^a|^amp/.test(u)) return "a(?:mps?)?";
  if (/^(kw)$/.test(u)) return "kw";
  if (/^w|^watt/.test(u)) return "w(?:atts?)?";
  if (/^j|^joule/.test(u)) return "j(?:oules?)?";
  if (/hz$/.test(u)) return u;
  if (/^(mΩ|mohms?)$/.test(u)) return "(?:mΩ|m\\s?ohms?)";
  if (/^(kΩ|kohms?)$/.test(u)) return "(?:kΩ|k\\s?ohms?)";
  if (/ohm|Ω/.test(u)) return "(?:Ω|ohms?)";
  if (/f$/.test(u)) return `${u.replace(/[µμu]/, "[µμu]")}`;
  if (u === "%") return "%";
  return u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Values printed WITH their unit anywhere in a document (title, header, ratings table). */
function documentValues(text = "", withUnit = []) {
  const found = new Set();
  const t = String(text);
  for (const { value, unit } of withUnit) {
    const re = new RegExp(`(?<![\\d.])${value.replace(".", "\\.")}(?:\\.0+)?\\s*${unitPattern(unit)}(?![a-z])`, "i");
    if (re.test(t)) found.add(value);
  }
  return found;
}

async function addDocumentRowChunks(query, rows, { target, maxDocs = 6, max = 3 } = {}) {
  const { eq, withUnit = [] } = querySpecRequirements(query);
  if (!eq.length || !rows.length) return rows;
  const words = [...new Set((String(query).toLowerCase().match(/[a-z][a-z-]{2,}/g) || []).filter((w) => !ROW_QUERY_STOPWORDS.has(w)))];
  const docIds = [...new Set(rows.map((r) => r.documentId).filter(Boolean))].slice(0, maxDocs);
  if (!docIds.length) return rows;
  const { loadDocumentRowsMilvus } = await milvusModule();
  const chunks = await loadDocumentRowsMilvus(docIds, { target });
  const productUrlByDoc = new Map(rows.filter((r) => r.productUrl).map((r) => [r.documentId, r.productUrl]));
  // Series-level ratings (32 V on a blade-fuse datasheet, 600 W on a TVS datasheet)
  // are printed once per document, not in each part's row.
  const docText = new Map();
  for (const c of chunks) {
    const id = c.metadata?.documentId;
    docText.set(id, `${docText.get(id) || ""}\n${c.text || ""}`);
  }
  const docVals = new Map([...docText].map(([id, t]) => [id, documentValues(t, withUnit)]));
  // Same quantity, other unit in the table column: 500 mA ↔ 0.5 A.
  const alts = new Map(eq.map((v) => [v, new Set([v])]));
  for (const { value, unit } of withUnit) {
    const n = Number(value);
    if (/^ma$/i.test(unit)) alts.get(value)?.add(String(n / 1000));
    if (/^a(mps?)?$/i.test(unit) && n < 10) alts.get(value)?.add(String(n * 1000));
  }
  const inLine = (v, nums) => [...(alts.get(v) || [v])].some((x) => nums.has(x));
  const scoreLine = (line, docId) => {
    if (!line.includes("|")) return -1;
    const nums = new Set(rowNumbers(line));
    const inRow = eq.filter((v) => inLine(v, nums));
    if (!inRow.length) return -1;
    const dv = docVals.get(docId) || new Set();
    // every asked value: in this row, or (series-level) printed in the document
    if (!eq.every((v) => inLine(v, nums) || dv.has(v))) return -1;
    const low = line.toLowerCase();
    return inRow.length * 3 + words.filter((w) => new RegExp(`(?<![a-z])${w}(?![a-z])`).test(low)).length;
  };
  const bestScore = (text, docId) => Math.max(-1, ...String(text || "").split("\n").map((l) => scoreLine(l, docId)));
  // What the current evidence already covers: only add chunks with a better row.
  const haveBest = Math.max(-1, ...rows.map((r) => bestScore(r.snippet, r.documentId)));
  const have = new Set(rows.map((r) => r.chunkId));
  const found = [];
  for (const c of chunks) {
    if (have.has(c.chunk_id)) continue;
    const score = bestScore(c.text, c.metadata?.documentId);
    if (score < 0 || score <= haveBest) continue;
    const md = c.metadata || {};
    found.push({
      score,
      row: aeMilvusRowToSearchResult({
        chunk_id: c.chunk_id,
        text: c.text,
        document_id: md.documentId,
        product_name: md.productName,
        product_generic: md.productGeneric,
        section: md.section,
        section_path: md.sectionPath,
        page: md.page,
        page_end: md.pageEnd,
        is_table: md.isTable,
        datasheet_url: md.datasheetUrl,
        product_url: productUrlByDoc.get(md.documentId) || "",
      }),
    });
  }
  if (!found.length) return rows;
  found.sort((a, b) => b.score - a.score);
  const extra = found.slice(0, max).map((x) => x.row).filter((r) => r.snippet);
  return [...extra, ...rows];
}

/**
 * Littelfuse capacitors (HCK motor-run): one datasheet whose ordering rows
 * ("Dual | 35+1 | 3% | 440 | 50/60 | CAP-35/1/440R | HCKS350D010R440850Z") are spread
 * over pages 2-9. Vector search returned only some pages: 35+1 µF was "not listed",
 * an oval request got the round CAP-70/5/440R, a range missed the oval rows and the
 * writer invented CAP-17.5/440R. Read every ordering row of the capacitor datasheet(s),
 * filter them deterministically and put the result first as a CATALOGUE MATCH row.
 * Case comes from the catalog number: "…R" = round, otherwise oval.
 */
const CAP_ROW_RE = /^\s*\|?\s*(Single|Dual)\s*\|\s*(\d+(?:\.\d+)?)(?:\s*\+\s*(\d+(?:\.\d+)?))?\s*\|\s*±?(\d+(?:\.\d+)?)\s*%\s*\|\s*(\d+)\s*\|\s*([\d/]+)\s*\|\s*(CAP-[A-Za-z0-9./-]+)\s*\|\s*([A-Z0-9]+)/i;

async function addCapacitorCatalogMatch(query, rows, { target } = {}) {
  const q = String(query || "");
  if (!/\bcapacitors?\b|\bµf\b|\bμf\b|\buf\b|\bmfd\b/i.test(q)) return rows;
  const { eq, ranges, withUnit = [] } = querySpecRequirements(q);
  const capRange = ranges.find((r) => /f|mfd/i.test(r.unit));
  const tolRange = ranges.find((r) => r.unit === "%");
  const capVals = withUnit.filter((x) => /f|mfd/i.test(x.unit)).map((x) => Number(x.value));
  const dualAsk = q.match(/(\d+(?:\.\d+)?)\s*\+\s*(\d+(?:\.\d+)?)\s*(?:µf|μf|uf|mfd)/i);
  if (!capRange && !capVals.length) return rows;
  const volt = withUnit.find((x) => /^v/i.test(x.unit));
  const tol = withUnit.find((x) => x.unit === "%");
  const docIds = [
    ...new Set(
      rows
        .filter((r) => /capacitor|hck/i.test(`${r.docName || ""} ${r.series || ""}`))
        .map((r) => r.documentId)
        .filter(Boolean)
    ),
  ].slice(0, 2);
  if (!docIds.length) return rows;
  const { loadDocumentRowsMilvus } = await milvusModule();
  const chunks = await loadDocumentRowsMilvus(docIds, { target });
  const byCatalog = new Map();
  for (const c of chunks) {
    for (const line of String(c.text || "").split("\n")) {
      const m = line.match(CAP_ROW_RE);
      if (!m) continue;
      const [, construction, c1, c2, tolerance, voltage, freq, catalog, ordering] = m;
      if (byCatalog.has(catalog)) continue;
      byCatalog.set(catalog, {
        construction: construction[0].toUpperCase() + construction.slice(1).toLowerCase(),
        c1: Number(c1),
        c2: c2 ? Number(c2) : null,
        tolerance: Number(tolerance),
        voltage: Number(voltage),
        freq,
        catalog,
        ordering,
        kase: /R$/i.test(catalog) ? "Round" : "Oval",
        page: c.metadata?.page ?? null,
        chunk: c,
      });
    }
  }
  const all = [...byCatalog.values()];
  if (!all.length) return rows;
  const wantCase = /\boval\b/i.test(q) ? "Oval" : /\bround\b/i.test(q) ? "Round" : "";
  const wantConstruction = dualAsk || /\bdual\b/i.test(q) ? "Dual" : /\bsingle\b/i.test(q) ? "Single" : "";
  const fits = (r) => {
    if (volt && r.voltage !== Number(volt.value)) return false;
    if (tol && !tolRange && r.tolerance !== Number(tol.value)) return false;
    if (tolRange && (r.tolerance < Number(tolRange.min) || r.tolerance > Number(tolRange.max))) return false;
    if (wantCase && r.kase !== wantCase) return false;
    if (wantConstruction && r.construction !== wantConstruction) return false;
    if (dualAsk) return r.c1 === Number(dualAsk[1]) && r.c2 === Number(dualAsk[2]);
    if (capRange) return r.c1 >= Number(capRange.min) && r.c1 <= Number(capRange.max);
    // one exact capacitance: the single-section part with that value
    return r.construction === "Single" && capVals.includes(r.c1);
  };
  const matched = all
    .filter(fits)
    .sort((a, b) => (a.construction === b.construction ? 0 : a.construction === "Single" ? -1 : 1) || a.c1 - b.c1 || (a.c2 ?? 0) - (b.c2 ?? 0) || a.kase.localeCompare(b.kase));
  const fmt = (r) =>
    `${r.construction} | ${r.c2 != null ? `${r.c1}+${r.c2}` : r.c1} | ${r.tolerance}% | ${r.voltage} | ${r.freq} | ${r.kase} | ${r.catalog} | ${r.ordering} | p. ${r.page ?? "?"}`;
  const header = "Construction | Capacitance (µF) | Tolerance | Voltage (V AC) | Frequency (Hz) | Case | Littelfuse catalog number | Ordering number | Page";
  let body;
  if (matched.length) {
    body =
      `CATALOGUE MATCH — every ordering row of this capacitor datasheet that meets the asked values (${matched.length} of ${all.length} rows checked; Case from the catalog number: suffix R = round case, no R = oval case). ` +
      `Recommend exactly these rows, all of them, and no other part number.\n${header}\n${matched.slice(0, 40).map(fmt).join("\n")}`;
  } else {
    const target1 = dualAsk ? Number(dualAsk[1]) : capRange ? (Number(capRange.min) + Number(capRange.max)) / 2 : capVals[0];
    const near = all
      .filter((r) => (!volt || r.voltage === Number(volt.value)) && (!wantCase || r.kase === wantCase))
      .sort((a, b) => Math.abs(a.c1 - target1) - Math.abs(b.c1 - target1))
      .slice(0, 4);
    body =
      `CATALOGUE MATCH — NO ordering row of this capacitor datasheet meets every asked value (${all.length} rows checked). Say so in the first sentence; the closest rows are below (name what differs). Case from the catalog number: suffix R = round, no R = oval.\n${header}\n${near.map(fmt).join("\n")}`;
  }
  const first = (matched[0] || all[0]).chunk;
  const md = first.metadata || {};
  const base = aeMilvusRowToSearchResult({
    chunk_id: `capacitor-catalog-match:${md.documentId}`,
    text: first.text,
    document_id: md.documentId,
    product_name: md.productName,
    product_generic: md.productGeneric,
    section: "Ordering Information",
    page: (matched[0] || all[0]).page,
    is_table: true,
    datasheet_url: md.datasheetUrl,
  });
  const header0 = (String(first.text || "").match(/^\[[^\]]*\]/) || [`[${base.docName}]`])[0];
  console.info(`[${currentRagProfile().logTag} RAG] capacitor catalogue match`, JSON.stringify({ rows: all.length, matched: matched.map((r) => r.catalog).slice(0, 20) }));
  return [{ ...base, snippet: `${header0}\n${body}` }, ...rows];
}

// Littelfuse product types: query words → datasheet file-name pattern.
const LF_PRODUCT_TYPES = [
  // Specific families first (checked before the generic relay / switch words).
  [/\bsurge\s+protective\s+devices?\b|\bspds?\b|\bsurge\s+protection\s+devices?\b/i, /spd|surge-protect/],
  [/\bthermistors?\b|\btemperature[-\s]+(?:sensors?|probes?)\b|\bthermistor\s+probes?\b|\brtds?\b/i, /thermistor|probe|rtd|temperature-sensor/],
  [/\breed\s+(?:switch(?:es)?|sensors?|relays?)\b/i, /reed/],
  [/\bignition\s+switch/i, /ignition/],
  [/\btoggle\s+switch/i, /toggle/],
  [/\brocker\s+switch/i, /rocker/],
  [/\btactile\s+switch|\bkeyswitch/i, /tactile|keyswitch/],
  [/\bpush\s*buttons?\b/i, /pushbutton/],
  [/\bgate\s+drivers?\b/i, /gate-driver|ix4\d/],
  [/\bigbts?\b/i, /igbt/],
  [/\bsic\s+(?:mosfets?|diodes?|schottky)|\bsilicon\s+carbide\b/i, /sic|lsic/],
  [/\bthyristors?\b|\bscrs?\b/i, /thyristor/],
  [/\brectifier\s+(?:diode\s+)?modules?\b|\bdiode\s+modules?\b/i, /diode-module|rectifier|power-semiconductors-vu|power-semiconductors-vbo/],
  [/\bcapacitors?\b/i, /capacitor|hard-start/],
  [/\binductors?\b|\bchokes?\b|\bemi\s+filters?\b/i, /inductor|emi-filter|emc-component/],
  [/\bresistors?\b|\bshunts?\b/i, /resistor|shunt/],
  [/\bconnectors?\b|\bsockets?\b|\bplugs?\b|\bbackshells?\b/i, /connector|socket|plug|backshell|savers|spacesplice|pole-cable|adapters/],
  [/\bheaters?\b/i, /heater/],
  [/\bcontactors?\b/i, /contactor/],
  [/\btransformers?\b/i, /transformer/],
  [/\brelays?\b/i, /relay/],
  [/\bcircuit\s+breakers?\b/i, /circuit-breaker|breaker/],
  [/\bfuse\s*holders?\b/i, /fuse-?holder|inlineholder/],
  [/\bfuse\s*blocks?\b/i, /fuse-?block|fuseblock/],
  [/\bbattery\s+(?:disconnect|switch)/i, /battery-(?:disconnect|switch)|battery-switch/],
  [/\bpilot\s+lights?\b|\bindicators?\b/i, /pilot-light|indicator/],
  // "panel fuse holder" / "panel disconnect" — not "limited panel space" or "control panel"
  [/\bshunt\s+trip\b|\bdisconnect\s+switch\b|\bpanel[-\s]+(?:mount(?:ed)?\s+)?(?:fuse|disconnect|switch)/i, /^lps|shunt-trip|panel/],
  [/\bsolenoids?\b/i, /solenoid/],
  [/\bvaristors?\b|\bmovs?\b/i, /varistor|mov/],
  [/\bgas\s+discharge\b|\bgdts?\b/i, /gas-discharge|gdt/],
  [/\bsidactor/i, /sidactor/],
  [/\btvs\b/i, /tvs/],
  [/\bptcs?\b|\bresettable\b/i, /ptc|polyfuse|resettable/],
];

/** File-name pattern of the product type a question names, or null. */
export function lfProductTypePattern(query = "") {
  const hit = LF_PRODUCT_TYPES.find(([rx]) => rx.test(String(query)));
  return hit ? hit[1] : null;
}
const QUALIFIER_STOP = new Set(["recommend", "suggest", "need", "with", "between", "least", "maximum", "minimum", "voltage", "current", "rating", "rated", "terminals", "input", "output", "number", "littelfuse", "series", "type", "that", "have", "which", "what", "from", "than", "more"]);

/** Datasheets of the product type the question names (≤ 50), narrowed by its other words. */
export function lfProductTypeDocs(query = "") {
  const q = String(query);
  const hit = LF_PRODUCT_TYPES.find(([rx]) => rx.test(q));
  if (!hit) return [];
  const docs = aeDocumentIndex().filter((d) => d.sha256 && hit[1].test(String(d.localPdfStem || "").toLowerCase()));
  if (!docs.length) return [];
  const words = [...new Set(q.toLowerCase().match(/[a-z]{4,}/g) || [])].filter((w) => !QUALIFIER_STOP.has(w) && !hit[0].test(w));
  // "vehicle connector" → connector datasheets whose file name also says "vehicle"
  let narrowed = docs;
  for (const w of words) {
    const stemW = w.replace(/s$/, "");
    const sub = narrowed.filter((d) => String(d.localPdfStem || "").toLowerCase().includes(stemW));
    if (sub.length >= 2) narrowed = sub;
  }
  return narrowed.length <= 50 ? narrowed : [];
}

/**
 * Top datasheet chunks for an AE question. Never throws — a Milvus outage
 * falls back to the web-search evidence path.
 */
export async function searchAeDatasheetsMilvus(query, { topK = Number(profileEnv("MILVUS_TOP_K", 6)), timeoutMs = Number(profileEnv("MILVUS_TIMEOUT_MS", 45_000)), series: seriesHint = "", altQuery = "", facetQueries = [], resourceQuestion = false, policyQuestion = false, overviewQuestion = false } = {}) {
  const profile = currentRagProfile();
  const q = normalizeAeQuery(query);
  if (!q) return { rows: [], ms: 0, error: null };
  const t0 = Date.now();
  try {
    const { searchDatasheetChunks } = await milvusModule();
    // AE support / policy question: the advancedenergy.com pages and policy PDFs
    // (manufacturer_key advanced_energy_site) first, datasheet chunks after —
    // they used to be the only evidence ("warranty" answered from a datasheet footer).
    if (profile.id === "ae" && policyQuestion) {
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`${profile.logTag} Milvus timeout after ${timeoutMs} ms`)), timeoutMs));
      const named = seriesHint && aeDocumentsForModel(seriesHint).docs.length;
      const [site, general] = await Promise.race([
        Promise.all([
          // "How do I return a product for repair?" does not say "RMA" — the RMA Request
          // page (4 steps) lost to T&C chunks; name the process in the query.
          searchDatasheetChunks({
            query: expandAeSiteQuery(/\b(?:return\w*|send\s+back|repair\w*|defective|faulty|broken)\b/i.test(q) && !/\brma\b/i.test(q) ? `${q} RMA request return material authorization` : q),
            mpn: null,
            manufacturerKey: AE_SITE_KEY,
            topK: 10,
            target: profile.milvusTarget,
          }),
          // A named product (e.g. "warranty of LCM300"): its own documents too.
          named
            ? searchDatasheetChunks({ query: q, documentIds: aeDocumentsForModel(seriesHint).docs.map((d) => d.sha256).filter(Boolean), topK: 3, target: profile.milvusTarget }).catch(() => null)
            : Promise.resolve(null),
        ]),
        timeout,
      ]);
      const seen = new Set();
      const perDoc = new Map();
      // "String Inverter Repair Services LLC" terms (AE's solar-inverter repair business)
      // outranked AE's own terms for "warranty" — only first when the question is about solar.
      const solarAsked = /\b(?:solar|inverters?|string\s+inverter|pv)\b/i.test(q);
      const solar = (r) => /string\s+inverter|solar/i.test(r.docName || "");
      const all = [...(site?.results || []), ...(general?.results || [])]
        .map(aeMilvusRowToSearchResult)
        .filter((r) => r.snippet && (seen.has(r.chunkId) ? false : seen.add(r.chunkId)));
      // AE's Terms of PURCHASE bind AE's suppliers; the writer quoted them as customer
      // rights ("AE bears all expenses for returned products"). Only for supplier questions.
      const supplierAsked = /\b(?:suppliers?|vendors?|purchase\s+orders?|sell(?:ing)?\s+to\s+(?:ae|advanced\s+energy)|terms\s+(?:and|&)\s+conditions\s+of\s+purchase|terms\s+of\s+purchase)\b/i.test(q);
      const purchaseTerms = (r) => /conditions\s+of\s+purchase/i.test(r.docName || "");
      const kept = (supplierAsked ? all : all.filter((r) => !purchaseTerms(r))).filter((r) => !isCertificateDoc(r) || AE_CERT_ASKED_RE.test(q));
      const ordered = solarAsked ? kept : [...kept.filter((r) => !solar(r)), ...kept.filter(solar)];
      // ≤ 3 chunks per document, so the RMA page is not pushed out by four T&C chunks
      const rows = ordered.filter((r) => {
        const n = perDoc.get(r.documentId) || 0;
        perDoc.set(r.documentId, n + 1);
        return n < 3;
      }).slice(0, 8);
      console.info(`[${profile.logTag} RAG] policy search`, JSON.stringify({ query: q.slice(0, 160), hits: rows.length, docs: [...new Set(rows.map((r) => r.docName))].slice(0, 6), ms: Date.now() - t0 }));
      if (rows.length) return { rows, ms: Date.now() - t0, series: null, mpnFiltered: false, error: null, policy: true };
    }
    // AE overview / theory question (no model): the product-category, application and
    // series pages answer it; datasheet chunks only as supporting detail (≤ 3, after).
    if (profile.id === "ae" && overviewQuestion && !policyQuestion) {
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`${profile.logTag} Milvus timeout after ${timeoutMs} ms`)), timeoutMs));
      // second page search with the classifier's category-worded query ("Advanced Energy
      // power supplies types AC-DC DC-DC high-voltage RF plasma") — one query alone found
      // only the medical pages for "what types of power supplies".
      const alt = normalizeAeQuery(altQuery);
      const [pages, altPages, sheets] = await Promise.race([
        Promise.all([
          searchDatasheetChunks({ query: expandAeSiteQuery(q), mpn: null, manufacturerKey: AE_PAGE_KEYS, topK: 14, target: profile.milvusTarget }),
          alt && alt.toLowerCase() !== q.toLowerCase()
            ? searchDatasheetChunks({ query: alt, mpn: null, manufacturerKey: AE_PAGE_KEYS, topK: 10, target: profile.milvusTarget }).catch(() => null)
            : Promise.resolve(null),
          searchDatasheetChunks({ query: q, mpn: null, topK: 6, target: profile.milvusTarget }).catch(() => null),
        ]),
        timeout,
      ]);
      const seen = new Set();
      const perDoc = new Map();
      const cap = (n) => (r) => {
        const k = perDoc.get(r.documentId) || 0;
        perDoc.set(r.documentId, k + 1);
        return k < n;
      };
      const offTopic = (r) => /conditions\s+of\s+purchase|string\s+inverter/i.test(r.docName || "") || (isCertificateDoc(r) && !AE_CERT_ASKED_RE.test(q));
      const toRows = (out) => (out?.results || []).map(aeMilvusRowToSearchResult).filter((r) => r.snippet && !offTopic(r));
      const a = toRows(pages);
      const b = toRows(altPages);
      const merged = [];
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if (a[i]) merged.push(a[i]);
        if (b[i]) merged.push(b[i]);
      }
      const pageRows = merged
        .filter((r) => (seen.has(r.chunkId) ? false : seen.add(r.chunkId)))
        .filter(cap(2))
        .slice(0, 12);
      // Spec-worded overview ("specifications of AE's 1200 W conduction-cooled PSUs"): the
      // best-ranked series pages' own datasheets too, not only their product pages.
      let seriesRows = [];
      if (/\bspec\w*|\bratings?\b|\befficien|\bdimensions?\b|\binput\b|\boutput\b|\bmechanical\b|\belectrical\b/i.test(q)) {
        const named = [...new Set(pageRows.filter((r) => /product page$/i.test(r.docName || "")).map((r) => String(r.docName).replace(/\s+(?:Series\s+)?product page$/i, "")))].slice(0, 2);
        const outs = await Promise.all(
          named.map((n) => {
            const ids = aeDocumentsForModel(n).docs.map((d) => d.sha256).filter(Boolean);
            return ids.length ? searchDatasheetChunks({ query: q, documentIds: ids, topK: 4, target: profile.milvusTarget }).catch(() => null) : Promise.resolve(null);
          })
        );
        seriesRows = outs.flatMap((o) => toRows(o)).filter((r) => (seen.has(r.chunkId) ? false : seen.add(r.chunkId))).slice(0, 6);
      }
      const sheetRows = toRows(sheets)
        .filter((r) => !r.aeSitePage && (seen.has(r.chunkId) ? false : seen.add(r.chunkId)))
        .filter(cap(1))
        .slice(0, seriesRows.length ? 1 : 3);
      const rows = [...pageRows, ...seriesRows, ...sheetRows];
      console.info(`[${profile.logTag} RAG] overview search`, JSON.stringify({ query: q.slice(0, 160), alt: alt.slice(0, 120), pages: pageRows.length, series: seriesRows.length, sheets: sheetRows.length, docs: [...new Set(rows.map((r) => r.docName))].slice(0, 12), ms: Date.now() - t0 }));
      if (pageRows.length) return { rows, ms: Date.now() - t0, series: null, mpnFiltered: false, error: null, overview: true };
    }
    // Product from the turn classifier ("it" → CSV2000BP-3) wins over regex guessing.
    const series = (seriesHint && aeRequestedSeries(seriesHint)) || aeRequestedSeries(q);
    // Known model → its own documents from the crawler mapping (sha256 =
    // Milvus document_id). "CSV1600" is not an MPN in the index (series "CSV"),
    // and the text-match fallback picked CSU1600AT instead.
    const docs = seriesHint ? aeDocumentsForModel(seriesHint).docs : [];
    const documentIds = [...new Set(docs.map((d) => d.sha256).filter(Boolean))];
    const work = searchDatasheetChunks({
      query: q,
      mpn: series || null,
      ...(documentIds.length ? { documentIds } : {}),
      topK: Math.min(Math.max(1, topK), 12),
      target: profile.milvusTarget,
    });
    // Selection questions ("suggest a fuse with 20 A and 32 V DC") match datasheet
    // tables poorly as typed; the classifier's datasheet-worded query ("Automotive
    // blade fuse 32 VDC 20 A") finds the right series. Search both, rewrite first.
    const alt = normalizeAeQuery(altQuery);
    const altWork =
      alt && alt.toLowerCase() !== q.toLowerCase() && !series && !documentIds.length
        ? searchDatasheetChunks({ query: alt, topK: Math.min(Math.max(1, topK), 12), target: profile.milvusTarget }).catch(() => null)
        : Promise.resolve(null);
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`${profile.logTag} Milvus timeout after ${timeoutMs} ms`)), timeoutMs));
    const [{ results, mpnKey, mpnFiltered }, altOut] = await Promise.race([Promise.all([work, altWork]), timeout]);
    let rows = results.map(aeMilvusRowToSearchResult).filter((r) => r.snippet);
    if (altOut?.results?.length) {
      const altRows = altOut.results.map(aeMilvusRowToSearchResult).filter((r) => r.snippet);
      const seen = new Set();
      rows = [...altRows, ...rows].filter((r) => (seen.has(r.chunkId) ? false : seen.add(r.chunkId))).slice(0, Math.max(topK, 6) + 2);
    }
    // littelfuse.com test uploads ("PROD-TEST", "TEST-ITEM-WITH-ATTACHEMENT") are not product documents
    if (profile.id === "littelfuse") rows = rows.filter((r) => !isJunkLittelfuseDoc(r.docName));
    let specRows = 0;
    let typeRows = 0;
    // Littelfuse: "recommend a vehicle connector with 12-24 V" — the spec words pull
    // contactor / battery-combiner tables; search the named product type's own
    // datasheets too and put those first.
    if (profile.id === "littelfuse" && !series && !documentIds.length) {
      // Series-level rating asked ("TVS … 1500 W") → that type's documents printing it;
      // else the type's documents narrowed by the query words (≤ 50).
      const ratingIds = await lfSeriesRatingDocs(q, { target: profile.milvusTarget }).catch(() => []);
      const typeDocs = ratingIds.length ? ratingIds.map((sha256) => ({ sha256 })) : lfProductTypeDocs(q);
      if (typeDocs.length) {
        try {
          const scoped = await searchDatasheetChunks({
            query: q,
            documentIds: typeDocs.map((d) => d.sha256),
            topK: 4,
            target: profile.milvusTarget,
          });
          const have = new Set(rows.map((r) => r.chunkId));
          const extra = (scoped.results || []).map(aeMilvusRowToSearchResult).filter((r) => r.snippet && !have.has(r.chunkId));
          typeRows = extra.length;
          const typeIds = new Set(typeDocs.map((d) => d.sha256));
          // Same-type rows of the general search stay; other types go to the back.
          rows = [...extra, ...rows.filter((r) => typeIds.has(r.documentId)), ...rows.filter((r) => !typeIds.has(r.documentId))].slice(0, Math.max(topK, 6) + 2);
        } catch (err) {
          console.warn(`[${profile.logTag} RAG] product-type search failed:`, err?.message || err);
        }
      }
    }
    // Category / application questions ("24 V DC control panel with vibration — which
    // product categories should I prioritize?"): one long query finds one product type
    // (relays). One search per classifier facet ("surface mount fuse vibration",
    // "PTC resettable fuse 24 V", "TVS diode 24 V") covers every category.
    const facets = [...new Set((Array.isArray(facetQueries) ? facetQueries : []).map(normalizeAeQuery).filter(Boolean))].slice(0, 5);
    let facetRows = 0;
    if (profile.id === "littelfuse" && facets.length >= 2 && !series && !documentIds.length) {
      const perFacet = await Promise.all(
        facets.map(async (f) => {
          let typeDocs = lfProductTypeDocs(f);
          // "surface mount fuse 24 V DC vibration": vector search ranks PTC catalogs first;
          // search the fuse datasheets themselves (~330 sheets: fuse-440, nano2, pico …).
          if (!typeDocs.length && /\bfuses?\b/i.test(f) && !/\bptcs?\b|resettable|polyfuse|polyswitch|holders?|blocks?/i.test(f)) {
            typeDocs = aeDocumentIndex().filter((d) => {
              const s = String(d.localPdfStem || "").toLowerCase();
              return (
                d.sha256 &&
                /(^|[-_])fuses?([-_]|$)|nano2|(^|[-_])pico|(^|[-_])\d*ev(1k)?([-_]|$)|(^|[-_])hev|high-?voltage-fuse|highcurrent/.test(s) &&
                !/ptc|holder|block|resettable|polyfuse|telenetwork|clip|kit|tester|shunt/.test(s)
              );
            }).slice(0, 400);
          }
          const out = await searchDatasheetChunks({
            query: f,
            ...(typeDocs.length ? { documentIds: typeDocs.map((d) => d.sha256) } : {}),
            topK: 10,
            target: profile.milvusTarget,
          }).catch(() => null);
          // A protection facet ("varistor 24 V surge") must not bring relay / switch /
          // transformer sheets that only share the voltage words; a fuse facet must not
          // bring PTC catalogs or fuse holders, and the other way round.
          const offTypes = [/relay|switch|pushbutton|transformer|contactor|pilot-light|indicator|solenoid|heater|connector/i];
          if (/\bfuses?\b/i.test(f) && !/\bptcs?\b|resettable|polyfuse|polyswitch/i.test(f)) offTypes.push(/ptc|polyswitch|resettable|telenetwork|polyfuse/i);
          if (/\bfuses?\b/i.test(f) && !/holders?|blocks?/i.test(f)) offTypes.push(/holder|fuse-?block|fuseblock/i);
          const got = (out?.results || [])
            .map(aeMilvusRowToSearchResult)
            .filter((r) => r.snippet && !isJunkLittelfuseDoc(r.docName) && offTypes.every((rx) => rx.test(f) || !rx.test(String(r.docName || ""))));
          // Distinct datasheets first: three series of one category beat three chunks of one sheet.
          const seenDoc = new Set();
          const distinct = got.filter((r) => (seenDoc.has(r.documentId) ? false : seenDoc.add(r.documentId)));
          return [...distinct, ...got.filter((r) => !distinct.includes(r))].slice(0, 3);
        })
      );
      const merged = [];
      for (let i = 0; i < 3; i++) for (const list of perFacet) if (list[i]) merged.push(list[i]);
      const seen = new Set();
      const before = rows.length;
      rows = [...merged, ...rows.slice(0, 3)].filter((r) => (seen.has(r.chunkId) ? false : seen.add(r.chunkId))).slice(0, 14);
      facetRows = merged.length;
      console.info(`[${profile.logTag} RAG] facet search`, JSON.stringify({ facets, perFacet: perFacet.map((l) => l.map((r) => r.docName).join(" | ")), kept: rows.length, before }));
    }
    // Littelfuse resource questions (application notes, white papers, guides, fuseology …):
    // the ingested technical resources answer them — search those documents first.
    let resourceHits = 0;
    if (profile.id === "littelfuse" && resourceQuestion && !series && !documentIds.length) {
      const resourceDocs = aeDocumentIndex().filter(
        (d) =>
          d.sha256 &&
          (/^(?:whitepaper|technicalpaper|applicationnote|guide|catalog|applicationsolutionbrief)$/i.test(String(d.documentType || "").replace(/[^a-z]/gi, "")) ||
            /\b(?:white paper|technical paper|application note|application brief|guide|catalog)$/i.test(String(d.documentTitle || "")))
      );
      const ids = resourceDocs.map((d) => d.sha256);
      if (ids.length) {
        // Documents whose title / file name carries the question's topic words
        // ("battery energy storage", "BESS", "fuseology") — vector search alone ranked
        // big catalogs above the 5-page BESS white paper.
        const STOP = /^(?:littelfuse|which|what|that|this|with|from|for|the|and|technical|paper|papers|resource|resources|document|documents|specifically|addresses|address|explain|explains|find|summarize|design|principles|key|each|application|note|notes|white|guide|guides|catalog|comprehensive|circuit|protection)$/i;
        const words = [...new Set((q.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || []).filter((w) => !STOP.test(w)))];
        // "BESS", "BESSs", "SPD", "TVS" — topic acronyms count double
        const acronyms = (q.match(/\b[A-Z]{3,6}s?\b/g) || []).map((a) => a.replace(/s$/, "").toLowerCase());
        const topical = resourceDocs
          .map((d) => {
            const name = `${d.documentTitle || ""} ${d.localPdfStem || ""}`.toLowerCase();
            const hits = words.filter((w) => name.includes(w.replace(/s$/, ""))).length + acronyms.filter((a) => new RegExp(`(?:^|[^a-z])${a}s?(?:[^a-z]|$)`).test(name)).length * 2;
            return { d, hits };
          })
          .filter((x) => x.hits >= 2)
          .sort((a, b) => b.hits - a.hits)
          .slice(0, 8)
          .map((x) => x.d.sha256);
        const askedKind = /white\s*paper|technical\s+paper/i.test(q) ? /(?:white|technical) paper/i : /application\s+note|app\s+note/i.test(q) ? /application note/i : /guide/i.test(q) ? /guide/i : /catalog/i.test(q) ? /catalog/i : null;
        const [out, topicOut] = await Promise.all([
          searchDatasheetChunks({ query: q, documentIds: ids.slice(0, 400), topK: 10, target: profile.milvusTarget }).catch(() => null),
          topical.length ? searchDatasheetChunks({ query: q, documentIds: topical, topK: 6, target: profile.milvusTarget }).catch(() => null) : Promise.resolve(null),
        ]);
        const topicalSet = new Set(topical);
        const got = [...(topicOut?.results || []), ...(out?.results || [])].map(aeMilvusRowToSearchResult).filter((r) => r.snippet);
        // topic-named documents first, then the asked document kind, then vector order
        const rank = (r) => (topicalSet.has(r.documentId) ? 2 : 0) + (askedKind && askedKind.test(r.docName || "") ? 1 : 0);
        const ordered = got.map((r, i) => ({ r, i })).sort((a, b) => rank(b.r) - rank(a.r) || a.i - b.i).map((x) => x.r);
        const seenDoc = new Set();
        const distinct = ordered.filter((r) => (seenDoc.has(r.documentId) ? false : seenDoc.add(r.documentId)));
        const picked = [...distinct, ...ordered.filter((r) => !distinct.includes(r))].slice(0, 6);
        const seen = new Set();
        rows = [...picked, ...rows].filter((r) => (seen.has(r.chunkId) ? false : seen.add(r.chunkId))).slice(0, 14);
        resourceHits = picked.length;
        console.info(`[${profile.logTag} RAG] resource search`, JSON.stringify({ resources: ids.length, picked: picked.map((r) => r.docName) }));
      }
    }
    if (profile.id === "littelfuse" && !facetRows && !resourceHits) {
      const before = rows.length;
      rows = await addSpecRowChunks(q, rows, { target: profile.milvusTarget }).catch((err) => {
        console.warn(`[${profile.logTag} RAG] spec-row expansion failed:`, err?.message || err);
        return rows;
      });
      // One number + attributes: complete the table from the found datasheets' other chunks.
      rows = await addDocumentRowChunks(q, rows, { target: profile.milvusTarget }).catch((err) => {
        console.warn(`[${profile.logTag} RAG] document-row expansion failed:`, err?.message || err);
        return rows;
      });
      specRows = rows.length - before;
    }
    if (profile.id === "littelfuse") {
      rows = await addCapacitorCatalogMatch(q, rows, { target: profile.milvusTarget }).catch((err) => {
        console.warn(`[${profile.logTag} RAG] capacitor catalogue match failed:`, err?.message || err);
        return rows;
      });
    }
    console.info(
      `[${profile.logTag} RAG] milvus retrieve`,
      JSON.stringify({ query: q.slice(0, 160), series: mpnKey, mpnFiltered, hits: rows.length, specRows, typeRows, ms: Date.now() - t0 })
    );
    return { rows, ms: Date.now() - t0, series: mpnKey, mpnFiltered, error: null };
  } catch (err) {
    console.warn(`[${profile.logTag} RAG] milvus retrieve failed:`, err?.message || err);
    return { rows: [], ms: Date.now() - t0, error: err?.message || String(err) };
  }
}

/**
 * Comparison turns: one MPN-filtered search per product (a single search is
 * scoped to ONE series, so the second product's chunks never came back), then
 * interleaved so every product is represented in the evidence.
 */
export async function searchAeComparisonMilvus(products = [], query = "", { perProduct = Number(profileEnv("COMPARE_TOP_K", 4)), timeoutMs = Number(profileEnv("MILVUS_TIMEOUT_MS", 45_000)) } = {}) {
  const list = [...new Set((products || []).map((p) => String(p || "").trim()).filter(Boolean))].slice(0, 3);
  if (list.length < 2) return searchAeDatasheetsMilvus(query, { series: list[0] || "", timeoutMs });
  const t0 = Date.now();
  const outs = await Promise.all(
    list.map((p) => {
      // Query names only this product so BM25 / rerank score its own chunks.
      const others = list.filter((o) => o !== p);
      let q = String(query || "");
      for (const o of others) q = q.replace(new RegExp(o.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
      if (!q.toLowerCase().includes(p.toLowerCase())) q = `${p} ${q}`;
      return searchAeDatasheetsMilvus(q.replace(/\b(vs\.?|versus|and|compare|comparison|difference between|with)\b/gi, " ").replace(/\s+/g, " ").trim(), {
        topK: perProduct,
        timeoutMs,
        series: p,
      });
    })
  );
  // Grouped per product (all of A, then all of B) and labelled, so the writer
  // reads each product's evidence as one block instead of alternating chunks —
  // interleaving made it attribute one product's row to the other.
  const rows = [];
  const seen = new Set();
  outs.forEach((o, k) => {
    for (const r of o?.rows || []) {
      if (seen.has(r.chunkId || r.snippet)) continue;
      seen.add(r.chunkId || r.snippet);
      rows.push({ ...r, compareProduct: list[k], title: `[${list[k]}] ${r.title}` });
    }
  });
  const error = outs.every((o) => o?.error) ? outs[0].error : null;
  console.info(`[${currentRagProfile().logTag} RAG] comparison retrieve`, JSON.stringify({ products: list, hits: rows.length, perProduct: outs.map((o) => o?.rows?.length || 0), ms: Date.now() - t0 }));
  return { rows, ms: Date.now() - t0, series: list.join(" | "), mpnFiltered: outs.some((o) => o?.mpnFiltered), error };
}

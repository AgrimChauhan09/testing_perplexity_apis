/**
 * Turns natural-language Rochester questions into commerce API search plans.
 */
import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  normalizePartKey,
  sanitizePartTypography,
} from "../shared/partNumbers.js";
import {
  applyTaxonomyToCommercePlan,
  buildTaxonomyCommerceSearchTerms,
  detectTaxonomyIntent,
  isPowerManagementSubcategory,
} from "../catalog/rochesterTaxonomy.js";
import {
  buildDiscreteSwitchCommerceSearchTerms,
  buildLinearRegulatorCommerceSearchTerms,
  extractOutputVoltageHint,
} from "../catalog/rochesterCatalogFilters.js";
import { isPriorProductListFollowUp } from "../intent/rochesterProductMemory.js";
function parseMaxUnitPriceUsd(query = "") {
  const m = String(query || "").match(/\b(?:under|below|less than|priced under)\s+\$?\s*(\d+(?:\.\d+)?)/i);
  return m ? Number(m[1]) : null;
}

const SKIP_CATALOG_TOKENS = new Set(["tls360"]);

function catalogPartFromQuery(query = "") {
  return (
    extractPartCandidates(query, { max: 4 }).find((token) => {
      const key = normalizePartKey(token);
      return key.length >= 8 && !SKIP_CATALOG_TOKENS.has(key);
    }) || ""
  );
}

const COUNT_WORDS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const MANUFACTURER_HINTS = [
  { re: /\btexas\s+instruments\b|\b(?:^|\s)ti(?:\s|$)/i, search: "Texas Instruments", key: "ti" },
  { re: /\brenesas\b/i, search: "Renesas", key: "renesas" },
  { re: /\banalog\s+devices\b|\b(?:^|\s)adi(?:\s|$)/i, search: "Analog Devices", key: "adi" },
  { re: /\bfairchild\b/i, search: "Fairchild", key: "fairchild" },
  { re: /\bstmicro\b|\bst\s+micro\b/i, search: "STMicroelectronics", key: "stm" },
  { re: /\bnxp\b/i, search: "NXP", key: "nxp" },
  { re: /\bmicrochip\b/i, search: "Microchip", key: "microchip" },
  { re: /\binfineon\b/i, search: "Infineon", key: "infineon" },
  { re: /\bon\s*semi\b|\bonsemi\b/i, search: "onsemi", key: "onsemi" },
];

const TECHNOLOGY_FALLBACK_TERMS = [
  { re: /\b(timer|555|oscillator|clock)\b/i, term: "timer" },
  { re: /\b(ldo|regulator|volt(?:age)?\s+reg)\b/i, term: "voltage regulator" },
  { re: /\b(mosfet|fet|transistor)\b/i, term: "mosfet" },
  { re: /\b(memory|sram|dram|flash|eeprom)\b/i, term: "memory" },
  { re: /\b(mcu|microcontroller|processor)\b/i, term: "microcontroller" },
  { re: /\b(sensor|adc|dac)\b/i, term: "sensor" },
  { re: /\b(operational amplifiers?|op[- ]?amps?)\b/i, term: "operational amplifier" },
  { re: /\b(diode|rectifier)\b/i, term: "diode" },
  { re: /\b(connector|relay|switch)\b/i, term: "connector" },
];

const BROWSE_RE =
  /\b(products?|parts?|catalog(?:ue)?|skus?|opns?|components?|semiconductors?|inventory|line[\s-]?card)\b/i;

function normalizeParametricSearchTerm(query = "") {
  return String(query)
    .replace(/\bsurface[- ]?mount(?:ed)?\b/gi, "SMD")
    .replace(/\blow[- ]?drop[- ]?out\b/gi, "LDO")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function stripBoilerplate(query = "") {
  return String(query)
    .replace(/\brochester(\s+electronics)?\b/gi, " ")
    .replace(/\brocelec\.com\b/gi, " ")
    .replace(/\b(on your (site|website)|from your (site|catalog(?:ue)?))\b/gi, " ")
    .replace(/\b(show me|give me|tell me|list|find|search for|looking for|i need|can you|please)\b/gi, " ")
    .replace(/\b(any|some|few|random|example|sample)\b/gi, " ")
    .replace(
      new RegExp(
        `\\b${PRODUCT_COUNT_TOKEN}\\b[\\s\\S]{0,120}?\\b(?:different\\s+)?${PRODUCT_COUNT_NOUNS}\\b`,
        "gi"
      ),
      " "
    )
    .replace(/\bof\s+(them|yours)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PRODUCT_COUNT_TOKEN =
  "(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)";
const PRODUCT_COUNT_NOUNS =
  "(?:products?|parts?|items?|skus?|opns?|options?|examples?|suggestions?|regulators?|converters?|ics?|op[- ]?amps?)";

function parseCountToken(token) {
  const raw = String(token || "").toLowerCase();
  if (/^\d+$/.test(raw)) return Math.min(20, Math.max(1, parseInt(raw, 10)));
  return Math.min(20, COUNT_WORDS[raw] || 5);
}

/** "Find a 3.3 V linear regulator" must not parse loose count token `3` from `3.3 V`. */
function countTokenIsOutputVoltage(query = "", token = "", matchIndex = 0) {
  const t = String(token || "");
  if (!/^\d{1,2}$/.test(t)) return false;
  const q = String(query || "");
  const idx = matchIndex >= 0 ? matchIndex : q.search(new RegExp(`\\b${t}\\b`));
  if (idx < 0) return false;
  const tail = q.slice(idx);
  return new RegExp(`^${t}\\.\\d+\\s*v\\b`, "i").test(tail.trim());
}

const MEASUREMENT_UNIT_RE =
  /^(?:[.,]\d|\s*(?:[-–]|to)\s*\d|\s*(?:k|m|µ|u|n|p|g)?(?:v|a|w|hz|bps|sps|s|Ω|ohms?|db|bits?|lsbs?|bytes?|°|%|c\b|f\b|x\b)(?![a-z]))/i;

/**
 * A count token that is really a measurement or a range bound ("0-3.3 V", "5 V on both
 * sides", "10% of the bit time", "50 Mbps") — "0-3.3 V … converter" made a one-product
 * list and "5 V … part-to-part skew" a five-product list, so datasheet questions were
 * answered from catalogue rows.
 */
function countTokenIsMeasurement(query = "", token = "", matchIndex = -1) {
  const q = String(query || "");
  const t = String(token || "");
  const idx = matchIndex >= 0 ? q.toLowerCase().indexOf(t.toLowerCase(), matchIndex) : -1;
  if (idx < 0) return false;
  if (/[\d.,\-–=±×]\s*$/.test(q.slice(Math.max(0, idx - 2), idx))) return true;
  return MEASUREMENT_UNIT_RE.test(q.slice(idx + t.length));
}

/** "part-to-part skew", "parts-per-million": a compound word, not a product noun. */
function nounIsCompound(query = "", match) {
  const end = match.index + match[0].length;
  return /^-[a-z]/i.test(String(query || "").slice(end, end + 2));
}

/**
 * "pin 5 to trim this part", "Figure 3", "Table 2", "Equation 4", "channel 2": the number is
 * an index / label, not a list size — "pin 5 … this part" made a five-product list and sent
 * a datasheet follow-up to the catalogue path.
 */
function countTokenIsIndexLabel(query = "", token = "", matchIndex = -1) {
  const q = String(query || "");
  const idx = matchIndex >= 0 ? q.toLowerCase().indexOf(String(token || "").toLowerCase(), matchIndex) : -1;
  if (idx < 0) return false;
  return /\b(?:pins?|pin\s*(?:no\.?|number|#)|#|no\.|figures?|fig\.?|tables?|equations?|eq\.?|sections?|steps?|pages?|p\.|channels?|ch\.?|rev\.?|revision|turns?|options?|cases?|modes?|bits?|bytes?|registers?|address(?:es)?)\s*$/i.test(
    q.slice(Math.max(0, idx - 24), idx)
  );
}

/** "… this part / that device / the same part": one referenced part, not a list noun. */
function nounIsSingularReference(query = "", match) {
  const q = String(query || "");
  const nounStart = match.index + match[0].search(new RegExp(`${PRODUCT_COUNT_NOUNS}$`, "i"));
  if (nounStart < match.index) return false;
  return /\b(?:this|that|the|same|my|our|your|its)\s+(?:same\s+)?$/i.test(q.slice(Math.max(0, nounStart - 16), nounStart));
}

function validCountMatch(q, m) {
  return (
    m &&
    !countTokenIsOutputVoltage(q, m[1], m.index) &&
    !countTokenIsMeasurement(q, m[1], m.index) &&
    !countTokenIsIndexLabel(q, m[1], m.index) &&
    !nounIsCompound(q, m) &&
    !nounIsSingularReference(q, m)
  );
}

/**
 * Detects "Find 3 Rochester Electronics products …" style list counts (words may appear between number and noun).
 * @returns {{ count: number, explicit: true } | null}
 */
export function productListCountFromQuery(query = "") {
  const q = String(query || "");
  const adjacent = q.match(
    new RegExp(`\\b${PRODUCT_COUNT_TOKEN}\\s+(?:different\\s+)?${PRODUCT_COUNT_NOUNS}\\b`, "i")
  );
  if (validCountMatch(q, adjacent)) {
    return { count: parseCountToken(adjacent[1]), explicit: true };
  }

  for (const loose of q.matchAll(
    new RegExp(
      `\\b${PRODUCT_COUNT_TOKEN}\\b[\\s\\S]{0,120}?\\b(?:different\\s+)?${PRODUCT_COUNT_NOUNS}\\b`,
      "gi"
    )
  )) {
    if (validCountMatch(q, loose)) return { count: parseCountToken(loose[1]), explicit: true };
  }

  if (/\b(a few|several)\s+(products?|parts?)\b/i.test(q)) return { count: 5, explicit: true };
  if (/\bsome\s+(products?|parts?|examples?)\b/i.test(q)) return { count: 6, explicit: true };

  // "Two more things: …" / "one more question" is a list of questions, not of products.
  const more = q.match(
    new RegExp(
      `\\b${PRODUCT_COUNT_TOKEN}\\s+more\\b(?!\\s+(?:things?|questions?|points?|details?|checks?|items?|issues?|asks?|follow[- ]?ups?|specs?|parameters?|values?|numbers?)\\b)`,
      "i"
    )
  );
  if (more) return { count: parseCountToken(more[1]), explicit: true };

  return null;
}

export function parseDesiredProductCount(query = "", defaultCount = 10) {
  const hit = productListCountFromQuery(query);
  if (hit) return hit.count;
  return Math.min(20, Math.max(1, defaultCount));
}

export function extractManufacturerHint(query = "") {
  const q = String(query || "");
  const hits = MANUFACTURER_HINTS.filter((row) => row.re.test(q));
  if (!hits.length) return null;
  return hits.sort((a, b) => b.search.length - a.search.length)[0];
}

function technologyFallbackTerm(query = "") {
  const q = String(query || "");
  for (const row of TECHNOLOGY_FALLBACK_TERMS) {
    if (row.re.test(q)) return row.term;
  }
  return "";
}

export function isRochesterBrowseQuery(query = "") {
  const q = String(query || "").trim();
  if (!q) return false;
  if (catalogPartFromQuery(q)) return false;
  if (
    /\b(this|that|the)\s+product\b/i.test(q) &&
    /\b(rohs|lead[- ]?free|package|stock|price|datasheet|spec|compliant|eccn|hts)\b/i.test(q)
  ) {
    return false;
  }
  return (
    BROWSE_RE.test(q) ||
    /\b(what do you (sell|carry|stock)|recommend|suggest)\b/i.test(q) ||
    /\bgive\s+(?:me\s+)?\d{1,2}\s+(?:different\s+)?(?:products?|parts?|items?)\b/i.test(q)
  );
}

const DISCOVERY_PRONOUN_RE =
  /\b(it|its|it's|this part|that part|the same part|what about it|that same)\b/i;

/**
 * Fresh catalogue search — do not pin the prior turn's MPN (X28C512-style stuck thread).
 */
export function isRochesterCatalogDiscoveryTurn(query = "") {
  const q = String(query || "").trim();
  if (!q) return false;
  if (isPriorProductListFollowUp(q)) return false;
  if (DISCOVERY_PRONOUN_RE.test(q)) return false;
  if (
    /\b(this|that)\s+product\b/i.test(q) &&
    /\b(rohs|lead[- ]?free|package|datasheet|spec|compliant|stock|price)\b/i.test(q)
  ) {
    return false;
  }
  if (/\bany\b/i.test(q) && /\bfrom\b/i.test(q) && q.length < 100) return false;

  const namedPart = extractRequestedCatalogPart(q) || extractPartCandidates(sanitizePartTypography(q), { max: 1 })[0];
  const explicitListCount = productListCountFromQuery(q);
  if (namedPart && normalizePartKey(namedPart).length >= 4) {
    if (
      !explicitListCount?.explicit &&
      /\b(spec|specs|specification|datasheet|stock|availability|package|category|manufacturer|rohs|price)\b/i.test(
        q
      )
    ) {
      return false;
    }
  }

  if (isRochesterBrowseQuery(q)) return true;

  const plan = planRochesterCommerceSearch(q);
  if (plan.explicitProductCount || plan.isBrowseQuery) return true;

  const tech = technologyFallbackTerm(q);
  if (tech && /\b(show|list|give|find|options?|recommend|suggest|need|looking)\b/i.test(q)) {
    return true;
  }
  if (buildLinearRegulatorCommerceSearchTerms(q)) {
    return true;
  }

  if (/\b(start (a )?new search|different (parts?|products?)|another (part|product)|new topic)\b/i.test(q)) {
    return true;
  }

  return false;
}

/** Search terms for the guest commerce search/products API. */
export function buildCommerceSearchTerms(query = "") {
  const q = String(query || "").trim();
  if (!q) return ["semiconductor"];
  const terms = new Set();

  const fullOpn = catalogPartFromQuery(q);
  if (fullOpn) terms.add(fullOpn);
  for (const token of extractPartCandidates(q, { max: 4 })) {
    const key = normalizePartKey(token);
    if (key.length >= 4) terms.add(token);
  }
  const mfr = extractManufacturerHint(q);
  const tech = technologyFallbackTerm(q);
  const ldoTerms = buildLinearRegulatorCommerceSearchTerms(q);
  if (ldoTerms) {
    for (const t of ldoTerms) terms.add(t);
    if (/\b(surface[- ]?mount|smd)\b/i.test(q)) {
      const v = extractOutputVoltageHint(q);
      terms.add(v != null ? `LDO ${v}V SMD` : "LDO SMD");
    }
  }
  if (mfr?.search && tech) {
    terms.add(`${mfr.search} ${tech}`);
    terms.add(mfr.search);
  } else {
    if (mfr?.search) terms.add(mfr.search);
    if (tech) terms.add(tech);
  }

  const stripped = stripBoilerplate(q);
  const compact = normalizeParametricSearchTerm(stripped)
    .replace(/\b(in stock|in-stock|stock|inventory|available|availability)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length >= 4 && !(mfr && tech)) terms.add(compact);
  if (compact.length >= 8) {
    const shorter = compact
      .replace(/\b(with|that|have|has|and|for|the|are|any)\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (shorter.length >= 5 && shorter !== compact) terms.add(shorter);
  }

  if (!terms.size || isRochesterBrowseQuery(q)) {
    if (tech) terms.add(tech);
    else if (mfr?.search) terms.add(mfr.search);
    else terms.add("IC");
  }

  return [...terms]
    .filter((t) => t.length >= 3 && !/^(from|the|and|for|with|your|any)$/i.test(t.trim()))
    .slice(0, 5);
}

/**
 * @param {string} query
 * @param {{ maxResults?: number }} [options]
 */
export function planRochesterCommerceSearch(query = "", options = {}) {
  const continuation = options.catalogContinuation || null;
  const rawQuery = String(continuation?.baseUserQuery || query || "").trim();
  const maxResults = options.maxResults ?? 10;
  const listCount = continuation
    ? { count: continuation.count, explicit: true }
    : productListCountFromQuery(rawQuery);
  const explicitProductCount = Boolean(listCount);
  const desiredProductCount =
    continuation?.count ?? listCount?.count ?? parseDesiredProductCount(rawQuery, maxResults);
  const preferInStock =
    explicitProductCount ||
    /\b(in stock|in-stock|available|availability|inventory|on hand|stock level|how many|qty|quantity)\b/i.test(
      rawQuery
    );
  const stockOnly =
    /\b(only\s+in[- ]?stock|in[- ]?stock only)\b/i.test(rawQuery) ||
    /\b(show|list|find)\s+(?:me\s+)?(?:only\s+)?in[- ]?stock\b/i.test(rawQuery) ||
    (/\bin[- ]?stock\b/i.test(rawQuery) &&
      (explicitProductCount ||
        /\b(products?|parts?|skus?)\b/i.test(rawQuery) ||
        /\bpower[-\s]+management\b/i.test(rawQuery) ||
        /\b(voltage supervisors?|battery[-\s]*management|op[- ]?amps?)\b/i.test(rawQuery) ||
        parseMaxUnitPriceUsd(rawQuery) != null));

  const manufacturerHint = extractManufacturerHint(rawQuery);
  let searchTerms = buildCommerceSearchTerms(rawQuery);
  const regulatorTerms = buildLinearRegulatorCommerceSearchTerms(rawQuery);
  if (regulatorTerms) {
    searchTerms = regulatorTerms;
  } else {
    const switchTerms = buildDiscreteSwitchCommerceSearchTerms(rawQuery);
    if (switchTerms?.length) searchTerms = switchTerms;
  }
  const isBrowseQuery = isRochesterBrowseQuery(rawQuery);
  const wantsSpecs =
    /\b(spec|specs|specification|datasheet|pdf|detail|parameters?|electrical)\b/i.test(rawQuery);
  const wantsComparison = /\b(compare|versus|vs\.?|difference|better)\b/i.test(rawQuery);

  const priceMaxUsd = parseMaxUnitPriceUsd(rawQuery);
  let maxSearchPages = desiredProductCount > 12 ? 2 : 1;
  if (priceMaxUsd != null && priceMaxUsd <= 10) {
    const tax = detectTaxonomyIntent(rawQuery);
    searchTerms = tax
      ? buildTaxonomyCommerceSearchTerms(tax, rawQuery, manufacturerHint)
      : ["diode", "transistor", "resistor", "capacitor"];
    maxSearchPages = 4;
  }

  let plan = applyTaxonomyToCommercePlan(rawQuery, {
    rawQuery,
    searchTerms,
    desiredProductCount,
    explicitProductCount,
    preferInStock,
    stockOnly,
    manufacturerHint,
    isBrowseQuery,
    wantsSpecs,
    wantsComparison,
    maxSearchPages,
    needsLivePrice: priceMaxUsd != null,
    priceMaxUsd,
    priceFilterSoft: priceMaxUsd != null,
  });

  if (plan.taxonomyId === "mosfet") {
    const switchTerms = buildDiscreteSwitchCommerceSearchTerms(rawQuery) || [];
    if (switchTerms.length) {
      plan = {
        ...plan,
        searchTerms: [...new Set([...switchTerms, ...(plan.searchTerms || [])])].slice(0, 6),
      };
    }
  }

  if (plan.taxonomyId && manufacturerHint) {
    plan = {
      ...plan,
      searchTerms: buildTaxonomyCommerceSearchTerms(plan.taxonomyId, rawQuery, manufacturerHint),
      maxSearchPages: Math.max(plan.maxSearchPages || 1, 4),
    };
  }

  if (continuation?.excludePartKeys?.length) {
    plan = {
      ...plan,
      excludePartKeys: [...continuation.excludePartKeys],
      listContinuation: true,
      continuationUserQuery: String(query || "").trim(),
    };
  }

  const parametricRegulator =
    Boolean(regulatorTerms) &&
    /\b(find|show|list|give|need|looking|recommend|suggest)\b/i.test(rawQuery);
  if (parametricRegulator) {
    plan = {
      ...plan,
      parametricRegulator: true,
      preferInStock: true,
      maxSearchPages: Math.max(plan.maxSearchPages || 1, 10),
    };
  }

  if (
    plan.isBrowseQuery ||
    plan.explicitProductCount ||
    /\b(find|show|list|give me|recommend)\b/i.test(rawQuery)
  ) {
    plan = { ...plan, preferInStock: true };
  }

  return plan;
}

/** Rank search-page rows before bulk product fetch. */
export function scoreCommerceSearchHit(product, query = "", plan = {}) {
  const fields = product?.fields || {};
  const blob = `${product?.name || ""} ${fieldText(fields, "ProductCode")} ${fieldText(
    fields,
    "Description"
  )} ${fieldText(fields, "TechnologyCategory__c")}`.toLowerCase();
  const q = String(query || "").toLowerCase();
  let score = 0;

  for (const token of extractPartCandidates(query, { max: 3 })) {
    const key = normalizePartKey(token);
    if (blob.includes(key)) score += 14;
  }
  if (plan.manufacturerHint) {
    const vendor = fieldText(fields, "Vendor_Reference_Code__c").toLowerCase();
    const seo = fieldText(fields, "SEOTitle__c").toLowerCase();
    const mfg = fieldText(fields, "Manufacturer__c").toLowerCase();
    const hint = plan.manufacturerHint.key || plan.manufacturerHint.search.toLowerCase();
    if (vendor === "ti" || vendor.includes(hint) || seo.includes(hint) || mfg.includes(hint)) {
      score += 22;
    } else if (plan.manufacturerHint) {
      score -= 12;
    }
  }

  const stocking = fieldText(fields, "StockingOptions__c");
  const inv = Number(fieldText(fields, "TotalInventory__c") || "0");
  if (plan.preferInStock || plan.stockOnly) {
    if (/in stock/i.test(stocking)) score += 18;
    else if (plan.stockOnly) score -= 80;
    else score -= 6;
    if (Number.isFinite(inv) && inv > 0) score += Math.min(10, Math.log10(inv + 1) * 3);
  }

  if (/\b(ldo|regulator)\b/.test(q) && /\b(regulator|ldo|volt)\b/.test(blob)) score += 10;
  if (/\b(timer|555)\b/.test(q) && /\b(timer|555)\b/.test(blob)) score += 10;
  if (plan.taxonomyId === "power_management") {
    if (isPowerManagementSubcategory(fieldText(fields, "TechnologySubcategory__c"))) score += 35;
    else score -= 40;
    if (/\bfuse\b/i.test(fieldText(fields, "Description"))) score -= 50;
  }
  if (plan.taxonomyId === "switching_regulator") {
    const grp = fieldText(fields, "TechnologyGroup__c");
    const desc = fieldText(fields, "Description");
    const blob2 = `${grp} ${desc}`.toLowerCase();
    if (/\b(ldo|linear reg)\b/i.test(blob2)) score -= 50;
    else if (/\b(switch|buck|boost|dc-dc|converter)\b/i.test(blob2)) score += 30;
    else score -= 20;
  }
  if (fieldText(fields, "Description").length > 10) score += 1;

  return score;
}

function fieldText(fields, key) {
  const raw = fields?.[key];
  if (raw == null) return "";
  if (typeof raw === "object" && raw && "value" in raw) return String(raw.value ?? "").trim();
  return String(raw).trim();
}

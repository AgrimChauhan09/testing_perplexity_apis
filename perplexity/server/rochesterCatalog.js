/**
 * Rochester's storefront is a Salesforce LWR shell, so Google/Serper never
 * sees the datasheet URL. The guest Commerce API does: search the OPN, then
 * read DataSheetURL__c off the product record. That is the AE equivalent of
 * finding the official datasheet on the product page.
 */
import { extractPartCandidates, normalizePartKey, partPrefixKey } from "./partNumbers.js";
import { normalizeRochesterDatasheetUrl } from "./rochesterDatasheetUrl.js";
import { createTtlCache } from "./ttlCache.js";

const DEFAULT_ORIGIN = "https://www.rocelec.com";
const DEFAULT_WEBSTORE_ID = "0ZE4w0000008UotGAE";
const DEFAULT_API_VERSION = "v61.0";
const CATALOG_TIMEOUT_MS = 4_500;
const MAX_PRODUCTS_FETCHED = 2;
const MAX_PARAMETRIC_SEARCH_TERMS = 3;
const MAX_PARAMETRIC_CANDIDATES = 24;
const MAX_PARAMETRIC_DETAIL_FETCH = 6;

const catalogCache = createTtlCache({ ttlMs: 900_000, maxEntries: 200 });

/** Program names look like parts to the tokeniser but are not catalogue OPNs. */
const SKIP_CATALOG_TOKENS = new Set(["tls360"]);

const MANUFACTURER_LABEL = {
  REI: "Rochester Electronics",
};

export function catalogConfig(clientConfig = {}) {
  const catalog = clientConfig.catalog || {};
  return {
    origin: String(catalog.origin || DEFAULT_ORIGIN).replace(/\/+$/, ""),
    webstoreId:
      process.env.ROCHESTER_WEBSTORE_ID || catalog.webstoreId || DEFAULT_WEBSTORE_ID,
    apiVersion: catalog.apiVersion || DEFAULT_API_VERSION,
    productPath: catalog.productPath || "/part/",
  };
}

export function usesRochesterCatalog(clientConfig) {
  return clientConfig?.catalog?.type === "salesforce-commerce";
}

/**
 * Only real manufacturer OPNs hit the product index. Short program codes
 * (TLS360) match unrelated SKUs that happen to contain the same digits.
 */
export function catalogPartFromQuery(query = "") {
  return (
    extractPartCandidates(query, { max: 4 }).find((token) => {
      const key = normalizePartKey(token);
      return key.length >= 8 && !SKIP_CATALOG_TOKENS.has(key);
    }) || ""
  );
}

const PRODUCT_DISCOVERY_RE =
  /\b(regulator|ldo|linear|buck|boost|converter|mosfet|transistor|diode|capacitor|resistor|inductor|sensor|adc|dac|fpga|mcu|microcontroller|memory|dram|sram|flash|eeprom|fpga|op\s*amp|amplifier|driver|supervisor|reset|clock|oscillator|filter|switch|relay|connector|crystal|led|igbt|sic|gan|rf|wifi|bluetooth|ethernet|phy|transceiver|voltage|current|surface[- ]?mount|smd|sot[- ]?\d|soic|msop|qfn|dfn|bga|wlcsp|package|in stock|datasheet|part number|sku|opn|semiconductor|ic\b)/i;

/** Parametric catalogue search when the user did not name an OPN. */
export function shouldRunParametricCatalogSearch(query = "") {
  const q = String(query || "").trim();
  if (!q || catalogPartFromQuery(q)) return false;
  if (/\b(tls\s*360|what is tls)\b/i.test(q) && !PRODUCT_DISCOVERY_RE.test(q)) return false;
  if (/\b(password|gdpr|careers|job opening|privacy policy|cookie)\b/i.test(q) && !PRODUCT_DISCOVERY_RE.test(q)) {
    return false;
  }
  return (
    PRODUCT_DISCOVERY_RE.test(q) ||
    /\b\d+(?:\.\d+)?\s*v\b/i.test(q) ||
    /\b\d+\s*(ma|a|ua|µa|mhz|ghz|khz)\b/i.test(q)
  );
}

function parseOutputVoltageVolts(query = "") {
  const m = String(query).match(/\b(\d+(?:\.\d+)?)\s*v\b/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 && n <= 48 ? n : null;
}

/** Common fixed-voltage LDO families indexed on Rochester (TLV1117-50 = 5 V, etc.). */
function ldoFamilySearchTerms(volts) {
  if (volts == null) return ["TLV1117", "LM1117", "NCP1117"];
  const whole = Math.round(volts * 10);
  const suffix = String(whole).padStart(2, "0");
  const vLabel = String(volts).replace(/\.0$/, "");
  return [
    `TLV1117-${suffix}`,
    `LM1117-${vLabel}`,
    `NCP1117-${vLabel}`,
    `IC VOLT REG ${vLabel}V`,
  ];
}

function normalizeParametricSearchTerm(query = "") {
  return String(query)
    .replace(/\bsurface[- ]?mount(?:ed)?\b/gi, "SMD")
    .replace(/\blow[- ]?drop[- ]?out\b/gi, "LDO")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export function buildParametricCatalogSearchTerms(query = "") {
  const q = normalizeParametricSearchTerm(query);
  const volts = parseOutputVoltageVolts(q);
  const terms = new Set();
  const wantsLdo = /\b(ldo|low dropout|volt reg|regulator)\b/i.test(q);
  if (wantsLdo) {
    for (const t of ldoFamilySearchTerms(volts)) terms.add(t);
  }
  if (volts != null && !wantsLdo) {
    terms.add(`${volts}V`);
  }
  if (q.length >= 4) terms.add(q);
  const compact = q
    .replace(/\b(in a|for a|i need|looking for|find me|show me|list)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (compact.length >= 6 && compact !== q) terms.add(compact);
  return [...terms].slice(0, MAX_PARAMETRIC_SEARCH_TERMS);
}

const PARAMETRIC_NOISE_RE =
  /\b(mesfet|jfet|igbt driver|shift register|tvS diode|zener diode|modem|clock driver|translator)\b/i;

function parametricBlob(product) {
  const fields = product.fields || {};
  return `${product.name || ""} ${field(fields, "ProductCode")} ${field(fields, "Description")} ${field(fields, "TechnologyCategory__c")} ${field(fields, "PackageType__c")} ${field(fields, "PackagePinCount__c")}`.toLowerCase();
}

function scoreParametricProduct(product, query = "") {
  const blob = parametricBlob(product);
  const q = String(query).toLowerCase();
  let score = 0;

  if (/\b(ldo|low[- ]?dropout|regulator|volt reg)\b/i.test(q)) {
    if (/\b(ldo|low.?dropout|volt reg|voltage regulator)\b/i.test(blob)) score += 14;
    else if (/\bregulator\b/.test(blob)) score += 6;
    else score -= 4;
  }

  const volts = parseOutputVoltageVolts(q);
  if (volts != null) {
    const vPatterns = [
      new RegExp(`\\b${volts}v\\b`, "i"),
      new RegExp(`\\b${volts}\\.0v\\b`, "i"),
      new RegExp(`reg\\s+${volts}v\\b`, "i"),
      new RegExp(`\\b${String(volts).replace(".", "")}\\b`, "i"),
    ];
    if (vPatterns.some((re) => re.test(blob))) score += 12;
    else if (/\bvolt reg\b/.test(blob)) score -= 3;
  }

  if (/\b(surface[- ]?mount|smd)\b/i.test(q)) {
    if (/\b(sot|soic|msop|qfn|dfn|son|wlcsp|tssop|sc-70|sc70|pdso|psso)\b/i.test(blob)) score += 5;
    if (/\btube\b/i.test(blob) && !/\bt\/r\b/i.test(blob)) score -= 1;
  }

  for (const pkg of ["sot-23", "sot23", "msop", "soic", "qfn", "dfn", "son"]) {
    if (q.includes(pkg.replace("-", "")) || q.includes(pkg)) {
      if (blob.includes(pkg.replace("-", ""))) score += 8;
    }
  }

  if (PARAMETRIC_NOISE_RE.test(blob) && !/\b(ldo|volt reg)\b/i.test(blob)) score -= 10;

  const desc = field(product.fields || {}, "Description");
  if (desc.length > 12) score += 1;
  return score;
}

async function searchProductsPage(cfg, term, fetchImpl, timeoutMs) {
  const data = await catalogGet(searchUrl(cfg, term), fetchImpl, timeoutMs);
  return data?.productsPage?.products || [];
}

function field(fields, key) {
  const raw = fields?.[key];
  if (raw == null) return "";
  if (typeof raw === "object" && raw && "value" in raw) {
    return String(raw.value ?? "").trim();
  }
  return String(raw).trim();
}

function manufacturerLabel(code, vendorRef) {
  const mapped = MANUFACTURER_LABEL[String(code || "").toUpperCase()] || String(code || "").trim();
  const original = String(vendorRef || "").trim();
  if (mapped && original && normalizePartKey(mapped) !== normalizePartKey(original)) {
    return `${mapped}; original manufacturer ${original}`;
  }
  return mapped || original;
}

function partPageUrl(origin, productPath, product) {
  const slug = product.urlName || `${product.id}-${field(product.fields, "ProductCode")}`;
  return `${origin}${productPath}${slug}`;
}

function scoreCatalogHit(product, part) {
  const key = normalizePartKey(part);
  const code = normalizePartKey(field(product.fields, "ProductCode"));
  const name = normalizePartKey(product.name || field(product.fields, "Name"));
  const sku = normalizePartKey(field(product.fields, "StockKeepingUnit"));
  let score = 0;
  if (code === key) score += 12;
  if (name === key) score += 10;
  if (sku === key) score += 8;
  if (code.includes(key) || name.includes(key) || sku.includes(key)) score += 4;
  if (/-rosfgd$/.test(name) || /-rosfgd$/.test(sku)) score -= 3;
  return score;
}

function mentionsPart(product, part) {
  const blob = normalizePartKey(
    `${product.name || ""} ${field(product.fields, "ProductCode")} ${field(product.fields, "StockKeepingUnit")} ${product.urlName || ""}`
  );
  const key = normalizePartKey(part);
  return blob.includes(key) || (key.length >= 6 && blob.includes(partPrefixKey(key)));
}

function catalogSnippet(fields) {
  const rows = [
    ["Manufacturer OPN", field(fields, "ProductCode")],
    ["Rochester SKU", field(fields, "StockKeepingUnit") || field(fields, "Name")],
    ["Description", field(fields, "Description")],
    ["Manufacturer", manufacturerLabel(field(fields, "Manufacturer__c"), field(fields, "Vendor_Reference_Code__c"))],
    ["Category", field(fields, "TechnologyCategory__c")],
    ["Package", [field(fields, "PackageType__c"), field(fields, "PackagePinCount__c")].filter(Boolean).join("-")],
    ["Packaging", [field(fields, "PackagingType__c"), field(fields, "PackagingQuantity__c")].filter(Boolean).join(", qty ")],
    ["RoHS", field(fields, "RoHSCompliance__c")],
    ["Lead-free", field(fields, "LeadFree__c")],
    ["Availability", field(fields, "StockingOptions__c")],
    ["ECCN", field(fields, "ECCN__c")],
    ["Moisture sensitivity", field(fields, "MoistureSensitivityLevel__c")],
    ["HTS", field(fields, "HTSCode__c")],
    ["TLS360", field(fields, "TLS360__c") === "true" ? "Yes" : field(fields, "TLS360__c") === "false" ? "No" : ""],
    ["Datasheet", field(fields, "DataSheetURL__c")],
  ];
  return rows
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${value}`)
    .join("\n");
}

function toSearchResults(product, part, origin, productPath) {
  const fields = product.fields || {};
  const code = field(fields, "ProductCode") || part;
  const title = field(fields, "SEOTitle__c") || `${code} | Rochester Electronics`;
  const pageUrl = partPageUrl(origin, productPath, product);
  const results = [
    {
      title,
      url: pageUrl,
      snippet: catalogSnippet(fields),
      sourceType: "catalog",
      officialCatalogRecord: true,
    },
  ];
  const datasheetUrl = normalizeRochesterDatasheetUrl(field(fields, "DataSheetURL__c"));
  if (datasheetUrl) {
    results.push({
      title: `${code} datasheet (PDF)`,
      url: datasheetUrl,
      snippet: `Official Rochester Electronics datasheet for ${code}.`,
      sourceType: "datasheet",
      officialTechnicalPdf: true,
    });
  }
  return results;
}

async function catalogGet(url, fetchImpl, timeoutMs) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "RochesterElectronicsAssistant/1.0",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Rochester catalog error (${response.status})`);
  }
  return response.json();
}

function searchUrl(cfg, part) {
  return `${cfg.origin}/webruntime/api/services/data/${cfg.apiVersion}/commerce/webstores/${cfg.webstoreId}/search/products?searchTerm=${encodeURIComponent(part)}`;
}

function productUrl(cfg, productId) {
  return `${cfg.origin}/webruntime/api/services/data/${cfg.apiVersion}/commerce/webstores/${cfg.webstoreId}/products/${productId}`;
}

/**
 * Keyword catalogue search for parametric questions (voltage, LDO, package, etc.).
 * Runs a few focused searchTerm values, ranks hits, then loads full product rows.
 */
export async function searchRochesterCatalog({
  query = "",
  clientConfig = {},
  fetchImpl = fetch,
  timeoutMs = CATALOG_TIMEOUT_MS,
  maxResults = MAX_PARAMETRIC_DETAIL_FETCH,
} = {}) {
  if (!shouldRunParametricCatalogSearch(query)) return [];
  const cfg = catalogConfig(clientConfig);
  if (!cfg.webstoreId) return [];

  const terms = buildParametricCatalogSearchTerms(query);
  const cacheKey = `roc|param|${cfg.webstoreId}|${normalizePartKey(terms.join("|"))}`;
  return catalogCache.resolve(cacheKey, async () => {
    const pages = await Promise.all(
      terms.map((term) => searchProductsPage(cfg, term, fetchImpl, timeoutMs).catch(() => []))
    );
    const byId = new Map();
    for (const products of pages) {
      for (const product of products) {
        if (!product?.id) continue;
        const prev = byId.get(product.id);
        const score = scoreParametricProduct(product, query);
        if (!prev || score > prev.score) byId.set(product.id, { product, score });
      }
    }

    const ranked = [...byId.values()]
      .filter((row) => row.score >= 8)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(maxResults, MAX_PARAMETRIC_CANDIDATES))
      .map((row) => row.product);

    if (!ranked.length) return [];

    const details = await Promise.all(
      ranked.slice(0, MAX_PARAMETRIC_DETAIL_FETCH).map((hit) =>
        catalogGet(productUrl(cfg, hit.id), fetchImpl, timeoutMs).catch(() => hit)
      )
    );

    const partLabel = normalizeParametricSearchTerm(query).slice(0, 40) || "catalogue";
    return details.flatMap((product) =>
      toSearchResults(product, field(product.fields || {}, "ProductCode") || partLabel, cfg.origin, cfg.productPath)
    );
  });
}

/** OPN lookup when possible; otherwise parametric catalogue search. */
export async function fetchRochesterCatalogEvidence({
  query = "",
  clientConfig = {},
  fetchImpl = fetch,
  timeoutMs = CATALOG_TIMEOUT_MS,
  maxResults = MAX_PARAMETRIC_DETAIL_FETCH,
} = {}) {
  if (!usesRochesterCatalog(clientConfig)) return [];
  const part = catalogPartFromQuery(query);
  if (part) {
    return lookupRochesterCatalog({ query, clientConfig, fetchImpl, timeoutMs });
  }
  return searchRochesterCatalog({
    query,
    clientConfig,
    fetchImpl,
    timeoutMs,
    maxResults,
  });
}

/**
 * Official part page + datasheet PDF for an OPN, shaped like Search API hits
 * so Standard / Pro / Max can all synthesise from the same evidence.
 */
export async function lookupRochesterCatalog({
  query = "",
  clientConfig = {},
  fetchImpl = fetch,
  timeoutMs = CATALOG_TIMEOUT_MS,
} = {}) {
  const part = catalogPartFromQuery(query);
  if (!part) return [];
  const cfg = catalogConfig(clientConfig);
  if (!cfg.webstoreId) return [];

  const cacheKey = `roc|${cfg.webstoreId}|${normalizePartKey(part)}`;
  return catalogCache.resolve(cacheKey, async () => {
    const searched = await catalogGet(searchUrl(cfg, part), fetchImpl, timeoutMs);
    let hits = (searched?.productsPage?.products || [])
      .filter((product) => mentionsPart(product, part))
      .sort((a, b) => scoreCatalogHit(b, part) - scoreCatalogHit(a, part))
      .slice(0, MAX_PRODUCTS_FETCHED);

    if (!hits.length) {
      const prefix = partPrefixKey(part);
      hits = (searched?.productsPage?.products || [])
        .filter((product) => {
          const blob = normalizePartKey(
            `${field(product.fields, "ProductCode")} ${product.name || ""}`
          );
          return blob.includes(prefix) || scoreCatalogHit(product, part) >= 8;
        })
        .sort((a, b) => scoreCatalogHit(b, part) - scoreCatalogHit(a, part))
        .slice(0, MAX_PRODUCTS_FETCHED);
    }

    if (!hits.length) return [];

    const details = await Promise.all(
      hits.map((hit) =>
        catalogGet(productUrl(cfg, hit.id), fetchImpl, timeoutMs).catch(() => hit)
      )
    );

    return details.flatMap((product) => toSearchResults(product, part, cfg.origin, cfg.productPath));
  });
}

export function resetRochesterCatalogCache() {
  catalogCache.clear();
}

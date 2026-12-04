/**
 * Rochester's storefront is a Salesforce LWR shell, so Google/Serper never
 * sees the datasheet URL. The guest Commerce API does: search the OPN, then
 * read DataSheetURL__c off the product record. That is the AE equivalent of
 * finding the official datasheet on the product page.
 */
import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  normalizePartKey,
  partPrefixKey,
  sanitizePartTypography,
} from "../../../server/partNumbers.js";
import { normalizeRochesterDatasheetUrl, refineDatasheetUrlForPart } from "../answer/rochesterDatasheetUrl.js";
import { formatPriceTiersInline } from "../commerce/rochesterPricingPresentation.js";
import { fetchProductPageBundle } from "./rochesterPageExtract.js";
import {
  planRochesterCommerceSearch,
  scoreCommerceSearchHit,
} from "../commerce/rochesterCommerceIntent.js";
import {
  diversifyCatalogProducts,
  filterProductsByTaxonomy,
  productMatchesTaxonomy,
} from "./rochesterTaxonomy.js";
import {
  applyCatalogHardFilters,
  augmentCommercePlanWithPackageTerms,
  extractMinOutputCurrentMa,
  extractOutputVoltageHint,
  formatCatalogStockStatus,
  productOutputCurrentMa,
  isCatalogProductInStock,
  mergeGuestPricingIntoProducts,
  parseQueryConstraints,
  prioritizeCatalogProductsForDisplay,
  productUnitPriceUsd,
} from "./rochesterCatalogFilters.js";
import { catalogFamilyKey, dedupeCatalogSearchResults } from "./rochesterCatalogExtract.js";
import {
  beginRochesterCrawlTrace,
  crawlCommerceBulkProducts,
  crawlCommerceGuestPricing,
  crawlCommerceSearchPage,
  commerceSearchProductsUrl,
  enrichCrawledProducts,
  enrichProductsWithSellableStock,
  getRochesterCrawlManifest,
  isRochesterDynamicCrawlerEnabled,
} from "./rochesterDynamicCrawler.js";
import { beginRochesterRetrieval } from "../rag/rochesterRetrievalPipeline.js";
import { indexCommerceProductBatch } from "./rochesterSmartCrawler.js";
import { createTtlCache } from "../../../server/ttlCache.js";

const DEFAULT_ORIGIN = "https://www.rocelec.com";
const DEFAULT_WEBSTORE_ID = "0ZE4w0000008UotGAE";
const DEFAULT_API_VERSION = "v68.0";
const CATALOG_TIMEOUT_MS = 8_000;
const MAX_PRODUCTS_FETCHED = 2;
const MAX_COMMERCE_SEARCH_PRODUCTS = 20;
const MAX_PARAMETRIC_SEARCH_TERMS = 3;
const MAX_PARAMETRIC_CANDIDATES = 24;
const MAX_PARAMETRIC_DETAIL_FETCH = 6;
/** Short TTL — commerce fetch runs at question time (live stock/taxonomy), not a stale crawl index. */
const catalogCache = createTtlCache({
  ttlMs: Number(process.env.ROCHESTER_CATALOG_CACHE_MS) || 120_000,
  maxEntries: 200,
});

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
  return resolveCatalogPartToken(query, 8);
}

/** OPN token for commerce search / lookup (allows 6+ char MPN families). */
export function resolveCatalogPartToken(query = "", minLength = 6) {
  const requested = extractRequestedCatalogPart(query);
  if (requested && normalizePartKey(requested).length >= minLength) return requested;
  return (
    extractPartCandidates(query, { max: 4 }).find((token) => {
      const key = normalizePartKey(token);
      return key.length >= minLength && !SKIP_CATALOG_TOKENS.has(key);
    }) || ""
  );
}

/** Guest search box accepts short family tokens (e.g. ne555) that are not full OPNs. */
export function commerceSearchTermsFromQuery(query = "") {
  const q = String(query || "").trim();
  if (!q) return [];
  const terms = new Set();
  const fullOpn = catalogPartFromQuery(q);
  if (fullOpn) terms.add(fullOpn);
  for (const token of extractPartCandidates(q, { max: 3 })) {
    const key = normalizePartKey(token);
    if (key.length >= 4 && !SKIP_CATALOG_TOKENS.has(key)) terms.add(token);
  }
  if (shouldRunParametricCatalogSearch(q)) {
    for (const t of buildParametricCatalogSearchTerms(q)) terms.add(t);
  }
  if (!terms.size) {
    const compact = normalizeParametricSearchTerm(q);
    if (compact.length >= 3) terms.add(compact.slice(0, 80));
  }
  return [...terms].slice(0, MAX_PARAMETRIC_SEARCH_TERMS + 1);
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

/** Parametric LDO / fixed-output regulator phrases for commerce search (not example MPNs). */
function ldoFamilySearchTerms(volts) {
  if (volts == null) return ["LDO", "linear regulator", "voltage regulator"];
  const vLabel = String(volts).replace(/\.0$/, "");
  return [
    `IC VOLT REG ${vLabel}V`,
    `${vLabel}V LDO`,
    `linear regulator ${vLabel}V`,
    `fixed voltage regulator ${vLabel}V`,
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
    if (volts != null) terms.add(`IC VOLT REG ${String(volts).replace(/\.0$/, "")}V`);
    if (/\b(surface[- ]?mount|smd)\b/i.test(q)) {
      terms.add(volts != null ? `LDO ${volts}V SMD` : "LDO SMD");
    }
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
  const minMa = extractMinOutputCurrentMa(query);
  if (minMa != null) {
    const gotMa = productOutputCurrentMa(product);
    if (gotMa != null) {
      if (gotMa >= minMa) score += 18;
      else score -= 6;
    }
  }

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

  if (/\b5\s*v\b/i.test(q) && /\b(ldo|regulator|dropout)\b/i.test(q)) {
    if (/\b(ldo|low.?dropout|volt reg|1117)\b/i.test(blob)) score += 14;
    if (/\b5\s*v|5\.0v|5v\b/i.test(blob)) score += 11;
    if (/\b(sot|soic|msop|qfn|dfn|son|wlcsp|sc-70|surface|smd)\b/i.test(blob)) score += 9;
  }

  const desc = field(product.fields || {}, "Description");
  if (desc.length > 12) score += 1;
  return score;
}

async function searchProductsPage(cfg, term, fetchImpl, timeoutMs, page = 0) {
  const manifest = getRochesterCrawlManifest();
  const { products } = await crawlCommerceSearchPage(cfg, term, fetchImpl, timeoutMs, page, manifest);
  return products;
}

async function searchProductsPageMeta(cfg, term, fetchImpl, timeoutMs, page = 0) {
  const manifest = getRochesterCrawlManifest();
  return crawlCommerceSearchPage(cfg, term, fetchImpl, timeoutMs, page, manifest);
}

function commerceSearchSummaryResult(plan, totalMatches, detailCount, origin) {
  const terms = (plan.searchTerms || []).join(", ") || "catalogue";
  const lines = [
    `Question: ${plan.rawQuery}`,
    `Commerce API search terms: ${terms}`,
    totalMatches > 0 ? `Approximate catalogue matches: ${totalMatches}` : "Catalogue search completed.",
    `Detailed product records loaded: ${detailCount}`,
  ];
  if (plan.preferInStock) lines.push("Ranking preference: in-stock / availability first.");
  if (plan.stockOnly) lines.push("Filter: in-stock lines prioritized.");
  if (plan.isBrowseQuery) lines.push("Intent: product browse / list.");
  if (plan.taxonomyId) {
    lines.push(`Taxonomy filter (required): ${plan.taxonomyLabel || plan.taxonomyId}`);
  }
  return lines.join("\n");
}

function logCommerceSearchSummary(plan, totalMatches, detailCount, clientConfig = {}) {
  const text = commerceSearchSummaryResult(plan, totalMatches, detailCount, "");
  const tag = isRochesterDynamicCrawlerEnabled(clientConfig) ? "Rochester crawler" : "Rochester commerce";
  console.info(`[${tag}] ` + text.replace(/\n/g, " | "));
  const manifest = getRochesterCrawlManifest();
  if (manifest?.steps?.length) {
    console.info(
      `[${tag}] steps: ` +
        manifest.steps.map((s) => s.step + (s.count != null ? `(${s.count})` : "")).join(" → ")
    );
  }
}

async function collectRankedCommerceHits({
  cfg,
  plan,
  fetchImpl,
  timeoutMs,
  extraTerms = [],
}) {
  const terms = [...new Set([...(plan.searchTerms || []), ...extraTerms])].filter(Boolean);
  const byId = new Map();
  let totalMatches = 0;
  const need = plan.desiredProductCount + 4;

  for (const term of terms) {
    for (let page = 0; page < (plan.maxSearchPages || 1); page++) {
      const { products, total } = await searchProductsPageMeta(cfg, term, fetchImpl, timeoutMs, page).catch(
        () => ({ products: [], total: 0 })
      );
      totalMatches = Math.max(totalMatches, total);
      for (const product of products) {
        if (!product?.id) continue;
        const score =
          scoreCommerceSearchHit(product, plan.rawQuery, plan) +
          scoreParametricProduct(product, plan.rawQuery) +
          scoreCatalogHit(product, term);
        const prev = byId.get(product.id);
        if (!prev || score > prev.score) byId.set(product.id, { product, score });
      }
      if (byId.size >= need) break;
    }
    if (byId.size >= need) break;
  }

  const ranked = [...byId.values()]
    .sort((a, b) => b.score - a.score)
    .map((row) => row.product);

  return { ranked, totalMatches };
}

/** Paginate commerce search until package / SMD hard-filters yield enough taxonomy-qualified rows. */
async function collectProductsForPackageConstraint({
  cfg,
  plan,
  query,
  fetchImpl,
  timeoutMs,
  productLimit,
  filterPlan,
  existing = [],
}) {
  const constraints = parseQueryConstraints(query, plan);
  if (!constraints.requirePackage && !constraints.requireSurfaceMount) return existing;

  const seen = new Set((existing || []).map((p) => p.id).filter(Boolean));
  let details = [...(existing || [])];
  const terms = [...new Set(plan.searchTerms || [])];
  const maxPages = Math.min(6, Math.max(plan.maxSearchPages || 1, 4));

  for (const term of terms) {
    for (let page = 0; page < maxPages; page++) {
      const { products } = await searchProductsPageMeta(cfg, term, fetchImpl, timeoutMs, page).catch(() => ({
        products: [],
        total: 0,
      }));
      if (!products.length) break;

      const ids = products.map((p) => p.id).filter((id) => id && !seen.has(id));
      if (!ids.length) {
        if (page > 0) break;
        continue;
      }
      for (const id of ids) seen.add(id);

      let bulk = await fetchProductsByIds(cfg, ids, fetchImpl, timeoutMs);
      if (plan.taxonomyId) bulk = filterProductsByTaxonomy(bulk, plan.taxonomyId);
      bulk = applyCatalogHardFilters(bulk, filterPlan, query);
      if (!bulk.length) continue;

      const merged = [];
      const mergedIds = new Set();
      for (const row of [...details, ...bulk]) {
        if (!row?.id || mergedIds.has(row.id)) continue;
        mergedIds.add(row.id);
        merged.push(row);
      }
      details = diversifyCatalogProducts(merged, productLimit);
      if (details.length >= productLimit) return details.slice(0, productLimit);
    }
  }

  return details;
}

function formatLifeCycle(code = "", tls = "") {
  const tlsText = String(tls || "").trim();
  if (tlsText) return tlsText;
  const map = { "1": "Active", "2": "EOL", "3": "NRND" };
  const key = String(code || "").trim();
  return map[key] || key || "";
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
  if (isCatalogProductInStock(product)) score += 20;
  return score;
}

function mentionsPart(product, part) {
  const blob = normalizePartKey(
    `${product.name || ""} ${field(product.fields, "ProductCode")} ${field(product.fields, "StockKeepingUnit")} ${product.urlName || ""}`
  );
  const key = normalizePartKey(part);
  return blob.includes(key) || (key.length >= 6 && blob.includes(partPrefixKey(key)));
}

function catalogSnippet(fields, sellableUnits = null) {
  const rows = [
    ["Manufacturer OPN", field(fields, "ProductCode")],
    ["Rochester SKU", field(fields, "StockKeepingUnit") || field(fields, "Name")],
    ["Description", field(fields, "Description")],
    ["Manufacturer", manufacturerLabel(field(fields, "Manufacturer__c"), field(fields, "Vendor_Reference_Code__c"))],
    ["Technology Subcategory", field(fields, "TechnologySubcategory__c")],
    ["Technology Group", field(fields, "TechnologyGroup__c")],
    ["Category", field(fields, "TechnologyCategory__c")],
    ["Package", [field(fields, "PackageType__c"), field(fields, "PackagePinCount__c")].filter(Boolean).join("-")],
    ["Packaging", [field(fields, "PackagingType__c"), field(fields, "PackagingQuantity__c")].filter(Boolean).join(", qty ")],
    ["RoHS", field(fields, "RoHSCompliance__c")],
    ["Lead-free", field(fields, "LeadFree__c")],
    ["Availability", formatCatalogStockStatus(fields, { sellableUnits })],
    [
      "Total inventory on hand",
      sellableUnits != null
        ? String(sellableUnits)
        : /out of stock/i.test(field(fields, "StockingOptions__c"))
          ? "0"
          : field(fields, "TotalInventory__c"),
    ],
    [
      "Unit price",
      field(fields, "UnitPrice__c")
        ? `$${field(fields, "UnitPrice__c")}`
        : "Not shown",
    ],
    ["Manufacturer life cycle", formatLifeCycle(field(fields, "LifeCycle__c"), field(fields, "TLS360_Life_Cycle__c"))],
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

function formatPriceTiers(product = {}) {
  const tiers = Array.isArray(product._guestPriceTiers) && product._guestPriceTiers.length
    ? product._guestPriceTiers
    : product._livePagePriceTiers || [];
  if (!tiers.length) return "";
  return formatPriceTiersInline(tiers);
}

function catalogSnippetFromProduct(product) {
  const fields = product.fields || {};
  let snippet = catalogSnippet(fields, product._sellableStockUnits);
  const priceTiers = formatPriceTiers(product);
  if (priceTiers) snippet += `\nPrice tiers: ${priceTiers}`;
  const blocks = product._pageSpecBlocks || [];
  if (blocks.length) {
    const ltbLts = /\blast\s*time\s*(buy|ship)\b/i;
    const kept = blocks
      .filter((b) => !ltbLts.test(String(b.title || "")) && !ltbLts.test(String(b.text || "")))
      .map((b) => `${b.title}:\n${String(b.text || "").trim()}`)
      .filter(Boolean);
    if (kept.length) snippet += "\n\n" + kept.join("\n\n");
  }
  if (product._liveAvailabilityText) {
    snippet += `\nLive page availability: ${product._liveAvailabilityText}`;
  }
  if (product._indexedSpecs) {
    snippet += "\n(Page specs served from crawl index; stock verified via live commerce API when required.)";
  }
  return snippet;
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
      snippet: catalogSnippetFromProduct(product),
      sourceType: "catalog",
      officialCatalogRecord: true,
    },
  ];
  const rawDatasheetUrl = normalizeRochesterDatasheetUrl(field(fields, "DataSheetURL__c"));
  const datasheetUrl = refineDatasheetUrlForPart(code, rawDatasheetUrl) || rawDatasheetUrl;
  if (datasheetUrl) {
    results.push({
      title: `${code} datasheet (PDF)`,
      url: datasheetUrl,
      snippet: `Official Rochester Electronics datasheet for ${code}.`,
      sourceType: "datasheet",
      officialTechnicalPdf: true,
      listProductMpn: code,
    });
  }
  return results;
}

function productUrl(cfg, productId) {
  return `${cfg.origin}/webruntime/api/services/data/${cfg.apiVersion}/commerce/webstores/${cfg.webstoreId}/products/${productId}`;
}

async function fetchProductsByIds(cfg, productIds, fetchImpl, timeoutMs) {
  return crawlCommerceBulkProducts(
    cfg,
    productIds,
    fetchImpl,
    timeoutMs,
    getRochesterCrawlManifest()
  );
}

async function enrichProductsWithGuestPricing(cfg, products, fetchImpl, timeoutMs) {
  const list = Array.isArray(products) ? products.filter((p) => p?.id) : [];
  if (!list.length) return list;
  // The pricing endpoint may contain volume breaks even when /products already
  // contains one display price. Always merge its tier data for a commercial turn.
  const pricing = await crawlCommerceGuestPricing(
    cfg,
    list.map((p) => p.id),
    fetchImpl,
    timeoutMs,
    getRochesterCrawlManifest()
  );
  let merged = mergeGuestPricingIntoProducts(list, pricing);
  merged = await enrichProductsWithSellableStock(
    cfg,
    merged,
    fetchImpl,
    timeoutMs,
    getRochesterCrawlManifest()
  );
  return merged;
}

function mergeUniqueProductsById(existing = [], incoming = []) {
  const byId = new Map();
  for (const p of [...existing, ...incoming]) {
    if (p?.id) byId.set(p.id, p);
  }
  return [...byId.values()];
}

/** Guest pricing API must run before max-price / in-stock hard filters. */
async function applyGuestPricingThenCommerceFilters(
  cfg,
  products,
  plan,
  query,
  fetchImpl,
  timeoutMs
) {
  let list = Array.isArray(products) ? products.filter((p) => p?.id) : [];
  if (!list.length) return [];
  list = await enrichProductsWithGuestPricing(cfg, list, fetchImpl, timeoutMs);
  if (plan.priceMaxUsd != null || plan.stockOnly || plan.needsLivePrice) {
    const hasAnyPrice = list.some((p) => productUnitPriceUsd(p) != null);
    list = applyCatalogHardFilters(
      list,
      {
        ...plan,
        skipPriceFilter: false,
        priceFilterSoft: plan.priceMaxUsd != null && !hasAnyPrice,
      },
      plan.rawQuery || query
    );
  }
  return list;
}

async function expandCommerceCatalogForPriceCap({
  cfg,
  plan,
  query,
  fetchImpl,
  timeoutMs,
  details,
  productLimit,
}) {
  if (plan.priceMaxUsd == null || details.length >= productLimit) return details;
  let merged = [...details];
  const seenIds = new Set(merged.map((p) => p.id).filter(Boolean));
  const terms = (plan.searchTerms || []).slice(0, 4);
  const maxPages = 12;
  for (const term of terms) {
    for (let page = 0; page < maxPages && merged.length < productLimit; page++) {
      const { products } = await searchProductsPageMeta(cfg, term, fetchImpl, timeoutMs, page).catch(
        () => ({ products: [] })
      );
      if (!products.length) break;
      const moreIds = products
        .map((p) => p.id)
        .filter((id) => id && !seenIds.has(id));
      if (!moreIds.length) continue;
      let more = await fetchProductsByIds(cfg, moreIds.slice(0, 28), fetchImpl, timeoutMs);
      if (plan.taxonomyId) more = filterProductsByTaxonomy(more, plan.taxonomyId);
      more = await applyGuestPricingThenCommerceFilters(cfg, more, plan, query, fetchImpl, timeoutMs);
      for (const p of more) {
        if (p?.id) seenIds.add(p.id);
      }
      merged = mergeUniqueProductsById(merged, more);
    }
    if (merged.length >= productLimit) break;
  }
  return merged;
}

function searchUrl(cfg, part, page = 0) {
  return commerceSearchProductsUrl(cfg, { searchTerm: part, page });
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

    const detailIds = ranked.slice(0, MAX_PARAMETRIC_DETAIL_FETCH).map((p) => p.id);
    const details = await fetchProductsByIds(cfg, detailIds, fetchImpl, timeoutMs);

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
  bypassCache = false,
} = {}) {
  if (!usesRochesterCatalog(clientConfig)) return [];
  const part = catalogPartFromQuery(query);
  if (part) {
    return lookupRochesterCatalog({ query, clientConfig, fetchImpl, timeoutMs, bypassCache });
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
async function loadEnrichedCatalogProductsForPart({
  part = "",
  clientConfig = {},
  fetchImpl = fetch,
  timeoutMs = CATALOG_TIMEOUT_MS,
} = {}) {
  const token = resolveCatalogPartToken(part, 6);
  if (!token) return [];
  const cfg = catalogConfig(clientConfig);
  if (!cfg.webstoreId) return [];

  const { products: searchPage } = await crawlCommerceSearchPage(cfg, token, fetchImpl, timeoutMs, 0, null);
  let hits = searchPage
    .filter((product) => mentionsPart(product, token))
    .sort((a, b) => scoreCatalogHit(b, token) - scoreCatalogHit(a, token))
    .slice(0, MAX_PRODUCTS_FETCHED);

  // Guest search often returns id-only rows until the bulk /products fetch.
  if (!hits.length && searchPage.length) {
    hits = searchPage.slice(0, MAX_PRODUCTS_FETCHED);
  }

  if (!hits.length) {
    const prefix = partPrefixKey(token);
    hits = searchPage
      .filter((product) => {
        const blob = normalizePartKey(
          `${field(product.fields, "ProductCode")} ${product.name || ""} ${product.id || ""}`
        );
        return blob.includes(prefix) || scoreCatalogHit(product, token) >= 8;
      })
      .sort((a, b) => scoreCatalogHit(b, token) - scoreCatalogHit(a, token))
      .slice(0, MAX_PRODUCTS_FETCHED);
  }

  if (!hits.length) return [];

  let details = await fetchProductsByIds(cfg, hits.map((h) => h.id), fetchImpl, timeoutMs);
  details = await enrichProductsWithGuestPricing(cfg, details, fetchImpl, timeoutMs);
  if (details.length === 1 && process.env.ROCHESTER_COMMERCE_LIVE_TIERS !== "0") {
    const product = details[0];
    const pageUrl = partPageUrl(cfg.origin, cfg.productPath, product);
    if (pageUrl) {
      try {
        const bundle = await fetchProductPageBundle(pageUrl);
        if (bundle?.priceTiers?.length) product._livePagePriceTiers = bundle.priceTiers;
        if (bundle?.unitPriceUsd != null) product._livePagePriceUsd = bundle.unitPriceUsd;
      } catch (err) {
        console.warn("[Rochester commerce live tiers] " + (err?.message || err));
      }
    }
  }
  return prioritizeCatalogProductsForDisplay(details, {
    limit: Math.max(1, details.length),
    preferInStock: true,
  });
}

/** Live commerce product record(s) for OPN — optional cache bypass for price verification. */
export async function fetchRochesterCatalogProducts({
  query = "",
  clientConfig = {},
  fetchImpl = fetch,
  timeoutMs = CATALOG_TIMEOUT_MS,
  bypassCache = false,
} = {}) {
  const part = resolveCatalogPartToken(query, 6);
  if (!part) return [];
  const cfg = catalogConfig(clientConfig);
  if (!cfg.webstoreId) return [];
  const cacheKey = `roc|${cfg.webstoreId}|${normalizePartKey(part)}|v2`;
  const loader = () =>
    loadEnrichedCatalogProductsForPart({ part, clientConfig, fetchImpl, timeoutMs });
  if (bypassCache) return loader();
  return catalogCache.resolve(cacheKey, loader);
}

/**
 * Live catalogue rows (stock, price breaks, datasheet) for known product ids —
 * used by the part-profile finder (rochesterPartIndex.js): candidates come from
 * the local profile index, availability / price always from the live API.
 */
export async function fetchRochesterCatalogRowsByIds({
  productIds = [],
  clientConfig = {},
  fetchImpl = fetch,
  timeoutMs = CATALOG_TIMEOUT_MS,
} = {}) {
  const ids = [...new Set((productIds || []).filter(Boolean))].slice(0, 40);
  if (!ids.length) return { rows: [], products: [] };
  const cfg = catalogConfig(clientConfig);
  if (!cfg.webstoreId) return { rows: [], products: [] };
  let details = await fetchProductsByIds(cfg, ids, fetchImpl, timeoutMs);
  details = await enrichProductsWithGuestPricing(cfg, details, fetchImpl, timeoutMs);
  // keep the caller's ranking
  const order = new Map(ids.map((id, i) => [id, i]));
  details.sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
  const rows = details.flatMap((product) => toSearchResults(product, field(product.fields || {}, "ProductCode"), cfg.origin, cfg.productPath));
  return { rows, products: details };
}

export async function lookupRochesterCatalog({
  query = "",
  clientConfig = {},
  fetchImpl = fetch,
  timeoutMs = CATALOG_TIMEOUT_MS,
  bypassCache = false,
} = {}) {
  const part = resolveCatalogPartToken(query, 6);
  if (!part) return [];
  const details = await fetchRochesterCatalogProducts({
    query: part,
    clientConfig,
    fetchImpl,
    timeoutMs,
    bypassCache,
  });
  if (!details.length) return [];
  const cfg = catalogConfig(clientConfig);
  const rows = details.flatMap((product) =>
    toSearchResults(product, part, cfg.origin, cfg.productPath)
  );
  return dedupeCatalogSearchResults(rows, rows.length);
}

/**
 * Live rocelec.com commerce API → Perplexity Search-shaped rows for Groq synthesis.
 */
function applyExcludedCatalogParts(products = [], excludePartKeys = []) {
  const skip = new Set((excludePartKeys || []).map((k) => normalizePartKey(k)).filter(Boolean));
  if (!skip.size) return products;
  return products.filter((p) => {
    const code = normalizePartKey(field(p?.fields || {}, "ProductCode"));
    return code && !skip.has(code);
  });
}

export async function fetchRochesterCommerceSearchResults({
  query = "",
  clientConfig = {},
  maxResults = 10,
  fetchImpl = fetch,
  timeoutMs = CATALOG_TIMEOUT_MS,
  catalogContinuation = null,
  bypassCache = false,
} = {}) {
  if (!usesRochesterCatalog(clientConfig)) return [];
  const cfg = catalogConfig(clientConfig);
  if (!cfg.webstoreId) return [];

  let plan = planRochesterCommerceSearch(query, { maxResults, catalogContinuation });
  plan = augmentCommercePlanWithPackageTerms(plan.rawQuery || query, plan);
  const productLimit = Math.min(
    MAX_COMMERCE_SEARCH_PRODUCTS,
    plan.explicitProductCount
      ? plan.desiredProductCount
      : Math.max(plan.desiredProductCount, maxResults)
  );

  const queryForPart = sanitizePartTypography(query);
  const part = resolveCatalogPartToken(queryForPart, 4);
  const namedPartInQuery =
    extractRequestedCatalogPart(queryForPart) ||
    extractPartCandidates(queryForPart, { max: 1 })[0] ||
    "";
  const partLookupTurn =
    Boolean(namedPartInQuery && namedPartInQuery.length >= 6) ||
    (part &&
      (!plan.isBrowseQuery ||
        plan.wantsSpecs ||
        /\b(spec|stock|datasheet|availability|pieces?|pcs|pricing|price|cost|need\s+\d|\d[\d,]*\s*[-–]?\s*units?\b|build)\b/i.test(
          queryForPart
        )));
  const lookupToken = namedPartInQuery || part;
  if (partLookupTurn && lookupToken && !plan.wantsComparison) {
    const rows = await lookupRochesterCatalog({ query: lookupToken, clientConfig, fetchImpl, timeoutMs });
    if (rows.length) {
      const cap = plan.explicitProductCount ? productLimit * 2 : Math.max(4, productLimit * 2);
      return dedupeCatalogSearchResults(rows, cap);
    }
  }

  const legacyTerms = commerceSearchTermsFromQuery(query);
  const excludeKey = (plan.excludePartKeys || []).slice(0, 24).join(",");
  const cacheKey = `roc|commerce|${cfg.webstoreId}|${normalizePartKey(
    [...plan.searchTerms, ...legacyTerms].join("|")
  )}|${productLimit}|${plan.preferInStock ? 1 : 0}|${plan.stockOnly ? 1 : 0}|${plan.taxonomyId || "none"}|${plan.manufacturerHint?.key || ""}|ex:${normalizePartKey(excludeKey)}`;

  const runSearch = async () => {
    beginRochesterCrawlTrace(query, clientConfig);
    const { retrievalPlan } = await beginRochesterRetrieval(query, plan, clientConfig);
    const pageUrlFn = (product) => partPageUrl(cfg.origin, cfg.productPath, product);
    const candidatePool =
      plan.taxonomyId && plan.explicitProductCount ? productLimit + 45 : plan.taxonomyId ? productLimit + 28 : productLimit + 6;
    let { ranked, totalMatches } = await collectRankedCommerceHits({
      cfg,
      plan,
      fetchImpl,
      timeoutMs,
      extraTerms: plan.taxonomyId ? [] : legacyTerms,
    });

    let candidates = ranked.slice(0, candidatePool);
    if (!candidates.length) return [];

    let details = await fetchProductsByIds(cfg, candidates.map((p) => p.id), fetchImpl, timeoutMs);
    await indexCommerceProductBatch(details, pageUrlFn);

    details = details
      .map((product) => ({
        product,
        score:
          scoreCommerceSearchHit(product, plan.rawQuery, plan) +
          scoreParametricProduct(product, plan.rawQuery) +
          scoreCatalogHit(product, plan.searchTerms[0] || ""),
      }))
      .sort((a, b) => b.score - a.score);

    const qLower = plan.rawQuery.toLowerCase();
    if (/\b5\s*v\b/.test(qLower) && /\b(ldo|regulator|dropout)\b/.test(qLower)) {
      const ldoRows = details.filter((row) => {
        const blob = parametricBlob(row.product);
        if (!/\b(ldo|low.?dropout|volt reg|1117|linear reg)\b/i.test(blob)) return false;
        if (/\b(5962|military|xgafc|xcept|rad[\s-]?hard)\b/i.test(blob)) return false;
        return true;
      });
      if (ldoRows.length >= Math.min(3, productLimit)) {
        details = ldoRows;
      }
    }

    details = details.map((row) => row.product);

    if (plan.taxonomyId) {
      const before = details.length;
      details = filterProductsByTaxonomy(details, plan.taxonomyId);
      if (details.length < productLimit) {
        const expanded = await collectRankedCommerceHits({
          cfg,
          plan: { ...plan, maxSearchPages: 4 },
          fetchImpl,
          timeoutMs,
          extraTerms: [],
        });
        const moreIds = expanded.ranked
          .slice(0, candidatePool + 20)
          .map((p) => p.id)
          .filter((id) => !details.some((d) => d.id === id));
        if (moreIds.length) {
          const moreDetails = await fetchProductsByIds(cfg, moreIds, fetchImpl, timeoutMs);
          details = filterProductsByTaxonomy(
            [...details, ...moreDetails],
            plan.taxonomyId
          );
        }
      }
      console.info(
        "[Rochester taxonomy] " +
          JSON.stringify({
            taxonomyId: plan.taxonomyId,
            matched: details.length,
            scanned: before,
            required: productLimit,
          })
      );
      if (!details.length) return [];
    }

    const filterPlan = plan.needsLivePrice ? { ...plan, skipPriceFilter: true } : plan;
    const filterQuery = plan.rawQuery || query;
    details = applyCatalogHardFilters(details, filterPlan, filterQuery);
    details = applyExcludedCatalogParts(details, plan.excludePartKeys);

    const packageConstraints = parseQueryConstraints(query, plan);
    if (
      details.length < productLimit &&
      (packageConstraints.requirePackage || packageConstraints.requireSurfaceMount)
    ) {
      details = await collectProductsForPackageConstraint({
        cfg,
        plan,
        query,
        fetchImpl,
        timeoutMs,
        productLimit,
        filterPlan,
        existing: details,
      });
    }

    const qLowerLdo =
      extractOutputVoltageHint(plan.rawQuery) != null &&
      /\b(ldo|regulator|dropout|linear regulator)\b/i.test(plan.rawQuery);
    const uniqueFamilies = () => new Set(details.map((p) => catalogFamilyKey(p) || p.id)).size;
    if (qLowerLdo && uniqueFamilies() < productLimit) {
      for (const term of (plan.searchTerms || []).slice(0, 8)) {
        const { ranked } = await collectRankedCommerceHits({
          cfg,
          plan: { ...plan, searchTerms: [term], maxSearchPages: 1 },
          fetchImpl,
          timeoutMs,
          extraTerms: [],
        });
        const ids = ranked.slice(0, 4).map((p) => p.id).filter((id) => !details.some((d) => d.id === id));
        if (!ids.length) continue;
        const more = await fetchProductsByIds(cfg, ids, fetchImpl, timeoutMs);
        const merged = applyCatalogHardFilters([...details, ...more], filterPlan, query);
        details = diversifyCatalogProducts(merged, productLimit);
        if (uniqueFamilies() >= productLimit) break;
      }
    }

    if (details.length < productLimit) {
      const expanded = await collectRankedCommerceHits({
        cfg,
        plan: { ...plan, maxSearchPages: 5 },
        fetchImpl,
        timeoutMs,
        extraTerms: plan.taxonomyId ? [] : legacyTerms,
      });
      const moreIds = expanded.ranked
        .slice(0, candidatePool + 50)
        .map((p) => p.id)
        .filter((id) => !details.some((d) => d.id === id));
      if (moreIds.length) {
        const moreDetails = await fetchProductsByIds(cfg, moreIds, fetchImpl, timeoutMs);
        let merged = plan.taxonomyId
          ? filterProductsByTaxonomy([...details, ...moreDetails], plan.taxonomyId)
          : [...details, ...moreDetails];
        merged = applyCatalogHardFilters(merged, filterPlan, query);
        if (merged.length > details.length) details = merged;
      }
    }

    const needsPageEnrich =
      plan.needsLivePrice ||
      plan.priceMaxUsd != null ||
      plan.wantsSpecs ||
      retrievalPlan.needsPageSpecs;

    if (needsPageEnrich) {
      let pricePool = plan.stockOnly
        ? applyCatalogHardFilters(details, { ...plan, stockOnly: true, skipPriceFilter: true }, query)
        : applyCatalogHardFilters(details, { ...plan, skipPriceFilter: true }, query);
      const crawlCap = Math.max(productLimit + 6, 12);
      pricePool = pricePool.slice(0, crawlCap);

      const enriched = await enrichCrawledProducts(pricePool, {
        cfg,
        plan,
        partPageUrlFn: pageUrlFn,
        manifest: getRochesterCrawlManifest(),
        retrievalPlan,
      });

      const pricedPool = await applyGuestPricingThenCommerceFilters(
        cfg,
        enriched,
        plan,
        query,
        fetchImpl,
        timeoutMs
      );
      const poolIds = new Set(pricePool.map((p) => p.id));
      details = mergeUniqueProductsById(
        details.filter((p) => !poolIds.has(p.id)),
        pricedPool
      );
    }

    if (plan.stockOnly && !plan.needsLivePrice) {
      details = applyCatalogHardFilters(details, { ...plan, stockOnly: true }, query);
      if (details.length < productLimit) {
        const expanded = await collectRankedCommerceHits({
          cfg,
          plan: { ...plan, maxSearchPages: 5 },
          fetchImpl,
          timeoutMs,
          extraTerms: plan.taxonomyId ? [] : legacyTerms,
        });
        const moreIds = expanded.ranked
          .slice(0, candidatePool + 40)
          .map((p) => p.id)
          .filter((id) => !details.some((d) => d.id === id));
        if (moreIds.length) {
          const moreDetails = await fetchProductsByIds(cfg, moreIds, fetchImpl, timeoutMs);
          let merged = plan.taxonomyId
            ? filterProductsByTaxonomy([...details, ...moreDetails], plan.taxonomyId)
            : [...details, ...moreDetails];
          merged = applyCatalogHardFilters(merged, { ...plan, stockOnly: true }, query);
          if (merged.length) details = merged;
        }
      }
    }

    if (plan.explicitProductCount || plan.preferInStock || plan.parametricRegulator) {
      const countInStock = () => details.filter((p) => isCatalogProductInStock(p)).length;
      const parametricTarget = Math.max(1, Math.min(productLimit, 5));
      const searchSatisfied = () =>
        plan.parametricRegulator
          ? details.length >= parametricTarget
          : countInStock() >= productLimit;
      if (!searchSatisfied()) {
        const terms = [...new Set(plan.searchTerms || [])].slice(0, 5);
        const maxPages = plan.parametricRegulator ? 14 : 12;
        for (const term of terms) {
          for (let page = 0; page < maxPages; page++) {
            if (searchSatisfied()) break;
            const { products } = await searchProductsPageMeta(cfg, term, fetchImpl, timeoutMs, page).catch(
              () => ({ products: [], total: 0 })
            );
            if (!products.length) break;
            const moreIds = products
              .map((p) => p.id)
              .filter((id) => id && !details.some((d) => d.id === id));
            if (!moreIds.length) continue;
            let moreDetails = await fetchProductsByIds(cfg, moreIds, fetchImpl, timeoutMs);
            if (plan.taxonomyId) moreDetails = filterProductsByTaxonomy(moreDetails, plan.taxonomyId);
            moreDetails = applyCatalogHardFilters(moreDetails, filterPlan, query);
            if (moreDetails.length) {
              details = applyExcludedCatalogParts([...details, ...moreDetails], plan.excludePartKeys);
            }
          }
          if (searchSatisfied()) break;
        }
      }
    }

    const minOutputMa = extractMinOutputCurrentMa(plan.rawQuery || query);
    if (minOutputMa != null && details.length > 1) {
      details = [...details].sort((a, b) => {
        const ga = productOutputCurrentMa(a);
        const gb = productOutputCurrentMa(b);
        const meetsA = ga != null && ga >= minOutputMa ? 1 : 0;
        const meetsB = gb != null && gb >= minOutputMa ? 1 : 0;
        if (meetsB !== meetsA) return meetsB - meetsA;
        return (gb ?? 0) - (ga ?? 0);
      });
    }

    details = prioritizeCatalogProductsForDisplay(details, {
      limit: Math.max(productLimit * 4, productLimit),
      preferInStock: plan.preferInStock || plan.explicitProductCount,
    });
    const pricingScanCap =
      plan.priceMaxUsd != null
        ? Math.min(Math.max(productLimit + 55, 60), details.length)
        : details.length;
    details = await applyGuestPricingThenCommerceFilters(
      cfg,
      details.slice(0, pricingScanCap),
      plan,
      query,
      fetchImpl,
      timeoutMs
    );
    details = await expandCommerceCatalogForPriceCap({
      cfg,
      plan,
      query,
      fetchImpl,
      timeoutMs,
      details,
      productLimit,
    });

    let diversifyPool = details;
    const inStockBias =
      plan.explicitProductCount || plan.stockOnly || plan.parametricRegulator || plan.preferInStock;
    if (inStockBias) {
      const inStockPool = details.filter((p) => isCatalogProductInStock(p));
      if (inStockPool.length) diversifyPool = inStockPool;
    }
    details = diversifyCatalogProducts(diversifyPool, productLimit);
    details = prioritizeCatalogProductsForDisplay(details, {
      limit: productLimit,
      preferInStock: true,
      inStockOnlyWhenEnough: Boolean(inStockBias),
    });

    details = applyExcludedCatalogParts(details, plan.excludePartKeys);
    details = await applyGuestPricingThenCommerceFilters(
      cfg,
      details,
      plan,
      query,
      fetchImpl,
      timeoutMs
    );
    if (!details.length) return [];

    if (plan.taxonomyId) {
      const invalid = details.filter((p) => !productMatchesTaxonomy(p, plan.taxonomyId));
      if (invalid.length) {
        details = details.filter((p) => productMatchesTaxonomy(p, plan.taxonomyId));
      }
    }

    const label = normalizeParametricSearchTerm(query).slice(0, 40) || plan.searchTerms[0] || "catalogue";
    const includeDatasheetPerRow = !plan.isBrowseQuery || plan.wantsSpecs || details.length <= 6;
    const productRows = details.flatMap((product) => {
      const rows = toSearchResults(
        product,
        field(product.fields || {}, "ProductCode") || label,
        cfg.origin,
        cfg.productPath
      );
      return includeDatasheetPerRow ? rows : rows.filter((r) => r.sourceType === "catalog");
    });

    logCommerceSearchSummary(plan, totalMatches, details.length, clientConfig);
    return productRows;
  };

  if (plan.stockOnly || bypassCache) return runSearch();
  return catalogCache.resolve(cacheKey, runSearch);
}

export function resetRochesterCatalogCache() {
  catalogCache.clear();
}

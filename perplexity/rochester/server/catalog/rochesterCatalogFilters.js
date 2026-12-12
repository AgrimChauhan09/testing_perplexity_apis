/**
 * Hard filters, parametric constraints, and diversity for Rochester commerce catalogue rows.
 */
import { extractManufacturerHint } from "../commerce/rochesterCommerceIntent.js";
import {
  catalogFamilyKey,
  dedupeCatalogSearchResults,
  diversifyCatalogByFamily,
  readCatalogField,
} from "./rochesterCatalogExtract.js";
import { extractPartCandidates } from "../shared/partNumbers.js";
import { isLdoTechnologyGroup, productMatchesTaxonomy } from "./rochesterTaxonomy.js";
export { readCatalogField };

const SURFACE_MOUNT_RE =
  /\b(smd|surface[- ]?mount|soic|sot[- ]?\d|wson|dfn|qfn|msop|tssop|vson|x2son|wlcsp|bga|lqfp|tqfp|son\b)/i;
const THROUGH_HOLE_RE = /\b(dip|pdip|to-?\d{2,3}|through[- ]?hole|tht)\b/i;

export function parseStockStatus(fields = {}) {
  const stocking = readCatalogField(fields, "StockingOptions__c");
  const inv = Number(readCatalogField(fields, "TotalInventory__c") || "0");
  const hasInv = Number.isFinite(inv) && inv > 0;
  if (/in stock/i.test(stocking)) return "In Stock";
  if (/out of stock/i.test(stocking)) return "Out of Stock";
  if (hasInv) return "In Stock";
  return stocking ? stocking : "Unknown";
}

/** Stock column for tables/snippets — sellable units when Apex inventory is available. */
export function formatCatalogStockStatus(fields = {}, options = {}) {
  const sellable = options.sellableUnits;
  if (Number.isFinite(sellable)) {
    if (sellable > 0) return `In Stock (${sellable.toLocaleString("en-US")})`;
    return "Out of Stock";
  }
  const inv = Number(readCatalogField(fields, "TotalInventory__c") || "0");
  const stocking = readCatalogField(fields, "StockingOptions__c");
  const hasInv = Number.isFinite(inv) && inv > 0;
  // TotalInventory__c is raw on-hand (incl. reserved units); the site shows the
  // StockingOptions status, so that wins when no live sellable count is known.
  if (/out of stock/i.test(stocking)) return "Out of Stock";
  if (hasInv) return `In Stock (${inv.toLocaleString("en-US")})`;
  const status = parseStockStatus(fields);
  if (/in stock/i.test(status)) return status;
  return status;
}

export function isCatalogProductInStock(product) {
  const fields = product?.fields || {};
  const sellable = product?._sellableStockUnits;
  if (sellable != null && Number.isFinite(Number(sellable))) return Number(sellable) > 0;
  if (/out of stock/i.test(readCatalogField(fields, "StockingOptions__c"))) return false;
  const status = parseStockStatus(fields);
  if (status === "In Stock") return true;
  const inv = Number(readCatalogField(fields, "TotalInventory__c") || "0");
  return Number.isFinite(inv) && inv > 0;
}

export function manufacturerMatchesHint(product, hint) {
  if (!hint) return true;
  const fields = product?.fields || {};
  const blob = `${readCatalogField(fields, "Manufacturer__c")} ${readCatalogField(
    fields,
    "Vendor_Reference_Code__c"
  )} ${readCatalogField(fields, "SEOTitle__c")}`.toLowerCase();
  const key = String(hint.key || hint.search || "").toLowerCase();
  const search = String(hint.search || "").toLowerCase();
  if (key && blob.includes(key)) return true;
  if (search && blob.includes(search)) return true;
  if (key === "ti" && (/\btexas instruments\b/.test(blob) || /\bvendor.*\bti\b/.test(blob))) return true;
  if (key === "onsemi" && (/\bon\s*semi\b/.test(blob) || /\bons;/.test(blob) || blob.includes("onsemi"))) return true;
  return false;
}

export function parseMaxUnitPriceUsd(query = "") {
  const q = String(query || "");
  const m = q.match(/\b(?:under|below|less than|priced under)\s+\$?\s*(\d+(?:\.\d+)?)/i);
  return m ? Number(m[1]) : null;
}

export function productUnitPriceUsd(product) {
  if (product?._guestUnitPriceUsd != null && Number.isFinite(product._guestUnitPriceUsd)) {
    return product._guestUnitPriceUsd;
  }
  const fields = product?.fields || {};
  for (const key of ["UnitPrice__c", "ListPrice__c", "Price__c", "Unit_Price__c"]) {
    const raw = readCatalogField(fields, key);
    const n = Number(String(raw).replace(/[^0-9.]/g, ""));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

export function productMatchesPackageType(product, required = "") {
  const pkg = String(required || "").trim().toLowerCase();
  if (!pkg) return true;
  const fields = product?.fields || {};
  const blob = `${readCatalogField(fields, "PackageType__c")} ${readCatalogField(fields, "Description")} ${readCatalogField(fields, "ProductCode")} ${readCatalogField(fields, "PackagingType__c")}`.toLowerCase();
  if (blob.includes(pkg)) return true;
  if (pkg === "soic" && /\bsoic\d*\b/i.test(blob)) return true;
  return false;
}

/** Infer regulator class from Rochester taxonomy + description (never override incompatible taxonomy). */
export function inferRegulatorType(product) {
  const fields = product?.fields || {};
  const grp = readCatalogField(fields, "TechnologyGroup__c");
  const desc = readCatalogField(fields, "Description");
  const code = readCatalogField(fields, "ProductCode");
  const blob = `${grp} ${desc} ${code}`.toLowerCase();
  if (isLdoTechnologyGroup(grp) || /\b(ldo|linear reg|low.?dropout)\b/i.test(blob)) return "LDO";
  if (/1117|2985|2940|1086|lp2985|tps7a|adp3339|tps777/i.test(blob)) return "LDO";
  if (/\b(lm26\d{2}|lm2596|simple switcher)\b/i.test(blob)) return "switching";
  if (/\b(switching|dc-dc|dc\/dc|buck|boost|buck-boost|flyback|step[- ]down)\b/i.test(blob)) return "switching";
  if (/\b(charge pump)\b/i.test(blob)) return "charge pump";
  return "unknown";
}

/**
 * Output voltage for regulator parametric queries (not Vin when user says "from a 5 V input").
 */
export function extractOutputVoltageHint(text = "") {
  const q = String(text || "");
  // An explicitly labelled output ("2.5 V out", "VOUT = 1.8 V", "output of 5 V") wins.
  const labelled =
    q.match(/\b(\d+(?:\.\d+)?)\s*v\s+(?:out(?:put)?)\b/i) ||
    q.match(/\b(?:v\s?out|output(?:\s+voltage)?)\s*(?:=|:|of|at|is)?\s*(\d+(?:\.\d+)?)\s*v\b/i);
  // "12 V to 5 V buck": the voltage after "to" is the output.
  const conversion = q.match(/\b\d+(?:\.\d+)?\s*v\s*(?:to|->|→)\s*(\d+(?:\.\d+)?)\s*v\b/i);
  if (!labelled && conversion) {
    const n = Number(conversion[1]);
    if (Number.isFinite(n) && n > 0 && n <= 48) return n;
  }
  if (labelled) {
    const n = Number(labelled[1]);
    if (Number.isFinite(n) && n > 0 && n <= 48) return n;
  }
  const beforeReg = q.match(
    /\b(\d+(?:\.\d+)?)\s*v\b[\s\S]{0,64}?\b(linear|ldo|low[- ]?dropout|regulator)\b/i
  );
  if (beforeReg) {
    const n = Number(beforeReg[1]);
    if (Number.isFinite(n) && n > 0 && n <= 48) return n;
  }
  // A voltage given as a pin / device rating or limit ("IN is rated to 28 V", "abs max 30 V",
  // "withstands up to 40 V") is a limit the user quotes, never a required output voltage.
  const RATING_BEFORE = /\b(?:rated|rating|ratings|abs(?:olute)?[- ]?max(?:imum)?|max(?:imum)?|withstands?|tolerates?|tolerant|survives?|up to|limit(?:ed)?|breakdown)\b[^.?!,;]{0,20}$/i;
  const RATING_AFTER = /^\s*(?:abs(?:olute)?[- ]?max|max(?:imum)?\b|rating|tolerant|withstand)/i;
  // A voltage the circuit is fed from ("from a 12 V car adapter", "VIN = 5 V", "6 V battery")
  // is an input, not the output the user needs.
  const SOURCE_BEFORE = /(?:\b(?:from|powered by|fed by|v\s?(?:in|cc|dd|bat|bus|s|supply|control|ctrl)\w*|input|supply)\b[^.?!,;]{0,20}|\b(?:v\s?(?:in|cc|dd|bat|bus|s|supply|control|ctrl)\w*)\s*(?:=|:)\s*)$/i;
  const SOURCE_AFTER = /^\s*(?:\w+\s+){0,2}?(?:input|supply|rail|adapter|battery|cell|source|bus|mains)\b/i;
  const volts = [...q.matchAll(/\b(\d+(?:\.\d+)?)\s*v\b/gi)].filter(
    (m) =>
      !RATING_BEFORE.test(q.slice(Math.max(0, m.index - 40), m.index)) &&
      !RATING_AFTER.test(q.slice(m.index + m[0].length, m.index + m[0].length + 24)) &&
      !SOURCE_BEFORE.test(q.slice(Math.max(0, m.index - 40), m.index)) &&
      !SOURCE_AFTER.test(q.slice(m.index + m[0].length, m.index + m[0].length + 32))
  );
  if (volts.length >= 2 && /\b(from|input|vin|supply)\b/i.test(q)) {
    const n = Number(volts[0][1]);
    if (Number.isFinite(n) && n > 0 && n <= 48) return n;
  }
  // A voltage labelled as an input / supply / control rail is never the output
  // ("VIN = 3.3 V, VCONTROL = 5 V" made 3.3 V a required output voltage).
  const unlabelled = volts.filter((m) => !/\b(?:v\s?(?:in|cc|dd|control|ctrl|bat|bus|s|supply)\w*|input|supply|control)\s*(?:=|:|of|at)?\s*$/i.test(q.slice(Math.max(0, m.index - 16), m.index)));
  if (volts.length && !unlabelled.length) return null;
  if (unlabelled.length) {
    const n = Number(unlabelled[0][1]);
    if (Number.isFinite(n) && n > 0 && n <= 48) return n;
  }
  return null;
}

/** Build commerce search terms for linear/LDO regulator parametric questions. */
export function buildLinearRegulatorCommerceSearchTerms(query = "") {
  const q = String(query || "").trim();
  if (!/\b(ldo|linear regulator|low[- ]?dropout)\b/i.test(q) && !/\b(linear)\b[\s\S]{0,24}\bregulator\b/i.test(q)) {
    return null;
  }
  const outputV = extractOutputVoltageHint(q);
  if (outputV == null) {
    return ["LDO", "linear regulator", "voltage regulator"];
  }
  const vLabel = String(outputV).replace(/\.0$/, "");
  return [
    `${vLabel}V LDO`,
    `linear regulator ${vLabel}V`,
    `IC VOLT REG ${vLabel}V`,
    `fixed voltage regulator ${vLabel}V`,
  ];
}

/** Minimum load current from natural language (e.g. "at least 500 mA"). */
export function extractMinOutputCurrentMa(query = "") {
  const q = String(query || "");
  const explicit = q.match(/\b(?:at least|minimum|min\.?|>=)\s*(\d+(?:\.\d+)?)\s*(ma|a)\b/i);
  const fallback = q.match(/\b(\d+(?:\.\d+)?)\s*(ma|a)\b/i);
  const m = explicit || fallback;
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = String(m[2] || "ma").toLowerCase();
  return unit === "a" ? n * 1000 : n;
}

export function productOutputCurrentMa(product) {
  const fields = product?.fields || {};
  const blob = `${readCatalogField(fields, "Description")} ${readCatalogField(fields, "ProductCode")}`;
  const ma = blob.match(/\b(\d+(?:\.\d+)?)\s*ma\b/i);
  if (ma) return Number(ma[1]);
  const a = blob.match(/\b(\d+(?:\.\d+)?)\s*a\b/i);
  if (a) {
    const n = Number(a[1]);
    if (n > 0 && n < 50) return n * 1000;
  }
  return null;
}

/** Common fixed-output encodings: -3.3, -33, TPS77725 → 2.5 V, TPS77733 → 3.3 V. */
const FIXED_OUTPUT_TENTHS = {
  12: 1.2,
  15: 1.5,
  18: 1.8,
  25: 2.5,
  27: 2.7,
  28: 2.8,
  30: 3.0,
  33: 3.3,
  36: 3.6,
  50: 5.0,
};

function decodeFixedOutputVoltsFromOpn(code = "") {
  const c = String(code || "").toUpperCase();
  if (!c) return null;
  if (/\bADJ\b/.test(c) || /[-/]ADJ(?:[-/]|$)/.test(c)) return null;

  const dec = c.match(/[-/](\d+\.\d+)(?:[-/A-Z]|$)/);
  if (dec) {
    const n = Number(dec[1]);
    if (n >= 0.8 && n <= 48) return n;
  }

  const dashTenths = c.match(/[-/](\d{2})(?:[-/A-Z]|$)/);
  if (dashTenths && FIXED_OUTPUT_TENTHS[dashTenths[1]]) {
    return FIXED_OUTPUT_TENTHS[dashTenths[1]];
  }

  const beforePkg = [...c.matchAll(/(\d{2})(?=[A-Z]{2,})/g)];
  if (beforePkg.length) {
    const last = beforePkg[beforePkg.length - 1][1];
    if (FIXED_OUTPUT_TENTHS[last]) return FIXED_OUTPUT_TENTHS[last];
  }
  return null;
}

export function productOutputVoltageVolts(product) {
  const fields = product?.fields || {};
  const code = readCatalogField(fields, "ProductCode");
  const desc = readCatalogField(fields, "Description");
  const blob = `${code} ${desc}`;

  if (/1117-50|1117-5\.0|1117-5\b|lp2985-50|nCP1117-5/i.test(code)) return 5;
  if (/1117-33|lp2951.*3\.3|adm\d+.*3\.3|lp\d+.*3\.3/i.test(code)) return 3.3;

  const fromOpn = decodeFixedOutputVoltsFromOpn(code);
  if (fromOpn != null) return fromOpn;

  const explicit = blob.match(/\b(\d+(?:\.\d+)?)\s*[- ]?v(?:olt)?s?\b/i);
  if (explicit) return Number(explicit[1]);

  const suffix = code.match(/(?:^|[-_])(\d{1,2}(?:\.\d+)?)(?:[A-Z]{0,4})?$/i);
  if (suffix) {
    const n = Number(suffix[1]);
    if (n >= 1 && n <= 48) return n;
  }
  const dash = code.match(/-(\d+(?:\.\d+)?)(?:[A-Z]|$)/i);
  if (dash) {
    const n = Number(dash[1]);
    if (n === 50 && /1117/i.test(code)) return 5;
    if (n >= 1 && n <= 48) return n;
  }
  return null;
}

export function voltageMatches(requiredV, product) {
  if (requiredV == null || !Number.isFinite(requiredV)) return true;
  const got = productOutputVoltageVolts(product);
  if (got == null) return false;
  return Math.abs(got - requiredV) < 0.26;
}

export function productIsSurfaceMount(product) {
  const fields = product?.fields || {};
  const pkg = `${readCatalogField(fields, "PackageType__c")} ${readCatalogField(
    fields,
    "Description"
  )} ${readCatalogField(fields, "PackagingType__c")}`;
  if (THROUGH_HOLE_RE.test(pkg)) return false;
  if (SURFACE_MOUNT_RE.test(pkg)) return true;
  if (/\b(wson|son|dfn|qfn|sot|soic|msop|tssop|wlcsp|bga|csp)\b/i.test(pkg)) return true;
  if (/\b(dcy|dcyg|dcyr|drl|dbv|drv|dck|dse|d)\b/i.test(pkg) && !THROUGH_HOLE_RE.test(pkg)) return true;
  return false;
}

/** Parse the several tier formats returned by commerce APIs and LWR pages. */
export function normalizeRochesterPriceTiers(rawTiers = []) {
  const list = Array.isArray(rawTiers) ? rawTiers : [];
  const byMinQty = new Map();
  for (const row of list) {
    if (!row || typeof row !== "object") continue;
    const min = Number(
      row.minimumQuantity ??
        row.minQuantity ??
        row.lowerBound ??
        row.quantity ??
        row.breakQuantity ??
        row.startQuantity ??
        row.qty
    );
    const price = Number(
      String(row.tierUnitPrice ?? row.unitPrice ?? row.price ?? row.amount ?? row.value ?? "").replace(
        /[^0-9.]/g,
        ""
      )
    );
    const maxRaw = row.maximumQuantity ?? row.maxQuantity ?? row.endQuantity ?? row.maxQty ?? row.upperBound ?? null;
    let max = maxRaw == null || maxRaw === "" ? null : Number(String(maxRaw).replace(/[^0-9.]/g, ""));
    // Salesforce marks the open-ended top break with a sentinel upper bound.
    if (!Number.isFinite(max) || max >= 1_000_000_000) max = null;
    if (!Number.isFinite(min) || min < 1 || !Number.isFinite(price) || price <= 0) continue;
    byMinQty.set(min, { minQuantity: min, maxQuantity: Number.isFinite(max) && max >= min ? max : null, unitPrice: price });
  }
  return [...byMinQty.values()].sort((a, b) => a.minQuantity - b.minQuantity);
}

function collectPriceTierArrays(value, out = [], depth = 0) {
  if (!value || depth > 4) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectPriceTierArrays(item, out, depth + 1);
    return out;
  }
  if (typeof value !== "object") return out;
  for (const [key, child] of Object.entries(value)) {
    if (Array.isArray(child) && /tier|break|price/i.test(key)) out.push(...child);
    else if (child && typeof child === "object") collectPriceTierArrays(child, out, depth + 1);
  }
  return out;
}

/**
 * Guest API returns 2dp tierUnitPrice strings, but row.unitPrice keeps full precision.
 * PercentageBasedAdjustment tiers match rocelec.com when derived from that base.
 */
export function resolveGuestPricingTiers(pricingRow = {}) {
  const rawTiers = collectPriceTierArrays(pricingRow);
  const base = Number(
    String(pricingRow?.unitPrice ?? pricingRow?.lowestUnitPrice ?? "").replace(/[^0-9.]/g, "")
  );
  if (!rawTiers.length || !Number.isFinite(base) || base <= 0) {
    return normalizeRochesterPriceTiers(rawTiers);
  }
  const refined = [];
  for (const tier of rawTiers) {
    if (!tier || typeof tier !== "object") continue;
    const rounded = Number(
      String(tier.tierUnitPrice ?? tier.unitPrice ?? "").replace(/[^0-9.]/g, "")
    );
    const adj = Number(tier.adjustmentValue);
    let unit = rounded;
    // rocelec.com renders guest tierUnitPrice in the pricing table — do not override with
    // percentage math on full-precision unitPrice (e.g. $8.56 not $8.5595).
    if (Number.isFinite(rounded) && rounded > 0) {
      unit = rounded;
    } else if (
      tier.adjustmentType === "PercentageBasedAdjustment" &&
      Number.isFinite(adj) &&
      adj >= 0 &&
      adj < 100
    ) {
      const computed = base * (1 - adj / 100);
      if (Number.isFinite(computed) && computed > 0) unit = computed;
    } else if (!Number.isFinite(unit) || unit <= 0) {
      unit = base;
    }
    refined.push({
      ...tier,
      tierUnitPrice: unit,
      unitPrice: unit,
    });
  }
  return normalizeRochesterPriceTiers(refined.length ? refined : rawTiers);
}

/** When the user names a package (SOIC, QFN, …), bias commerce search toward that package + category. */
/** Merge guest pricing API rows onto commerce product records. */
export function mergeGuestPricingIntoProducts(products = [], pricingLineItems = []) {
  const byId = new Map();
  for (const row of pricingLineItems || []) {
    const id = row?.productId;
    const raw = row?.unitPrice ?? row?.lowestUnitPrice;
    const n = Number(String(raw).replace(/[^0-9.]/g, ""));
    if (!id) continue;
    const tiers = resolveGuestPricingTiers(row);
    if (Number.isFinite(n) && n > 0 || tiers.length) {
      byId.set(id, { unitPrice: Number.isFinite(n) && n > 0 ? n : tiers[0]?.unitPrice ?? null, tiers });
    }
  }
  if (!byId.size) return products;
  return products.map((product) => {
    const pricing = byId.get(product?.id);
    if (!pricing) return product;
    const fields = { ...(product.fields || {}) };
    if (pricing.unitPrice != null) fields.UnitPrice__c = { value: String(pricing.unitPrice) };
    return {
      ...product,
      fields,
      ...(pricing.unitPrice != null ? { _guestUnitPriceUsd: pricing.unitPrice } : {}),
      ...(pricing.tiers.length ? { _guestPriceTiers: pricing.tiers } : {}),
    };
  });
}

/**
 * In-stock lines first (with higher on-hand inventory ranked up) for product-list answers.
 */
export function prioritizeCatalogProductsForDisplay(products = [], options = {}) {
  const limit = Math.max(1, options.limit ?? products.length);
  const preferInStock = options.preferInStock !== false;
  const inStockOnlyWhenEnough = Boolean(options.inStockOnlyWhenEnough);

  const sorted = [...products].sort((a, b) => {
    const sa = isCatalogProductInStock(a) ? 1 : 0;
    const sb = isCatalogProductInStock(b) ? 1 : 0;
    if (sb !== sa) return sb - sa;
    const ia = Number(readCatalogField(a?.fields, "TotalInventory__c") || "0");
    const ib = Number(readCatalogField(b?.fields, "TotalInventory__c") || "0");
    return ib - ia;
  });

  if (!preferInStock) return sorted.slice(0, limit);

  const inStock = sorted.filter((p) => isCatalogProductInStock(p));
  if (inStockOnlyWhenEnough) return inStock.slice(0, limit);
  if (inStock.length >= limit) return inStock.slice(0, limit);
  const out = sorted.filter((p) => !isCatalogProductInStock(p));
  return [...inStock, ...out].slice(0, limit);
}

export function augmentCommercePlanWithPackageTerms(query = "", plan = {}) {
  const constraints = parseQueryConstraints(query, plan);
  const pkg = constraints.requirePackage;
  if (!pkg) return plan;
  const pkgLabel = pkg.toUpperCase();
  const head = [];
  if (plan.taxonomyLabel) head.push(`${pkgLabel} ${plan.taxonomyLabel}`);
  head.push(`${pkgLabel} op amp`, `${pkgLabel} operational amplifier`);
  for (const term of plan.searchTerms || []) {
    head.push(`${pkgLabel} ${term}`);
  }
  const merged = [...new Set([...head, ...(plan.searchTerms || [])])].filter(
    (t) => String(t).trim().length >= 3
  );
  return {
    ...plan,
    searchTerms: merged.slice(0, 8),
    maxSearchPages: Math.max(plan.maxSearchPages || 1, 6),
    packageConstrained: true,
  };
}

/** Fixed output voltage filter — LDO/regulators only, not MOSFET/load-switch questions. */
export function queryWantsFixedOutputVoltageFilter(query = "") {
  const q = String(query || "");
  if (/\b(mosfet|nfet|pfet|n[- ]?channel|p[- ]?channel|igbt|load switch|high[- ]side|low[- ]side)\b/i.test(q)) {
    return false;
  }
  if (/\b(ldo|low[- ]?dropout|linear regulator)\b/i.test(q)) return true;
  if (/\bfixed\s+(?:output\s+)?voltage\b/i.test(q)) return true;
  if (/\b(voltage|volt)\s+reg(?:ulator)?\b/i.test(q) && /\b\d+(?:\.\d+)?\s*v\b/i.test(q)) return true;
  return false;
}

/** Commerce search phrases for discrete / power-switch questions. */
export function buildDiscreteSwitchCommerceSearchTerms(query = "") {
  const q = String(query || "").trim();
  if (!/\b(mosfet|nfet|pfet|fet|igbt)\b/i.test(q)) return null;
  const terms = [];
  if (/\bn[- ]?channel|nfet\b/i.test(q)) terms.push("N channel MOSFET", "N-CH MOSFET");
  else if (/\bp[- ]?channel|pfet\b/i.test(q)) terms.push("P channel MOSFET", "P-CH MOSFET");
  else terms.push("MOSFET", "power MOSFET");
  const loadV = [...q.matchAll(/\b(\d+(?:\.\d+)?)\s*v\b/gi)].map((m) => Number(m[1])).find((n) => n >= 8 && n <= 60);
  if (loadV != null) terms.push(`${loadV}V MOSFET`);
  if (/\b(logic[- ]?level|microcontroller|mcu|3\.3\s*v|2\.5\s*v)\b/i.test(q)) {
    terms.push("logic level MOSFET");
  }
  if (/\bautomotive\b/i.test(q)) terms.push("automotive MOSFET");
  return [...new Set(terms)].slice(0, 6);
}

export function parseQueryConstraints(query = "", plan = {}) {
  const q = String(query || "");
  const maxUnitPriceUsd = parseMaxUnitPriceUsd(q);
  const constraints = {
    outputVoltageV: queryWantsFixedOutputVoltageFilter(q) ? extractOutputVoltageHint(q) : null,
    requireSurfaceMount: /\bsurface[- ]?mount(?:ed)?\b/i.test(q) || /\bsmd\b/i.test(q),
    requirePackage: /\bsoic\b/i.test(q)
      ? "soic"
      : /\bqfn\b/i.test(q)
        ? "qfn"
        : /\bbga\b/i.test(q)
          ? "bga"
          : "",
    requireLdo: /\b(ldo|low[- ]?dropout|linear regulator)\b/i.test(q),
    requireSwitching: /\b(switching regulator|dc[- ]?dc|buck|boost|buck[- ]?boost)\b/i.test(q),
    requireInStock: Boolean(plan.stockOnly),
    maxUnitPriceUsd,
    requireVerifiedPrice: maxUnitPriceUsd != null && Number.isFinite(maxUnitPriceUsd),
    manufacturerHint: plan.manufacturerHint || extractManufacturerHint(q),
  };
  return constraints;
}

export { catalogFamilyKey, diversifyCatalogByFamily };

/**
 * @param {object[]} products
 * @param {object} plan from planRochesterCommerceSearch
 * @param {string} query
 */
export function applyCatalogHardFilters(products = [], plan = {}, query = "") {
  const constraints = parseQueryConstraints(query, plan);
  const kept = [];
  const rejected = [];

  for (const product of products) {
    let reason = "";
    if (plan.taxonomyId && !productMatchesTaxonomy(product, plan.taxonomyId)) {
      reason = "taxonomy_mismatch";
    } else if (constraints.manufacturerHint && !manufacturerMatchesHint(product, constraints.manufacturerHint)) {
      reason = "manufacturer_mismatch";
    } else if (constraints.requireInStock && !isCatalogProductInStock(product)) {
      reason = "not_in_stock";
    } else if (constraints.requireLdo && inferRegulatorType(product) !== "LDO") {
      reason = "not_ldo";
    } else if (
      constraints.requireSwitching &&
      plan.taxonomyId !== "switching_regulator" &&
      inferRegulatorType(product) === "LDO"
    ) {
      reason = "ldo_not_switching";
    } else if (
      constraints.requireSwitching &&
      plan.taxonomyId !== "switching_regulator" &&
      inferRegulatorType(product) !== "switching"
    ) {
      reason = "not_switching_regulator";
    } else if (!voltageMatches(constraints.outputVoltageV, product)) {
      reason = "output_voltage_mismatch";
    } else if (constraints.requireSurfaceMount && !productIsSurfaceMount(product)) {
      reason = "package_not_surface_mount";
    } else if (constraints.requirePackage && !productMatchesPackageType(product, constraints.requirePackage)) {
      reason = "package_mismatch";
    } else if (constraints.requireVerifiedPrice && !plan.skipPriceFilter) {
      const price = productUnitPriceUsd(product);
      if (price == null) {
        if (!plan.priceFilterSoft) reason = "price_not_shown";
      } else if (price >= constraints.maxUnitPriceUsd) reason = "price_above_max";
    }

    if (reason) rejected.push({ part: readCatalogField(product.fields, "ProductCode"), reason });
    else kept.push(product);
  }

  if (rejected.length) {
    console.info("[Rochester filter] " + JSON.stringify({ rejected: rejected.slice(0, 12), kept: kept.length }));
  }
  return kept;
}

export function queryWantsDiscreteMosfet(query = "") {
  const q = String(query || "");
  if (!/\b(mosfets?|nfet|pfet|n[- ]?channel|p[- ]?channel)\b/i.test(q)) return false;
  return !/\b(ldo|linear regulator|low[- ]?dropout)\b/i.test(q);
}

export function queryWantsParametricCatalogFallback(query = "") {
  const q = String(query || "");
  if (queryWantsDiscreteMosfet(q)) return true;
  if (queryWantsFixedOutputVoltageFilter(q) && extractOutputVoltageHint(q) != null) return true;
  return false;
}

/** Focused Tavily/commerce queries from hard electrical constraints — not the raw sentence. */
export function buildParametricSearchQueries(query = "") {
  const q = String(query || "").trim();
  if (!q) return [];
  const out = [];
  const ldo = buildLinearRegulatorCommerceSearchTerms(q);
  if (ldo?.length) {
    out.push(ldo[0]);
    const currentMa = extractMinOutputCurrentMa(q);
    if (currentMa) {
      const currentLabel = currentMa >= 1000 ? `${currentMa / 1000}A` : `${currentMa}mA`;
      out.push(`${ldo[0]} ${currentLabel}`);
    }
    if (ldo[1]) out.push(ldo[1]);
  }
  const fet = buildDiscreteSwitchCommerceSearchTerms(q);
  if (fet?.length) {
    out.push(fet[0]);
    const loadTerm = fet.find((t) => /\d+V MOSFET/i.test(t));
    if (loadTerm) out.push(`${fet[0]} ${loadTerm}`);
    if (fet.includes("logic level MOSFET")) out.push("logic level MOSFET");
  }
  if (!out.includes(q)) out.push(q);
  return [...new Set(out.filter(Boolean))].slice(0, 3);
}

export function extractPartFromSearchHit(item = {}) {
  const title = String(item.title || item.name || "");
  const url = String(item.url || item.link || "");
  const snippet = String(item.snippet || item.content || item.text || item.description || "");
  const fromTitle = extractPartCandidates(title, { max: 1 })[0];
  if (fromTitle) return fromTitle;
  const path = url.match(/\/part\/([^/?#]+)/i);
  if (path) {
    try {
      const token = decodeURIComponent(path[1]).replace(/[_+]/g, "-");
      const fromUrl = extractPartCandidates(token, { max: 1 })[0];
      if (fromUrl) return fromUrl;
    } catch {
      /* ignore */
    }
  }
  return extractPartCandidates(`${title} ${snippet}`, { max: 1 })[0] || "";
}

export function searchHitToCatalogShape(item = {}) {
  const code = extractPartFromSearchHit(item);
  const desc = `${item.title || item.name || ""} ${item.snippet || item.content || item.text || item.description || ""}`;
  return {
    fields: {
      ProductCode: code,
      Description: desc,
    },
  };
}

export function searchHitLooksLikeMosfet(item = {}) {
  const blob = `${item.title || ""} ${item.snippet || item.content || ""} ${extractPartFromSearchHit(item)}`.toLowerCase();
  if (/\b(ldo|linear regulator|low[- ]?dropout|voltage regulator)\b/i.test(blob) && !/\bmosfet\b/i.test(blob)) {
    return false;
  }
  if (/\bgate[- ]?driver\b/i.test(blob) && !/\bmosfet\b/i.test(blob)) return false;
  return /\b(mosfet|n-ch|p-ch|n-channel|p-channel|nfet|pfet)\b/i.test(blob);
}

/** Drop web hits that fail the user's hard electrical filters (voltage, LDO vs switcher, MOSFET). */
export function applySearchResultHardFilters(results = [], query = "") {
  const q = String(query || "");
  const constraints = parseQueryConstraints(q);
  const wantsMosfet = queryWantsDiscreteMosfet(q);
  const hasHard =
    wantsMosfet ||
    constraints.requireLdo ||
    constraints.outputVoltageV != null;
  if (!hasHard) return results;

  const kept = [];
  const rejected = [];
  for (const item of results) {
    const shape = searchHitToCatalogShape(item);
    const part = readCatalogField(shape.fields, "ProductCode") || item.title || "";
    if (wantsMosfet) {
      if (!searchHitLooksLikeMosfet(item)) {
        rejected.push({ part, reason: "not_mosfet" });
        continue;
      }
      kept.push(item);
      continue;
    }
    const kind = inferRegulatorType(shape);
    if (constraints.requireLdo && kind === "switching") {
      rejected.push({ part, reason: "switching_not_ldo" });
      continue;
    }
    if (constraints.outputVoltageV != null && !voltageMatches(constraints.outputVoltageV, shape)) {
      rejected.push({ part, reason: "output_voltage_mismatch" });
      continue;
    }
    kept.push(item);
  }
  if (rejected.length) {
    console.info(
      "[Rochester web filter] " + JSON.stringify({ rejected: rejected.slice(0, 12), kept: kept.length })
    );
  }
  return kept;
}

export function snippetField(snippet = "", label = "") {
  const re = new RegExp(`${label}:\\s*([^\\n]+)`, "i");
  return String(snippet || "").match(re)?.[1]?.trim() || "";
}

export function buildProductListMarkdownTable(catalogRows = [], options = {}) {
  const requested = options.requestedCount;
  const listingOnly = Boolean(options.listingOnly);
  const limit = requested && Number.isFinite(requested) ? requested : options.maxRows;
  let rows = dedupeCatalogSearchResults(catalogRows, limit || 20);
  if (limit) rows = rows.slice(0, limit);

  if (!rows.length) return "";

  const lines = [];
  if (requested && rows.length < requested) {
    lines.push(
      `Only **${rows.length}** verified Rochester product${rows.length === 1 ? "" : "s"} matched your filters.`
    );
    lines.push("");
  }

  if (listingOnly) {
    lines.push(
      "| # | Part Number | Manufacturer | Description | Product page |",
      "|---|---|---|---|---|"
    );
    rows.forEach((item, idx) => {
      const sn = item.snippet || "";
      const part = snippetField(sn, "Manufacturer OPN") || item.title?.split("|")[0]?.trim() || "—";
      const mfg = snippetField(sn, "Manufacturer") || "—";
      const desc = (snippetField(sn, "Description") || "—").slice(0, 120);
      const url = String(item.url || item.link || "").trim();
      const link = url ? `[Product page](${url})` : "—";
      lines.push(`| ${idx + 1} | ${part} | ${mfg} | ${desc} | ${link} |`);
    });
    return lines.join("\n");
  }

  lines.push(
    "| # | Part Number | Manufacturer | Technology Subcategory | Description | Stock | Price | Package | Rochester Link |",
    "|---|---|---|---|---|---|---|---|---|"
  );

  rows.forEach((item, idx) => {
    const sn = item.snippet || "";
    const part = snippetField(sn, "Manufacturer OPN") || item.title?.split("|")[0]?.trim() || "—";
    const mfg = snippetField(sn, "Manufacturer") || "—";
    const sub = snippetField(sn, "Technology Subcategory") || "—";
    const desc = snippetField(sn, "Description") || "—";
    let stock = snippetField(sn, "Availability") || "Not shown";
    const invLine = snippetField(sn, "Total inventory on hand");
    if (invLine && /in stock/i.test(stock) && !/\(\d/.test(stock)) {
      const n = Number(invLine.replace(/[^0-9.]/g, ""));
      if (Number.isFinite(n) && n > 0) stock = `In Stock (${n.toLocaleString("en-US")})`;
    }
    const pkg = snippetField(sn, "Package") || "Not shown";
    const url = String(item.url || item.link || "").trim();
    const link = url ? `[View](${url})` : "—";
    const price = snippetField(sn, "Unit price") || "Not shown";
    lines.push(
      `| ${idx + 1} | ${part} | ${mfg} | ${sub} | ${desc.slice(0, 80)} | ${stock} | ${price} | ${pkg} | ${link} |`
    );
  });

  const dsSeen = new Set();
  const dsRows = rows
    .map((item) => {
      const part = snippetField(item.snippet, "Manufacturer OPN");
      const ds = snippetField(item.snippet, "Datasheet");
      if (!ds || !/^https?:\/\//i.test(ds)) return null;
      if (dsSeen.has(ds)) return null;
      dsSeen.add(ds);
      return `- **${part}**: [Datasheet (PDF)](${ds})`;
    })
    .filter(Boolean);
  if (dsRows.length) {
    lines.push("", "**Datasheets**", ...dsRows);
  }

  return lines.join("\n").trim();
}

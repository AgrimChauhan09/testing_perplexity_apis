/**
 * Map user language → Rochester commerce API taxonomy fields (TechnologySubcategory__c).
 * Description keywords alone must not override an incompatible subcategory.
 */

import { readCatalogField, diversifyCatalogByFamily } from "./rochesterCatalogExtract.js";

function readField(fields, key) {
  return readCatalogField(fields, key);
}

export function normalizeSubcategoryLabel(value = "") {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function subcategoryIs(fields, expected) {
  return normalizeSubcategoryLabel(readField(fields, "TechnologySubcategory__c")) === normalizeSubcategoryLabel(expected);
}

/** Rochester uses both "Power Management" and "Pwr Mgmt" on live records. */
export function isPowerManagementSubcategory(subcategory = "") {
  const s = normalizeSubcategoryLabel(subcategory);
  return s === "power management" || s === "pwr mgmt";
}

export function isLdoTechnologyGroup(group = "") {
  const g = normalizeSubcategoryLabel(group);
  return g.includes("ldo") || g.includes("linear regulator");
}

function queryWantsPowerManagement(q) {
  return (
    /\bpower[-\s]+management\b/i.test(q) ||
    (/\bpmic\b/i.test(q) && /\b(products?|parts?|find|show|list|give)\b/i.test(q))
  );
}

function productBlob(fields) {
  return `${readField(fields, "TechnologyGroup__c")} ${readField(fields, "TechnologySubcategory__c")} ${readField(fields, "Description")} ${readField(fields, "ProductCode")}`;
}

function hasExplicitEolEvidence(fields) {
  const desc = readField(fields, "Description");
  const code = readField(fields, "ProductCode");
  const lc = String(readField(fields, "LifeCycle__c") || "");
  const tls = readField(fields, "TLS360_Life_Cycle__c");
  const text = `${desc} ${code} ${tls}`.toLowerCase();
  if (/\b(eol|end of life|end-of-life|obsolete|ltb|last time buy|nrnd|not recommended for new designs)\b/.test(text)) {
    return true;
  }
  if (/\bEOL\b/.test(code)) return true;
  return lc === "2";
}

/** Guest commerce search phrases (category language — not example MPNs). */
function taxonomyFieldBlob(fields) {
  return productBlob(fields).toLowerCase();
}

function blobMatchesAny(blob, phrases = []) {
  return phrases.some((p) => blob.includes(String(p).toLowerCase()));
}

const TAXONOMY_PROFILES = {
  sensors: {
    id: "sensors",
    label: "Sensors",
    commercePhrases: ["sensor", "MEMS sensor", "temperature sensor", "pressure sensor"],
    detect: (q) => /\bsensors?\b/i.test(q) && /\b(category|products?|parts?|find|list|in the)\b/i.test(q),
    matches(product) {
      const fields = product?.fields || {};
      if (!subcategoryIs(fields, "Sensors")) return false;
      if (/\baud[- ]?vid\b/i.test(readField(fields, "TechnologySubcategory__c"))) return false;
      return true;
    },
  },
  diodes: {
    id: "diodes",
    label: "Diodes",
    commercePhrases: ["diode", "rectifier", "Schottky diode"],
    detect: (q) => /\bdiodes?\b/i.test(q) && /\b(find|list|products?|parts?|on\s*semi|onsemi)\b/i.test(q),
    matches(product) {
      const fields = product?.fields || {};
      const sub = normalizeSubcategoryLabel(readField(fields, "TechnologySubcategory__c"));
      const grp = normalizeSubcategoryLabel(readField(fields, "TechnologyGroup__c"));
      if (sub === "diodes" || sub.includes("diode")) return true;
      if (grp.includes("diode")) return true;
      return false;
    },
  },
  op_amps: {
    id: "op_amps",
    label: "Operational Amplifiers",
    commercePhrases: ["operational amplifier", "op amp", "amplifier"],
    detect: (q) => /\b(operational amplifiers?|op[- ]?amps?)\b/i.test(q),
    matches(product) {
      const fields = product?.fields || {};
      const grp = readField(fields, "TechnologyGroup__c");
      const desc = readField(fields, "Description");
      const sub = normalizeSubcategoryLabel(readField(fields, "TechnologySubcategory__c"));
      const blob = taxonomyFieldBlob(fields);
      const blobLower = `${grp} ${desc} ${blob}`.toLowerCase();
      if (/\b(timer|oscillator|555\s*type|\bne555\b|\blm555\b|\b555\s+type\b)/i.test(blobLower)) {
        return false;
      }
      if (/\boperational amplifiers?\b/i.test(grp)) return true;
      if (sub.includes("amplifier") && !/\b(audio|video)\b/i.test(sub)) return true;
      if (/\bop[- ]?amp\b/i.test(desc) || /\boperational amplifier\b/i.test(desc)) return true;
      if (blobMatchesAny(blob, ["operational amplifier", "op amp", "op-amp"])) return true;
      return false;
    },
  },
  battery_management: {
    id: "battery_management",
    label: "Battery Management",
    commercePhrases: ["battery management", "battery charger", "fuel gauge"],
    detect: (q) => /\bbattery[-\s]*management\b/i.test(q),
    matches(product) {
      const fields = product?.fields || {};
      const sub = normalizeSubcategoryLabel(readField(fields, "TechnologySubcategory__c"));
      if (sub === "battery management") return true;
      const grp = readField(fields, "TechnologyGroup__c");
      const desc = readField(fields, "Description");
      if (/\bbattery management\b/i.test(grp)) return true;
      if (isPowerManagementSubcategory(readField(fields, "TechnologySubcategory__c")) && /\bbattery\b/i.test(desc)) {
        return true;
      }
      return false;
    },
  },
  voltage_supervisor: {
    id: "voltage_supervisor",
    label: "Voltage supervisor / reset",
    commercePhrases: ["voltage supervisor", "reset ic", "supervisor ic", "watchdog"],
    detect: (q) =>
      /\b(voltage supervisors?|reset\s+ics?|supervisor\s+ics?)\b/i.test(q) ||
      (/\b(reset|supervisor)\b/i.test(q) && /\b(find|products?|parts?|ics?)\b/i.test(q)),
    matches(product) {
      const fields = product?.fields || {};
      const sub = normalizeSubcategoryLabel(readField(fields, "TechnologySubcategory__c"));
      const blob = productBlob(fields).toLowerCase();
      if (/\b(ldo|linear reg)\b/i.test(blob)) return false;
      if (sub.includes("supervisor") || sub.includes("reset")) return true;
      return /\b(supervisor|reset|watchdog|uvlo|voltage monitor)\b/i.test(blob);
    },
  },
  eol_lifecycle: {
    id: "eol_lifecycle",
    label: "EOL / end-of-life",
    commercePhrases: ["end of life", "EOL", "obsolete", "last time buy"],
    detect: (q) =>
      /\b(eol|end[- ]of[- ]life|end of life)\b/i.test(q) &&
      /\b(products?|parts?|listed|find|list)\b/i.test(q),
    matches(product) {
      return hasExplicitEolEvidence(product?.fields || {});
    },
  },
  power_management: {
    id: "power_management",
    label: "Power Management",
    commercePhrases: ["power management", "PMIC", "voltage regulator"],
    detect: (q) => queryWantsPowerManagement(q),
    matches(product) {
      const fields = product?.fields || {};
      const sub = readField(fields, "TechnologySubcategory__c");
      const cat = readField(fields, "TechnologyCategory__c");
      const desc = readField(fields, "Description");
      const grp = readField(fields, "TechnologyGroup__c");

      if (!isPowerManagementSubcategory(sub)) return false;
      if (/^product$/i.test(cat) && !sub) return false;
      if (/\bfuse\b/i.test(desc)) return false;
      if (/transmission\s+controller/i.test(desc)) return false;
      if (/\b(optocoupler|photo\s*sensor|standard\s+logic|discrete)\b/i.test(grp) && !isPowerManagementSubcategory(sub)) {
        return false;
      }
      return true;
    },
  },
  mosfet: {
    id: "mosfet",
    label: "MOSFET",
    commercePhrases: ["MOSFET", "N-channel MOSFET", "power MOSFET"],
    detect: (q) =>
      /\bmosfets?\b/i.test(q) ||
      (/\b(nfet|pfet|n[- ]?channel|p[- ]?channel)\b/i.test(q) &&
        /\b(fet|transistor|switch|load)\b/i.test(q)),
    matches(product) {
      const fields = product?.fields || {};
      const blob = taxonomyFieldBlob(fields);
      if (/\b(ldo|linear reg|voltage regulator)\b/i.test(blob) && !/\bmosfet\b/i.test(blob)) {
        return false;
      }
      if (/\bgate[- ]?driver\b/i.test(blob) && !/\bmosfet\b/i.test(blob)) return false;
      if (/\b(mosfet|n-ch|p-ch|n-channel|p-channel|nfet|pfet)\b/i.test(blob)) return true;
      const sub = normalizeSubcategoryLabel(readField(fields, "TechnologySubcategory__c"));
      const grp = normalizeSubcategoryLabel(readField(fields, "TechnologyGroup__c"));
      return sub.includes("mosfet") || grp.includes("mosfet") || grp.includes("fet");
    },
  },
  switching_regulator: {
    id: "switching_regulator",
    label: "Switching regulator / DC-DC",
    commercePhrases: ["switching regulator", "dc-dc converter", "buck converter", "boost converter"],
    detect: (q) =>
      /\b(switching\s+regulators?|dc[-\s]?dc\s+converters?|dc\/dc)\b/i.test(q) ||
      (/\b(buck|boost|buck[-\s]?boost)\b/i.test(q) &&
        /\b(regulators?|converters?|products?|parts?|find|show|list)\b/i.test(q)),
    matches(product) {
      const fields = product?.fields || {};
      const grp = readField(fields, "TechnologyGroup__c");
      const desc = readField(fields, "Description");
      const sub = readField(fields, "TechnologySubcategory__c");
      const blob = `${grp} ${desc}`.toLowerCase();
      if (isLdoTechnologyGroup(grp)) return false;
      if (/\b(ldo|linear reg|low.?dropout)\b/i.test(blob)) return false;
      if (/\b(switching|dc-dc|dc\/dc|buck|boost|flyback|converter)\b/i.test(blob)) return true;
      if (isPowerManagementSubcategory(sub) && /\b(switch|buck|boost|dc.?dc)\b/i.test(blob)) return true;
      return false;
    },
  },
};

const TAXONOMY_DETECT_ORDER = [
  "eol_lifecycle",
  "sensors",
  "diodes",
  "op_amps",
  "battery_management",
  "voltage_supervisor",
  "mosfet",
  "power_management",
  "switching_regulator",
];

export function detectTaxonomyIntent(query = "") {
  const q = String(query || "").trim();
  if (!q) return null;
  for (const id of TAXONOMY_DETECT_ORDER) {
    const profile = TAXONOMY_PROFILES[id];
    if (profile?.detect(q)) return profile.id;
  }
  return null;
}

export function productMatchesTaxonomy(product, taxonomyId) {
  if (!taxonomyId) return true;
  const profile = TAXONOMY_PROFILES[taxonomyId];
  if (!profile?.matches) return true;
  return profile.matches(product);
}

/** Filter Perplexity-shaped catalogue rows before Groq / list tables (snippet text). */
export function filterCatalogSearchResultsByTaxonomy(results = [], query = "") {
  const taxonomyId = detectTaxonomyIntent(query);
  if (!taxonomyId) return results;
  return (Array.isArray(results) ? results : []).filter((row) => {
    if (row?.sourceType !== "catalog" && !row?.officialCatalogRecord) return true;
    const sn = `${row?.title || ""}\n${row?.snippet || ""}`;
    const pseudo = {
      fields: {
        ProductCode: { value: sn.match(/Manufacturer OPN:\s*([^\n|]+)/i)?.[1]?.trim() || "" },
        Description: { value: sn.match(/Description:\s*([^\n|]+)/i)?.[1]?.trim() || row?.title || "" },
        TechnologyGroup__c: {
          value: sn.match(/Technology Group:\s*([^\n|]+)/i)?.[1]?.trim() || "",
        },
        TechnologySubcategory__c: {
          value: sn.match(/Technology Subcategory:\s*([^\n|]+)/i)?.[1]?.trim() || "",
        },
      },
    };
    if (taxonomyId === "op_amps") {
      if (/\b(timer|oscillator|555\s*type|\bne555|\blm555\b)/i.test(sn)) return false;
    }
    return productMatchesTaxonomy(pseudo, taxonomyId);
  });
}

export function taxonomySearchTerms(taxonomyId) {
  const profile = TAXONOMY_PROFILES[taxonomyId];
  return profile?.commercePhrases ? [...profile.commercePhrases] : [];
}

/**
 * Commerce API search terms from taxonomy + user language (no hardcoded MPN pools).
 */
export function buildTaxonomyCommerceSearchTerms(taxonomyId, rawQuery = "", manufacturerHint = null) {
  const profile = TAXONOMY_PROFILES[taxonomyId];
  if (!profile) return [];
  const terms = new Set(profile.commercePhrases || []);
  if (profile.label) terms.add(profile.label);

  const q = String(rawQuery || "");
  for (const phrase of profile.commercePhrases || []) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(escaped, "i").test(q)) terms.add(phrase);
  }

  if (manufacturerHint?.search) terms.add(manufacturerHint.search);

  return [...terms]
    .map((t) => String(t).trim())
    .filter((t) => t.length >= 3)
    .slice(0, 6);
}

export function taxonomyDisplayLabel(taxonomyId) {
  return TAXONOMY_PROFILES[taxonomyId]?.label || taxonomyId || "";
}

export function diversifyCatalogProducts(products = [], limit = 3) {
  return diversifyCatalogByFamily(products, limit);
}

export function applyTaxonomyToCommercePlan(rawQuery = "", plan = {}) {
  const taxonomyId = detectTaxonomyIntent(rawQuery);
  if (!taxonomyId) return plan;

  const terms = buildTaxonomyCommerceSearchTerms(taxonomyId, rawQuery, plan.manufacturerHint);
  return {
    ...plan,
    taxonomyId,
    taxonomyLabel: taxonomyDisplayLabel(taxonomyId),
    searchTerms: terms.length ? terms : plan.searchTerms,
    maxSearchPages: Math.max(plan.maxSearchPages || 1, 3),
    strictTaxonomy: true,
  };
}

export function filterProductsByTaxonomy(products = [], taxonomyId) {
  if (!taxonomyId) return products;
  return products.filter((p) => productMatchesTaxonomy(p, taxonomyId));
}

export { hasExplicitEolEvidence };

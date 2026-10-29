import { MANUFACTURER } from "./config.js";

export function matchesManufacturer(record = {}, config = MANUFACTURER) {
  const raw =
    record.manufacturer ||
    record.Manufacturer__c ||
    record.fields?.Manufacturer__c ||
    "";
  const m = String(raw).trim();
  if (!m) return false;
  const upper = m.toUpperCase();
  for (const code of config.catalogCodes || []) {
    const c = String(code).toUpperCase();
    if (upper === c) return true;
    if (upper.includes(`;${c};`) || upper.startsWith(`${c};`) || upper.endsWith(`;${c}`)) {
      return true;
    }
  }
  for (const re of config.namePatterns || []) {
    if (re.test(m)) return true;
  }
  return false;
}

export function filterProducts(products = [], config = MANUFACTURER) {
  return (Array.isArray(products) ? products : []).filter((p) => matchesManufacturer(p, config));
}

import { normalizePartKey } from "./partNumbers.js";

function partFromCatalogRow(row = {}) {
  const sn = row.snippet || "";
  const fromSn = sn.match(/Manufacturer OPN:\s*([^\n]+)/i)?.[1]?.trim();
  if (fromSn) return fromSn;
  return String(row.title || "").split("|")[0]?.trim() || "";
}

/** Shared field readers for Salesforce commerce product records. */
export function readCatalogField(fields, key) {
  const raw = fields?.[key];
  if (raw == null) return "";
  if (typeof raw === "object" && raw && "value" in raw) return String(raw.value ?? "").trim();
  return String(raw).trim();
}

export function catalogFamilyKey(product) {
  const code = readCatalogField(product?.fields || {}, "ProductCode");
  if (!code) return "";
  const core = code.match(/^([A-Z]{1,4}\d{2,}[A-Z0-9]*(?:-\d+(?:\.\d+)?)?)/i);
  if (core) return normalizePartKey(core[1]);
  return normalizePartKey(code).slice(0, 14);
}

/** Prefer distinct functional families over package suffix variants. */
export function diversifyCatalogByFamily(products = [], limit = 5) {
  const list = Array.isArray(products) ? products : [];
  const out = [];
  const seenFamilies = new Set();

  for (const product of list) {
    const fam = catalogFamilyKey(product) || readCatalogField(product.fields, "ProductCode");
    if (seenFamilies.has(fam)) continue;
    seenFamilies.add(fam);
    out.push(product);
    if (out.length >= limit) break;
  }

  if (out.length < limit) {
    for (const product of list) {
      if (out.includes(product)) continue;
      const fam = catalogFamilyKey(product) || readCatalogField(product.fields, "ProductCode");
      if (seenFamilies.has(fam)) continue;
      seenFamilies.add(fam);
      out.push(product);
      if (out.length >= limit) break;
    }
  }

  if (out.length < limit) {
    for (const product of list) {
      if (out.includes(product)) continue;
      out.push(product);
      if (out.length >= limit) break;
    }
  }
  return out.slice(0, limit);
}

/** Deduplicate catalogue search rows by Rochester URL and part number. */
export function dedupeCatalogSearchResults(rows = [], limit = 20) {
  const seenUrl = new Set();
  const seenPart = new Set();
  const out = [];
  for (const row of rows) {
    if (row?.sourceType !== "catalog" && !row?.officialCatalogRecord) continue;
    const url = String(row.url || row.link || "").trim().toLowerCase();
    const partKey = normalizePartKey(partFromCatalogRow(row));
    if (url && seenUrl.has(url)) continue;
    if (partKey && seenPart.has(partKey)) continue;
    if (url) seenUrl.add(url);
    if (partKey) seenPart.add(partKey);
    out.push(row);
    if (limit && out.length >= limit) break;
  }
  return out;
}

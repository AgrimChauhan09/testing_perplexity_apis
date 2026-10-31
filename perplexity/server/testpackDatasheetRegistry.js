/**
 * Testpack / other_product_datasheets PDF URLs (ST, ADI, onsemi, etc.) — same role as REI widen + TI mapping.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizePartKey } from "./partNumbers.js";
import { isDirectDatasheetPdfUrl, sanitizeCitationUrl } from "./rochesterDatasheetUrl.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_MAPPING = path.resolve(
  __dirname,
  "../../rochester-product-discovery/output/testpack-manufacturer/testpack_datasheet_mapping.json"
);

let cache = null;

function mappingPath() {
  return (
    process.env.TESTPACK_DATASHEET_MAPPING_PATH ||
    process.env.OTHER_PRODUCT_DATASHEET_MAPPING_PATH ||
    DEFAULT_MAPPING
  );
}

function loadRegistry() {
  if (cache) return cache;
  cache = { byPart: new Map(), byDocumentId: new Map() };
  const file = mappingPath();
  try {
    const raw = fs.readFileSync(file, "utf8");
    const rows = JSON.parse(raw).mapping || JSON.parse(raw).products || [];
    for (const row of rows) {
      const url = sanitizeCitationUrl(String(row.datasheetUrl || "").trim());
      if (!url || !isDirectDatasheetPdfUrl(url)) continue;
      const part = String(row.productName || "").trim();
      const docId = String(row.documentId || row.localPdfStem || "").trim();
      if (part) cache.byPart.set(normalizePartKey(part), { url, part, manufacturer: row.manufacturer, documentId: docId });
      if (docId) cache.byDocumentId.set(docId.toLowerCase(), { url, part, documentId: docId });
    }
  } catch {
    /* optional file — RAG still works without registry */
  }
  return cache;
}

/** Official manufacturer PDF URL for a testpack MPN (from other_product_datasheets mapping). */
export function lookupTestpackDatasheetUrl(partOrHint = "") {
  const key = normalizePartKey(String(partOrHint || "").trim());
  if (!key) return "";
  const reg = loadRegistry();
  const direct = reg.byPart.get(key);
  if (direct?.url) return direct.url;
  let best = null;
  for (const [k, hit] of reg.byPart) {
    if (k.length < 8) continue;
    if (key.endsWith(k) || k.endsWith(key)) {
      if (!best || k.length > best.k.length) best = { k, hit };
    }
  }
  return best?.hit?.url || "";
}

/** Best-matching testpack MPN + PDF URL for synthesis / UI (handles glued "findstm32…" hints). */
export function resolveTestpackDatasheetForPart(...hints) {
  for (const raw of hints) {
    const hint = String(raw || "").trim();
    if (!hint) continue;
    const url = lookupTestpackDatasheetUrl(hint);
    if (!url) continue;
    const key = normalizePartKey(hint);
    const reg = loadRegistry();
    if (reg.byPart.has(key)) {
      const row = reg.byPart.get(key);
      return { part: row.part, url: row.url };
    }
    for (const [k, hit] of reg.byPart) {
      if (k.length < 8) continue;
      if (key.endsWith(k) || k.endsWith(key)) return { part: hit.part, url: hit.url };
    }
    return { part: hint, url };
  }
  return null;
}

export function lookupTestpackDatasheetByDocumentId(documentId = "") {
  const id = String(documentId || "").trim().toLowerCase();
  if (!id) return "";
  return loadRegistry().byDocumentId.get(id)?.url || "";
}

/** All testpack rows (for diagnostics / official sources backfill). */
export function listTestpackDatasheetEntries() {
  return [...loadRegistry().byPart.values()];
}

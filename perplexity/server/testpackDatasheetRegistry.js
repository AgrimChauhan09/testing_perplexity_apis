/**
 * Testpack / other_product_datasheets PDF URLs (ST, ADI, onsemi, etc.) — same role as REI widen + TI mapping.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizePartKey } from "./partNumbers.js";
import { isDirectDatasheetPdfUrl, sanitizeCitationUrl } from "./rochesterDatasheetUrl.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DISCOVERY_MAPPING = path.resolve(
  __dirname,
  "../../rochester-product-discovery/output/testpack-manufacturer/testpack_datasheet_mapping.json"
);

/** Shipped with the server so Render/deploy has MPN→PDF URLs without discovery output/. */
const BUNDLED_MAPPING = path.resolve(__dirname, "data/rochester_datasheet_mapping.json");

let cache = null;

function mappingPathsToTry() {
  const fromEnv = [
    process.env.TESTPACK_DATASHEET_MAPPING_PATH,
    process.env.OTHER_PRODUCT_DATASHEET_MAPPING_PATH,
  ]
    .filter(Boolean)
    .map((p) => (path.isAbsolute(p) ? p : path.resolve(process.cwd(), p)));
  const defaults = [DISCOVERY_MAPPING, BUNDLED_MAPPING];
  const seen = new Set();
  const out = [];
  for (const file of [...fromEnv, ...defaults]) {
    const key = path.normalize(file);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(file);
  }
  return out;
}

function ingestMappingRows(rows, reg) {
  for (const row of rows) {
    const url = sanitizeCitationUrl(String(row.datasheetUrl || "").trim());
    if (!url || !isDirectDatasheetPdfUrl(url)) continue;
    const part = String(row.productName || "").trim();
    const docId = String(row.documentId || row.localPdfStem || "").trim();
    if (part && !reg.byPart.has(normalizePartKey(part))) {
      reg.byPart.set(normalizePartKey(part), {
        url,
        part,
        manufacturer: row.manufacturer,
        documentId: docId,
      });
    }
    if (docId && !reg.byDocumentId.has(docId.toLowerCase())) {
      reg.byDocumentId.set(docId.toLowerCase(), { url, part, documentId: docId });
    }
  }
}

function loadRegistry() {
  if (cache) return cache;
  cache = { byPart: new Map(), byDocumentId: new Map() };
  for (const file of mappingPathsToTry()) {
    try {
      const raw = fs.readFileSync(file, "utf8");
      const parsed = JSON.parse(raw);
      const rows = parsed.mapping || parsed.products || [];
      ingestMappingRows(rows, cache);
    } catch {
      /* optional file */
    }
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

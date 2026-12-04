/**
 * Canonical chunk metadata for all manufacturer RAG profiles.
 * Manufacturer and MPN come ONLY from commerce/catalog mapping — never from PDF text.
 * Exception (documentParts): orderable variants printed in the datasheet are
 * accepted only when they extend the catalogue's base/generic part number.
 */
import { extractPartCandidates, normalizePartKey } from "./partNumbers.js";

const PUBLICATION_NUMBER = /\/D$|\/[A-Z]$/i;

/**
 * Base part numbers (catalogue generic/series/product) plus orderable variants
 * printed in the datasheet that extend a base (MC14528B → MC14528BCPG, MC14528BDG).
 * Generic: no part-specific rules; a variant must start with a verified base key.
 */
export function deriveDocumentParts(fullText = "", products = [], documentMeta = {}) {
  const bases = [];
  const addBase = (v) => {
    const s = String(v || "").trim();
    if (s && normalizePartKey(s).length >= 4 && !bases.includes(s)) bases.push(s);
  };
  for (const p of products) {
    addBase(p.productGeneric);
    addBase(p.series);
  }
  addBase(documentMeta.series);
  const catalogNames = products.map((p) => String(p.productName || "").trim()).filter(Boolean);

  const baseKeys = bases.map((b) => normalizePartKey(b)).filter((k) => k.length >= 4);
  const orderable = [];
  const seen = new Set([...bases, ...catalogNames].map((v) => normalizePartKey(v)));
  for (const name of catalogNames) {
    if (!orderable.includes(name)) orderable.push(name);
  }
  if (baseKeys.length) {
    for (const token of extractPartCandidates(String(fullText || ""), { max: 600, keepContained: true })) {
      const t = String(token).replace(/[*†‡]+$/g, "").trim();
      if (!t || PUBLICATION_NUMBER.test(t) || t.includes("/")) continue;
      const key = normalizePartKey(t);
      if (!key || seen.has(key)) continue;
      if (!baseKeys.some((b) => key.startsWith(b) && key.length > b.length && key.length <= b.length + 8)) continue;
      seen.add(key);
      orderable.push(t);
      if (orderable.length >= 40) break;
    }
  }
  return { bases, orderable, all: [...new Set([...bases, ...orderable])] };
}

const CONTEXT_HEADER_RE = /^\[Datasheet: [^\]\n]*\]\n/;

/**
 * Prefix the chunk text with its identity so embedding + BM25 + the LLM see
 * which part/section/page a line like "Supply Voltage Range = 3.0 to 18 V"
 * belongs to. Idempotent.
 */
export function applyChunkContextHeader(chunk) {
  const md = chunk.metadata || {};
  const body = String(chunk.text || "").replace(CONTEXT_HEADER_RE, "");
  const primary = md.productGeneric || md.series || md.productName || md.datasheetName || "";
  const parts = String(md.documentParts || "")
    .split(",")
    .map((s) => s.trim())
    .filter((p) => p && p !== primary)
    .slice(0, 8);
  const pageLabel =
    md.page != null
      ? md.pageEnd != null && md.pageEnd !== md.page
        ? `pages ${md.page}-${md.pageEnd}`
        : `page ${md.page}`
      : "";
  const fields = [
    `Datasheet: ${primary || "unknown part"}`,
    parts.length ? `Parts: ${parts.join(", ")}` : "",
    md.manufacturer ? `Manufacturer: ${md.manufacturer}` : "",
    md.section ? `Section: ${md.sections || md.section}` : "",
    pageLabel,
  ].filter(Boolean);
  return {
    ...chunk,
    text: `[${fields.join(" | ")}]\n${body}`,
    metadata: { ...md, bodyChars: body.length },
  };
}

/** Normalize Rochester catalogue manufacturer codes for filtering (generic). */
export function normalizeManufacturerKey(raw = "") {
  const m = String(raw || "").trim();
  if (!m) return "";
  const lower = m.toLowerCase();
  if (/texas\s*instruments|^tis\b|;tis/i.test(lower)) return "ti";
  if (/on\s*semi|onsemi|^ons\b|;ons/i.test(lower)) return "onsemi";
  if (/national\s*semiconductor|^nsc\b|;nsc|;natl/i.test(lower)) return "nsc";
  if (/rochester|^rei\b|;rei/i.test(lower)) return "rei";
  return lower.replace(/[^a-z0-9]+/g, "_").slice(0, 32);
}

/** Map conversation / query manufacturer hints to profile keys. */
export function manufacturerHintToProfileKey(hint = {}) {
  const key = String(hint?.key || hint?.search || "").toLowerCase();
  const map = {
    ti: "ti",
    tis: "ti",
    "texas instruments": "ti",
    onsemi: "onsemi",
    "on semi": "onsemi",
    nsc: "nsc",
    "national semiconductor": "nsc",
    rei: "rei",
    rochester: "rei",
    "rochester electronics": "rei",
  };
  if (map[key]) return map[key];
  if (/stmicro/i.test(key)) return "stmicro";
  return key || null;
}

/**
 * @param {object} documentMeta from runPipeline
 * @param {object} product primary catalog row
 */
export function buildCatalogChunkDocumentMeta(documentMeta, product = {}) {
  const manufacturer =
    String(product.manufacturer || documentMeta.manufacturer || "").trim() || null;
  return {
    documentId: documentMeta.documentId,
    datasheetName: documentMeta.datasheetName,
    fileName: documentMeta.fileName,
    datasheetUrl: product.datasheetUrl || documentMeta.datasheetUrl || null,
    manufacturer,
    manufacturerKey: normalizeManufacturerKey(manufacturer),
    series: product.series || documentMeta.series || null,
    pageCount: documentMeta.pageCount ?? null,
    extractionMethod: documentMeta.extractionMethod || null,
  };
}

/**
 * Required Chroma / debug fields on every chunk (Phase 1).
 */
export function enrichChunkMetadata(chunk, products = [], documentMeta = {}) {
  const primary = products[0] || {};
  const base = chunk.metadata || {};
  const manufacturer =
    String(primary.manufacturer || base.manufacturer || documentMeta.manufacturer || "").trim() ||
    null;

  const productId = primary.productId || base.productId || null;
  const productName = primary.productName || base.productName || null;
  const productGeneric =
    primary.productGeneric || primary.series || base.productGeneric || base.series || null;
  const series = primary.series || base.series || null;

  return {
    ...chunk,
    chunk_id: chunk.chunk_id || base.chunkId,
    metadata: {
      ...base,
      chunk_id: chunk.chunk_id || base.chunkId,
      chunkId: chunk.chunk_id || base.chunkId,
      documentId: base.documentId || documentMeta.documentId,
      manufacturer,
      manufacturerKey: normalizeManufacturerKey(manufacturer),
      productId,
      productName,
      productGeneric,
      series,
      datasheetUrl: primary.datasheetUrl || base.datasheetUrl || documentMeta.datasheetUrl || null,
      productUrl: primary.productUrl || base.productUrl || null,
      page: base.page ?? null,
      section: base.section || null,
      extractionMode: base.extractionMode || documentMeta.extractionMode || "full",
      documentParts: documentMeta.documentParts || base.documentParts || null,
      relatedProducts: products.map((p) => ({
        productId: p.productId,
        productName: p.productName,
        series: p.series,
        manufacturer: p.manufacturer,
      })),
      productCount: products.length,
    },
  };
}

export function metadataRecordForIngest(chunk) {
  const md = chunk.metadata || {};
  return {
    chunk_id: chunk.chunk_id || md.chunkId,
    documentId: md.documentId,
    productId: md.productId,
    productName: md.productName,
    productGeneric: md.productGeneric,
    series: md.series,
    manufacturer: md.manufacturer,
    manufacturerKey: md.manufacturerKey,
    section: md.section,
    page: md.page != null ? String(md.page) : null,
    pageEnd: md.pageEnd != null ? String(md.pageEnd) : null,
    sections: md.sections || null,
    documentParts: md.documentParts || null,
    datasheetUrl: md.datasheetUrl,
    productUrl: md.productUrl,
    extractionMode: md.extractionMode,
    scopeParts: md.scopeParts || null,
    sectionDeviceHeader: md.sectionDeviceHeader || null,
    isTable: md.isTable != null ? String(md.isTable) : null,
  };
}

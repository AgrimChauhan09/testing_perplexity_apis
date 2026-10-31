/**
 * Canonical chunk metadata for all manufacturer RAG profiles.
 * Manufacturer and MPN come ONLY from commerce/catalog mapping — never from PDF text.
 */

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
    datasheetUrl: md.datasheetUrl,
    productUrl: md.productUrl,
    extractionMode: md.extractionMode,
    scopeParts: md.scopeParts || null,
    sectionDeviceHeader: md.sectionDeviceHeader || null,
    isTable: md.isTable != null ? String(md.isTable) : null,
  };
}

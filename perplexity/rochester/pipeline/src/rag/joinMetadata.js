import crypto from "node:crypto";

export function urlHash(url = "") {
  return crypto.createHash("sha256").update(String(url).trim()).digest("hex");
}

export function normalizeDatasheetUrl(url = "") {
  return String(url).trim().replace(/[?#].*$/, "").toLowerCase();
}

/**
 * Build documentId (pdf file stem) → products[] from mapping rows.
 */
export function buildDocumentProductIndex(mappingRows = []) {
  const byDocumentId = new Map();
  const byUrlHash = new Map();

  for (const row of mappingRows) {
    const url = String(row.datasheetUrl || "").trim();
    const explicitId = String(row.documentId || row.localPdfStem || row.pdfStem || "").trim();
    const documentId = explicitId || (url ? urlHash(url) : "");
    if (!documentId) continue;
    const product = {
      productId: row.productId,
      productName: row.productName,
      productGeneric: row.series || row.productGeneric || "",
      series: row.series || "",
      manufacturer: row.manufacturer || "",
      datasheetUrl: url || null,
      productUrl: row.productUrl || null,
      // "DataSheet" (default) / "TechnicalReference" / "Brochure" / … (AE crawler)
      documentType: row.documentType || null,
      // Every series / part one shared PDF covers (SEI allSeries, Miller otherPartNumbers).
      aliases: [...new Set([...(Array.isArray(row.allSeries) ? row.allSeries : []), ...(Array.isArray(row.otherPartNumbers) ? row.otherPartNumbers : [])])],
    };
    if (!byDocumentId.has(documentId)) byDocumentId.set(documentId, []);
    byDocumentId.get(documentId).push(product);

    if (url) {
      const norm = normalizeDatasheetUrl(url);
      if (!byUrlHash.has(norm)) byUrlHash.set(norm, []);
      byUrlHash.get(norm).push(product);
    }
  }

  return { byDocumentId, byUrlHash };
}

export function productsForDocument(documentId, index, fallback = {}) {
  const list = index.byDocumentId.get(documentId) || [];
  if (list.length) return list;
  if (fallback.datasheetUrl) {
    const h = urlHash(fallback.datasheetUrl);
    return index.byDocumentId.get(h) || [];
  }
  return [];
}

export async function loadReiMapping(mappingPath, fs) {
  const raw = await fs.readFile(mappingPath, "utf8");
  const data = JSON.parse(raw);
  return data.mapping || data.products || [];
}

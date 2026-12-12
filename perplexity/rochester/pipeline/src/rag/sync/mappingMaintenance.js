import fs from "node:fs/promises";
import path from "node:path";

/**
 * Append one commerce row to testpack mapping JSON (dedupe by productId).
 */
export async function appendTestpackMappingRow(mappingPath, product, documentId) {
  let data = { mapping: [] };
  try {
    data = JSON.parse(await fs.readFile(mappingPath, "utf8"));
  } catch {
    /* new file */
  }
  const mapping = Array.isArray(data.mapping) ? data.mapping : [];
  const productId = String(product.productId || "").trim();
  if (mapping.some((r) => String(r.productId) === productId)) return;

  mapping.push({
    productId,
    productName: product.productName,
    series: product.series || product.productName,
    manufacturer: product.manufacturer,
    datasheetUrl: product.datasheetUrl,
    productUrl: product.productUrl || null,
    documentId,
    source: "incremental_sync",
    syncedAt: new Date().toISOString(),
  });

  data.mapping = mapping;
  data.updatedAt = new Date().toISOString();
  await fs.mkdir(path.dirname(mappingPath), { recursive: true });
  await fs.writeFile(mappingPath, JSON.stringify(data, null, 2), "utf8");
}

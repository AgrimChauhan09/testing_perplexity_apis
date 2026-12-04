import fs from "node:fs/promises";
import path from "node:path";

import { RAG_ROOT } from "../config.js";

export const DEFAULT_REGISTRY_PATH = path.join(
  RAG_ROOT,
  "output",
  "rag",
  "sync",
  "product_registry.json"
);

export const EMBEDDING_STATUS = {
  PENDING: "pending",
  EMBEDDED: "embedded",
  FAILED: "failed",
  SKIPPED_NO_DATASHEET: "skipped_no_datasheet",
  SKIPPED_UNCHANGED: "skipped_unchanged",
};

/**
 * @typedef {object} ProductRegistryEntry
 * @property {string} productId
 * @property {string} productName
 * @property {string|null} manufacturer
 * @property {string|null} series
 * @property {string|null} datasheetUrl
 * @property {string|null} datasheetHash
 * @property {string|null} lastSeenAt
 * @property {string|null} lastProcessedAt
 * @property {string|null} lastCommerceCheckAt
 * @property {string} embeddingStatus
 * @property {string} chromaCollection
 * @property {string|null} documentId
 * @property {string|null} productUrl
 * @property {string|null} lastError
 */

/** @returns {Promise<Map<string, ProductRegistryEntry>>} */
export async function loadProductRegistry(registryPath = DEFAULT_REGISTRY_PATH) {
  try {
    const raw = await fs.readFile(registryPath, "utf8");
    const data = JSON.parse(raw);
    const rows = Array.isArray(data.products) ? data.products : [];
    const map = new Map();
    for (const row of rows) {
      const id = String(row.productId || "").trim();
      if (id) map.set(id, row);
    }
    return map;
  } catch {
    return new Map();
  }
}

export async function saveProductRegistry(
  registry,
  registryPath = DEFAULT_REGISTRY_PATH,
  meta = {}
) {
  await fs.mkdir(path.dirname(registryPath), { recursive: true });
  const products = [...registry.values()].sort((a, b) =>
    String(a.productId).localeCompare(String(b.productId))
  );
  const payload = {
    updatedAt: new Date().toISOString(),
    count: products.length,
    meta,
    products,
  };
  await fs.writeFile(registryPath, JSON.stringify(payload, null, 2), "utf8");
}

export function registryEntryFromCommerce(product, overrides = {}) {
  const productId = String(product.productId || "").trim();
  return {
    productId,
    productName: product.productName || "",
    manufacturer: product.manufacturer || null,
    series: product.series || null,
    datasheetUrl: product.datasheetUrl || null,
    datasheetHash: overrides.datasheetHash ?? null,
    lastSeenAt: overrides.lastSeenAt || new Date().toISOString(),
    lastProcessedAt: overrides.lastProcessedAt || null,
    lastCommerceCheckAt: overrides.lastCommerceCheckAt || new Date().toISOString(),
    embeddingStatus: overrides.embeddingStatus || EMBEDDING_STATUS.PENDING,
    chromaCollection: overrides.chromaCollection || "testpack_datasheets_poc",
    documentId: overrides.documentId || null,
    productUrl: product.productUrl || null,
    lastError: overrides.lastError || null,
  };
}

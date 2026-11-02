#!/usr/bin/env node
/**
 * Bootstrap product_registry.json from existing testpack mapping (no Chroma writes).
 * Marks rows as embedded so sync only picks up new sitemap IDs + reconcile rotation.
 */
import fs from "node:fs/promises";
import "../loadEnv.js";
import { resolveManufacturerProfile } from "../manufacturerProfiles.js";
import { loadReiMapping } from "../joinMetadata.js";
import { urlHash } from "../joinMetadata.js";
import {
  DEFAULT_REGISTRY_PATH,
  EMBEDDING_STATUS,
  loadProductRegistry,
  registryEntryFromCommerce,
  saveProductRegistry,
} from "./productRegistry.js";

async function main() {
  const profile = resolveManufacturerProfile("testpack");
  const rows = await loadReiMapping(profile.mappingPath, fs);
  const registry = await loadProductRegistry(DEFAULT_REGISTRY_PATH);
  let added = 0;
  for (const row of rows) {
    const productId = String(row.productId || "").trim();
    if (!productId || registry.has(productId)) continue;
    const url = String(row.datasheetUrl || "").trim();
    registry.set(
      productId,
      registryEntryFromCommerce(
        {
          productId,
          productName: row.productName,
          series: row.series,
          manufacturer: row.manufacturer,
          datasheetUrl: url,
          productUrl: row.productUrl,
        },
        {
          chromaCollection: profile.chromaCollection,
          documentId: row.documentId || (url ? urlHash(url) : null),
          embeddingStatus: EMBEDDING_STATUS.EMBEDDED,
          lastProcessedAt: row.syncedAt || new Date().toISOString(),
        }
      )
    );
    added += 1;
  }
  await saveProductRegistry(registry, DEFAULT_REGISTRY_PATH, { seededFrom: profile.mappingPath });
  console.log("[seed] registry entries added:", added, "total:", registry.size);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

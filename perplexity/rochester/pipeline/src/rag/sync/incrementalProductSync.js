import fs from "node:fs/promises";
import path from "node:path";

import { fetchCommerceProductsByIds } from "../../fetchProducts.js";
import { buildCatalogConfig } from "../../config.js";
import { discoverAllProductsFromSitemaps } from "../../sitemap.js";
import { createEmbedder } from "../embeddings/createEmbedder.js";
import { metadataRecordForIngest } from "../ragChunkMetadata.js";
import { applyProfileEnv, resolveManufacturerProfile } from "../manufacturerProfiles.js";
import { createVectorStore, loadVectorStoreConfig } from "../vector/vectorStore.js";
import {
  DEFAULT_REGISTRY_PATH,
  EMBEDDING_STATUS,
  loadProductRegistry,
  registryEntryFromCommerce,
  saveProductRegistry,
} from "./productRegistry.js";
import { downloadProductDatasheetPdf, documentIdForDatasheetUrl } from "./downloadProductPdf.js";
import { buildChunksForProductPdf } from "./processProductDocument.js";
import { appendTestpackMappingRow } from "./mappingMaintenance.js";

const DEFAULT_SYNC_STATE = path.join(
  path.dirname(DEFAULT_REGISTRY_PATH),
  "sync_state.json"
);

export function createSyncStats() {
  return {
    totalProductsChecked: 0,
    newProductsFound: 0,
    updatedProductsFound: 0,
    unchangedSkipped: 0,
    pdfsProcessed: 0,
    chunksCreated: 0,
    embeddingsCreated: 0,
    vectorUpserted: 0,
    failedProducts: 0,
    failedProductIds: [],
  };
}

function logSyncSummary(stats, extra = {}) {
  console.log("\n======== SYNC SUMMARY ========");
  console.log("SYNC STARTED (completed run)");
  console.log(`Total products checked: ${stats.totalProductsChecked}`);
  console.log(`New products found: ${stats.newProductsFound}`);
  console.log(`Updated products found: ${stats.updatedProductsFound}`);
  console.log(`Unchanged products skipped: ${stats.unchangedSkipped}`);
  console.log(`PDFs processed: ${stats.pdfsProcessed}`);
  console.log(`Chunks created: ${stats.chunksCreated}`);
  console.log(`Embeddings created: ${stats.embeddingsCreated}`);
  console.log(`Vector records upserted: ${stats.vectorUpserted}`);
  console.log(`Failed products: ${stats.failedProducts}`);
  if (stats.failedProductIds.length) {
    console.log("Failed IDs (sample):", stats.failedProductIds.slice(0, 20).join(", "));
  }
  if (Object.keys(extra).length) console.log(JSON.stringify(extra, null, 2));
}

async function loadSyncState(statePath = DEFAULT_SYNC_STATE) {
  try {
    return JSON.parse(await fs.readFile(statePath, "utf8"));
  } catch {
    return { reconcileCursor: 0, lastRunAt: null };
  }
}

async function saveSyncState(state, statePath = DEFAULT_SYNC_STATE) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(
    statePath,
    JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2),
    "utf8"
  );
}

async function upsertChunksToVectorStore(chunks, embedder, store, stats) {
  const batchSize = Number(process.env.RAG_EMBEDDING_BATCH_SIZE || 64);
  for (let i = 0; i < chunks.length; i += batchSize) {
    const slice = chunks.slice(i, i + batchSize);
    const texts = slice.map((c) => c.text);
    const vectors = await embedder.embedDocuments(texts);
    stats.embeddingsCreated += vectors.length;
    await store.upsertBatch({
      ids: slice.map((c) => c.chunk_id),
      embeddings: vectors,
      documents: texts,
      metadatas: slice.map((c) => metadataRecordForIngest(c)),
      embeddingModel: embedder.model,
    });
    stats.vectorUpserted += slice.length;
  }
}

/**
 * @param {object} options
 * @param {boolean} [options.dryRun]
 * @param {number} [options.sitemapLimit]
 * @param {string} [options.productId] - process one commerce product id
 * @param {boolean} [options.skipReconcile]
 * @param {number} [options.reconcileBatchSize]
 */
export async function runIncrementalSync(options = {}) {
  const stats = createSyncStats();
  const dryRun = Boolean(options.dryRun);
  const profile = resolveManufacturerProfile(options.profile || "testpack");
  applyProfileEnv(profile);

  console.log("SYNC STARTED");
  console.log("[sync] profile:", profile.id, profile.vectorCollection);
  console.log("[sync] dryRun:", dryRun);

  const cfg = buildCatalogConfig();
  const registryPath = options.registryPath || DEFAULT_REGISTRY_PATH;
  const registry = await loadProductRegistry(registryPath);
  const syncState = await loadSyncState(options.syncStatePath || DEFAULT_SYNC_STATE);

  const embedder = dryRun ? null : createEmbedder();
  const store = dryRun ? null : await createVectorStore();
  const vectorCfg = loadVectorStoreConfig();

  const now = new Date().toISOString();
  let catalogIds = [];

  if (options.productId) {
    catalogIds = [String(options.productId).trim()];
    stats.totalProductsChecked = 1;
  } else {
    const limit =
      options.sitemapLimit ??
      (Number(process.env.ROCHESTER_SYNC_SITEMAP_LIMIT || 0) || Infinity);
    const discovery = await discoverAllProductsFromSitemaps({
      origin: cfg.origin,
      limit,
    });
    catalogIds = discovery.products.map((p) => p.productId).filter(Boolean);
    stats.totalProductsChecked = catalogIds.length;
    for (const id of catalogIds) {
      const prev = registry.get(id);
      if (prev) {
        prev.lastSeenAt = now;
        registry.set(id, prev);
      }
    }
  }

  const newIds = [];
  const reconcileCandidates = [];

  for (const id of catalogIds) {
    if (!registry.has(id)) newIds.push(id);
  }

  if (!options.productId && !options.skipReconcile) {
    const batchSize = options.reconcileBatchSize ?? Number(process.env.ROCHESTER_SYNC_RECONCILE_SIZE || 200);
    const keys = [...registry.keys()].sort();
    const start = syncState.reconcileCursor % Math.max(keys.length, 1);
    for (let i = 0; i < Math.min(batchSize, keys.length); i++) {
      reconcileCandidates.push(keys[(start + i) % keys.length]);
    }
    syncState.reconcileCursor = start + reconcileCandidates.length;
  }

  const fetchIds = [...new Set([...newIds, ...reconcileCandidates, ...(options.productId ? catalogIds : [])])];
  stats.newProductsFound = newIds.length;

  let commerceProducts = [];
  if (fetchIds.length) {
    const batch = 100;
    for (let i = 0; i < fetchIds.length; i += batch) {
      const slice = fetchIds.slice(i, i + batch);
      const { products } = await fetchCommerceProductsByIds({
        cfg,
        productIds: slice,
        timeoutMs: Number(process.env.ROCHESTER_SYNC_TIMEOUT_MS || 20_000),
      });
      commerceProducts.push(...products);
    }
  }

  for (const product of commerceProducts) {
    const id = product.productId;
    if (!id) continue;

    const prev = registry.get(id);
    const isNew = !prev;
    const documentId = product.datasheetUrl ? documentIdForDatasheetUrl(product.datasheetUrl) : null;

    if (!product.datasheetUrl) {
      const entry = registryEntryFromCommerce(product, {
        vectorCollection: profile.vectorCollection,
        documentId,
        embeddingStatus: EMBEDDING_STATUS.SKIPPED_NO_DATASHEET,
        lastSeenAt: now,
        lastCommerceCheckAt: now,
      });
      registry.set(id, entry);
      if (isNew) stats.newProductsFound += 0;
      continue;
    }

    let needsProcess = isNew;
    let isUpdate = false;

    if (prev && prev.datasheetUrl !== product.datasheetUrl) {
      needsProcess = true;
      isUpdate = true;
    }

    if (prev && prev.embeddingStatus === EMBEDDING_STATUS.EMBEDDED && !needsProcess) {
      const dl = await downloadProductDatasheetPdf({
        datasheetUrl: product.datasheetUrl,
        pdfDir: profile.pdfDir,
        forceDownload: false,
      });
      if (
        dl.ok &&
        prev.datasheetHash &&
        dl.datasheetHash === prev.datasheetHash &&
        prev.datasheetUrl === product.datasheetUrl
      ) {
        prev.lastSeenAt = now;
        prev.lastCommerceCheckAt = now;
        registry.set(id, prev);
        stats.unchangedSkipped += 1;
        continue;
      }
      if (dl.ok && prev.datasheetHash && dl.datasheetHash !== prev.datasheetHash) {
        needsProcess = true;
        isUpdate = true;
      }
    }

    if (!needsProcess && prev?.embeddingStatus === EMBEDDING_STATUS.EMBEDDED) {
      prev.lastSeenAt = now;
      prev.lastCommerceCheckAt = now;
      registry.set(id, prev);
      stats.unchangedSkipped += 1;
      continue;
    }

    if (isUpdate) stats.updatedProductsFound += 1;

    if (dryRun) {
      console.log("[sync] would process", id, product.productName, isNew ? "NEW" : "UPDATE");
      continue;
    }

    try {
      if (prev?.documentId && prev.documentId !== documentId && store?.deleteByDocumentId) {
        await store.deleteByDocumentId(prev.documentId);
      } else if (isUpdate && documentId && store?.deleteByDocumentId) {
        await store.deleteByDocumentId(documentId);
      }

      const dl = await downloadProductDatasheetPdf({
        datasheetUrl: product.datasheetUrl,
        pdfDir: profile.pdfDir,
        forceDownload: isUpdate,
      });
      if (!dl.ok) {
        throw new Error(dl.error || "pdf_download_failed");
      }
      if (!dl.skipped) stats.pdfsProcessed += 1;

      const { chunks } = await buildChunksForProductPdf({
        pdfPath: dl.pdfPath,
        documentId: dl.documentId,
        product,
        defaultManufacturer: profile.defaultManufacturer,
      });
      stats.chunksCreated += chunks.length;

      await upsertChunksToVectorStore(chunks, embedder, store, stats);
      await appendTestpackMappingRow(profile.mappingPath, product, dl.documentId);

      const entry = registryEntryFromCommerce(product, {
        vectorCollection: profile.vectorCollection,
        documentId: dl.documentId,
        datasheetHash: dl.datasheetHash,
        embeddingStatus: EMBEDDING_STATUS.EMBEDDED,
        lastSeenAt: now,
        lastProcessedAt: now,
        lastCommerceCheckAt: now,
        lastError: null,
      });
      registry.set(id, entry);
      console.log("[sync] embedded", id, product.productName, "chunks:", chunks.length);
    } catch (err) {
      stats.failedProducts += 1;
      stats.failedProductIds.push(id);
      const entry = registryEntryFromCommerce(product, {
        ...(prev || {}),
        vectorCollection: profile.vectorCollection,
        documentId,
        embeddingStatus: EMBEDDING_STATUS.FAILED,
        lastSeenAt: now,
        lastCommerceCheckAt: now,
        lastError: err?.message || String(err),
      });
      registry.set(id, entry);
      console.error("[sync] failed", id, err?.message || err);
    }
  }

  syncState.lastRunAt = now;
  if (!dryRun) {
    await saveProductRegistry(registry, registryPath, {
      vectorCollection: vectorCfg.collection,
      profile: profile.id,
    });
    await saveSyncState(syncState, options.syncStatePath || DEFAULT_SYNC_STATE);
  }

  logSyncSummary(stats, {
    collection: profile.vectorCollection,
    registrySize: registry.size,
    reconcileBatch: reconcileCandidates.length,
  });

  return { stats, registrySize: registry.size };
}

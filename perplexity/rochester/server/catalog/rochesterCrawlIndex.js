/**
 * On-disk index for Rochester products (discovered via sitemap + commerce API).
 * Does not load 200k rows into RAM — one JSON file per known product id.
 */

import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { normalizePartKey } from "../../../server/partNumbers.js";
import { classifyProductRefreshClass, REFRESH_CLASS } from "./rochesterCrawlPolicy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_INDEX_DIR = path.join(__dirname, "..", "..", "data", "rochester-crawl-index");

export function getRochesterIndexDir() {
  return process.env.ROCHESTER_CRAWL_INDEX_DIR || DEFAULT_INDEX_DIR;
}

async function ensureIndexDirs() {
  const base = getRochesterIndexDir();
  await fs.mkdir(path.join(base, "products"), { recursive: true });
  await fs.mkdir(path.join(base, "mpn"), { recursive: true });
  return base;
}

function readField(fields, key) {
  const raw = fields?.[key];
  if (raw == null) return "";
  if (typeof raw === "object" && raw && "value" in raw) return String(raw.value ?? "").trim();
  return String(raw).trim();
}

export function computeCommerceFingerprint(product = {}) {
  const f = product.fields || {};
  const blob = [
    readField(f, "ProductCode"),
    readField(f, "StockKeepingUnit"),
    readField(f, "Description"),
    readField(f, "StockingOptions__c"),
    readField(f, "TotalInventory__c"),
    readField(f, "TechnologySubcategory__c"),
    readField(f, "DataSheetURL__c"),
  ].join("|");
  return crypto.createHash("sha256").update(blob).digest("hex").slice(0, 20);
}

export function buildSearchBlob(product = {}, pageExtract = null) {
  const f = product.fields || {};
  const parts = [
    readField(f, "ProductCode"),
    readField(f, "Name"),
    readField(f, "Description"),
    readField(f, "ProductSearch__c"),
    readField(f, "TechnologySubcategory__c"),
    readField(f, "TechnologyGroup__c"),
    readField(f, "Vendor_Reference_Code__c"),
    pageExtract?.specText || "",
  ];
  return parts.join(" ").toLowerCase().replace(/\s+/g, " ").trim();
}

function productRecordPath(productId) {
  return path.join(getRochesterIndexDir(), "products", `${productId}.json`);
}

function mpnPointerPath(mpnKey) {
  const safe = mpnKey.replace(/[^a-z0-9_-]/gi, "_").slice(0, 120);
  return path.join(getRochesterIndexDir(), "mpn", `${safe}.json`);
}

export async function readIndexedProduct(productId) {
  if (!productId) return null;
  try {
    const raw = await fs.readFile(productRecordPath(productId), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function writeIndexedProduct(record) {
  if (!record?.productId) return null;
  await ensureIndexDirs();
  const payload = { ...record, updatedAt: Date.now() };
  await fs.writeFile(productRecordPath(record.productId), JSON.stringify(payload), "utf8");
  if (record.mpn) {
    const key = normalizePartKey(record.mpn);
    if (key.length >= 4) {
      await fs.writeFile(
        mpnPointerPath(key),
        JSON.stringify({ productId: record.productId, mpn: record.mpn, url: record.url }),
        "utf8"
      );
    }
  }
  return payload;
}

export async function findIndexedProductByMpn(mpn) {
  const key = normalizePartKey(mpn);
  if (key.length < 4) return null;
  try {
    const ptr = JSON.parse(await fs.readFile(mpnPointerPath(key), "utf8"));
    if (!ptr?.productId) return null;
    return readIndexedProduct(ptr.productId);
  } catch {
    return null;
  }
}

/**
 * Register or update index row from a live commerce API product.
 */
export async function upsertIndexFromCommerceProduct(product, pageUrl = "") {
  if (!product?.id) return null;
  const existing = await readIndexedProduct(product.id);
  const fp = computeCommerceFingerprint(product);
  const mpn = readField(product.fields, "ProductCode") || product.name || product.sku || "";
  const record = {
    productId: product.id,
    mpn,
    url: pageUrl || existing?.url || "",
    refreshClass: classifyProductRefreshClass(product),
    apiFingerprint: fp,
    apiSyncedAt: Date.now(),
    stockStatus: readField(product.fields, "StockingOptions__c"),
    searchBlob: buildSearchBlob(product, existing?.pageExtract),
    pageCrawledAt: existing?.pageCrawledAt ?? null,
    pageContentHash: existing?.pageContentHash ?? null,
    unitPriceUsd: existing?.unitPriceUsd ?? null,
    priceTiers: existing?.priceTiers ?? [],
    specBlocks: existing?.specBlocks ?? [],
    sitemapLastmod: existing?.sitemapLastmod ?? null,
    discoveredAt: existing?.discoveredAt ?? Date.now(),
    _pendingApiChange: existing && existing.apiFingerprint !== fp,
  };
  await writeIndexedProduct(record);
  return record;
}

export async function mergePageExtractIntoIndex(productId, pageExtract = {}) {
  const existing = await readIndexedProduct(productId);
  if (!existing) return null;
  const record = {
    ...existing,
    pageCrawledAt: Date.now(),
    pageContentHash: pageExtract.contentHash || existing.pageContentHash,
    unitPriceUsd: pageExtract.unitPriceUsd ?? existing.unitPriceUsd,
    priceTiers: pageExtract.priceTiers?.length ? pageExtract.priceTiers : existing.priceTiers ?? [],
    stockStatus: pageExtract.availabilityText || existing.stockStatus,
    specBlocks: pageExtract.specBlocks?.length ? pageExtract.specBlocks : existing.specBlocks,
    pageExtract: {
      specText: pageExtract.specText || "",
      extractedAt: Date.now(),
    },
    _pendingApiChange: false,
  };
  record.searchBlob = [existing.searchBlob, pageExtract.specText || ""].filter(Boolean).join(" ");
  await writeIndexedProduct(record);
  return record;
}

export async function registerSitemapUrl({ url, lastmod, productId = null, mpn = null }) {
  if (!url) return null;
  const id =
    productId ||
    (url.match(/\/part\/([^/?#]+)/i)?.[1]?.split("-")?.[0] || "").trim();
  if (!id || id.length < 10) {
    return { url, lastmod, stub: true };
  }
  const existing = await readIndexedProduct(id);
  const record = {
    productId: id,
    mpn: mpn || existing?.mpn || "",
    url,
    refreshClass: REFRESH_CLASS.STATIC,
    apiFingerprint: existing?.apiFingerprint || "",
    apiSyncedAt: existing?.apiSyncedAt || 0,
    stockStatus: existing?.stockStatus || "",
    searchBlob: existing?.searchBlob || "",
    pageCrawledAt: existing?.pageCrawledAt ?? null,
    pageContentHash: existing?.pageContentHash ?? null,
    unitPriceUsd: existing?.unitPriceUsd ?? null,
    priceTiers: existing?.priceTiers ?? [],
    specBlocks: existing?.specBlocks || [],
    sitemapLastmod: lastmod || null,
    discoveredAt: existing?.discoveredAt ?? Date.now(),
  };
  await writeIndexedProduct(record);
  return record;
}

export async function getRochesterIndexStats() {
  const base = getRochesterIndexDir();
  try {
    const products = await fs.readdir(path.join(base, "products"));
    const mpn = await fs.readdir(path.join(base, "mpn"));
    let state = {};
    try {
      state = JSON.parse(await fs.readFile(path.join(base, "sitemap-state.json"), "utf8"));
    } catch {
      /* empty */
    }
    return {
      indexDir: base,
      productFiles: products.filter((f) => f.endsWith(".json")).length,
      mpnPointers: mpn.filter((f) => f.endsWith(".json")).length,
      sitemapState: state,
    };
  } catch {
    return { indexDir: base, productFiles: 0, mpnPointers: 0, sitemapState: {} };
  }
}

export async function readSitemapState() {
  try {
    const raw = await fs.readFile(path.join(getRochesterIndexDir(), "sitemap-state.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return { sitemaps: {} };
  }
}

export async function writeSitemapState(state) {
  await ensureIndexDirs();
  await fs.writeFile(
    path.join(getRochesterIndexDir(), "sitemap-state.json"),
    JSON.stringify(state, null, 2),
    "utf8"
  );
}

/** Lightweight BM25-ish keyword score over indexed searchBlob (bounded scan). */
export async function searchIndexedKeywords(tokens = [], limit = 12) {
  const terms = tokens.map((t) => normalizePartKey(t)).filter((t) => t.length >= 3);
  if (!terms.length) return [];
  const base = path.join(getRochesterIndexDir(), "products");
  let files = [];
  try {
    files = await fs.readdir(base);
  } catch {
    return [];
  }
  const maxScan = Number(process.env.ROCHESTER_INDEX_SCAN_CAP) || 2500;
  const scored = [];
  for (const file of files.slice(0, maxScan)) {
    if (!file.endsWith(".json")) continue;
    try {
      const row = JSON.parse(await fs.readFile(path.join(base, file), "utf8"));
      const blob = String(row.searchBlob || "");
      if (!blob) continue;
      let score = 0;
      for (const term of terms) {
        if (blob.includes(term)) score += term.length >= 6 ? 4 : 2;
      }
      if (score > 0) scored.push({ score, record: row });
    } catch {
      /* skip corrupt */
    }
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => r.record);
}

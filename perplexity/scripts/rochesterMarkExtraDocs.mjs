/**
 * After ingesting a v2 output dir (e.g. rochester-product-discovery/output/rag_v2_rest →
 * AE-cluster collection rochester_datasheet_chunks_extra_v2), mark its catalogue parts as
 * having a Milvus datasheet: MongoDB rochester_part_profiles (hasDocs, documentIds) and
 * server/data/rochester_part_meta.json.gz (docs map) — part finder + spec verification.
 *
 *   node scripts/rochesterMarkExtraDocs.mjs ../rochester-product-discovery/output/rag_v2_rest
 * Only documents present in that dir's Milvus ingest state are marked.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { MongoClient } from "mongodb";

const outDir = path.resolve(process.argv[2] || "../rochester-product-discovery/output/rag_v2_rest");
const docsDir = path.join(outDir, "docs");
const stateFile = fs.readdirSync(outDir).find((f) => /^milvus_state_.*\.json$/.test(f));
const ingested = stateFile ? new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(outDir, stateFile), "utf8")) || {})) : null;
if (!ingested) throw new Error(`no milvus_state_*.json in ${outDir} — ingest first`);

const byProduct = new Map();
for (const f of fs.readdirSync(docsDir).filter((x) => x.endsWith(".meta.json"))) {
  const m = JSON.parse(fs.readFileSync(path.join(docsDir, f), "utf8"));
  if (m.status !== "done" || !ingested.has(m.documentId)) continue;
  // Products are on every chunk (related_products); the first line is enough.
  const chunksFile = path.join(docsDir, f.replace(/\.meta\.json$/, ".chunks.jsonl"));
  let products = m.products || [];
  if (!products.length && fs.existsSync(chunksFile)) {
    const first = fs.readFileSync(chunksFile, "utf8").split("\n", 1)[0];
    try {
      products = JSON.parse(first).related_products || [];
    } catch {
      products = [];
    }
  }
  for (const p of products) {
    if (!p.productId) continue;
    if (!byProduct.has(p.productId)) byProduct.set(p.productId, new Set());
    byProduct.get(p.productId).add(m.documentId);
  }
}
console.log(`[mark] ${ingested.size} ingested docs → ${byProduct.size} catalogue parts`);

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const col = client.db(process.env.ROCHESTER_PARTS_DB || process.env.MONGODB_DB_NAME).collection(process.env.ROCHESTER_PARTS_COLLECTION || "rochester_part_profiles");
const ops = [...byProduct].map(([id, docs]) => ({ updateOne: { filter: { _id: id }, update: { $set: { hasDocs: true }, $addToSet: { documentIds: { $each: [...docs] } } } } }));
let modified = 0;
for (let i = 0; i < ops.length; i += 2000) modified += (await col.bulkWrite(ops.slice(i, i + 2000), { ordered: false })).modifiedCount;
await client.close();

const metaFile = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1")), "..", "server", "data", "rochester_part_meta.json.gz");
const meta = JSON.parse(zlib.gunzipSync(fs.readFileSync(metaFile)).toString("utf8"));
for (const [id, docs] of byProduct) meta.docs[id] = [...new Set([...(meta.docs[id] || []), ...docs])];
fs.writeFileSync(metaFile, zlib.gzipSync(JSON.stringify(meta), { level: 9 }));
console.log(`[mark] mongo modified ${modified}; meta now ${Object.keys(meta.docs).length} parts with Milvus datasheets`);

/**
 * Page-level patch of indexed datasheets whose two-column pages were interleaved by the old
 * extractor: ONLY the chunks of the pages whose text changes are replaced in Milvus, the
 * rest of the document's rows are left as they are (no full re-ingest, no re-embedding of
 * unchanged chunks).
 *
 * Input: a prepared folder (runPipelineV2 on datasheets_batchcol_<x>, see
 * columnReingest.mjs mapping) and the downloaded PDFs listed in
 * output/column_reingest/state.json.
 *
 *   node scripts/columnPatch.mjs --out output/rag_v2_col_extra_v2 --collection rochester_datasheet_chunks_extra_v2 [--dry-run] [--limit 3] [--docs id1,id2]
 *
 * Per document:
 *   1. changed pages = pages whose pdf.js text differs with / without the column split;
 *   2. old rows on those pages (page or page_end) whose text is not among the new chunks
 *      → deleted by chunk_id; new chunks on those pages whose text is not among the old
 *      rows → embedded and inserted (new rows first, then deletes, so the document is
 *      never missing its page);
 *   3. new rows keep the document's stored profile; chunk_ids carry the new pipeline
 *      version, so they cannot collide with the old ones.
 * Resumable: output/column_reingest/patch_state_<collection>.json.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import "../src/rag/loadEnv.js";
import { createEmbedder } from "../src/rag/embeddings/createEmbedder.js";
import { extractPdfPages } from "../src/rag/extractPdf.js";
import { chunkToRow, exprString } from "../src/rag/milvus/schema.js";
import { loadMilvusConfig, ZillizClient } from "../src/rag/milvus/zillizClient.js";
import { v2EmbedderEnv, v2EmbeddingLabel } from "../src/rag/v2/config.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pipelineRoot = path.resolve(here, "..");
const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : d;
};
const outDir = path.resolve(pipelineRoot, opt("out", ""));
const collection = opt("collection", "");
const dryRun = args.includes("--dry-run");
const limit = Number(opt("limit", 0)) || 0;
const onlyDocs = new Set(String(opt("docs", "")).split(",").filter(Boolean));
if (!collection || !fs.existsSync(path.join(outDir, "docs"))) {
  console.log("usage: --out <prepared dir> --collection <name> [--dry-run] [--limit N] [--docs a,b]");
  process.exit(1);
}

const reDir = path.join(pipelineRoot, "output", "column_reingest");
const dlState = JSON.parse(fs.readFileSync(path.join(reDir, "state.json"), "utf8"));
// --shard k/n: this process handles every n-th document (n processes in parallel, each
// with its own state file).
const [shardK, shardN] = String(opt("shard", "0/1")).split("/").map(Number);
const statePath = path.join(reDir, `patch_state_${collection}${shardN > 1 ? `_s${shardK}of${shardN}` : ""}.json`);
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
const saveState = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 1));

const client = new ZillizClient(loadMilvusConfig(process.env, { target: /extra/.test(collection) ? "rochester_extra" : "rochester" }));
const embedder = dryRun ? null : createEmbedder(v2EmbedderEnv());
const model = v2EmbeddingLabel();
const norm = (t) => String(t || "").replace(/\s+/g, " ").trim();

async function pageTexts(file, split) {
  process.env.RAG_V2_COLUMN_SPLIT = split ? "1" : "0";
  const r = await extractPdfPages(file);
  return r.pages.map((p) => p.text || "");
}

async function changedPages(file) {
  const [off, on] = [await pageTexts(file, false), await pageTexts(file, true)];
  delete process.env.RAG_V2_COLUMN_SPLIT;
  const pages = [];
  for (let i = 0; i < Math.max(off.length, on.length); i++) if (off[i] !== on[i]) pages.push(i + 1);
  return pages;
}

const metas = fs
  .readdirSync(path.join(outDir, "docs"))
  .filter((f) => f.endsWith(".meta.json"))
  .map((f) => JSON.parse(fs.readFileSync(path.join(outDir, "docs", f), "utf8")))
  .filter((m) => m.status === "done" && (!onlyDocs.size || onlyDocs.has(m.documentId)))
  .sort((a, b) => a.documentId.localeCompare(b.documentId))
  .filter((m, i) => i % shardN === shardK);

const totals = { docs: 0, skipped: 0, inserted: 0, deleted: 0, unchanged: 0, failed: 0 };
let n = 0;
for (const meta of metas) {
  if (limit && n >= limit) break;
  const id = meta.documentId;
  if (state[id]?.status === "done" && !dryRun) {
    totals.skipped++;
    continue;
  }
  const file = dlState.docs[id]?.file;
  if (!file || !fs.existsSync(file)) {
    totals.skipped++;
    continue;
  }
  n++;
  try {
    const pages = await changedPages(file);
    if (!pages.length) {
      state[id] = { status: "done", pages: [], inserted: 0, deleted: 0 };
      totals.unchanged++;
      continue;
    }
    const pageList = pages.join(", ");
    const old = await client.query(
      collection,
      `document_id == ${exprString(id)} and (page in [${pageList}] or page_end in [${pageList}])`,
      ["chunk_id", "text", "page", "page_end", "profile"],
      16384
    );
    if (!old.length) throw new Error("document has no rows on the changed pages in this collection");
    const profile = old[0].profile;
    const chunks = fs
      .readFileSync(path.join(outDir, "docs", `${id}.chunks.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((c) => c.content_type !== "boilerplate" && (pages.includes(c.page | 0) || pages.includes(c.page_end | 0)));
    // A PDF prepared without its mapping row (no product, maker "MIXED", no MPNs) must not
    // replace rows that carry the product metadata.
    const meta0 = chunks[0] || {};
    if (!meta0.product_name || !(meta0.mpns || []).length || /^MIXED$/i.test(meta0.manufacturer || "")) {
      throw new Error("prepared chunks have no product metadata (PDF missing from datasheet_mapping.json) - not patched");
    }
    const oldTexts = new Set(old.map((r) => norm(r.text)));
    const newTexts = new Set(chunks.map((c) => norm(c.text)));
    const toInsert = chunks.filter((c) => !oldTexts.has(norm(c.text))).map((c) => ({ ...c, profile: profile || c.profile }));
    // An old row whose chunk_id a new chunk reuses (re-run of the same pipeline version) is
    // replaced too, so the id is never inserted twice.
    const insertIds = new Set(toInsert.map((c) => c.chunk_id));
    const toDelete = old.filter((r) => !newTexts.has(norm(r.text)) || insertIds.has(r.chunk_id)).map((r) => r.chunk_id);
    console.log(`[patch] ${id.slice(0, 12)} ${meta.fileName || ""} pages=[${pageList}] old=${old.length} new=${chunks.length} insert=${toInsert.length} delete=${toDelete.length}`);
    if (dryRun) {
      for (const c of toInsert.slice(0, 1)) console.log("   + " + norm(c.text).slice(0, 220));
      for (const r of old.filter((o) => toDelete.includes(o.chunk_id)).slice(0, 1)) console.log("   - " + norm(r.text).slice(0, 220));
      continue;
    }
    // Embed first (slow), then delete, then insert: a re-run of the same pipeline version
    // produces the same chunk_ids, so deleting after the insert would remove the new rows
    // too. The page is missing only between the delete and insert calls.
    const rows = toInsert.length
      ? await embedder.embedDocuments(toInsert.map((c) => c.text)).then((v) => toInsert.map((c, k) => chunkToRow(c, v[k], model)))
      : [];
    for (let i = 0; i < toDelete.length; i += 200) {
      await client.deleteWhere(collection, `chunk_id in [${toDelete.slice(i, i + 200).map(exprString).join(", ")}]`);
    }
    for (let i = 0; i < rows.length; i += 64) await client.insert(collection, rows.slice(i, i + 64));
    state[id] = { status: "done", pages, inserted: toInsert.length, deleted: toDelete.length };
    totals.docs++;
    totals.inserted += toInsert.length;
    totals.deleted += toDelete.length;
  } catch (err) {
    state[id] = { status: "error", error: String(err?.message || err).slice(0, 300) };
    totals.failed++;
    console.error(`[patch] FAILED ${id.slice(0, 12)}: ${state[id].error}`);
  }
  if (!dryRun && n % 10 === 0) saveState();
}
if (!dryRun) saveState();
console.log("[patch] done", totals);
process.exit(0);

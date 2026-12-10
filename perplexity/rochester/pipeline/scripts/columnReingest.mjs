/**
 * Re-ingest indexed datasheets whose two-column front page was interleaved by the old
 * extractor ("1 Features 3 Description" on one line; see twoColumnReadingOrder in
 * src/rag/extractPdf.js). The original PDFs of the lost datasheets/ batch are not on disk,
 * so they are downloaded again from their datasheet URL.
 *
 *   node scripts/columnReingest.mjs select            → output/column_reingest/candidates.json
 *   node scripts/columnReingest.mjs download [--workers 6]
 *   node scripts/columnReingest.mjs check             → keeps only PDFs whose text changes
 *   node scripts/columnReingest.mjs mapping           → datasheets_batchcol_<collection>/datasheet_mapping.json
 *
 * then per collection folder (printed by `mapping`): RE_BATCH=col_<x> prepare → audit → ingest.
 * Safe by construction: a PDF is used only when sha256(content) equals the indexed
 * document_id (so ingest replaces exactly that document), documents built with Docling are
 * skipped (re-running pdf.js alone would undo their table fixes), and a document whose text
 * does not change with the column split is not re-ingested. Every stage is resumable.
 * Run from rochester/pipeline/.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { resolveDatasheetDownloadUrl } from "../src/resolveDatasheetUrl.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pipelineRoot = path.resolve(here, "..");
const perplexityRoot = path.resolve(pipelineRoot, "../..");
createRequire(path.join(perplexityRoot, "package.json"))("dotenv").config({ path: path.join(perplexityRoot, ".env"), quiet: true });

const OUT = path.join(pipelineRoot, "output", "column_reingest");
fs.mkdirSync(OUT, { recursive: true });
const CAND = path.join(OUT, "candidates.json");
const STATE = path.join(OUT, "state.json");
const args = process.argv.slice(2);
const stage = args[0];
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const readJson = (f, d) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return d;
  }
};
const state = readJson(STATE, { docs: {} });
const saveState = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const folderFor = (collection) =>
  path.join(pipelineRoot, `datasheets_batchcol_${collection.replace(/^rochester_datasheet_chunks_/, "").replace(/^datasheet_chunks_/, "")}`);

// A line holding both front-page headings: the two columns were read as one.
const SIGNATURE = /^[^\n]{0,8}Features\b[^\n]{0,6}\b(?:\d\s+)?(?:General\s+)?Description\b/im;

async function select() {
  const s = await import("../src/rag/milvus/searchMilvus.js");
  const z = await import("../src/rag/milvus/zillizClient.js");
  const rows = await s.findOpeningPageChunksMilvus(["Features", "Description"]);
  const docs = new Map();
  for (const r of rows) {
    if (!SIGNATURE.test(r.text || "") || docs.has(r.document_id)) continue;
    docs.set(r.document_id, { documentId: r.document_id, collection: r.collection, datasheetUrl: r.datasheet_url });
  }
  // Mapping rows + extraction method of each document, read per collection's cluster.
  const clients = {};
  const clientFor = (collection) => {
    const target = /extra/.test(collection) ? "rochester_extra" : "rochester";
    if (!clients[target]) clients[target] = new z.ZillizClient(z.loadMilvusConfig(process.env, { target }));
    return clients[target];
  };
  const list = [...docs.values()];
  for (let i = 0; i < list.length; i += 40) {
    const batch = list.slice(i, i + 40);
    const byCol = new Map();
    for (const d of batch) byCol.set(d.collection, [...(byCol.get(d.collection) || []), d]);
    for (const [col, ds] of byCol) {
      const ids = ds.map((d) => JSON.stringify(d.documentId)).join(", ");
      const meta = await clientFor(col).query(col, `document_id in [${ids}]`, ["document_id", "chunk_index", "extraction_method", "related_products", "product_name", "manufacturer", "datasheet_url"], 16384);
      for (const d of ds) {
        const mine = meta.filter((m) => m.document_id === d.documentId);
        d.methods = [...new Set(mine.map((m) => m.extraction_method || ""))];
        const head = mine.sort((a, b) => (a.chunk_index | 0) - (b.chunk_index | 0))[0] || {};
        d.relatedProducts = Array.isArray(head.related_products) ? head.related_products : [];
        d.productName = head.product_name || "";
        d.manufacturer = head.manufacturer || "";
        d.rows = mine.length;
      }
    }
    process.stdout.write(`\r[select] metadata ${Math.min(i + 40, list.length)}/${list.length}`);
  }
  const keep = list.filter((d) => d.methods.every((m) => m === "pdfjs") && d.datasheetUrl && d.relatedProducts.length);
  const skipped = list.length - keep.length;
  fs.writeFileSync(CAND, JSON.stringify(keep, null, 1));
  console.log(`\n[select] signature docs=${list.length} usable=${keep.length} skipped(docling/ocr/no url/no products)=${skipped} → ${CAND}`);
}

async function download() {
  const cand = readJson(CAND, []);
  const workers = Number(opt("workers", 6));
  let next = 0;
  let done = 0;
  const work = async () => {
    while (next < cand.length) {
      const d = cand[next++];
      const st = state.docs[d.documentId] || (state.docs[d.documentId] = {});
      if (st.download === "ok" || st.download === "hash_mismatch") {
        done++;
        continue;
      }
      const folder = folderFor(d.collection);
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, `${sha256(Buffer.from(d.datasheetUrl))}.pdf`);
      try {
        // Widen viewer links serve an HTML page; the PDF bytes are on /download/.
        const res = await fetch(resolveDatasheetDownloadUrl(d.datasheetUrl) || d.datasheetUrl, { redirect: "follow", signal: AbortSignal.timeout(60_000), headers: { "User-Agent": "Mozilla/5.0 (datasheet-reindex)" } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.subarray(0, 5).toString() !== "%PDF-") throw new Error("not a PDF");
        if (sha256(buf) !== d.documentId) {
          // A different file than the one indexed: ingesting it would add a second document.
          st.download = "hash_mismatch";
        } else {
          fs.writeFileSync(file, buf);
          st.download = "ok";
          st.file = file;
        }
      } catch (err) {
        st.download = "error";
        st.error = String(err?.message || err).slice(0, 200);
      }
      done++;
      if (done % 25 === 0) {
        saveState();
        process.stdout.write(`\r[download] ${done}/${cand.length}`);
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, work));
  saveState();
  const tally = {};
  for (const d of cand) tally[state.docs[d.documentId]?.download || "none"] = (tally[state.docs[d.documentId]?.download || "none"] || 0) + 1;
  console.log(`\n[download] ${JSON.stringify(tally)}`);
}

async function check() {
  const { extractPdfPages } = await import("../src/rag/extractPdf.js");
  const cand = readJson(CAND, []);
  let changed = 0;
  let same = 0;
  for (const [i, d] of cand.entries()) {
    const st = state.docs[d.documentId];
    if (!st || st.download !== "ok" || st.check) continue;
    const text = async (split) => {
      process.env.RAG_V2_COLUMN_SPLIT = split ? "1" : "0";
      const r = await extractPdfPages(st.file);
      return r.pages.slice(0, 3).map((p) => p.text || "").join("\n\f\n");
    };
    try {
      const [off, on] = [await text(false), await text(true)];
      st.check = off === on ? "unchanged" : "changed";
    } catch (err) {
      st.check = "error";
      st.error = String(err?.message || err).slice(0, 200);
    }
    if (st.check === "changed") changed++;
    else {
      same++;
      // Nothing to fix: keep it out of the re-ingest folder.
      if (st.file && fs.existsSync(st.file)) fs.unlinkSync(st.file);
    }
    if (i % 20 === 0) {
      saveState();
      process.stdout.write(`\r[check] ${i + 1}/${cand.length} changed=${changed} unchanged=${same}`);
    }
  }
  delete process.env.RAG_V2_COLUMN_SPLIT;
  saveState();
  console.log(`\n[check] changed=${changed} unchanged/removed=${same}`);
}

function mapping() {
  const cand = readJson(CAND, []);
  const byFolder = new Map();
  for (const d of cand) {
    const st = state.docs[d.documentId];
    if (st?.check !== "changed") continue;
    const folder = folderFor(d.collection);
    const stem = sha256(Buffer.from(d.datasheetUrl));
    const rows = d.relatedProducts.map((p) => ({
      productId: p.productId,
      productName: p.productName,
      series: p.series ?? null,
      manufacturer: p.manufacturer || d.manufacturer,
      datasheetUrl: d.datasheetUrl,
      productUrl: p.productUrl,
      localPdfStem: stem,
    }));
    const entry = byFolder.get(folder) || { collection: d.collection, rows: [], docs: 0 };
    entry.rows.push(...rows);
    entry.docs++;
    byFolder.set(folder, entry);
  }
  for (const [folder, e] of byFolder) {
    fs.writeFileSync(path.join(folder, "datasheet_mapping.json"), JSON.stringify({ mapping: e.rows }, null, 1));
    const name = path.basename(folder).replace(/^datasheets_batch/, "");
    const target = /extra/.test(e.collection) ? " --target rochester_extra" : "";
    console.log(`[mapping] ${folder}: ${e.docs} docs, ${e.rows.length} product rows → ${e.collection}`);
    console.log(`  RE_BATCH=${name} node src/rag/v2/runPipelineV2.js --profiles batch --out output/rag_v2_${name} --boilerplate-keep-data`);
    console.log(`  node src/rag/v2/auditV2.js --out output/rag_v2_${name} --golden src/rag/v2/goldenChecks_none.json`);
    console.log(`  node src/rag/milvus/ingestMilvus.js --out output/rag_v2_${name} --collection ${e.collection}${target}`);
  }
}

// After an extractor fix: documents the old check called "unchanged" (their PDF was
// deleted) are downloaded and checked again.
function resetUnchanged() {
  let n = 0;
  for (const st of Object.values(state.docs)) {
    if (st.check !== "unchanged") continue;
    delete st.check;
    st.download = "redo";
    n++;
  }
  saveState();
  console.log(`[reset] ${n} unchanged documents queued for download + check`);
}

if (stage === "select") await select();
else if (stage === "reset-unchanged") resetUnchanged();
else if (stage === "download") await download();
else if (stage === "check") await check();
else if (stage === "mapping") mapping();
else console.log("usage: select | download [--workers N] | check | mapping | reset-unchanged");
process.exit(0);

/**
 * Hybrid retrieval over the v2 Milvus collection: dense (bge) + BM25 sparse,
 * fused with RRF, with exact MPN filtering on the typed `mpns` array and
 * non-evidence content (TOC / legal / revision history) excluded by default.
 *
 *   node src/rag/milvus/searchMilvus.js "What Flash, data EEPROM and RAM does the STM32L151VC have?"
 *   node src/rag/milvus/searchMilvus.js --golden          (src/rag/milvus/goldenQueries.json)
 */
import "../loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createEmbedder } from "../embeddings/createEmbedder.js";
import { extractPartCandidates, normalizePartKey } from "../partNumbers.js";
import { NON_EVIDENCE_CONTENT_TYPES, v2EmbedderEnv } from "../v2/config.js";
import { exprString } from "./schema.js";
import { loadMilvusConfig, ZillizClient } from "./zillizClient.js";

const OUTPUT_FIELDS = [
  "chunk_id",
  "document_id",
  "source_file_ids",
  "manufacturer",
  "product_name",
  "product_generic",
  "section_path",
  "content_type",
  "page",
  "page_end",
  "chunk_index",
  "is_table",
  "datasheet_url",
  "product_url", // product (series) page — linked next to the PDF in AE sources
  "chunk_mpns",
  "document_parts",
  "manufacturer_key",
  "content_hash",
  "section",
  "text",
];

// One client per Milvus target ("rochester" cluster, "ae" Advanced Energy
// cluster); the embedder is shared — both use the same model + dtype.
const shared = new Map();
let sharedEmbedder = null;
function deps(target) {
  const t = String(target || "").toLowerCase();
  const key = t === "ae" || t === "miller" || t === "sei" || t === "littelfuse" ? t : "rochester";
  if (!shared.has(key)) {
    const cfg = loadMilvusConfig(process.env, { target: key });
    // Same model + dtype as the ingest (v2EmbedderEnv) — query and document
    // vectors must come from identical weights.
    if (!sharedEmbedder) sharedEmbedder = createEmbedder(v2EmbedderEnv());
    shared.set(key, { cfg, client: new ZillizClient(cfg), embedder: sharedEmbedder });
  }
  return shared.get(key);
}

/** Collections to read: an explicit `collection` arg wins, else every search collection. */
function targetCollections(collection, cfg) {
  if (collection) return [collection];
  return cfg.collections?.length ? cfg.collections : [cfg.collection];
}

/** Query every collection in parallel; a missing / failing collection is skipped. */
async function queryAll(client, collections, filter, fields, limit) {
  const parts = await Promise.all(
    collections.map((c) =>
      client.query(c, filter, fields, limit).then(
        (rows) => rows.map((r) => ({ ...r, collection: c })),
        (err) => {
          console.warn(`[milvus] query on ${c} failed:`, err?.message || err);
          return [];
        }
      )
    )
  );
  // The same datasheet can sit in two collections (same chunk_id) — keep one copy.
  const seen = new Set();
  return parts.flat().filter((r) => {
    if (!r.chunk_id) return true;
    if (seen.has(r.chunk_id)) return false;
    seen.add(r.chunk_id);
    return true;
  });
}

async function documentsMentioning(client, collection, token, maxDocs = 2) {
  const t = String(token || "").trim();
  if (t.length < 4 || /["\\]/.test(t)) return [];
  // TEXT_MATCH is OR over analyzer tokens: "ATA00A18-L" → "ata00a18" OR "l", so
  // any datasheet full of "…M/L" model codes matched. Require every ≥3-char
  // sub-token, then keep only rows whose text really holds the whole token.
  const subs = t.split(/[^A-Za-z0-9]+/).filter((s) => s.length >= 3);
  if (!subs.length) return [];
  const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const want = squash(t);
  try {
    const expr = subs.map((s) => `TEXT_MATCH(text, ${exprString(s)})`).join(" and ");
    // Step 1 — ids only (cheap): candidate documents by mention count.
    // Pulling the text of up to 2000 rows here took ~30 s on a cold query.
    const idRows = await client.query(collection, expr, ["document_id"], 2000);
    const counts = new Map();
    for (const r of idRows) counts.set(r.document_id, (counts.get(r.document_id) || 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id]) => id);
    if (!top.length) return [];
    // Step 2 — verify the WHOLE token on a few rows of those documents only.
    const scope = `document_id in [${top.map(exprString).join(", ")}]`;
    const textRows = await client.query(collection, `${expr} and ${scope}`, ["document_id", "text"], 200);
    // Rank by rows that really contain the whole token (as before), not by the
    // raw sub-token count — sibling documents mention "ATA00A18" too.
    const verified = new Map();
    for (const r of textRows) {
      if (squash(r.text).includes(want)) verified.set(r.document_id, (verified.get(r.document_id) || 0) + 1);
    }
    return [...verified.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxDocs).map(([id]) => id);
  } catch {
    return [];
  }
}

/**
 * Sibling-part datasheets (ADS1146 / ADS1147, CC1110F16RHHR / …RSP) share many
 * chunks word for word. Keep the best-ranked copy of each text so the top-k
 * holds distinct evidence; the MPN filter already picked the right document.
 */
function collapseIdenticalText(rows = []) {
  const seen = new Set();
  return rows.filter((r) => {
    const key = r.content_hash || r.text;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function rerankEnabled() {
  return !/^(0|false|off|no)$/i.test(String(process.env.MILVUS_RERANK ?? "1").trim());
}

/**
 * Final ordering by a cross-encoder (BGE reranker, query × chunk text) — it
 * scores whether a chunk ANSWERS the question, independent of how many fusion
 * lists it appeared in. Falls back to the fused order on any failure.
 */
const STOP = new Set(
  "the a an and or of for to in on at by with from is are was be this that what which how does do can its it their there about into as per vs than please tell me show give find list".split(" ")
);
function queryTerms(query = "") {
  return [...new Set(String(query).toLowerCase().match(/[a-z0-9][a-z0-9.\-/]*[a-z0-9]|[a-z0-9]/g) || [])].filter(
    (t) => t.length >= 2 && !STOP.has(t)
  );
}

/**
 * Lightweight re-rank (no model, ~1 ms): the hybrid RRF score normalised to the
 * pool, blended with how many query terms each chunk contains. Used when the
 * BGE cross-encoder is not enabled (the default — it cost ~6-7 s and 1-2 GB RAM).
 */
export function lightweightRerank(query, rows = [], topK = 8) {
  const terms = queryTerms(query);
  const maxD = Math.max(...rows.map((r) => Number(r.distance) || 0), 1e-9);
  const w = Math.min(1, Math.max(0, Number(process.env.RAG_LIGHT_RERANK_FUSED_WEIGHT ?? 0.35)));
  const tableBonus = Number(process.env.RAG_LIGHT_RERANK_TABLE_BONUS ?? 0.1);
  const scored = rows.map((r, i) => {
    const body = String(r.text || "").toLowerCase();
    const hits = terms.filter((t) => body.includes(t)).length;
    const coverage = terms.length ? hits / terms.length : 0;
    const fused = (Number(r.distance) || 0) / maxD;
    // Spec values live in table rows ("Efficiency | > 91% typical …"); prose and
    // figure captions repeat the same words without the value.
    const rowsWithTerm = body.split("\n").some((l) => l.includes(" | ") && /\d/.test(l) && terms.some((t) => t.length >= 4 && l.includes(t)));
    // The datasheet is the manufacturer's summary spec; technical references /
    // app notes repeat the same terms in per-model curves and test reports.
    const header = body.slice(0, 160);
    const isDatasheet = /^\[[^\]|]*\bdata ?sheet\b/.test(header) || !/^\[[^\]|]*\b(technical reference|application note|manual|guide|brochure|catalog|white paper|instructions)\b/.test(header);
    const docBonus = isDatasheet ? Number(process.env.RAG_LIGHT_RERANK_DATASHEET_BONUS ?? 0.08) : 0;
    return { r, i, score: w * fused + (1 - w) * coverage + (rowsWithTerm ? tableBonus : 0) + docBonus };
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  // Document diversity: a 100-chunk technical reference repeats the query
  // words far more often than the 10-chunk datasheet, so the datasheet's
  // summary values never made the top-k. Each document's best chunk first
  // (datasheet-first via the prior above), then the rest by score.
  const firstOfDoc = [];
  const rest = [];
  const perDoc = new Map();
  const quota = Math.max(1, Number(process.env.RAG_LIGHT_RERANK_PER_DOC ?? 2));
  for (const s of scored) {
    const doc = s.r.document_id || s.r.chunk_id;
    const n = perDoc.get(doc) || 0;
    if (n < quota) {
      perDoc.set(doc, n + 1);
      firstOfDoc.push(s);
    } else rest.push(s);
  }
  return [...firstOfDoc, ...rest]
    .slice(0, topK)
    .map(({ r, score }, k) => ({ ...r, rerankScore: score, rerankRank: k + 1, rerankerMode: "lightweight_fused" }));
}

async function rerankPool(query, rows = [], topK = 8) {
  if (!rerankEnabled() || rows.length <= 1) return rows.slice(0, topK);
  try {
    const { isBgeRerankerRequested, rerankCandidates } = await import("../retrieval/bgeReranker.js");
    if (!isBgeRerankerRequested()) return lightweightRerank(query, rows, topK);
    const scored = await rerankCandidates(query, rows.map((r) => ({ ...r, text: r.text || "" })), { topK });
    return scored.map((r) => r);
  } catch (err) {
    console.warn("[milvus] rerank skipped:", err?.message || err);
    return rows.slice(0, topK);
  }
}

function buildFilter({ mpnKey, manufacturerKey, includeNonEvidence }) {
  const parts = [];
  if (!includeNonEvidence) parts.push(`content_type not in [${NON_EVIDENCE_CONTENT_TYPES.map(exprString).join(", ")}]`);
  if (manufacturerKey) parts.push(`manufacturer_key == ${exprString(manufacturerKey)}`);
  if (mpnKey) parts.push(`array_contains(mpns, ${exprString(mpnKey)})`);
  return parts.join(" and ");
}

/**
 * @param {{ query: string, mpn?: string, manufacturerKey?: string, topK?: number, includeNonEvidence?: boolean, collection?: string }} args
 * @returns {Promise<{ results: object[], mpnKey: string|null, mpnFiltered: boolean }>}
 */
/**
 * Part to filter on when the caller gave none. Several candidates → prefer a
 * real part number over a short parameter symbol that also looks like one
 * ("drain current ID25 of IXFH230N10T" → IXFH230N10T, not ID25). A single
 * candidate is used as before.
 */
function pickQueryPart(query) {
  const cands = extractPartCandidates(query, { max: 4 });
  if (cands.length < 2) return cands[0] || "";
  const partLike = (c) => c.replace(/[^A-Za-z0-9]/g, "").length >= 6 && /[A-Za-z]/.test(c) && /\d/.test(c);
  return cands.find(partLike) || cands[0];
}

export async function searchDatasheetChunks(args) {
  const { client, embedder, cfg } = deps(args.target);
  const collections = targetCollections(args.collection, cfg);
  const topK = args.topK || 8;
  // Candidate pool for the cross-encoder; RRF alone could not order prose vs
  // table chunks consistently (spec tables vs feature prose vs noisy "tables").
  const doRerank = rerankEnabled() && args.rerank !== false;
  const poolSize = doRerank ? Math.max(16, topK * 2) : topK;
  // mpn: null = caller decided there is no part in the query (Advanced Energy
  // standards questions like "MIL-STD-461") — do not guess one from the text.
  const requested = args.mpn === null ? "" : args.mpn || pickQueryPart(args.query || "");
  const mpnKey = requested ? normalizePartKey(requested) : null;
  const dense = await embedder.embedQuery(args.query);
  const runOne = (collection, filter) =>
    client.hybridSearch({
      collectionName: collection,
      search: [
        { data: [dense], annsField: "dense", limit: topK * 3, ...(filter ? { filter } : {}) },
        { data: [args.query], annsField: "sparse", limit: topK * 3, ...(filter ? { filter } : {}) },
        // Datasheet specs live in tables: a table-only keyword list gives
        // matching table rows a second RRF vote over prose that merely
        // mentions the parameter ("input offset voltage" in a feature blurb).
        {
          data: [args.query],
          annsField: "sparse",
          limit: topK * 2,
          filter: filter ? `${filter} and is_table == true` : "is_table == true",
        },
        // …and a table-only DENSE list, so a matching spec table gets two votes
        // (meaning + keywords) like prose that appears in both general lists.
        {
          data: [dense],
          annsField: "dense",
          limit: topK * 2,
          filter: filter ? `${filter} and is_table == true` : "is_table == true",
        },
      ],
      rerank: { strategy: "rrf", params: { k: 60 } },
      // Over-fetch a candidate pool (reranked below), collapse identical texts
      // (sibling-part datasheets share chunks word for word).
      limit: Math.min(Math.max(poolSize, topK), 60),
      outputFields: OUTPUT_FIELDS,
    }).then(
      (rows) => rows.map((r) => ({ ...r, collection })),
      (err) => {
        console.warn(`[milvus] search on ${collection} failed:`, err?.message || err);
        return [];
      }
    );
  // Same search on every collection (filterFor(c) → filter, or null to skip
  // that collection), merged by RRF score — identical RRF setup everywhere, so
  // scores share one scale — then identical texts collapsed (sibling-part
  // datasheets, or one datasheet present in both collections).
  const run = async (filterFor) => {
    const lists = await Promise.all(
      collections.map(async (c) => {
        const filter = await filterFor(c);
        return filter === null ? [] : runOne(c, filter);
      })
    );
    const merged = lists.flat().sort((a, b) => (Number(b.distance) || 0) - (Number(a.distance) || 0));
    return collapseIdenticalText(merged);
  };

  let mpnFiltered = false;
  let results = [];
  // args.documentIds: the caller already resolved which documents describe the
  // product (Advanced Energy model → its datasheet / TRN via the crawler
  // mapping). Scope the search to them instead of guessing from the MPN.
  const scopedIds = Array.isArray(args.documentIds) ? [...new Set(args.documentIds.filter(Boolean).map(String))].slice(0, 50) : [];
  if (scopedIds.length) {
    const base = buildFilter({ ...args, mpnKey: null });
    const scope = `document_id in [${scopedIds.map(exprString).join(", ")}]`;
    results = await run(async () => (base ? `${base} and ${scope}` : scope));
    mpnFiltered = results.length > 0;
  }
  if (mpnKey && !results.length) {
    // Exact MPN membership first (documented base / orderable / reference parts).
    results = await run(async () => buildFilter({ ...args, mpnKey }));
    mpnFiltered = results.length > 0;
    if (!results.length) {
      // Family / short names ("OPA333" for catalogue line OPA333AID,
      // "PSMN4R3-40MLH" sold as PSMN4R3-40MLHX) are printed in the datasheet
      // text but are not catalogue MPNs: scope to documents whose text
      // contains the token (BM25 analyzer token match), most mentions first.
      const base = buildFilter({ ...args, mpnKey: null });
      results = await run(async (c) => {
        const docIds = await documentsMentioning(client, c, requested);
        if (!docIds.length) return null;
        const scope = `document_id in [${docIds.map(exprString).join(", ")}]`;
        return base ? `${base} and ${scope}` : scope;
      });
      mpnFiltered = results.length > 0;
    }
  }
  if (results.length < Math.min(3, topK)) {
    // Unknown / mistyped MPN or no MPN: fall back to unfiltered hybrid search.
    const extra = await run(async () => buildFilter({ ...args, mpnKey: null }));
    const seen = new Set(results.map((r) => r.chunk_id));
    results = [...results, ...extra.filter((r) => !seen.has(r.chunk_id))].slice(0, poolSize);
  }
  // Two collections double the merged list — cap it to the usual rerank pool.
  results = results.slice(0, Math.max(poolSize, topK));
  results = doRerank ? await rerankPool(args.query, results, topK) : results.slice(0, topK);
  results = demoteFigureCaptionChunks(results);
  return { results, mpnKey, mpnFiltered };
}

/**
 * Chunks that are mostly figure captions ("Figure 10: ATA00A18-L Efficiency
 * Versus Output Current Curve") match a spec question word for word but hold
 * no values — the numbers live in the plot image. The cross-encoder ranked
 * them above the table row with the actual value; move them after the
 * data-bearing chunks (order otherwise kept). RAG_DEMOTE_FIGURE_CAPTIONS=0 disables.
 */
export function isFigureCaptionChunk(text = "") {
  const lines = String(text || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^\[.*\]$/.test(l)); // chunk header
  if (lines.length < 2) return false;
  const captions = lines.filter((l) => /^(figure|fig\.)\s*\d+/i.test(l)).length;
  const hasData = lines.some((l) => l.includes(" | ") && /\d/.test(l));
  return !hasData && captions / lines.length >= 0.3 && captions >= 2;
}

function demoteFigureCaptionChunks(rows = []) {
  if (/^(0|false|off|no)$/i.test(String(process.env.RAG_DEMOTE_FIGURE_CAPTIONS ?? "1").trim())) return rows;
  const data = [];
  const captions = [];
  for (const r of rows) (isFigureCaptionChunk(r?.text) ? captions : data).push(r);
  return captions.length && data.length ? [...data, ...captions] : rows;
}

/**
 * All chunks of the given documents (whole-datasheet evidence pass), in the
 * row shape the retrieval layer uses ({ chunk_id, text, metadata }).
 */
export async function loadDocumentRowsMilvus(documentIds = [], { collection, target } = {}) {
  const ids = [...new Set(documentIds.filter(Boolean))];
  if (!ids.length) return [];
  const { client, cfg } = deps(target);
  const rows = await queryAll(
    client,
    targetCollections(collection, cfg),
    `document_id in [${ids.map(exprString).join(", ")}]`,
    OUTPUT_FIELDS,
    16384
  );
  return rows.map(milvusRowToChunkRow);
}

/**
 * The opening chunks of each document (title, "Features", "Description") —
 * where a datasheet states WHAT the device is. Used to decide device class from
 * the document's own identity instead of term counts in whichever chunks a
 * query happened to hit (a charger datasheet mentions "MOSFET" in every
 * section; its first page says "battery charger").
 * @returns {Promise<Map<string, string>>} document_id → identity text
 */
export async function loadDocumentIdentityTextMilvus(documentIds = [], { collection, chunks = 2, target } = {}) {
  const ids = [...new Set(documentIds.filter(Boolean))].slice(0, 100);
  const out = new Map();
  if (!ids.length) return out;
  const { client, cfg } = deps(target);
  const rows = await queryAll(
    client,
    targetCollections(collection, cfg),
    // Page 1 (Features / Applications / Description on most datasheets), plus
    // the first chunks for documents whose page 1 is a cover or diagram.
    `document_id in [${ids.map(exprString).join(", ")}] and (page <= 1 or chunk_index < ${Math.max(1, chunks | 0)})`,
    ["chunk_id", "document_id", "chunk_index", "text"],
    16384
  );
  rows.sort((a, b) => (a.chunk_index | 0) - (b.chunk_index | 0));
  for (const r of rows) out.set(r.document_id, `${out.get(r.document_id) || ""}\n${r.text || ""}`.trim());
  return out;
}

/** Documents that list a part (normalised key) in their MPN set, most chunks first. */
export async function findDocumentIdsByMpnMilvus(token = "", { collection, maxDocs = 2, target } = {}) {
  const key = normalizePartKey(token);
  if (key.length < 3) return [];
  const { client, cfg } = deps(target);
  const rows = await queryAll(
    client,
    targetCollections(collection, cfg),
    `array_contains(mpns, ${exprString(key)}) or array_contains(chunk_mpns, ${exprString(key)})`,
    ["chunk_id", "document_id"],
    2000
  );
  const counts = new Map();
  for (const r of rows) counts.set(r.document_id, (counts.get(r.document_id) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxDocs).map(([id]) => id);
}

export function milvusRowToChunkRow(r) {
  return {
    chunk_id: r.chunk_id,
    text: r.text || "",
    metadata: {
      documentId: r.document_id,
      productName: r.product_name || null,
      productGeneric: r.product_generic || null,
      series: r.product_generic || null,
      manufacturer: r.manufacturer || null,
      manufacturerKey: r.manufacturer_key || null,
      section: r.section || null,
      sectionPath: r.section_path || null,
      page: r.page ?? null,
      pageEnd: r.page_end ?? null,
      chunkIndex: r.chunk_index ?? null,
      isTable: Boolean(r.is_table),
      contentType: r.content_type || null,
      datasheetUrl: r.datasheet_url || null,
      documentParts: r.document_parts || null,
    },
  };
}

async function runGolden(file, target) {
  const golden = JSON.parse(await fs.readFile(file, "utf8"));
  let pass = 0;
  for (const g of golden) {
    const { results, mpnFiltered } = await searchDatasheetChunks({ query: g.query, mpn: g.mpn, topK: g.topK || 8, target });
    const re = new RegExp(g.mustMatch, "m");
    const rank = results.findIndex((r) => re.test(r.text) && (!g.sourceFileId || (r.source_file_ids || []).includes(g.sourceFileId)));
    const ok = rank >= 0 && rank < (g.maxRank || 5);
    if (ok) pass += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  rank=${rank < 0 ? "-" : rank + 1}  mpnFilter=${mpnFiltered}  ${g.name}`);
    if (!ok) results.slice(0, 3).forEach((r, i) => console.log(`        ${i + 1}. p${r.page} ${r.content_type} ${r.section_path?.slice(0, 70)}`));
  }
  console.log(`\n${pass}/${golden.length} golden queries passed`);
  if (pass < golden.length) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const tIdx = args.indexOf("--target");
  const target = tIdx >= 0 ? args.splice(tIdx, 2)[1] : undefined;
  (async () => {
    if (args[0] === "--golden") return runGolden(args[1] ? path.resolve(args[1]) : path.join(here, "goldenQueries.json"), target);
    const mpnIdx = args.indexOf("--mpn");
    const mpn = mpnIdx >= 0 ? args[mpnIdx + 1] : undefined;
    const query = args.filter((a, i) => !a.startsWith("--") && !(mpnIdx >= 0 && i === mpnIdx + 1)).join(" ");
    const { results, mpnKey, mpnFiltered } = await searchDatasheetChunks({ query, mpn, target });
    console.log(`query="${query}" mpn=${mpnKey} mpnFiltered=${mpnFiltered}`);
    results.forEach((r, i) => {
      console.log(`\n#${i + 1} ${r.product_name || r.product_generic} p${r.page} [${r.content_type}${r.is_table ? ", table" : ""}] ${r.section_path}`);
      console.log(r.text.slice(0, 600));
    });
  })().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

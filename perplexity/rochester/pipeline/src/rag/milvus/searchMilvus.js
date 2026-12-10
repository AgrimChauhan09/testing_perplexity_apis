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
  "pipeline_version",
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
    let cfg = loadMilvusConfig(process.env, { target: key });
    // Same model + dtype as the ingest (v2EmbedderEnv) — query and document
    // vectors must come from identical weights.
    if (!sharedEmbedder) sharedEmbedder = createEmbedder(v2EmbedderEnv());
    let client = new ZillizClient(cfg);
    // Rochester datasheets that did not fit on the Rochester cluster live on the AE
    // cluster (rochester_datasheet_chunks_extra_v2). ROCHESTER_EXTRA_SEARCH=1 adds that
    // collection to every Rochester search / lookup; calls are routed by collection name.
    if (key === "rochester" && String(process.env.ROCHESTER_EXTRA_SEARCH || "") === "1") {
      try {
        const extra = loadMilvusConfig(process.env, { target: "rochester_extra" });
        const extraClient = new ZillizClient(extra);
        const byCollection = new Map(extra.collections.map((c) => [c, extraClient]));
        client = routingClient(client, byCollection);
        cfg = { ...cfg, collections: [...new Set([...(cfg.collections?.length ? cfg.collections : [cfg.collection]), ...extra.collections])] };
      } catch (err) {
        console.warn("[milvus] rochester_extra collection not added:", err?.message || err);
      }
    }
    shared.set(key, { cfg, client, embedder: sharedEmbedder });
  }
  return shared.get(key);
}

/** A client that sends hybridSearch / query to the cluster that holds the collection. */
function routingClient(base, byCollection) {
  const pick = (name) => byCollection.get(name) || base;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "hybridSearch") return (args = {}) => pick(args.collectionName).hybridSearch(args);
      if (prop === "search") return (args = {}) => pick(args.collectionName).search(args);
      if (prop === "query") return (collection, ...rest) => pick(collection).query(collection, ...rest);
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** Collections to read: an explicit `collection` arg wins, else every search collection. */
function targetCollections(collection, cfg) {
  if (collection) return [collection];
  return cfg.collections?.length ? cfg.collections : [cfg.collection];
}

// A Milvus REST query returns at most 16384 rows (offset + limit), with no cursor.
const QUERY_CAP = 16384;
const HEX = "0123456789abcdef".split("");

/**
 * Every row matching `filter`, past the 16384-row cap: the query is split on the first
 * hex characters of document_id (sha256), and a shard that still fills the cap is split
 * again. listDocumentsMilvus stopped at 16384 documents per collection while
 * datasheet_chunks_all_v2 already held more, and the corpus is heading to ~50k PDFs.
 */
async function queryAllSharded(client, collections, filter, fields, prefix = "", depth = 0) {
  const scoped = prefix ? `(${filter}) and document_id like ${exprString(`${prefix}%`)}` : filter;
  const rows = await queryAll(client, collections, scoped, fields, QUERY_CAP);
  const perCollection = new Map();
  for (const r of rows) perCollection.set(r.collection, (perCollection.get(r.collection) || 0) + 1);
  const full = [...perCollection.values()].some((n) => n >= QUERY_CAP);
  if (!full || depth >= 3) return rows;
  const parts = [];
  for (const h of HEX) parts.push(...(await queryAllSharded(client, collections, filter, fields, prefix + h, depth + 1)));
  return parts;
}

/**
 * Rows whose text contains `p` (infix LIKE). LIKE has no ranking: Milvus returns the
 * first `limit` matches it meets, and in a growing corpus those are often other
 * documents' cross-reference lists. The part's own document names it on its opening
 * chunks and in ordering / spec tables, so those rows are read first (own cap) and
 * merged ahead of the plain match.
 */
async function textLikeRows(client, collections, p, fields, limit) {
  const like = `text like ${exprString(`%${p}%`)}`;
  const [own, any] = await Promise.all([
    queryAll(client, collections, `${like} and (chunk_index < 3 or content_type == "ordering" or is_table == true)`, fields, limit),
    queryAll(client, collections, like, fields, limit),
  ]);
  const seen = new Set();
  return [...own, ...any].filter((r) => {
    const k = r.chunk_id || `${r.document_id}|${r.page}|${String(r.text || "").slice(0, 80)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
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
  // one key, or a list (AE site pages + product pages in one search)
  if (Array.isArray(manufacturerKey) && manufacturerKey.length) parts.push(`manufacturer_key in [${manufacturerKey.map(exprString).join(", ")}]`);
  else if (manufacturerKey && !Array.isArray(manufacturerKey)) parts.push(`manufacturer_key == ${exprString(manufacturerKey)}`);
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

function selectedPdfFilter(pdf) {
  const name = pdf.filename;
  const names = [...new Set([name, name.toLowerCase(), name.toUpperCase(),
    name.toUpperCase().replace(/\.PDF$/, ".pdf")])];
  const paths = pdf.url ? [pdf.url] : names.map((variant) => `%/${encodeURIComponent(variant)}`);
  const matches = paths.flatMap((p) => [
    pdf.url ? `datasheet_url == ${exprString(p)}` : `datasheet_url like ${exprString(p)}`,
    ...["?", "#"].map((suffix) => `datasheet_url like ${exprString(`${p}${suffix}%`)}`),
  ]);
  const page = Number(pdf.page);
  const pageFilter = Number.isSafeInteger(page) && page > 0
    ? `page <= ${page} and (page_end >= ${page} or page == ${page})`
    : "";
  return [`(${matches.join(" or ")})`, pageFilter].filter(Boolean).join(" and ");
}

function matchesSelectedPdf(row, pdf) {
  try {
    const page = Number(pdf.page);
    if (Number.isSafeInteger(page) && page > 0 &&
      (Number(row.page) > page || Math.max(Number(row.page) || 0, Number(row.page_end) || 0) < page)) return false;
    const url = new URL(row.datasheet_url);
    return pdf.url
      ? url.origin + url.pathname === pdf.url
      : decodeURIComponent(url.pathname.split("/").at(-1)).toLowerCase() === pdf.filename.toLowerCase();
  } catch {
    return false;
  }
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
  const pdf = args.pdf;
  const requested = pdf || args.mpn === null ? "" : args.mpn || pickQueryPart(args.query || "");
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
        if (filter === null) return [];
        const scoped = args.specTableOnly ? [filter, "is_table == true"].filter(Boolean).join(" and ") : filter;
        return runOne(c, scoped);
      })
    );
    const rows = lists.flat();
    const evidence = args.specTableOnly
      ? rows.filter((r) => r.is_table && /^https?:\/\//i.test(r.datasheet_url || "") &&
        /\b(?:min(?:imum)?|typ(?:ical)?|max(?:imum)?)\.?\s*(?:\||$)/im.test(r.text || ""))
      : rows;
    const merged = evidence.sort((a, b) => (Number(b.distance) || 0) - (Number(a.distance) || 0));
    return collapseIdenticalText(merged);
  };

  let mpnFiltered = false;
  let results = [];
  // args.documentIds: the caller already resolved which documents describe the
  // product (Advanced Energy model → its datasheet / TRN via the crawler
  // mapping). Scope the search to them instead of guessing from the MPN.
  const scopedIds = Array.isArray(args.documentIds) ? [...new Set(args.documentIds.filter(Boolean).map(String))].slice(0, 50) : [];
  if (pdf) {
    const base = buildFilter({ ...args, mpnKey: null });
    const scope = selectedPdfFilter(pdf);
    results = await run(async () => [base, scope].filter(Boolean).join(" and "));
    results = results.filter((row) => matchesSelectedPdf(row, pdf));
  } else if (scopedIds.length) {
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
  if (!pdf && !args.specTableOnly && results.length < Math.min(3, topK)) {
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
/** Descriptive file stem of a datasheet URL: ".../assetdocs/varistors-tmov-datasheet?assetguid=…" → "varistors-tmov-datasheet". */
export function datasheetUrlStem(url = "") {
  const raw = String(url || "").replace(/&amp;/g, "&");
  try {
    const u = new URL(raw);
    const fname = u.searchParams.get("filename");
    const base = fname || decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() || "");
    return base.replace(/\.pdf$/i, "").toLowerCase();
  } catch {
    return raw.split(/[/?#]/).filter(Boolean).pop()?.replace(/\.pdf$/i, "").toLowerCase() || "";
  }
}

/**
 * One row per indexed document (its first chunk): the document index the server
 * otherwise read from a crawler mapping file — built from Milvus itself, so the
 * deploy (no mapping file) and local runs see the same documents.
 */
/**
 * Chunks on the first pages whose text contains every phrase (infix LIKE), across the whole
 * corpus (sharded past the 16384-row cap). For corpus audits / re-ingest selection, not
 * for answering.
 */
export async function findOpeningPageChunksMilvus(phrases = [], { collection, target, maxPage = 2 } = {}) {
  const list = phrases.map((p) => String(p || "").trim()).filter((p) => p.length >= 3 && !/["\\%_]/.test(p));
  if (!list.length) return [];
  const { client, cfg } = deps(target);
  const filter = [`page <= ${Math.max(1, maxPage | 0)}`, ...list.map((p) => `text like ${exprString(`%${p}%`)}`)].join(" and ");
  return queryAllSharded(client, targetCollections(collection, cfg), filter, ["chunk_id", "document_id", "page", "datasheet_url", "product_name", "manufacturer", "text"]);
}

export async function listDocumentsMilvus({ collection, target } = {}) {
  const { client, cfg } = deps(target);
  const rows = await queryAllSharded(
    client,
    targetCollections(collection, cfg),
    "chunk_index == 0",
    ["document_id", "datasheet_url", "product_url", "product_name", "product_generic", "manufacturer", "document_parts"]
  );
  const byDoc = new Map();
  for (const r of rows) {
    if (!r.document_id || byDoc.has(r.document_id)) continue;
    byDoc.set(r.document_id, {
      documentId: r.document_id,
      datasheetUrl: r.datasheet_url || "",
      productUrl: r.product_url || "",
      productName: r.product_name || "",
      productGeneric: r.product_generic || "",
      documentParts: Array.isArray(r.document_parts) ? r.document_parts : String(r.document_parts || "").split(/[,;\s]+/).filter(Boolean),
      title: String(r.product_name || r.product_generic || "").trim(),
      stem: datasheetUrlStem(r.datasheet_url),
    });
  }
  return [...byDoc.values()];
}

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

/**
 * Full rows of each document's opening chunks (features list / description) in
 * the searchDatasheetChunks row shape, ordered by document then chunk.
 */
export async function loadDocumentHeadRowsMilvus(documentIds = [], { collection, chunks = 4, target } = {}) {
  const ids = [...new Set(documentIds.filter(Boolean))].slice(0, 20);
  if (!ids.length) return [];
  const { client, cfg } = deps(target);
  const rows = await queryAll(
    client,
    targetCollections(collection, cfg),
    `document_id in [${ids.map(exprString).join(", ")}] and chunk_index < ${Math.max(1, chunks | 0)}`,
    OUTPUT_FIELDS,
    1000
  );
  const order = new Map(ids.map((id, i) => [id, i]));
  return rows.sort((a, b) => order.get(a.document_id) - order.get(b.document_id) || (a.chunk_index | 0) - (b.chunk_index | 0));
}

/** Documents that list a part (normalised key) in their MPN set, most chunks first. */
export async function findDocumentIdsByMpnMilvus(token = "", { collection, maxDocs = 2, target } = {}) {
  const key = normalizePartKey(token);
  if (key.length < 3) return [];
  const { client, cfg } = deps(target);
  const collections = targetCollections(collection, cfg);
  // Documents whose own MPN set (repeated on every chunk; read once via chunk 0) lists the
  // part come first. Counting arbitrary chunk rows capped at 2000 let cross-reference
  // mentions in other documents fill the cap once the corpus grew.
  const owners = await queryAll(client, collections, `array_contains(mpns, ${exprString(key)}) and chunk_index == 0`, ["document_id"], QUERY_CAP);
  const ownerIds = [...new Set(owners.map((r) => r.document_id).filter(Boolean))];
  const rows = await queryAll(
    client,
    collections,
    ownerIds.length && ownerIds.length <= 200
      ? `document_id in [${ownerIds.map(exprString).join(", ")}] and (array_contains(mpns, ${exprString(key)}) or array_contains(chunk_mpns, ${exprString(key)}))`
      : `array_contains(mpns, ${exprString(key)}) or array_contains(chunk_mpns, ${exprString(key)})`,
    ["chunk_id", "document_id"],
    ownerIds.length && ownerIds.length <= 200 ? 8000 : 2000
  );
  const counts = new Map();
  for (const r of rows) counts.set(r.document_id, (counts.get(r.document_id) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxDocs).map(([id]) => id);
}

/**
 * Documents whose MPN set holds ANY of the given keys (family siblings such as
 * 80C196NT / 83C196NT for 87C196NT), one row per document.
 * @returns {Promise<Array<{documentId: string, productName: string, productGeneric: string, mpns: string[]}>>}
 */
export async function findDocumentsByMpnKeysMilvus(keys = [], { collection, target, maxDocs = 20 } = {}) {
  const list = [...new Set(keys.map(normalizePartKey).filter((k) => k.length >= 3))].slice(0, 200);
  if (!list.length) return [];
  const { client, cfg } = deps(target);
  const rows = await queryAll(
    client,
    targetCollections(collection, cfg),
    `array_contains_any(mpns, [${list.map(exprString).join(", ")}]) and chunk_index < 2`,
    ["chunk_id", "document_id", "product_name", "product_generic", "mpns"],
    4000
  );
  const byDoc = new Map();
  for (const r of rows) {
    if (byDoc.has(r.document_id)) continue;
    byDoc.set(r.document_id, {
      documentId: r.document_id,
      productName: r.product_name || "",
      productGeneric: r.product_generic || "",
      mpns: Array.isArray(r.mpns) ? r.mpns : [],
    });
  }
  return [...byDoc.values()].slice(0, maxDocs);
}

/**
 * Documents whose chunk TEXT contains the exact part number (table rows: most
 * per-part MPNs are not in the mpns arrays). Infix LIKE + a token-boundary check.
 * @returns {Promise<Array<{documentId: string, pages: number[], hits: number}>>}
 */
export async function findPartTextHitsMilvus(part = "", { collection, target, limit } = {}) {
  const p = String(part || "").trim();
  if (p.length < 3 || !/^[A-Za-z0-9][A-Za-z0-9\-/#.+]*$/.test(p)) return [];
  // Short names ("MDM") are inside many longer tokens ("MDMA…"): read more rows
  // so the token-boundary check still sees the real hits.
  limit = limit || (p.length <= 5 ? 400 : 80);
  const { client, cfg } = deps(target);
  const rows = await textLikeRows(client, targetCollections(collection, cfg), p, ["chunk_id", "document_id", "page", "text", "datasheet_url", "product_name"], limit);
  const esc = p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const re = new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, "i");
  const byDoc = new Map();
  for (const r of rows) {
    if (!re.test(String(r.text || ""))) continue;
    // datasheetUrl / productName come straight from the chunk: callers need no mapping file.
    const d = byDoc.get(r.document_id) || {
      documentId: r.document_id,
      datasheetUrl: r.datasheet_url || "",
      productName: r.product_name || "",
      pages: new Set(),
      hits: 0,
    };
    d.hits += 1;
    if (Number(r.page) > 0) d.pages.add(Number(r.page));
    byDoc.set(r.document_id, d);
  }
  return [...byDoc.values()].sort((a, b) => b.hits - a.hits).map((d) => ({ ...d, pages: [...d.pages].sort((a, b) => a - b) }));
}

/**
 * Chunks whose text contains every value ("275", "350") — parametric selection
 * ("varistor 275 V AC, 350 V DC"): vector search finds similar tables, not the
 * row with those numbers. Raw Milvus rows (same fields as a vector search hit).
 */
export async function findChunksContainingAllMilvus(values = [], { collection, target, limit = 300, documentIds = [] } = {}) {
  const vals = [...new Set(values.map((v) => String(v).trim()).filter((v) => /^[0-9][0-9.]*$/.test(v)))];
  if (vals.length < 2) return [];
  const { client, cfg } = deps(target);
  // Scope to the asked product type's documents when given: short values ("2", "60")
  // are in thousands of chunks and the row would not be in the first `limit` hits.
  const ids = [...new Set(documentIds.filter(Boolean).map(String))].slice(0, 400);
  const scope = ids.length ? `document_id in [${ids.map(exprString).join(", ")}] and ` : "";
  const filter = scope + vals.map((v) => `text like ${exprString(`%${v}%`)}`).join(" and ");
  return queryAll(client, targetCollections(collection, cfg), filter, OUTPUT_FIELDS, limit);
}

/**
 * Chunks of the given documents whose text holds an exact identifier ("P19", "CCB1",
 * "WDE", "0AH", "TCK") as a whole token. Vector / BM25 search splits or ignores such
 * codes, so a pin-map row or register table never ranked. Raw rows (search-hit shape).
 */
export async function findChunksWithTokenMilvus(token = "", documentIds = [], { collection, target, limit = 60 } = {}) {
  const t = String(token || "").trim();
  const ids = [...new Set(documentIds.filter(Boolean).map(String))].slice(0, 20);
  if (t.length < 2 || !ids.length || /["\\%_]/.test(t)) return [];
  const { client, cfg } = deps(target);
  const filter = `document_id in [${ids.map(exprString).join(", ")}] and text like ${exprString(`%${t}%`)}`;
  const rows = await queryAll(client, targetCollections(collection, cfg), filter, OUTPUT_FIELDS, limit);
  const esc = t.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const re = new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`);
  return rows.filter((r) => re.test(String(r.text || "")));
}

/**
 * Relevance of each candidate document to a free-text request ("2 terminal temp
 * sensors"), scoped to those documents only — an unscoped search over 1M chunks
 * returns the "temperature sensor" section of every MCU / ADC datasheet. One
 * embedding; dense (cosine) and BM25 searched separately per batch of document ids —
 * their raw scores are comparable across batches — then one global RRF over the
 * documents' best ranks in each list.
 * @returns {Promise<Map<string, { score: number, rank: number, text: string, page: number|null }>>}
 *   score in (0, 1], 1 = the best document; rank 1 = best.
 */
export async function rankDocumentsByQueryMilvus(query = "", documentIds = [], { collection, target, batch = 300, maxDocs = 1200, perBatch = 200 } = {}) {
  const out = new Map();
  const ids = [...new Set(documentIds.filter(Boolean).map(String))].slice(0, maxDocs);
  if (!String(query || "").trim() || !ids.length) return out;
  const { client, embedder, cfg } = deps(target);
  const dense = await embedder.embedQuery(query);
  const base = `content_type not in [${NON_EVIDENCE_CONTENT_TYPES.map(exprString).join(", ")}]`;
  const jobs = { dense: [], sparse: [] };
  for (let i = 0; i < ids.length; i += batch) {
    const filter = `${base} and document_id in [${ids.slice(i, i + batch).map(exprString).join(", ")}]`;
    for (const c of targetCollections(collection, cfg)) {
      for (const [kind, data] of [["dense", dense], ["sparse", query]]) {
        jobs[kind].push(
          client
            .search({ collectionName: c, data: [data], annsField: kind, limit: perBatch, filter, outputFields: ["document_id", "text", "page"] })
            .catch((err) => {
              console.warn(`[milvus] document ranking (${kind}) on ${c} failed:`, err?.message || err);
              return [];
            })
        );
      }
    }
  }
  // Best chunk per document in each list, ranked globally → RRF.
  const evidence = new Map();
  const fused = new Map();
  for (const kind of ["dense", "sparse"]) {
    const best = new Map();
    for (const r of (await Promise.all(jobs[kind])).flat()) {
      const d = Number(r.distance) || 0;
      if (!best.has(r.document_id) || d > best.get(r.document_id).d) best.set(r.document_id, { d, r });
    }
    [...best.entries()]
      .sort((a, b) => b[1].d - a[1].d)
      .forEach(([id, { r }], i) => {
        fused.set(id, (fused.get(id) || 0) + 1 / (60 + i + 1));
        if (!evidence.has(id) || kind === "sparse") evidence.set(id, r);
      });
  }
  const ranked = [...fused.entries()].sort((a, b) => b[1] - a[1]);
  const top = ranked[0]?.[1] || 1;
  ranked.forEach(([id, s], i) => {
    const r = evidence.get(id) || {};
    out.set(id, { score: s / top, rank: i + 1, text: String(r.text || "").replace(/\s+/g, " ").trim().slice(0, 160), page: r.page ?? null });
  });
  return out;
}

/** Document ids (within documentIds when given) whose chunk text contains any of the phrases. */
export async function findDocumentsWithTextMilvus(phrases = [], { collection, target, documentIds = [], limit = 2000 } = {}) {
  const ps = [...new Set(phrases.map((p) => String(p || "").trim()).filter((p) => p.length >= 2))];
  if (!ps.length) return [];
  const { client, cfg } = deps(target);
  const ids = [...new Set(documentIds.filter(Boolean).map(String))].slice(0, 400);
  const scope = ids.length ? `document_id in [${ids.map(exprString).join(", ")}] and ` : "";
  const filter = `${scope}(${ps.map((p) => `text like ${exprString(`%${p}%`)}`).join(" or ")})`;
  const rows = await queryAll(client, targetCollections(collection, cfg), filter, ["chunk_id", "document_id"], limit);
  return [...new Set(rows.map((r) => r.document_id))];
}

/** Text lines (table rows) that contain the exact part number, from any indexed chunk. */
export async function findPartTextLinesMilvus(part = "", { collection, target, maxLines = 6 } = {}) {
  const p = String(part || "").trim();
  if (p.length < 4 || !/^[A-Za-z0-9][A-Za-z0-9\-/#.+]*$/.test(p)) return [];
  const { client, cfg } = deps(target);
  const rows = await textLikeRows(client, targetCollections(collection, cfg), p, ["chunk_id", "document_id", "page", "product_name", "text"], p.length <= 5 ? 400 : 80);
  const esc = p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const re = new RegExp(`(?<![A-Za-z0-9.])${esc}(?![A-Za-z0-9])`, "i");
  const out = [];
  for (const r of rows) {
    for (const line of String(r.text || "").split("\n")) {
      if (re.test(line) && line.includes("|") && !out.some((o) => o.line === line)) out.push({ line, page: r.page, product: r.product_name, documentId: r.document_id });
      if (out.length >= maxLines) return out;
    }
  }
  return out;
}

const splitCells = (line) => {
  const cells = String(line).split("|").map((c) => c.trim());
  return cells;
};
const isValueCell = (c) => /^[±+~<>≤≥-]?\s*\d+(?:[.,]\d+)?(?:\s*[-–/+]\s*\d+(?:[.,]\d+)?)*\s*(?:%|[a-zµμΩ°/ ()]{0,8})$/i.test(c);
const isIdentifierCell = (c) => /^[A-Za-z0-9][A-Za-z0-9\-/#.+]{2,}$/.test(c) && /\d/.test(c) && /[A-Za-z]/.test(c) && !isValueCell(c);

/**
 * The table row of a part plus its column labels: [{ line, cells, labels, page,
 * product, documentId }]. Multi-line headers ("LITTELFUSE | LITTELFUSE ORDERING" /
 * "LITTELFUSE CATALOG | …" / "NUMBER | NUMBER") are joined column-wise when they
 * have the row's cell count. labels[k] = "" when the header could not be aligned.
 */
export async function findPartTableRowsMilvus(part = "", { collection, target, maxRows = 4 } = {}) {
  const p = String(part || "").trim();
  if (p.length < 4 || !/^[A-Za-z0-9][A-Za-z0-9\-/#.+]*$/.test(p)) return [];
  const { client, cfg } = deps(target);
  const rows = await textLikeRows(client, targetCollections(collection, cfg), p, ["chunk_id", "document_id", "page", "product_name", "text"], p.length <= 5 ? 400 : 80);
  const esc = p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const re = new RegExp(`(?<![A-Za-z0-9.])${esc}(?![A-Za-z0-9])`, "i");
  const out = [];
  for (const r of rows) {
    const lines = String(r.text || "").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes("|") || !re.test(line) || /^\s*\[/.test(line)) continue; // "[X datasheet | …]" chunk title
      const cells = splitCells(line);
      if (!cells.some((c) => re.test(c) && c.length <= p.length + 12)) continue;
      const exact = cells.some((c) => c.toLowerCase() === p.toLowerCase());
      // walk up: skip sibling data rows, collect the header block above them
      const header = [];
      let j = i - 1;
      while (j >= 0 && lines[j].includes("|") && splitCells(lines[j]).some(isValueCell) && splitCells(lines[j]).some(isIdentifierCell)) j -= 1;
      while (j >= 0 && lines[j].includes("|") && header.length < 5) {
        const hc = splitCells(lines[j]);
        if (hc.filter(isValueCell).length > hc.length / 2) break;
        header.unshift(hc);
        j -= 1;
      }
      const aligned = header.filter((h) => h.length === cells.length);
      const labels = cells.map((_, k) => [...new Set(aligned.map((h) => h[k]).filter(Boolean))].join(" ").replace(/\s+/g, " ").trim());
      const labelled =
        labels.filter((l) => /catalog|order|marking|branding|part\s*(?:number|no)/i.test(l)).length * 10 + labels.filter(Boolean).length;
      out.push({ line, cells, labels, page: r.page, product: r.product_name, documentId: r.document_id, exact, labelled });
    }
  }
  // exact part cell first ("SMCJ15A" over "SMCJ15A-HR"), then rows whose columns are labelled
  return out.sort((a, b) => Number(b.exact) - Number(a.exact) || b.labelled - a.labelled).slice(0, maxRows);
}

/** Lines of one document that contain the given text (e.g. a row's value cells "Single | 10 | 3% | 440 | 50/60"). */
export async function findDocumentLinesWithTextMilvus(documentId = "", needle = "", { collection, target, limit = 40 } = {}) {
  if (!documentId || String(needle).trim().length < 6) return [];
  const { client, cfg } = deps(target);
  const rows = await queryAll(
    client,
    targetCollections(collection, cfg),
    `document_id == ${exprString(documentId)} and text like ${exprString(`%${needle}%`)}`,
    ["text", "page"],
    limit
  );
  const out = [];
  for (const r of rows) for (const line of String(r.text || "").split("\n")) if (line.includes(needle) && !out.includes(line)) out.push(line);
  return out;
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

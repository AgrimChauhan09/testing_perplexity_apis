/**
 * Whole-datasheet second pass + evidence coverage.
 *
 * When the global top-K for a named part does not contain what the user asked
 * (e.g. "supply voltage range"), search ONLY inside that part's datasheet(s)
 * instead of giving up or jumping to web search. Bounded by one document, so
 * global top-K never grows.
 */
import { normalizePartKey, metadataMatchesPart } from "../partNumbers.js";
import { loadChunkCorpus, rowToHit, isChunkCorpusAvailable } from "./chunkCorpus.js";
import { tokenizeForSearch } from "./tokenize.js";

const K1 = 1.2;
const B = 0.75;

/** Tokens that carry no information about WHAT was asked. */
const NON_NEED_TOKENS = new Set(
  (
    "datasheet datasheets data sheet pdf the a an of for to in on and or is are what which how does do it its " +
    "this that with from by per about tell me give show please part device chip mpn rochester " +
    "come comes options available have has get use used cite official many much total number exact names"
  ).split(" ")
);

function documentPartsOf(md = {}) {
  return String(md.documentParts || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * A part belongs to a document when catalogue metadata matches it, or it is a
 * documented base/orderable part number of that datasheet.
 */
export function documentCoversPart(md = {}, part = "") {
  const req = normalizePartKey(part);
  if (!req || req.length < 4) return false;
  if (metadataMatchesPart(md, part)) return true;
  return documentPartsOf(md).some((p) => normalizePartKey(p) === req);
}

/** Need terms = query tokens minus the part number and meta words. */
export function needTermsFromQuery(query = "", part = "") {
  const partKey = normalizePartKey(part);
  return [
    ...new Set(
      tokenizeForSearch(query).filter((t) => {
        if (NON_NEED_TOKENS.has(t)) return false;
        const k = normalizePartKey(t);
        if (partKey && (k === partKey || (k.length >= 5 && (partKey.startsWith(k) || k.startsWith(partKey))))) {
          return false;
        }
        // Fragments of the part number ("14528" from MC14528B) are not information needs.
        if (partKey && k.length >= 2 && /\d/.test(k) && partKey.includes(k)) return false;
        return t.length >= 2;
      })
    ),
  ];
}

/** "features" -> "feature", "timers" -> "timer" (BM25 tokens must agree). */
function singular(t = "") {
  return t.length > 3 && /[a-z]s$/.test(t) && !/ss$/.test(t) ? t.slice(0, -1) : t;
}

function stem(t) {
  return t.replace(/(ies|es|s)$/i, "");
}

const CONTEXT_HEADER_RE = /^\[Datasheet: [^\]\n]*\]\n/;

function termIn(body, t) {
  const lower = t.toLowerCase();
  return body.includes(lower) || body.includes(stem(lower));
}

/**
 * Which need terms the evidence supports. Measured per chunk BODY (the identity
 * header is excluded) and requires the terms to co-occur in one chunk: a
 * pointer sentence on page 1 ("ordering and shipping information in the package
 * section") must not count as having retrieved the ordering table itself.
 */
export function evidenceCoverage(hits = [], needTerms = []) {
  const terms = [...new Set(needTerms)].filter(Boolean);
  if (!terms.length) return { needTerms: [], matched: [], missing: [], ratio: 1, covered: true };
  let best = [];
  for (const h of hits) {
    const body = String(h.text || "").replace(CONTEXT_HEADER_RE, "").toLowerCase();
    const inChunk = terms.filter((t) => termIn(body, t));
    if (inChunk.length > best.length) best = inChunk;
  }
  const missing = terms.filter((t) => !best.includes(t));
  const ratio = best.length / terms.length;
  const needed = terms.length <= 2 ? terms.length : Math.ceil(terms.length * 0.6);
  // Terms no chunk contains at all. `missing` (co-occurrence in one chunk) drives the
  // whole-datasheet pass; a multi-ask question ("off isolation, bandwidth and flatness")
  // has each ask in its own table row, so only `absent` terms are real evidence gaps.
  const bodies = hits.map((h) => String(h.text || "").replace(CONTEXT_HEADER_RE, "").toLowerCase());
  const absent = missing.filter((t) => !bodies.some((b) => termIn(b, t)));
  return { needTerms: terms, matched: best, missing, absent, ratio, covered: best.length >= needed };
}

/**
 * Per-corpus document index, built once per chunks.jsonl (corpora can hold
 * 200k+ rows, e.g. TI — never spread or rescan them per query).
 * @type {Map<string, Promise<{ byDoc: Map<string, object[]>, docMeta: Map<string, object> }>>}
 */
const docIndexByPath = new Map();

function documentIndex(chunksPath) {
  if (!docIndexByPath.has(chunksPath)) {
    docIndexByPath.set(
      chunksPath,
      (async () => {
        const byDoc = new Map();
        const docMeta = new Map();
        const { rows } = await loadChunkCorpus(chunksPath);
        for (const row of rows) {
          const id = row.metadata?.documentId;
          if (!id) continue;
          let list = byDoc.get(id);
          if (!list) {
            list = [];
            byDoc.set(id, list);
            docMeta.set(id, row.metadata);
          }
          list.push(row);
        }
        return { byDoc, docMeta };
      })()
    );
  }
  return docIndexByPath.get(chunksPath);
}

async function availableIndexes(chunksPaths = []) {
  const out = [];
  for (const p of chunksPaths) {
    if (p && (await isChunkCorpusAvailable(p))) out.push(await documentIndex(p));
  }
  return out;
}

/** documentIds whose chunks belong to the requested part. */
export async function findDocumentsForPart(part = "", chunksPaths = []) {
  const ids = new Set();
  for (const idx of await availableIndexes(chunksPaths)) {
    for (const [id, md] of idx.docMeta) {
      if (!ids.has(id) && documentCoversPart(md, part)) ids.add(id);
    }
  }
  return [...ids];
}

async function rowsForDocuments(documentIds = [], chunksPaths = []) {
  const rows = [];
  for (const idx of await availableIndexes(chunksPaths)) {
    for (const id of documentIds) {
      for (const row of idx.byDoc.get(id) || []) rows.push(row);
    }
  }
  return rows;
}

/**
 * BM25 over the chunks of the given documents only (IDF computed within them,
 * so section-specific words rank the right page of THIS datasheet).
 */
export async function searchWithinDocuments({
  documentIds = [],
  query = "",
  needTerms = [],
  topK = 4,
  chunksPaths = [],
  loadRows = null,
} = {}) {
  if (!documentIds.length) return [];
  const ids = [...new Set(documentIds)];
  let rows = await rowsForDocuments(ids, chunksPaths);
  // Deployed servers do not ship chunks.jsonl — load the document from the store.
  if (!rows.length && typeof loadRows === "function") rows = await loadRows(ids);
  if (!rows.length) return [];
  const qTokens = [...new Set([...needTerms, ...tokenizeForSearch(query)].map((t) => singular(t.toLowerCase())))].filter(
    (t) => !NON_NEED_TOKENS.has(t)
  );
  if (!qTokens.length) return [];

  const docs = rows.map((r) => {
    // Score the body only: every chunk's identity header repeats the part
    // numbers, which would flatten ranking inside a single datasheet.
    const body = String(r.text || "").replace(CONTEXT_HEADER_RE, "");
    const toks = tokenizeForSearch(body).map(singular);
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    return { row: r, tf, len: toks.length, lower: body.toLowerCase() };
  });
  const avgLen = docs.reduce((n, d) => n + d.len, 0) / docs.length || 1;
  const df = new Map();
  for (const t of qTokens) df.set(t, docs.filter((d) => d.tf.has(t)).length);

  const needLower = needTerms.map((t) => t.toLowerCase());
  const phrase = needLower.length >= 2 ? needLower.join(" ") : "";
  const scored = docs.map((d) => {
    let score = 0;
    for (const t of qTokens) {
      const f = d.tf.get(t) || 0;
      if (!f) continue;
      const n = df.get(t) || 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.len) / avgLen)));
    }
    // Reward chunks that contain the asked terms together (e.g. "supply voltage range").
    if (phrase && d.lower.includes(phrase)) score *= 1.6;
    const coveredTerms = needLower.filter((t) => d.lower.includes(t)).length;
    if (needLower.length) score *= 0.6 + 0.4 * (coveredTerms / needLower.length);
    return { d, score };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((s) => rowToHit(s.d.row, { similarity: null, retrievalStage: "document_scoped", documentScore: s.score }));
}

/**
 * Ensure a named-part retrieval contains evidence for the question by also
 * searching inside the part's own datasheet(s). Cheap (cached, one document):
 * adds 2 chunks when global hits already look sufficient, up to `docTopK`
 * when the asked terms are missing.
 */
export async function ensurePartDocumentEvidence({
  hits = [],
  query = "",
  requestedPart = "",
  chunksPaths = [],
  docTopK = 4,
  loadRows = null,
  findDocumentsMentioning = null,
} = {}) {
  const part = String(requestedPart || "").trim();
  const needTerms = needTermsFromQuery(query, part);
  if (part && isFamilyDesignation(part)) {
    return ensureFamilyDesignationEvidence({
      hits,
      query,
      designation: part,
      needTerms,
      chunksPaths,
      docTopK,
      loadRows,
      findDocumentsMentioning,
    });
  }
  const before = evidenceCoverage(hits, needTerms);
  const report = { triggered: false, reason: "", documentIds: [], added: 0, coverageBefore: before };
  if (!part) {
    return { hits, coverage: before, documentScoped: report };
  }

  let documentIds = [
    ...new Set(
      hits
        .filter(
          (h) =>
            documentCoversPart(h.metadata || {}, part) ||
            metadataMatchesPart(h.metadata || {}, part) ||
            // Family designations ("STM32L152xC") are documented in text, not catalogue metadata.
            normalizePartKey(String(h.text || "")).includes(normalizePartKey(part))
        )
        .map((h) => h.documentId || h.metadata?.documentId)
    ),
  ].filter(Boolean);
  if (!documentIds.length) documentIds = await findDocumentsForPart(part, chunksPaths);
  report.triggered = true;
  report.reason = before.covered ? "supplement" : "coverage_gap";
  report.documentIds = documentIds;
  if (!documentIds.length) return { hits, coverage: before, documentScoped: report };

  const docHits = await searchWithinDocuments({
    documentIds,
    query,
    needTerms,
    topK: before.covered ? Math.min(2, docTopK) : docTopK,
    chunksPaths,
    // Remote (store) loading costs seconds on a cold cache: only when the
    // retrieved hits actually miss the asked information.
    loadRows: before.covered ? null : loadRows,
  });
  const seen = new Set(hits.map((h) => h.chunkId));
  const fresh = docHits.filter((h) => !seen.has(h.chunkId));
  report.added = fresh.length;
  // Answering chunks first; keep the original hits after them.
  const merged = [...fresh, ...hits];
  return { hits: merged, coverage: evidenceCoverage(merged, needTerms), documentScoped: report };
}

/**
 * Manufacturer family designation with lowercase "x" placeholders
 * (STM32L152xC, 74HCxx). Not catalogue metadata — documented in datasheet text.
 */
export function isFamilyDesignation(token = "") {
  const t = String(token || "").trim();
  return t.length >= 5 && /[A-Z]/.test(t) && /\d/.test(t) && /x/.test(t) && /^[A-Za-z0-9-]+$/.test(t);
}

/** Local corpus: documents whose chunk text mentions the token, most mentions first. */
async function findDocumentsMentioningLocally(token, chunksPaths, maxDocs = 2) {
  const needle = String(token || "").toLowerCase();
  const counts = new Map();
  for (const idx of await availableIndexes(chunksPaths)) {
    for (const [id, rows] of idx.byDoc) {
      let n = 0;
      for (const r of rows) if (String(r.text || "").toLowerCase().includes(needle)) n++;
      if (n) counts.set(id, (counts.get(id) || 0) + n);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxDocs).map(([id]) => id);
}

async function ensureFamilyDesignationEvidence({
  hits,
  query,
  designation,
  needTerms,
  chunksPaths,
  docTopK,
  loadRows,
  findDocumentsMentioning,
}) {
  const needle = designation.toLowerCase();
  const report = { triggered: true, reason: "family_designation", documentIds: [], added: 0, coverageBefore: evidenceCoverage(hits, needTerms) };
  let documentIds = [
    ...new Set(
      hits.filter((h) => String(h.text || "").toLowerCase().includes(needle)).map((h) => h.documentId || h.metadata?.documentId)
    ),
  ].filter(Boolean);
  if (!documentIds.length) documentIds = await findDocumentsMentioningLocally(designation, chunksPaths);
  if (!documentIds.length && typeof findDocumentsMentioning === "function") {
    documentIds = await findDocumentsMentioning(designation);
  }
  report.documentIds = documentIds;
  // Only evidence from datasheets that document this family is in scope.
  const scoped = hits.filter((h) => documentIds.includes(h.documentId || h.metadata?.documentId));
  if (!documentIds.length) {
    return { hits: scoped, coverage: evidenceCoverage(scoped, needTerms), documentScoped: report };
  }
  const docHits = await searchWithinDocuments({
    documentIds,
    query,
    needTerms,
    topK: docTopK,
    chunksPaths,
    loadRows,
  });
  const seen = new Set(scoped.map((h) => h.chunkId));
  const fresh = docHits.filter((h) => !seen.has(h.chunkId));
  report.added = fresh.length;
  const merged = [...fresh, ...scoped];
  return { hits: merged, coverage: evidenceCoverage(merged, needTerms), documentScoped: report };
}

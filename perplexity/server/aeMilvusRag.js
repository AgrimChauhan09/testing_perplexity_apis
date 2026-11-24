/**
 * Advanced Energy datasheet RAG on Milvus (separate Zilliz cluster + collection
 * `ae_datasheet_chunks_v2`, filled by rochester-product-discovery `npm run ae:*`).
 *
 * Mode per request: payload.ae_retrieval_mode / retrieval_mode
 * ("milvus_rag" | "web"), else env AE_RETRIEVAL_MODE, default "milvus_rag".
 * "milvus_rag" = datasheet chunks from Milvus FIRST, then the usual
 * advancedenergy.com web search results; "web" = web search only (old path).
 */
import fs from "node:fs";

import { extractPartCandidates } from "./partNumbers.js";
import { aeDocumentsForModel } from "./aeConversation.js";
import { currentRagProfile, profileEnv } from "./ragProfile.js";

const RAG_MILVUS_URL = new URL("../../rochester-product-discovery/src/rag/milvus/searchMilvus.js", import.meta.url).href;

let modPromise = null;
function milvusModule() {
  if (!modPromise) modPromise = import(RAG_MILVUS_URL);
  return modPromise;
}

export const AE_RETRIEVAL_MODES = ["milvus_rag", "web"];

export function resolveAeRetrievalMode(requestPayload = {}, env = process.env) {
  const raw = String(
    requestPayload.ae_retrieval_mode ?? requestPayload.retrieval_mode ?? requestPayload.rochester_retrieval_mode ?? env.AE_RETRIEVAL_MODE ?? "milvus_rag"
  )
    .trim()
    .toLowerCase();
  if (["web", "off", "none", "perplexity", "search"].includes(raw)) return "web";
  return "milvus_rag";
}

/**
 * AE model names are often typed with a space ("LCM 300", "NCF 425"); the
 * datasheets print them joined. Join letter-prefix + number pairs so BM25 and
 * the MPN filter see the real token.
 */
export function normalizeAeQuery(query = "") {
  const original = String(query).replace(/\s+/g, " ").trim();
  const joined = joinAeModelNames(original);
  if (joined === original) return original;
  // Keep the user's wording (datasheets print "Trek 610E" spaced too) and add
  // the joined model tokens so BM25 / the MPN filter can match either form.
  const have = new Set(original.toUpperCase().split(/\s+/));
  const extra = joined
    .split(/\s+/)
    .map((t) => t.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter((t) => /[A-Z]{2,}\d/.test(t) && !have.has(t.toUpperCase()));
  return extra.length ? `${original} ${[...new Set(extra)].join(" ")}` : original;
}

function joinAeModelNames(query = "") {
  return String(query)
    // Not when the number continues ("Trek 20/20C-HS", "IGA 6/23", "5.2").
    .replace(/\b([A-Za-z]{2,6})[\s-]+(\d{2,5}[A-Za-z]{0,3})\b(?![/.\d-])/g, (m, a, b) => {
      // Keep ordinary words + numbers ("over 300", "class 2") untouched.
      if (/^(over|under|than|class|type|ip|iec|en|ul|mil|std|vita|at|to|of|for|and|with|up|from|watt|watts|volt|volts|series|model|page)$/i.test(a)) return m;
      return `${a.toUpperCase()}${b.toUpperCase()}`;
    })
    .replace(/\s+/g, " ")
    .trim();
}

// Series names of the ingested AE datasheets (crawler mapping) → exact match
// against the query's words: "TREK 20/20C-HS" → "Trek 20/20C-HS".
// One index per RAG profile (AE series names, Miller part numbers …).
const BRANDS = /^(trek|ultravolt|impac|mikron|luxtron|thyro)\s+/i;
const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const seriesIndexes = new Map();
function aeSeriesIndex(profile = currentRagProfile()) {
  let seriesIndex = seriesIndexes.get(profile.id);
  if (seriesIndex) return seriesIndex;
  seriesIndex = new Map();
  seriesIndexes.set(profile.id, seriesIndex);
  try {
    const rows = JSON.parse(fs.readFileSync(profile.mappingPath, "utf8")).mapping || [];
    for (const r of rows) {
      const name = String(r.series || r.productName || "").trim();
      if (!name) continue;
      // Short or digit-less keys ("a", "hva", "omni") would match ordinary words.
      const add = (k) => {
        if (k.length >= 4 && /\d/.test(k) && !seriesIndex.has(k)) seriesIndex.set(k, name);
      };
      add(keyOf(name));
      add(keyOf(name.replace(BRANDS, ""))); // "610E" for "Trek 610E"
      add(keyOf(name.replace(/\s+series\b.*$/i, ""))); // "Impac IGA 6/23"
      add(keyOf(name.replace(BRANDS, "").replace(/\s+series\b.*$/i, ""))); // "IGA 6/23"
      // SEI: digit-less catalogue series ("CSR", "RMCF", "RNCP") of every shared
      // PDF. 3+ characters only — 2-letter keys ("tr", "sm") would match words.
      for (const s of Array.isArray(r.allSeries) ? r.allSeries : []) {
        const k = keyOf(s);
        if (k.length >= 3 && !seriesIndex.has(k)) seriesIndex.set(k, s);
      }
    }
  } catch (err) {
    console.warn(`[${profile.logTag} RAG] series index unavailable:`, err?.message || err);
  }
  return seriesIndex;
}

/** Catalogue series named in the query (1-4 consecutive words joined), longest match. */
export function aeCatalogSeries(query = "") {
  const index = aeSeriesIndex();
  if (!index.size) return "";
  const words = String(query).split(/\s+/).map(keyOf).filter(Boolean);
  let best = "";
  let bestLen = 0;
  for (let i = 0; i < words.length; i++) {
    let joined = "";
    for (let n = 0; n < 4 && i + n < words.length; n++) {
      joined += words[i + n];
      const hit = index.get(joined);
      if (hit && joined.length > bestLen) {
        best = hit;
        bestLen = joined.length;
      }
    }
  }
  if (best || currentRagProfile().id !== "littelfuse") return best;
  // Littelfuse series datasheets cover parts named series + code
  // ("3425L200/60" → 3425L, "SMCJ15A" → SMCJ): longest series key (>= 4 chars)
  // that starts a query word. Other profiles keep exact matching only.
  for (const w of words) {
    // Part numbers only ("maximum" must not become the MAXI fuse series): the word
    // has a digit, and the series key either has one or is followed by one.
    if (!/\d/.test(w)) continue;
    for (let n = w.length - 1; n >= 4; n--) {
      const key = w.slice(0, n);
      if (!/\d/.test(key) && !/^\d/.test(w.slice(n))) continue;
      const hit = index.get(key);
      if (hit && n > bestLen) {
        best = hit;
        bestLen = n;
        break;
      }
    }
  }
  return best;
}

/** A series name from the query ("LCM300", "MINT1275", "NCF425"), if any. */
export function aeRequestedSeries(query = "") {
  const fromCatalog = aeCatalogSeries(query);
  if (fromCatalog) return fromCatalog;
  const q = normalizeAeQuery(query);
  // Standards / ratings look like model names ("IP67", "EN55032", "UL60950").
  const notSeries = /^(IP|IEC|EN|UL|CSA|MIL|VITA|ISO|CISPR|FCC|CE|RS|USB|PMBUS|DC|AC|AWG|TUV|CB|SEMI|STD|DO|RTCA|IPC|ROHS|REACH|ANSI|ETSI|NEMA)[-\s]?(STD)?[-\s]?\d/i;
  for (const m of q.matchAll(/\b([A-Z]{2,6}\d{2,5}[A-Z]{0,3})\b/g)) {
    if (!notSeries.test(m[1])) return m[1];
  }
  const cand = extractPartCandidates(q, { max: 3 }).find((c) => !notSeries.test(String(c).toUpperCase()));
  return cand || "";
}

function pageLabel(r) {
  const p = Number(r.page);
  const e = Number(r.page_end);
  if (!Number.isFinite(p) || p <= 0) return "";
  return Number.isFinite(e) && e > p ? `pp. ${p}-${e}` : `p. ${p}`;
}

export function isSiteRoot(url = "") {
  try {
    return /^\/?$/.test(new URL(String(url)).pathname);
  } catch {
    return false;
  }
}

/** Milvus row → search-result row (formatSearchResultsBlock / citations shape). */
export function aeMilvusRowToSearchResult(r) {
  const series = r.product_generic || r.product_name || currentRagProfile().brand;
  const where = [r.section_path || r.section, pageLabel(r)].filter(Boolean).join(", ");
  // The chunk header names the real document kind ("[CSV2000 technical
  // reference | Advanced Energy | …]") — a TRN page is not "the datasheet".
  const docName = (String(r.text || "").match(/^\[([^|\]]+?)\s+\|/) || [])[1]?.trim() || `${series} datasheet`;
  return {
    title: `${docName}${where ? ` — ${where}` : ""}`,
    docName,
    where,
    // Product (series) page — shown next to the PDF. A bare site root (SEI has no
    // per-series page URL) is not a product page.
    productUrl: isSiteRoot(r.product_url) ? "" : r.product_url || "",
    url: r.datasheet_url || "",
    snippet: String(r.text || "").trim(),
    sourceType: "datasheet",
    officialTechnicalPdf: true,
    aeMilvus: true,
    retrievalBackend: "milvus",
    documentId: r.document_id || null,
    chunkId: r.chunk_id || null,
    page: r.page ?? null,
    series,
    isTable: Boolean(r.is_table),
    score: typeof r.distance === "number" ? r.distance : null,
  };
}

/**
 * Top datasheet chunks for an AE question. Never throws — a Milvus outage
 * falls back to the web-search evidence path.
 */
export async function searchAeDatasheetsMilvus(query, { topK = Number(profileEnv("MILVUS_TOP_K", 6)), timeoutMs = Number(profileEnv("MILVUS_TIMEOUT_MS", 45_000)), series: seriesHint = "" } = {}) {
  const profile = currentRagProfile();
  const q = normalizeAeQuery(query);
  if (!q) return { rows: [], ms: 0, error: null };
  const t0 = Date.now();
  try {
    const { searchDatasheetChunks } = await milvusModule();
    // Product from the turn classifier ("it" → CSV2000BP-3) wins over regex guessing.
    const series = (seriesHint && aeRequestedSeries(seriesHint)) || aeRequestedSeries(q);
    // Known model → its own documents from the crawler mapping (sha256 =
    // Milvus document_id). "CSV1600" is not an MPN in the index (series "CSV"),
    // and the text-match fallback picked CSU1600AT instead.
    const docs = seriesHint ? aeDocumentsForModel(seriesHint).docs : [];
    const documentIds = [...new Set(docs.map((d) => d.sha256).filter(Boolean))];
    const work = searchDatasheetChunks({
      query: q,
      mpn: series || null,
      ...(documentIds.length ? { documentIds } : {}),
      topK: Math.min(Math.max(1, topK), 12),
      target: profile.milvusTarget,
    });
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error(`${profile.logTag} Milvus timeout after ${timeoutMs} ms`)), timeoutMs));
    const { results, mpnKey, mpnFiltered } = await Promise.race([work, timeout]);
    const rows = results.map(aeMilvusRowToSearchResult).filter((r) => r.snippet);
    console.info(
      `[${profile.logTag} RAG] milvus retrieve`,
      JSON.stringify({ query: q.slice(0, 160), series: mpnKey, mpnFiltered, hits: rows.length, ms: Date.now() - t0 })
    );
    return { rows, ms: Date.now() - t0, series: mpnKey, mpnFiltered, error: null };
  } catch (err) {
    console.warn(`[${profile.logTag} RAG] milvus retrieve failed:`, err?.message || err);
    return { rows: [], ms: Date.now() - t0, error: err?.message || String(err) };
  }
}

/**
 * Comparison turns: one MPN-filtered search per product (a single search is
 * scoped to ONE series, so the second product's chunks never came back), then
 * interleaved so every product is represented in the evidence.
 */
export async function searchAeComparisonMilvus(products = [], query = "", { perProduct = Number(profileEnv("COMPARE_TOP_K", 4)), timeoutMs = Number(profileEnv("MILVUS_TIMEOUT_MS", 45_000)) } = {}) {
  const list = [...new Set((products || []).map((p) => String(p || "").trim()).filter(Boolean))].slice(0, 3);
  if (list.length < 2) return searchAeDatasheetsMilvus(query, { series: list[0] || "", timeoutMs });
  const t0 = Date.now();
  const outs = await Promise.all(
    list.map((p) => {
      // Query names only this product so BM25 / rerank score its own chunks.
      const others = list.filter((o) => o !== p);
      let q = String(query || "");
      for (const o of others) q = q.replace(new RegExp(o.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ");
      if (!q.toLowerCase().includes(p.toLowerCase())) q = `${p} ${q}`;
      return searchAeDatasheetsMilvus(q.replace(/\b(vs\.?|versus|and|compare|comparison|difference between|with)\b/gi, " ").replace(/\s+/g, " ").trim(), {
        topK: perProduct,
        timeoutMs,
        series: p,
      });
    })
  );
  // Grouped per product (all of A, then all of B) and labelled, so the writer
  // reads each product's evidence as one block instead of alternating chunks —
  // interleaving made it attribute one product's row to the other.
  const rows = [];
  const seen = new Set();
  outs.forEach((o, k) => {
    for (const r of o?.rows || []) {
      if (seen.has(r.chunkId || r.snippet)) continue;
      seen.add(r.chunkId || r.snippet);
      rows.push({ ...r, compareProduct: list[k], title: `[${list[k]}] ${r.title}` });
    }
  });
  const error = outs.every((o) => o?.error) ? outs[0].error : null;
  console.info(`[${currentRagProfile().logTag} RAG] comparison retrieve`, JSON.stringify({ products: list, hits: rows.length, perProduct: outs.map((o) => o?.rows?.length || 0), ms: Date.now() - t0 }));
  return { rows, ms: Date.now() - t0, series: list.join(" | "), mpnFiltered: outs.some((o) => o?.mpnFiltered), error };
}

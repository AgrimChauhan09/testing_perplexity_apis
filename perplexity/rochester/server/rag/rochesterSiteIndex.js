/**
 * Rochester website knowledge index (rocelec.com pages, knowledge.rocelec.com help
 * articles, linked white papers / certificates / quality flows). Built offline by
 * rochester/scripts/rochester_site/buildSiteIndex.mjs → rochester/data/rochester_site_index.json.gz.
 *
 * Policy / company / service questions ("what certifications…", "payment methods",
 * "is Rochester a broker", "licensed manufacturing", "TLS360") are answered from this
 * index — no Perplexity Search API call. Hybrid retrieval: BM25 (title-weighted) +
 * MiniLM cosine (same query model as the server), fused with reciprocal rank.
 *
 * Env: ROCHESTER_SITE_INDEX=0 disables; ROCHESTER_SITE_INDEX_FILE overrides the path.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = path.join(here, "..", "..", "data", "rochester_site_index.json.gz");

let state = null;
let loadError = null;

export function isRochesterSiteIndexEnabled() {
  return !/^(0|false|off|no)$/i.test(String(process.env.ROCHESTER_SITE_INDEX ?? "").trim());
}

const STOP = new Set(
  "a an the and or of to in on for with by at from is are was were be been do does did can could will would should may might must shall what which who whom whose when where why how this that these those it its i you your we our us they them their me my about into over than then there here any all some such not no yes if as also please tell explain rochester rochester's electronics rocelec com www company".split(
    " "
  )
);
const tokenize = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w && w.length > 1 && !STOP.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(?:ies)$/, "y").replace(/(?<![su])s$/, "") : w));

function load() {
  if (state || loadError) return state;
  const file = process.env.ROCHESTER_SITE_INDEX_FILE || DEFAULT_FILE;
  try {
    const t0 = Date.now();
    const data = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
    const chunks = data.chunks || [];
    let vectors = null;
    if (data.vectors) {
      const buf = Buffer.from(data.vectors, "base64");
      vectors = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    }
    // BM25 statistics. Title + section count twice (they name the topic).
    const docTf = [];
    const df = new Map();
    let totalLen = 0;
    for (const c of chunks) {
      const toks = [...tokenize(c.title), ...tokenize(c.title), ...tokenize(c.section), ...tokenize(c.text)];
      const tf = new Map();
      for (const w of toks) tf.set(w, (tf.get(w) || 0) + 1);
      docTf.push({ tf, len: toks.length });
      totalLen += toks.length;
      for (const w of tf.keys()) df.set(w, (df.get(w) || 0) + 1);
    }
    state = { chunks, vectors, dim: data.dim || 384, docTf, df, avgLen: totalLen / Math.max(1, chunks.length), builtAt: data.builtAt };
    console.info(`[Rochester site index] loaded ${chunks.length} chunks (${data.builtAt}) in ${Date.now() - t0} ms`);
  } catch (err) {
    loadError = err;
    console.warn("[Rochester site index] not available:", err?.message || err);
  }
  return state;
}

export function rochesterSiteIndexStats() {
  const s = load();
  return s ? { chunks: s.chunks.length, builtAt: s.builtAt, urls: new Set(s.chunks.map((c) => c.url)).size } : null;
}

function bm25Scores(s, query) {
  const q = [...new Set(tokenize(query))];
  const N = s.chunks.length;
  const k1 = 1.2;
  const b = 0.75;
  const scores = new Float64Array(N);
  for (const w of q) {
    const n = s.df.get(w);
    if (!n) continue;
    const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
    for (let i = 0; i < N; i++) {
      const f = s.docTf[i].tf.get(w);
      if (!f) continue;
      scores[i] += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * s.docTf[i].len) / s.avgLen));
    }
  }
  return scores;
}

async function vectorScores(s, query) {
  if (!s.vectors) return null;
  try {
    const { getEmbedding } = await import("../../../server/index.js");
    const qv = await getEmbedding(query);
    const N = s.chunks.length;
    const out = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      let dot = 0;
      const o = i * s.dim;
      for (let j = 0; j < s.dim; j++) dot += qv[j] * s.vectors[o + j];
      out[i] = dot;
    }
    return out;
  } catch (err) {
    console.warn("[Rochester site index] query embedding failed, BM25 only:", err?.message || err);
    return null;
  }
}

const rankOf = (scores) => {
  const idx = [...scores.keys()].filter((i) => scores[i] > 0).sort((a, b) => scores[b] - scores[a]);
  const r = new Map();
  idx.forEach((i, k) => r.set(i, k));
  return r;
};

/**
 * Search the Rochester website index.
 * @returns rows shaped like web-search results: { title, url, snippet, sourceType:"site_index", … }
 *          one row per URL (its best chunks joined), best first.
 */
export async function searchRochesterSite(query, { topK = 6, maxChunksPerUrl = 3, maxSnippetChars = 2600, kinds = null } = {}) {
  if (!isRochesterSiteIndexEnabled()) return [];
  const s = load();
  const q = String(query || "").trim();
  if (!s || !q) return [];
  const t0 = Date.now();
  const bm = bm25Scores(s, q);
  const vec = await vectorScores(s, q);
  const bmRank = rankOf(bm);
  const vecRank = vec ? rankOf(vec.map((v) => (v > 0.2 ? v : 0))) : new Map();
  const K = 60;
  const fused = [];
  for (let i = 0; i < s.chunks.length; i++) {
    if (kinds && !kinds.includes(s.chunks[i].kind)) continue;
    const a = bmRank.has(i) ? 1 / (K + bmRank.get(i)) : 0;
    const v = vecRank.has(i) ? 1 / (K + vecRank.get(i)) : 0;
    let score = a + v;
    if (!score) continue;
    // News items are many and repetitive; first-party policy / quality / KB pages answer the question.
    const kind = s.chunks[i].kind;
    if (kind === "news") score *= 0.85;
    else if (kind === "knowledge_base" || kind === "policy" || kind === "quality" || kind === "solutions") score *= 1.1;
    fused.push({ i, score, cos: vec ? vec[i] : null, bm: bm[i] });
  }
  fused.sort((x, y) => y.score - x.score);
  const byUrl = new Map();
  for (const f of fused.slice(0, 80)) {
    const c = s.chunks[f.i];
    if (!byUrl.has(c.url)) {
      if (byUrl.size >= topK) continue;
      byUrl.set(c.url, { c, items: [], score: f.score, cos: f.cos });
    }
    const g = byUrl.get(c.url);
    if (g.items.length < maxChunksPerUrl) g.items.push(c);
  }
  const rows = [...byUrl.values()].map(({ c, items, score, cos }) => {
    const ordered = items.slice().sort((a, b) => (a.page ?? 0) - (b.page ?? 0) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
    let snippet = ordered
      .map((x) => (x.section && x.kind === "document" ? `(${x.section}) ` : x.section && !x.text.startsWith(x.section) ? `${x.section}: ` : "") + x.text)
      .join("\n…\n");
    if (snippet.length > maxSnippetChars) snippet = snippet.slice(0, maxSnippetChars) + "…";
    const firstParty = /(?:^|\.)(?:rocelec\.com|widen\.net|widencdn\.net)$/i.test((() => { try { return new URL(c.url).hostname; } catch { return ""; } })());
    const label = c.kind === "document" ? `${c.title} (${firstParty ? "Rochester document" : "document linked from rocelec.com"})` : c.title;
    // Widen share links (rocelec.widen.net/s/…) look like datasheet PDFs to the answer's
    // datasheet-link check and get unlinked; cite the rocelec.com page that offers the document.
    const url = c.kind === "document" && c.sourcePage && /widen\.net\/s\//i.test(c.url) ? c.sourcePage : c.url;
    return {
      title: label,
      url,
      documentUrl: c.kind === "document" ? c.url : undefined,
      snippet,
      sourceType: "site_index",
      siteIndexKind: c.kind,
      siteIndexScore: Number(score.toFixed(4)),
      siteIndexCosine: cos == null ? null : Number(cos.toFixed(3)),
    };
  });
  console.info(
    "[Rochester site index] " +
      JSON.stringify({ query: q.slice(0, 120), ms: Date.now() - t0, hits: rows.map((r) => `${r.siteIndexKind}:${r.url.replace(/^https:\/\/(www\.)?/, "")}`) })
  );
  return rows;
}

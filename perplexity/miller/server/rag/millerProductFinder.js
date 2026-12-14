
import { currentRagProfile } from "../config/ragProfile.js";

const RAG_MILVUS_URL = new URL("../milvus-lib/rag/milvus/searchMilvus.js", import.meta.url).href;

// ── catalogue ───────────────────────────────────────────────────────────────
let catalogCache = { mtime: 0, pages: [] };
let mappingCache = { mtime: 0, byGuid: new Map() };

const textCache = new Map(); // sha256 → { at, text, pages }

// ── rendering ───────────────────────────────────────────────────────────────
const STATUS = { met: "✅ Met", partial: "◐ Partial", not_met: "❌ Not met", not_published: "Not published" };
// Evidence lines come from PDF tables: collapse empty cells ("| | | 2 x MOPP | |").
// Markdown control characters from PDF text must not reach the table: an unmatched
// "[" ("®/[EC/UL/EN60601-1") made the UI's streaming parser open a link that never
// closed, and every line after it (rows, bullets, headings) collapsed into one paragraph.
const cell = (v) =>
  String(v ?? "")
    .replace(/[[\]<>`*_#~\\]/g, "")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .replace(/(?:\s*\/\s*){2,}/g, " / ")
    .replace(/^\s*\/\s*|\s*\/\s*$/g, "")
    .trim();
const nameOf = (c) => cell((c.page.seriesTitle || c.page.series || "").replace(/\s+Series$/i, "") + (/series/i.test(c.page.seriesTitle || "") ? " Series" : ""));

/**
 * Evidence for the writer: the best candidates' OWN datasheet chunks (one scoped search
 * per series, interleaved), so every "Met" row can be cited with its page.
 */
export async function millerFinderEvidence(result, query = "", { perProduct = 3, products = 3 } = {}) {
  const cands = [result?.best, ...(result?.ranked || [])].filter(Boolean).filter((c, i, a) => a.indexOf(c) === i && c.docs?.length).slice(0, products);
  if (!cands.length) return { rows: [], ms: 0, error: null };
  const t0 = Date.now();
  try {
    const [{ searchDatasheetChunks }, { millerMilvusRowToSearchResult }] = await Promise.all([import(RAG_MILVUS_URL), import("./millerMilvusRag.js")]);
    const lists = await Promise.all(
      cands.map((c) =>
        searchDatasheetChunks({ query, documentIds: c.docs.map((d) => d.sha256), topK: perProduct, target: currentRagProfile().milvusTarget })
          .then((o) => (o.results || []).map(millerMilvusRowToSearchResult).map((r) => ({ ...r, title: `[${nameOf(c)}] ${r.title}` })))
          .catch(() => [])
      )
    );
    const rows = [];
    for (let i = 0; i < perProduct; i++) for (const l of lists) if (l[i]) rows.push(l[i]);
    return { rows, ms: Date.now() - t0, error: null, series: null, mpnFiltered: true };
  } catch (err) {
    return { rows: [], ms: Date.now() - t0, error: err?.message || String(err) };
  }
}


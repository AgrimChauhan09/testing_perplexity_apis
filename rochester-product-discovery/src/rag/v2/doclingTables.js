/**
 * Hybrid extraction support: Docling TABLES on triage-flagged pages, our
 * pdf.js text for everything else.
 *
 * tools/docling/run_docling.py writes <doclingDir>/<stem>.tables.json:
 *   { sha256, pages: [n…], tables: [{ page, bbox: {l,b,r,t} (PDF points, bottom-left origin), md }] }
 * extractPdfPages() drops the pdf.js items inside each table's bbox and emits
 * the Docling rows there instead — only when the Docling table keeps (almost)
 * all of that region's words (loss guard), so nothing our extraction found is lost.
 */
import fs from "node:fs/promises";
import path from "node:path";

/** Docling markdown → our row format: "| a | b |" → "a | b"; separator rows dropped. */
export function doclingToRows(md = "") {
  return String(md)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !/^\s*\|?\s*:?-{3,}/.test(l))
    .map((l) => {
      if (!/^\s*\|.*\|\s*$/.test(l)) return l;
      const cells = l.trim().slice(1, -1).split("|").map((c) => c.trim());
      // Docling copies a column-spanning cell into every column it covers.
      // Collapse those runs for long text labels only — "—", "-", "2%" repeat legitimately.
      const out = [];
      for (const c of cells) if (!out.length || out[out.length - 1] !== c || c.length < 12 || /\d/.test(c)) out.push(c);
      while (out.length > 1 && !out[0]) out.shift();
      return out.join(" | ");
    })
    .join("\n")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

/** Word / number tokens for the loss guard (same folding as the extraction verifier). */
export function guardTokens(text = "") {
  return (
    String(text)
      .normalize("NFKC")
      .replace(/[‐-―−—–]/g, "-")
      .replace(/[µμ]/g, "u")
      .toLowerCase()
      .replace(/([a-z°±Ω])(?=[0-9])|([0-9])(?=[a-z°±Ω])/g, "$1$2 ")
      .match(/[a-z0-9°±Ω]+(?:[.,][0-9]+)*/g) || []
  );
}

/** Share of `ref` tokens (multiset) present in `cand`. */
export function tokenRecall(ref, cand) {
  const have = new Map();
  for (const t of guardTokens(cand)) have.set(t, (have.get(t) || 0) + 1);
  const r = guardTokens(ref);
  let hit = 0;
  for (const t of r) {
    const n = have.get(t) || 0;
    if (n > 0) {
      hit += 1;
      have.set(t, n - 1);
    }
  }
  return r.length ? hit / r.length : 1;
}

export const doclingTablesPath = (dir, stem) => path.join(dir, `${stem}.tables.json`);

/**
 * Docling tables for one inventory document, keyed by page, or null.
 * The sidecar must belong to these exact PDF bytes (sha256 = documentId).
 */
export async function loadDoclingTables(doclingDir, doc) {
  if (!doclingDir) return null;
  for (const stem of doc.sourceFileIds || []) {
    let raw;
    try {
      raw = await fs.readFile(doclingTablesPath(doclingDir, stem), "utf8");
    } catch {
      continue;
    }
    const side = JSON.parse(raw);
    if (side.sha256 && side.sha256 !== doc.documentId) continue;
    const byPage = new Map();
    for (const t of side.tables || []) {
      const text = doclingToRows(t.md);
      if (!t.bbox || text.split("\n").filter((l) => l.includes(" | ")).length < 2) continue;
      if (!byPage.has(t.page)) byPage.set(t.page, []);
      byPage.get(t.page).push({ x1: t.bbox.l, y1: t.bbox.b, x2: t.bbox.r, y2: t.bbox.t, text });
    }
    return { stem, signature: side.signature || side.generatedAt || "", pages: side.pages || [], byPage };
  }
  return null;
}

/** Signature of a document's sidecar (prepare re-runs a document when it changes). */
export async function doclingSignature(doclingDir, doc) {
  if (!doclingDir) return null;
  for (const stem of doc.sourceFileIds || []) {
    try {
      const side = JSON.parse(await fs.readFile(doclingTablesPath(doclingDir, stem), "utf8"));
      if (side.sha256 && side.sha256 !== doc.documentId) continue;
      return side.signature || side.generatedAt || "present";
    } catch {
      /* next copy */
    }
  }
  return null;
}

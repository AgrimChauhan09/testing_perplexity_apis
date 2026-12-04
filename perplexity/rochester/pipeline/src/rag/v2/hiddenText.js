/**
 * Hidden-text filter (template leftovers painted over by opaque boxes).
 *
 * tools/hidden_text/find_hidden_text.py writes <hiddenDir>/<stem>.hidden.json:
 *   { sha256, pages: { "<n>": [{ text, x0, y0, x1, y1 }] } }   (PDF user space)
 * extractPdfPages(…, { hiddenSpans }) drops the pdf.js items that ARE those
 * spans: the item's origin must lie in the span box and its text must be part
 * of the span text not yet consumed. Items are visited in content-stream order
 * and each span absorbs its text only once, so a visible copy drawn later on
 * top ("GaAs MMIC" over a hidden "GaAs MMIC") is kept.
 */
import fs from "node:fs/promises";
import path from "node:path";

export const hiddenTextPath = (dir, stem) => path.join(dir, `${stem}.hidden.json`);
const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
const PAD = 3;

/** Map(page → spans) for one inventory document, or null. Sidecar must match the PDF bytes. */
export async function loadHiddenSpans(hiddenDir, doc) {
  if (!hiddenDir) return null;
  for (const stem of doc.sourceFileIds || []) {
    let side;
    try {
      side = JSON.parse(await fs.readFile(hiddenTextPath(hiddenDir, stem), "utf8"));
    } catch {
      continue;
    }
    if (side.sha256 && side.sha256 !== doc.documentId) continue;
    const byPage = new Map();
    for (const [p, spans] of Object.entries(side.pages || {})) byPage.set(Number(p), spans);
    return { stem, byPage, spans: [...byPage.values()].reduce((n, l) => n + l.length, 0) };
  }
  return null;
}

// Letters/digits only: PyMuPDF splits "1" "-" "BIT DIGITAL …" into spans that
// pdf.js returns as one item "1-BIT DIGITAL …"; dashes/spaces/unknown glyphs differ.
const alnum = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const near = (a, b, gap = 4) => a.x0 <= b.x1 + gap && b.x0 <= a.x1 + gap && a.y0 <= b.y1 + gap && b.y0 <= a.y1 + gap;

/** Touching hidden spans → one group (box union, text concatenated in stream order). */
function groupSpans(spans) {
  const groups = [];
  for (const s of spans) {
    const touching = groups.filter((g) => near(g, s));
    const g = touching[0] || { x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1, rest: "" };
    if (!touching.length) groups.push(g);
    for (const other of touching.slice(1)) {
      Object.assign(g, { x0: Math.min(g.x0, other.x0), y0: Math.min(g.y0, other.y0), x1: Math.max(g.x1, other.x1), y1: Math.max(g.y1, other.y1), rest: g.rest + other.rest });
      groups.splice(groups.indexOf(other), 1);
    }
    Object.assign(g, { x0: Math.min(g.x0, s.x0), y0: Math.min(g.y0, s.y0), x1: Math.max(g.x1, s.x1), y1: Math.max(g.y1, s.y1), rest: g.rest + alnum(s.text) });
  }
  return groups;
}

/** Remove hidden items from one page's pdf.js text items. stats.removed counts dropped items. */
export function dropHiddenItems(items = [], spans = [], stats = {}) {
  if (!spans?.length) return items;
  const groups = groupSpans(spans);
  const kept = [];
  for (const it of items) {
    const key = alnum(it.str);
    const [x, y] = [it.transform?.[4], it.transform?.[5]];
    let hit = null;
    if (key && Number.isFinite(x) && Number.isFinite(y)) {
      hit = groups.find((g) => g.rest && x >= g.x0 - PAD && x <= g.x1 + PAD && y >= g.y0 - PAD && y <= g.y1 + PAD && g.rest.includes(key));
    }
    if (hit) {
      hit.rest = hit.rest.replace(key, "");
      stats.removed = (stats.removed || 0) + 1;
      stats.chars = (stats.chars || 0) + norm(it.str).length;
    } else kept.push(it);
  }
  return kept;
}

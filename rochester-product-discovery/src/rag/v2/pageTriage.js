/**
 * Page triage: decide which PDF pages need Docling and which our pdf.js
 * extraction handles fine. Cheap (pdf.js only, no ML) — milliseconds per page.
 *
 *   node src/rag/v2/pageTriage.js --dir <pdf dir> [--out triage.json] [--jobs jobs.json]
 *
 * Reasons a page is sent to Docling:
 *   complex_table  — a ruled table our renderer struggled with (irregular cell
 *                    counts, repeated values = merged cells, glued giant cells,
 *                    MIN/TYP/MAX sub-columns) or a borderless table whose rows
 *                    wrap onto continuation lines.
 *   multi_column   — two text columns side by side: our line builder joins the
 *                    left and right column into one "prose | prose" line.
 *   ocr            — garbled text layer, or an image page with almost no text.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

import { pageTableGrids, pdfjsItemsToText, STANDARD_FONT_DATA_URL } from "../extractPdf.js";
import { gridIndexForItem, renderTableGrid } from "../pdfTableLayout.js";
import { isGarbledTextPage } from "./processDocument.js";

const T = {
  irregularRowsShare: Number(process.env.TRIAGE_IRREGULAR_SHARE || 0.3),
  repeatRows: Number(process.env.TRIAGE_REPEAT_ROWS || 2),
  giantCell: Number(process.env.TRIAGE_GIANT_CELL || 220),
  borderlessRows: Number(process.env.TRIAGE_BORDERLESS_ROWS || 5),
  wrapShare: Number(process.env.TRIAGE_WRAP_SHARE || 0.35),
  proseJoins: Number(process.env.TRIAGE_PROSE_JOINS || 4),
  columnLines: Number(process.env.TRIAGE_COLUMN_LINES || 8),
  imageMaxChars: Number(process.env.TRIAGE_IMAGE_MAX_CHARS || 200),
  scanShare: Number(process.env.TRIAGE_SCAN_SHARE || 0.6),
  drawingEmptyShare: Number(process.env.TRIAGE_DRAWING_EMPTY_SHARE || 0.6),
};

const cellsOf = (row) => row.split(" | ").map((c) => c.trim());
const isProse = (s) => s.length >= 25 && /[a-z]{3,}\s+[a-z]{3,}\s+[a-z]{2,}/i.test(s) && !/\d.*\d.*\d/.test(s);

/** Signals of one ruled table rendered by renderTableGrid. */
export function ruledTableSignals(text) {
  const rows = String(text || "").split("\n").filter((r) => r.trim());
  const reasons = [];
  if (rows.length < 2) return { reasons, rows: rows.length };
  // Mechanical drawing / title block ruled as a grid: mostly empty cells. Not a
  // data table — Docling turns it into an image and drops the dimensions.
  const allCells = rows.flatMap(cellsOf);
  const empty = allCells.filter((c) => !c).length / Math.max(1, allCells.length);
  if (empty > T.drawingEmptyShare) return { reasons, rows: rows.length, drawing: true };
  const counts = rows.map((r) => cellsOf(r).filter(Boolean).length);
  const mode = [...counts].sort((a, b) => counts.filter((c) => c === b).length - counts.filter((c) => c === a).length)[0];
  const irregular = counts.filter((c) => Math.abs(c - mode) >= 2).length / rows.length;
  if (irregular >= T.irregularRowsShare) reasons.push(`irregular_cells(${irregular.toFixed(2)})`);
  const repeats = rows.filter((r) => {
    const c = cellsOf(r).filter(Boolean);
    for (let i = 0; i + 2 < c.length; i++) if (c[i] === c[i + 1] && c[i] === c[i + 2] && c[i].length > 0) return true;
    return false;
  }).length;
  if (repeats >= T.repeatRows) reasons.push(`repeated_cells(${repeats})`);
  const giant = rows.some((r) => cellsOf(r).some((c) => c.length > T.giantCell));
  if (giant) reasons.push("giant_cell");
  if (/\b(min|typ|max)(imum|ical)?\.?\b.*\b(min|typ|max)(imum|ical)?\.?\b/i.test(rows.slice(0, 3).join(" "))) reasons.push("min_typ_max");
  return { reasons, rows: rows.length };
}

/**
 * Stream (non-grid) lines: borderless tables show up as "a | b" lines from wide
 * gaps; when many of them are interleaved with short un-piped lines, cell text
 * wrapped and rows are split. "prose | prose" lines = two columns glued.
 */
export function streamSignals(lines) {
  const reasons = [];
  const piped = lines.map((l) => l.includes(" | "));
  const pipedCount = piped.filter(Boolean).length;
  let wraps = 0;
  for (let i = 1; i + 1 < lines.length; i++) {
    if (!piped[i] && lines[i].length < 40 && (piped[i - 1] || piped[i + 1])) wraps += 1;
  }
  if (pipedCount >= T.borderlessRows && wraps / pipedCount >= T.wrapShare) {
    reasons.push(`borderless_wrapped(${pipedCount} rows, ${wraps} wraps)`);
  }
  const proseJoins = lines.filter((l) => {
    const c = cellsOf(l);
    return c.length >= 2 && c.filter(isProse).length >= 2;
  }).length;
  return { reasons, proseJoins, pipedCount };
}

/** Two text columns: lines that live entirely left / right of a vertical gutter. */
export function columnSignal(items, width) {
  const lines = new Map();
  for (const it of items) {
    const s = String(it.str || "").trim();
    if (!s) continue;
    const y = Math.round(it.transform[5] / 3);
    const x = it.transform[4];
    const w = Number(it.width) || s.length * 4;
    const l = lines.get(y) || { x1: Infinity, x2: -Infinity, text: "" };
    l.x1 = Math.min(l.x1, x);
    l.x2 = Math.max(l.x2, x + w);
    l.text += ` ${s}`;
    lines.set(y, l);
  }
  const all = [...lines.values()].filter((l) => l.text.trim().length >= 15);
  let best = { left: 0, right: 0, gutter: null };
  for (let g = width * 0.35; g <= width * 0.65; g += width * 0.025) {
    let left = 0;
    let right = 0;
    let span = 0;
    // a line "segment" per side: same-y items split by the gutter
    for (const l of all) {
      if (l.x2 <= g) left += 1;
      else if (l.x1 >= g) right += 1;
      else span += 1;
    }
    if (Math.min(left, right) > Math.min(best.left, best.right) && span < (left + right) * 0.5) {
      best = { left, right, gutter: Math.round(g) };
    }
  }
  return best;
}

export async function triagePdf(pdfPath) {
  const data = new Uint8Array(await fs.readFile(pdfPath));
  const doc = await getDocument({ data, useSystemFonts: true, disableFontFace: true, standardFontDataUrl: STANDARD_FONT_DATA_URL }).promise;
  const pages = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const [x1, , x2] = page.view;
      const content = await page.getTextContent();
      const grids = await pageTableGrids(page);
      const text = pdfjsItemsToText(content.items, { grids });
      const reasons = new Set();
      const detail = [];
      // ruled tables
      const gridOf = content.items.map((it) => (grids.length ? gridIndexForItem(it, grids) : -1));
      let tables = 0;
      for (let gi = 0; gi < grids.length; gi++) {
        const members = content.items.filter((_, i) => gridOf[i] === gi);
        const r = members.length ? renderTableGrid(members, grids[gi]) : null;
        if (!r) continue;
        tables += 1;
        const s = ruledTableSignals(r.text);
        if (s.reasons.length) {
          reasons.add("complex_table");
          detail.push(`table${gi}: ${s.reasons.join(",")}`);
        }
      }
      // stream lines (outside grids)
      const streamItems = content.items.filter((_, i) => gridOf[i] < 0);
      const streamText = pdfjsItemsToText(streamItems, {});
      const st = streamSignals(streamText.split("\n").map((l) => l.trim()).filter(Boolean));
      if (st.reasons.length) {
        reasons.add("complex_table");
        detail.push(...st.reasons);
      }
      const col = columnSignal(streamItems, x2 - x1);
      if (st.proseJoins >= T.proseJoins || (Math.min(col.left, col.right) >= T.columnLines && st.proseJoins >= 2)) {
        reasons.add("multi_column");
        detail.push(`prose_joins=${st.proseJoins} cols=${col.left}/${col.right}@${col.gutter}`);
      }
      // OCR
      const chars = text.replace(/\s+/g, "").length;
      let images = 0;
      if (chars < T.imageMaxChars || isGarbledTextPage(text)) {
        const ops = await page.getOperatorList();
        images = ops.fnArray.filter((f) => f === OPS.paintImageXObject || f === OPS.paintInlineImageXObject).length;
      }
      if (isGarbledTextPage(text)) {
        reasons.add("ocr");
        detail.push("garbled_text_layer");
      } else if (chars < T.imageMaxChars && images > 0) {
        reasons.add("ocr");
        detail.push(`image_page(chars=${chars},images=${images})`);
      }
      page.cleanup();
      pages.push({ page: p, chars, tables, reasons: [...reasons], detail });
    }
  } finally {
    await doc.destroy().catch(() => {});
  }
  // Image pages in a text datasheet are drawings / photos / curves — OCR adds
  // nothing there. Only a scan-like document (most pages image-only) gets OCR
  // for its image pages; garbled text layers are always OCR'd.
  const imagePages = pages.filter((p) => p.detail.some((d) => d.startsWith("image_page"))).length;
  if (imagePages / Math.max(1, pages.length) < T.scanShare) {
    for (const p of pages) {
      if (p.detail.some((d) => d.startsWith("image_page")) && !p.detail.includes("garbled_text_layer")) {
        p.reasons = p.reasons.filter((r) => r !== "ocr");
      }
    }
  }
  return pages;
}

function parseArgs(argv) {
  const o = { dir: null, out: null, jobs: null, files: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--dir") o.dir = path.resolve(argv[++i]);
    else if (argv[i] === "--out") o.out = path.resolve(argv[++i]);
    else if (argv[i] === "--jobs") o.jobs = path.resolve(argv[++i]);
  }
  return o;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (!opts.dir) throw new Error("--dir <pdf dir> required");
  const pdfs = (await fs.readdir(opts.dir, { recursive: true }))
    .map(String)
    .filter((f) => /\.pdf$/i.test(f))
    .map((f) => path.join(opts.dir, f))
    .sort();
  const t0 = Date.now();
  const docs = [];
  for (const pdf of pdfs) {
    try {
      docs.push({ pdf, stem: path.basename(pdf, ".pdf"), pages: await triagePdf(pdf) });
    } catch (e) {
      docs.push({ pdf, stem: path.basename(pdf, ".pdf"), error: String(e?.message || e), pages: [] });
    }
  }
  const allPages = docs.flatMap((d) => d.pages);
  const flagged = allPages.filter((p) => p.reasons.length);
  const byReason = {};
  for (const p of flagged) for (const r of p.reasons) byReason[r] = (byReason[r] || 0) + 1;
  const summary = {
    pdfs: docs.length,
    pages: allPages.length,
    flaggedPages: flagged.length,
    flaggedShare: Number((flagged.length / Math.max(1, allPages.length)).toFixed(3)),
    docsWithFlags: docs.filter((d) => d.pages.some((p) => p.reasons.length)).length,
    byReason,
    seconds: Number(((Date.now() - t0) / 1000).toFixed(1)),
  };
  console.log(JSON.stringify(summary, null, 1));
  if (opts.out) await fs.writeFile(opts.out, JSON.stringify({ summary, thresholds: T, docs }, null, 1));
  if (opts.jobs) {
    const jobs = docs
      .map((d) => {
        const pages = d.pages.filter((p) => p.reasons.length);
        return pages.length
          ? { pdf: d.pdf, stem: d.stem, ocr: pages.some((p) => p.reasons.includes("ocr")), pages: pages.map((p) => p.page) }
          : null;
      })
      .filter(Boolean);
    await fs.writeFile(opts.jobs, JSON.stringify(jobs, null, 1));
  }
}

if (process.argv[1] && /pageTriage.js$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

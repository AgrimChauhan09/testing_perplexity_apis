import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

import { SCANNED_CHARS_PER_PAGE } from "./config.js";
import { CONTROL_CHARS, detectTableGrids, extractRulingLines, gridIndexForItem, renderTableGrid } from "./pdfTableLayout.js";
import { tokenRecall } from "./v2/doclingTables.js";

/** RAG_TABLE_LAYOUT=0 disables ruled-table row reconstruction (stream order only). */
export function tableLayoutEnabled(env = process.env) {
  return !/^(0|false|off|no)$/i.test(String(env.RAG_TABLE_LAYOUT ?? "1").trim());
}

const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse");

const __ragDir = path.dirname(fileURLToPath(import.meta.url));
export const STANDARD_FONT_DATA_URL = pathToFileURL(
  path.join(__ragDir, "../../node_modules/pdfjs-dist/standard_fonts/")
).href;

/**
 * pdf-parse fallback with REAL page boundaries. pdf-parse joins pages with
 * "\n\n" (never "\f"), so splitting its text on "\f" put the whole document on
 * page 1 and every citation from a fallback document pointed at page 1. A
 * custom pagerender records each page's text by page number instead.
 */
async function extractWithPdfParse(buffer) {
  const byPage = new Map();
  const pagerender = async (pageData) => {
    const tc = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
    let lastY;
    let text = "";
    for (const item of tc.items) {
      const y = item.transform?.[5];
      text += lastY === undefined || lastY === y ? item.str : `\n${item.str}`;
      lastY = y;
    }
    const n = Number(pageData.pageNumber || (pageData.pageIndex ?? byPage.size) + 1);
    byPage.set(n, text);
    return text;
  };
  const parsed = await pdfParse(buffer, { pagerender });
  const pageCount = parsed.numpages || byPage.size || 1;
  const pages = [];
  for (let p = 1; p <= pageCount; p++) {
    const text = String(byPage.get(p) || "").replace(/\r\n/g, "\n").trim();
    pages.push({ page: p, text, charCount: text.length });
  }
  if (!pages.length) pages.push({ page: 1, text: raw.trim(), charCount: raw.length });
  return pages;
}

function summarizePages(pages) {
  const totalChars = pages.reduce((n, pg) => n + pg.charCount, 0);
  const pageCount = pages.length;
  const avgChars = pageCount ? totalChars / pageCount : 0;
  return { totalChars, pageCount, avgCharsPerPage: avgChars };
}

/**
 * Rebuild visual lines from pdf.js text items.
 *
 * Previously every Y change AND every `hasEOL` emitted "\n", so each visual line
 * was followed by a blank line ("A\n\nB\n\nC"). The chunker treats blank lines as
 * block boundaries, so every line became its own chunk and short lines (table
 * rows, ordering codes) were dropped. Here:
 *   - items on the same baseline (content-stream order, so columns stay separate)
 *     join into one line; a wide horizontal gap becomes " | " (table column);
 *   - consecutive lines are separated by a single "\n";
 *   - a blank line is emitted only for a real paragraph gap (vertical gap well
 *     above the line height) or a column/flow jump upward.
 *
 * `options.grids` (from pdfTableLayout.detectTableGrids): items inside a ruled
 * table are NOT emitted in stream order (that is column-wise for most
 * datasheets); the whole table is rendered row-wise ("Flash (Kbytes) | 256")
 * as one paragraph where its first item appears in the stream.
 */
export function pdfjsItemsToText(items = [], options = {}) {
  const lines = [];
  let cur = null;
  const grids = Array.isArray(options.grids) ? options.grids : [];
  const gridOf = grids.length ? items.map((it) => gridIndexForItem(it, grids)) : [];
  // Hybrid: Docling table regions replace our items inside them (see v2/doclingTables.js).
  const { repOf, reps } = applyTableReplacements(items, options.replacements, options.replacementStats);
  if (reps.length && grids.length) repOf.forEach((r, i) => r >= 0 && (gridOf[i] = -1));
  // Cross-page state: a "(continued)" table on this page gets the header row of
  // the previous page's table when it has the same column layout.
  const ctx = options.tableContext || null;
  const pageSaysContinued =
    Boolean(ctx) && items.some((it) => /\bcontinued\b/i.test(String(it?.str || "")));
  const tableText = new Map();
  if (grids.length) {
    const order = [...new Set(gridOf.filter((g) => g >= 0))]; // stream order of first appearance
    for (const gi of order) {
      const members = items.filter((_, i) => gridOf[i] === gi);
      const rendered = members.length ? renderTableGrid(members, grids[gi]) : null;
      if (!rendered) {
        // Chart gridlines / boxed figure — not a data table: keep stream order.
        gridOf.forEach((g, i) => {
          if (g === gi) gridOf[i] = -1;
        });
        continue;
      }
      let text = rendered.text;
      if (
        ctx?.lastHeader &&
        pageSaysContinued &&
        tableText.size === 0 &&
        ctx.lastSlots === rendered.slots &&
        rendered.header !== ctx.lastHeader
      ) {
        text = `${ctx.lastHeader}\n${text}`;
      } else if (ctx) {
        ctx.lastHeader = rendered.header;
      }
      if (ctx) ctx.lastSlots = rendered.slots;
      tableText.set(gi, text);
    }
  }
  const emittedTables = new Set();
  const emittedReps = new Set();

  const finishLine = () => {
    if (cur && cur.text.trim()) lines.push(cur);
    cur = null;
  };

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (!item || !("str" in item)) continue;
    const ri = reps.length ? repOf[idx] : -1;
    if (ri >= 0) {
      if (!emittedReps.has(ri)) {
        emittedReps.add(ri);
        finishLine();
        lines.push({ text: reps[ri].text, y: reps[ri].y2, h: 8, table: true });
      }
      continue;
    }
    const gi = grids.length ? gridOf[idx] : -1;
    if (gi >= 0) {
      if (!emittedTables.has(gi)) {
        emittedTables.add(gi);
        finishLine();
        const text = tableText.get(gi) || "";
        if (text.trim()) lines.push({ text, y: grids[gi].yTop, h: 8, table: true });
      }
      continue;
    }
    const str = String(item.str ?? "").replace(CONTROL_CHARS, "");
    const tr = item.transform || [1, 0, 0, 1, 0, 0];
    const x = tr[4];
    const y = tr[5];
    const h = Math.abs(item.height || tr[3] || 0) || 8;
    const w = Number(item.width) || 0;

    if (!str.trim()) {
      // Whitespace items only matter as separators inside a line.
      if (cur && !/\s$/.test(cur.text)) cur.text += " ";
      if (cur) cur.endX = Math.max(cur.endX, x + w);
      if (item.hasEOL) cur && (cur.eol = true);
      continue;
    }

    const sameLine =
      cur && !cur.eol && Math.abs(y - cur.y) <= Math.max(2, Math.min(h, cur.h) * 0.5);
    if (sameLine) {
      const gap = x - cur.endX;
      const charW = Math.max(1, Math.min(h, cur.h) * 0.5);
      if (gap > charW * 2.5) {
        cur.text = `${cur.text.trimEnd()} | `;
      } else if (gap > charW * 0.15 && !/\s$/.test(cur.text) && !/^\s/.test(str)) {
        cur.text += " ";
      }
      cur.text += str;
      cur.endX = Math.max(cur.endX, x + w);
      cur.h = Math.max(cur.h, h);
    } else {
      finishLine();
      cur = { text: str, y, h, endX: x + w, eol: false };
    }
    if (item.hasEOL) cur.eol = true;
  }
  finishLine();

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i > 0) {
      const prev = lines[i - 1];
      const dy = prev.y - line.y; // PDF y grows upward; normal reading flow is dy > 0
      const lineH = Math.max(prev.h, line.h, 1);
      const paragraphGap = line.table || prev.table || dy > lineH * 1.9 || dy < -lineH * 0.5;
      out.push(paragraphGap ? "\n\n" : "\n");
    }
    out.push(line.table ? line.text : line.text.replace(/[ \t]+/g, " ").trim());
  }
  return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Docling table replacements for one page: [{x1,y1,x2,y2,text}] in PDF user
 * space. An item belongs to a region when its centre lies inside (2 pt pad).
 * A region is used only when its Docling text keeps ≥ DOCLING_MIN_RECALL of the
 * words of the items it replaces — otherwise our own extraction is kept.
 */
const DOCLING_MIN_RECALL = Number(process.env.DOCLING_MIN_RECALL || 0.9);
function applyTableReplacements(items, replacements, stats) {
  const repOf = new Array(items.length).fill(-1);
  if (!Array.isArray(replacements) || !replacements.length) return { repOf, reps: [] };
  const PAD = 2;
  const reps = [];
  for (const r of replacements) {
    const members = [];
    items.forEach((it, i) => {
      if (repOf[i] >= 0 || !String(it?.str || "").trim()) return;
      const tr = it.transform || [1, 0, 0, 1, 0, 0];
      const h = Math.abs(it.height || tr[3] || 0) || 8;
      const cx = tr[4] + (Number(it.width) || 0) / 2;
      const cy = tr[5] + h * 0.3;
      if (cx >= r.x1 - PAD && cx <= r.x2 + PAD && cy >= r.y1 - PAD && cy <= r.y2 + PAD) members.push(i);
    });
    const ours = members.map((i) => items[i].str).join(" ");
    const recall = tokenRecall(ours, r.text);
    if (members.length < 3 || recall < DOCLING_MIN_RECALL) {
      if (stats) stats.rejected = (stats.rejected || 0) + 1;
      continue;
    }
    const ri = reps.length;
    reps.push(r);
    for (const i of members) repOf[i] = ri;
    if (stats) stats.used = (stats.used || 0) + 1;
  }
  return { repOf, reps };
}

export async function extractPdfPages(pdfPath, options = {}) {
  // options.tableReplacements: Map(page → [{x1,y1,x2,y2,text}]) — Docling tables
  // (coordinates relative to the page's origin), options.replacementStats: {used, rejected}
  const tableReplacements = options.tableReplacements instanceof Map ? options.tableReplacements : null;
  const replacementStats = options.replacementStats || {};
  const buffer = await fs.readFile(pdfPath);
  const data = new Uint8Array(buffer);
  const doc = await getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
    standardFontDataUrl: STANDARD_FONT_DATA_URL,
  }).promise;

  try {
    const pages = [];
    const tableContext = { lastHeader: "", lastSlots: 0 };
    for (let p = 1; p <= doc.numPages; p++) {
      try {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        const grids = tableLayoutEnabled() ? await pageTableGrids(page) : [];
        let replacements = null;
        const pageReps = tableReplacements?.get(p);
        if (pageReps?.length && !(page.rotate % 360)) {
          const [vx, vy] = page.view || [0, 0];
          replacements = pageReps.map((r) => ({ ...r, x1: r.x1 + vx, x2: r.x2 + vx, y1: r.y1 + vy, y2: r.y2 + vy }));
        }
        const text = pdfjsItemsToText(content.items, { grids, tableContext, replacements, replacementStats });
        page.cleanup();
        pages.push({ page: p, text, charCount: text.length });
      } catch {
        pages.push({ page: p, text: "", charCount: 0 });
      }
    }

    const outline = await readOutline(doc).catch(() => []);
    const summary = summarizePages(pages);
    const extractionMethod = "pdfjs";
    let likelyScanned = summary.avgCharsPerPage < SCANNED_CHARS_PER_PAGE;

    if (likelyScanned) {
      try {
        const fallbackPages = await extractWithPdfParse(buffer);
        const fb = summarizePages(fallbackPages);
        if (fb.totalChars > summary.totalChars * 1.15 || fb.avgCharsPerPage > summary.avgCharsPerPage + 15) {
          return {
            fileName: path.basename(pdfPath),
            pageCount: doc.numPages,
            pages: alignPageCount(fallbackPages, doc.numPages),
            totalChars: fb.totalChars,
            avgCharsPerPage: fb.totalChars / doc.numPages,
            likelyScanned: fb.totalChars / doc.numPages < SCANNED_CHARS_PER_PAGE,
            extractionMethod: "pdf-parse",
            outline,
          };
        }
      } catch {
        /* keep pdfjs result */
      }
    }

    return {
      fileName: path.basename(pdfPath),
      pageCount: doc.numPages,
      pages,
      totalChars: summary.totalChars,
      avgCharsPerPage: summary.avgCharsPerPage,
      likelyScanned,
      extractionMethod,
      outline,
    };
  } finally {
    await doc.destroy().catch(() => {});
  }
}

/**
 * PDF bookmarks (outline) flattened to [{ title, page, depth }], in order.
 * Most manufacturer datasheets carry an outline; it is the most reliable
 * section source (heading regexes mislabel and miss many sections).
 */
export async function readOutline(doc, maxItems = 2000) {
  const root = await doc.getOutline();
  if (!Array.isArray(root) || !root.length) return [];
  const out = [];
  const walk = async (nodes, depth) => {
    for (const node of nodes || []) {
      if (out.length >= maxItems) return;
      let page = null;
      try {
        let dest = node.dest;
        if (typeof dest === "string") dest = await doc.getDestination(dest);
        if (Array.isArray(dest) && dest[0] != null) {
          page = typeof dest[0] === "number" ? dest[0] + 1 : (await doc.getPageIndex(dest[0])) + 1;
        }
      } catch {
        page = null;
      }
      const title = String(node.title || "").replace(/\s+/g, " ").trim();
      if (title && page) out.push({ title, page, depth });
      if (node.items?.length) await walk(node.items, depth + 1);
    }
  };
  await walk(root, 0);
  return out;
}

/** Ruled table grids of one page; any failure falls back to stream order. */
export async function pageTableGrids(page) {
  try {
    const ops = await page.getOperatorList();
    const [x1, y1, x2, y2] = page.view || [0, 0, 612, 792];
    return detectTableGrids(extractRulingLines(ops, OPS, { width: x2 - x1, height: y2 - y1 }));
  } catch {
    return [];
  }
}

function alignPageCount(pages, numPages) {
  if (pages.length === numPages) return pages;
  if (pages.length === 1 && numPages > 1) {
    return [{ page: 1, text: pages[0].text, charCount: pages[0].charCount }];
  }
  return pages.slice(0, numPages);
}

export async function extractAllPdfs(pdfDir, options = {}) {
  const limit =
    Number.isFinite(options.limit) && options.limit > 0 ? Math.floor(options.limit) : Infinity;
  const files = (await fs.readdir(pdfDir))
    .filter((f) => f.toLowerCase().endsWith(".pdf"))
    .sort()
    .slice(0, limit);
  const documents = [];
  const scanned = [];
  const extractErrors = [];

  for (const file of files.sort()) {
    const full = path.join(pdfDir, file);
    try {
      const doc = await extractPdfPages(full);
      doc.documentId = file.replace(/\.pdf$/i, "");
      doc.pdfPath = full;
      if (doc.likelyScanned) {
        scanned.push({
          documentId: doc.documentId,
          fileName: file,
          pageCount: doc.pageCount,
          avgCharsPerPage: doc.avgCharsPerPage,
          totalChars: doc.totalChars,
          extractionMethod: doc.extractionMethod,
          reason: "low_text_density",
          includedInIndex: true,
        });
      }
      documents.push(doc);
    } catch (err) {
      const message = err?.message || String(err);
      console.warn(`[rag] extract failed ${file}: ${message}`);
      extractErrors.push({
        documentId: file.replace(/\.pdf$/i, ""),
        fileName: file,
        reason: "extract_error",
        error: message,
        includedInIndex: true,
      });
    }
  }

  const totalOnDisk = (await fs.readdir(pdfDir)).filter((f) =>
    f.toLowerCase().endsWith(".pdf")
  ).length;
  return { documents, scanned, extractErrors, pdfCount: totalOnDisk, processedCount: files.length };
}

import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

import { SCANNED_CHARS_PER_PAGE } from "./config.js";

const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse");

const __ragDir = path.dirname(fileURLToPath(import.meta.url));
const STANDARD_FONT_DATA_URL = pathToFileURL(
  path.join(__ragDir, "../../node_modules/pdfjs-dist/standard_fonts/")
).href;

async function extractWithPdfParse(buffer) {
  const parsed = await pdfParse(buffer);
  const raw = String(parsed.text || "");
  const pageCount = parsed.numpages || 1;
  const chunks = raw.split("\f");
  const pages = [];
  for (let p = 0; p < Math.max(pageCount, chunks.length); p++) {
    const text = (chunks[p] || "").replace(/\r\n/g, "\n").trim();
    pages.push({ page: p + 1, text, charCount: text.length });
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
 */
export function pdfjsItemsToText(items = []) {
  const lines = [];
  let cur = null;

  const finishLine = () => {
    if (cur && cur.text.trim()) lines.push(cur);
    cur = null;
  };

  for (const item of items) {
    if (!item || !("str" in item)) continue;
    const str = String(item.str ?? "");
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
      const paragraphGap = dy > lineH * 1.9 || dy < -lineH * 0.5;
      out.push(paragraphGap ? "\n\n" : "\n");
    }
    out.push(line.text.replace(/[ \t]+/g, " ").trim());
  }
  return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

export async function extractPdfPages(pdfPath) {
  const buffer = await fs.readFile(pdfPath);
  const data = new Uint8Array(buffer);
  const doc = await getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
    standardFontDataUrl: STANDARD_FONT_DATA_URL,
  }).promise;

  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const text = pdfjsItemsToText(content.items);
    pages.push({ page: p, text, charCount: text.length });
  }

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
  };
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
      extractErrors.push({
        documentId: file.replace(/\.pdf$/i, ""),
        fileName: file,
        reason: "extract_error",
        error: err.message,
        includedInIndex: true,
      });
    }
  }

  const totalOnDisk = (await fs.readdir(pdfDir)).filter((f) =>
    f.toLowerCase().endsWith(".pdf")
  ).length;
  return { documents, scanned, extractErrors, pdfCount: totalOnDisk, processedCount: files.length };
}

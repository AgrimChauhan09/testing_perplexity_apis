import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";

import { SCANNED_CHARS_PER_PAGE } from "./config.js";
import { CONTROL_CHARS, detectTableGrids, extractRulingLines, gridIndexForItem, renderTableGrid } from "./pdfTableLayout.js";
import { guardTokens, tokenRecall } from "./v2/doclingTables.js";
import { dropHiddenItems } from "./v2/hiddenText.js";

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
/**
 * Reading order for a page whose prose sits in two columns. TI front pages draw the
 * "Features" (left) and "Description" (right) columns line by line on shared baselines,
 * and a wide whitespace item bridges the gutter, so both columns were joined into one
 * line: "– 500-mA RMS, 2-A Peak per H-Bridge in PW includes circuitry to regulate…"
 * (DRV8833), which lost which package each current belongs to.
 *
 * Returns item indices in reading order: everything above the two-column band, then the
 * left column, then the right column, then everything below. Only prose qualifies: both
 * sides need many items of mostly letters, no item may straddle the gutter inside the
 * band, and the band holds no ruled table / Docling region - an unruled spec table
 * (short numeric cells) never matches. Returns null when the page is not two-column prose.
 */
export function twoColumnReadingOrder(items = [], skip = () => false) {
  if (process.env.RAG_V2_COLUMN_SPLIT === "0") return null;
  const boxes = [];
  items.forEach((it, i) => {
    if (!it || !("str" in it)) return;
    const s = String(it.str ?? "");
    const tr = it.transform || [1, 0, 0, 1, 0, 0];
    boxes.push({ i, x: tr[4], y: tr[5], w: Number(it.width) || 0, s, blank: !s.trim(), skip: skip(i) });
  });
  const text = boxes.filter((b) => !b.blank);
  if (text.length < 40) return null;
  const right = Math.max(...text.map((b) => b.x + b.w));
  const left = Math.min(...text.map((b) => b.x));
  const width = right - left;
  if (width < 200) return null;
  const proseStats = (list) => {
    const chars = list.reduce((n, b) => n + b.s.trim().length, 0);
    const letters = list.reduce((n, b) => n + (b.s.match(/[A-Za-z]/g) || []).length, 0);
    return { n: list.length, avg: list.length ? chars / list.length : 0, letterShare: chars ? letters / chars : 0 };
  };
  // Try gutter positions crossed by the fewest items first: scanning from 0.40 stopped at a
  // position inside the left column, where its long bullet lines straddle the "gutter" and
  // cut the band to a third of the columns (TPS386000-Q1 page 1).
  const gutters = [];
  for (let f = 0.4; f <= 0.6001; f += 0.02) {
    const g = left + width * f;
    gutters.push({ g, cross: text.filter((b) => b.x < g - 2 && b.x + b.w > g + 2).length });
  }
  gutters.sort((a, b) => a.cross - b.cross || Math.abs(a.g - (left + width / 2)) - Math.abs(b.g - (left + width / 2)));
  const accepted = [];
  for (const { g } of gutters) {
    const L = text.filter((b) => b.x + b.w <= g - 2);
    const R = text.filter((b) => b.x >= g + 2);
    if (L.length < 15 || R.length < 15) continue;
    // The band: the tallest stretch of the page, between items that straddle the gutter
    // (a full-width title above, a schematic below), where both columns hold text.
    const crossY = text.filter((b) => b.x < g - 2 && b.x + b.w > g + 2).map((b) => b.y);
    const cuts = [Infinity, ...crossY.sort((a, b) => b - a), -Infinity];
    let best = null;
    for (let c = 0; c + 1 < cuts.length; c++) {
      const hi = cuts[c];
      const lo = cuts[c + 1];
      const segL = L.filter((b) => b.y < hi - 1 && b.y > lo + 1);
      const segR = R.filter((b) => b.y < hi - 1 && b.y > lo + 1);
      const score = Math.min(segL.length, segR.length);
      if (!best || score > best.score) best = { score, segL, segR };
    }
    const early = (why) => process.env.RAG_V2_COLUMN_DEBUG === "1" && console.error(`[columns] g=${g.toFixed(0)} early-reject ${why}`);
    if (!best || best.score < 15) { early(`band score ${best?.score} cross=${crossY.length}`); continue; }
    let top = Math.min(Math.max(...best.segL.map((b) => b.y)), Math.max(...best.segR.map((b) => b.y)));
    let bottom = Math.max(Math.min(...best.segL.map((b) => b.y)), Math.min(...best.segR.map((b) => b.y)));
    // A ruled table / figure grid across the gutter at the bottom (or top) of the band ends
    // the two columns there: the band stops above (below) it instead of being rejected
    // (TPS62404 page 1: Features | Description over a full-width application circuit).
    {
      const spanning = boxes.filter((b) => b.skip && !b.blank && b.y <= top + 1 && b.y >= bottom - 1);
      if (spanning.some((b) => b.x < g) && spanning.some((b) => b.x + b.w > g)) {
        const mid = (top + bottom) / 2;
        const ys = spanning.map((b) => b.y);
        if (ys.every((y) => y < mid)) bottom = Math.max(...ys) + 2;
        else if (ys.every((y) => y > mid)) top = Math.min(...ys) - 2;
      }
    }
    if (top - bottom < 120) { early(`band height ${(top - bottom).toFixed(0)}`); continue; }
    const inBand = (b) => b.y <= top + 1 && b.y >= bottom - 1;
    const crossing = text.filter((b) => inBand(b) && b.x < g - 2 && b.x + b.w > g + 2);
    if (crossing.length > 1) { early(`crossing ${crossing.length}`); continue; }
    // A ruled table / Docling region inside one column keeps its place in that column;
    // one that spans the gutter means this is not a two-column page.
    const tableItems = boxes.filter((b) => b.skip && inBand(b) && !b.blank);
    if (tableItems.length && tableItems.some((b) => b.x < g) && tableItems.some((b) => b.x + b.w > g)) { early("table spans gutter"); continue; }
    if (process.env.RAG_V2_COLUMN_DEBUG === "1") {
      console.error(`[columns] g=${g.toFixed(0)} band=${bottom.toFixed(0)}..${top.toFixed(0)} L=${L.filter(inBand).length} R=${R.filter(inBand).length}`);
    }
    const lb = L.filter(inBand);
    const rb = R.filter(inBand);
    const ls = proseStats(lb);
    const rs = proseStats(rb);
    // Prose on both sides: plenty of letters, few purely numeric cells (an unruled spec
    // table is mostly short numbers).
    const letters = (list) => list.reduce((n, b) => n + (b.s.match(/[A-Za-z]/g) || []).length, 0);
    const numericShare = (list) => list.filter((b) => /^[\s\d.,±+–−-]+[a-zA-Zµ°%Ω]{0,3}$/.test(b.s.trim())).length / Math.max(1, list.length);
    const dbg = (why) => process.env.RAG_V2_COLUMN_DEBUG === "1" && console.error(`[columns]   reject ${why}`);
    if (ls.n < 15 || rs.n < 15 || letters(lb) < 300 || letters(rb) < 300) { dbg(`prose L=${letters(lb)} R=${letters(rb)}`); continue; }
    if (ls.letterShare < 0.6 || rs.letterShare < 0.6 || numericShare(lb) > 0.3 || numericShare(rb) > 0.3) { dbg(`share ${ls.letterShare.toFixed(2)}/${rs.letterShare.toFixed(2)} num ${numericShare(lb).toFixed(2)}/${numericShare(rb).toFixed(2)}`); continue; }
    // An unruled table across the gutter ("LM555CMX | LM555CM | SOIC 8L | Tape & Reel")
    // also puts text on both sides of one baseline, but in short cells: when shared
    // baselines carry short text on either side, this is a table row, not two columns.
    const lineText = (list) => {
      const m = new Map();
      for (const b of list) {
        const k = [...m.keys()].find((y) => Math.abs(y - b.y) <= 2) ?? b.y;
        m.set(k, `${m.get(k) || ""} ${b.s}`.trim());
      }
      return m;
    };
    const lLines = lineText(lb);
    const rLines = lineText(rb);
    let sharedLines = 0;
    let shortShared = 0;
    for (const [y, rt] of rLines) {
      const ly = [...lLines.keys()].find((k) => Math.abs(k - y) <= 2);
      if (ly === undefined) continue;
      sharedLines++;
      // Numbered section headings side by side ("1 Features" | "3 Description") are prose
      // page structure, not table cells.
      const heading = (t) => /^\d{1,2}(?:\.\d+)*\s+[A-Z][A-Za-z ]{2,40}$/.test(t.trim());
      if (heading(lLines.get(ly)) || heading(rt)) continue;
      if (Math.min(lLines.get(ly).length, rt.length) < 12) shortShared++;
    }
    if (shortShared > 2 && shortShared > sharedLines * 0.2) { dbg(`short shared ${shortShared}/${sharedLines}`); continue; }
    // Only worth reordering when the content stream really alternates between the columns.
    const side = new Map([...lb.map((b) => [b.i, "L"]), ...rb.map((b) => [b.i, "R"])]);
    let switches = 0;
    let last = "";
    for (const b of text) {
      const s = side.get(b.i);
      if (!s) continue;
      if (last && s !== last) switches++;
      last = s;
    }
    if (switches < 6) { dbg(`switches ${switches}`); continue; }
    const above = [];
    const colL = [];
    const colR = [];
    const below = [];
    const crossSet = new Set(crossing.map((b) => b.i));
    for (const b of boxes) {
      if (b.y > top + 1) above.push(b.i);
      else if (b.y < bottom - 1) below.push(b.i);
      else if (crossSet.has(b.i) || b.x + b.w / 2 < g) colL.push(b.i);
      else colR.push(b.i);
    }
    accepted.push({ height: top - bottom, order: [...above, ...colL, ...colR, ...below] });
  }
  // Every accepted gutter is a valid split; the one covering the tallest band wins (a gutter
  // inside the left column passes too, on a short band, leaving the rest interleaved).
  if (!accepted.length) return null;
  return accepted.sort((a, b) => b.height - a.height)[0].order;
}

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

  // Two-column prose (front-page Features | Description) is read column by column.
  const readingOrder =
    options.columnSplit === false
      ? null
      : twoColumnReadingOrder(items, (i) => (reps.length && repOf[i] >= 0) || (grids.length && gridOf[i] >= 0));
  if (readingOrder && options.columnStats) options.columnStats.pages = (options.columnStats.pages || 0) + 1;
  const order = readingOrder || items.map((_, i) => i);
  for (const idx of order) {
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

/**
 * Loss guard on DISTINCT words: a text layer drawn twice (Miller PowerPoint
 * PDFs) must not halve the recall, and a number pdf.js split into per-glyph
 * items ("1" "80" → Docling "180") counts as kept when the fragment is part of
 * a Docling number.
 */
function uniqueTokenRecall(ours, theirs) {
  const mine = [...new Set(guardTokens(ours))];
  if (!mine.length) return 1;
  const have = new Set(guardTokens(theirs));
  const numbers = [...have].filter((t) => /^[+-]?\d/.test(t)).join(" ");
  const hit = mine.filter((t) => have.has(t) || (/^\d{1,3}$/.test(t) && numbers.includes(t))).length;
  return hit / mine.length;
}
/**
 * Numbers are the payload of a spec table: every distinct number pdf.js read
 * inside the region must survive in the Docling text (a fragment of a split
 * number counts), else our extraction is kept. MMP157: Docling folded the
 * footnote "…expected to be -0.9V" into the last row and dropped "0.9" while
 * the word recall was still ≥ 0.9. DOCLING_REQUIRE_NUMBERS=0 disables.
 */
const DOCLING_REQUIRE_NUMBERS = process.env.DOCLING_REQUIRE_NUMBERS !== "0";
function numbersLost(ours, theirs) {
  const have = new Set(guardTokens(theirs));
  const numbers = [...have].filter((t) => /^[+-]?\d/.test(t)).join(" ");
  return [...new Set(guardTokens(ours))].filter(
    (t) => /^\d+(?:[.,]\d+)*$/.test(t) && !have.has(t) && !(/^\d{1,3}$/.test(t) && numbers.includes(t))
  );
}
/**
 * Row-label consistency: on a line where pdf.js reads a part label ("CSR1206 |
 * 0.5 | ± 100 | 0.01 - 1"), the values on that line belong to that part. The
 * Docling rows carrying the same label must contain them; otherwise Docling
 * shifted rows (SEI CSR table: CSR1206 got the previous row's ± 200). Returns
 * the conflicting labels — any conflict keeps our own extraction.
 */
const PART_LABEL = /^[A-Z]{2,}[A-Z0-9-]*\d[A-Z0-9-]*(?:\(\*\))?$/;
function labelConflicts(memberItems = [], doclingText = "") {
  const lines = new Map();
  for (const it of memberItems) {
    const s = String(it?.str || "").trim();
    if (!s) continue;
    const y = Math.round(Number(it.transform?.[5]) || 0);
    const key = [...lines.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
    if (!lines.has(key)) lines.set(key, []);
    lines.get(key).push({ x: Number(it.transform?.[4]) || 0, s });
  }
  const docRows = new Map();
  for (const line of String(doclingText).split("\n")) {
    if (!line.includes("|")) continue;
    const cells = line.split("|").map((c) => c.trim());
    if (!PART_LABEL.test(cells[0] || "")) continue;
    const set = docRows.get(cells[0]) || new Set();
    for (const t of guardTokens(cells.slice(1).join(" "))) set.add(t);
    docRows.set(cells[0], set);
  }
  if (!docRows.size) return [];
  const out = [];
  for (const parts of lines.values()) {
    parts.sort((a, b) => a.x - b.x);
    const label = parts[0].s;
    if (!PART_LABEL.test(label) || !docRows.has(label)) continue;
    const have = docRows.get(label);
    const numbers = [...have].join(" ");
    const mine = guardTokens(parts.slice(1).map((p) => p.s).join(" ")).filter((t) => /^\d/.test(t));
    if (mine.some((t) => !have.has(t) && !(/^\d{1,3}$/.test(t) && numbers.includes(t)))) out.push(label);
  }
  return out;
}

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
    const g = r.guardText || r.text;
    const recall = Math.max(tokenRecall(ours, r.text), uniqueTokenRecall(ours, r.text), tokenRecall(ours, g), uniqueTokenRecall(ours, g));
    const lost = DOCLING_REQUIRE_NUMBERS ? numbersLost(ours, g) : [];
    const conflicts = DOCLING_REQUIRE_NUMBERS ? labelConflicts(members.map((i) => items[i]), g) : [];
    // A region whose own text layer is shading filler ("ÎÎÎ" symbol-font runs, onsemi
    // 2N3771) also carries overprinted/merged words ("VCECE", "2N37712N3772") that no clean
    // reading can match: there the word bar is lowered — numbers and labels are still checked.
    const noisyLayer = /([À-ÖØ-öø-ÿ])\1{2,}/.test(ours);
    const minRecall = noisyLayer ? Math.min(DOCLING_MIN_RECALL, 0.7) : DOCLING_MIN_RECALL;
    if (members.length < 3 || recall < minRecall || lost.length || conflicts.length) {
      if (stats) stats.rejected = (stats.rejected || 0) + 1;
      if (process.env.DOCLING_GUARD_DEBUG === "1") {
        console.error(`[docling-guard] reject members=${members.length} recall=${recall.toFixed(3)} lost=${JSON.stringify(lost.slice(0, 12))} conflicts=${JSON.stringify(conflicts)} :: ${String(r.text).slice(0, 160).replace(/\n/g, " ⏎ ")}`);
      }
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
  return extractPdfBytes(await fs.readFile(pdfPath), { ...options, fileName: path.basename(pdfPath) });
}

export async function extractPdfBytes(buffer, options = {}) {
  // options.tableReplacements: Map(page → [{x1,y1,x2,y2,text}]) — Docling tables
  // (coordinates relative to the page's origin), options.replacementStats: {used, rejected}
  const tableReplacements = options.tableReplacements instanceof Map ? options.tableReplacements : null;
  const replacementStats = options.replacementStats || {};
  // options.hiddenSpans: Map(page → [{text,x0,y0,x1,y1}]) — text painted over
  // (template leftovers), dropped before layout; options.hiddenStats: {removed, chars}
  const hiddenSpans = options.hiddenSpans instanceof Map ? options.hiddenSpans : null;
  const hiddenStats = options.hiddenStats || {};
  const data = new Uint8Array(buffer);
  const doc = await getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
    standardFontDataUrl: STANDARD_FONT_DATA_URL,
  }).promise;

  try {
    if (options.maxPages && doc.numPages > options.maxPages) {
      throw new Error(`PDF exceeds the ${options.maxPages}-page extraction limit.`);
    }
    const pages = [];
    const tableContext = { lastHeader: "", lastSlots: 0 };
    for (let p = 1; p <= doc.numPages; p++) {
      try {
        const page = await doc.getPage(p);
        const content = await page.getTextContent();
        const operators = tableLayoutEnabled() ? await page.getOperatorList().catch(() => null) : null;
        const grids = operators ? await pageTableGrids(page, operators) : [];
        let replacements = null;
        const pageReps = tableReplacements?.get(p);
        if (pageReps?.length && !(page.rotate % 360)) {
          const [vx, vy] = page.view || [0, 0];
          replacements = pageReps.map((r) => ({ ...r, x1: r.x1 + vx, x2: r.x2 + vx, y1: r.y1 + vy, y2: r.y2 + vy }));
        }
        const visible = hiddenSpans?.get(p)?.length ? dropHiddenItems(content.items, hiddenSpans.get(p), hiddenStats) : content.items;
        const items = grids.length ? restoreSuperscripts(visible, operators, grids) : visible;
        const text = pdfjsItemsToText(items, { grids, tableContext, replacements, replacementStats });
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
            fileName: options.fileName || "",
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
      fileName: options.fileName || "",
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
// pdf.js can combine two adjacent draw calls into a single item even when the
// second call moves up to draw an exponent. Recover that placement from the
// drawing operations when both the original text and its location match.
function restoreSuperscripts(items, { fnArray, argsArray }, grids) {
  const glyphs = (args) => (args?.[0] || []).map((glyph) => glyph?.unicode || "").join("");
  const raised = new Map();
  const key = (x, y, text) => `${x.toFixed(2)}|${y.toFixed(2)}|${text}`;
  for (let i = 0; i + 3 < fnArray.length; i++) {
    if (fnArray[i] !== OPS.setTextMatrix || fnArray[i + 1] !== OPS.showText ||
      fnArray[i + 2] !== OPS.moveText || fnArray[i + 3] !== OPS.showText) continue;
    const [sx, skewY, skewX, sy, x, y] = argsArray[i];
    const [dx, dy] = argsArray[i + 2];
    if (skewX || skewY || sx <= 0 || sy <= 0 || dx <= 0 || dy < 0.2 || dy > 0.65) continue;
    const base = glyphs(argsArray[i + 1]);
    const exponent = glyphs(argsArray[i + 3]);
    if (/^[-+−]?\d+(?:\.\d+)?$/.test(base) && /^[-+−]?\d{1,3}$/.test(exponent)) {
      raised.set(key(x, y, base + exponent), `${base}^${exponent}`);
    }
  }
  if (!raised.size) return items;
  return items.map((item) => {
    if (!item.transform || gridIndexForItem(item, grids) < 0) return item;
    const str = raised.get(key(item.transform[4], item.transform[5], item.str));
    return str ? { ...item, str } : item;
  });
}

export async function pageTableGrids(page, operators) {
  try {
    const ops = operators || await page.getOperatorList();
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

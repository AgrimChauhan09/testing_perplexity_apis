/**
 * Row-wise reconstruction of ruled tables from pdf.js text items + drawing ops.
 *
 * Root cause this fixes: datasheet PDFs write table text cell-by-cell (often a
 * whole column, or a multi-line cell, before the next cell). Rebuilding lines in
 * content-stream order therefore emitted tables COLUMN-wise:
 *
 *     Reference | Part number          (header)
 *     STM32L151CC / STM32L151RC / STM32L151UC / STM32L151VC      (column 1)
 *     STM32L151CCT6 ... / STM32L151VCT6, STM32L151VCH6           (column 2)
 *
 * so the row "STM32L151VC → STM32L151VCT6, STM32L151VCH6" and per-device values
 * ("12-bit ADC channels 14 | 21 | 25") were lost and chunks split them apart.
 *
 * Here the table grid is read from the page's ruling lines (thin filled
 * rectangles / stroked lines), every text item inside the grid is assigned to
 * its row band and column cell by geometry, and each row is emitted as one
 * line: "Flash (Kbytes) | 256", "Number of channels | 14 | 21 | 25".
 */

const RULE_THICKNESS = 2.5; // a "line" drawn as a rectangle is at most this thick
const MERGE_TOL = 1.6; // rules this close (pt) are the same rule
const TOUCH_TOL = 2.5; // h/v rules this close are connected

function multiply(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function apply(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** Axis-aligned box of a user-space rectangle after the CTM. */
function rectBox(m, x, y, w, h) {
  const pts = [apply(m, x, y), apply(m, x + w, y), apply(m, x, y + h), apply(m, x + w, y + h)];
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { x1: Math.min(...xs), x2: Math.max(...xs), y1: Math.min(...ys), y2: Math.max(...ys) };
}

/**
 * Horizontal / vertical ruling segments of one page (PDF user space, same space
 * as pdf.js text item transforms).
 * @returns {{ h: {x1,x2,y}[], v: {x,y1,y2}[] }}
 */
export function extractRulingLines(operatorList, OPS, pageSize = null) {
  const h = [];
  const v = [];
  if (!operatorList?.fnArray || !OPS) return { h, v };
  const { fnArray, argsArray } = operatorList;
  const pageArea = pageSize ? pageSize.width * pageSize.height : Infinity;
  const paintOps = new Set(
    [
      OPS.fill,
      OPS.eoFill,
      OPS.stroke,
      OPS.closeStroke,
      OPS.fillStroke,
      OPS.eoFillStroke,
      OPS.closeFillStroke,
      OPS.closeEOFillStroke,
    ].filter((x) => x != null)
  );
  const stateOps = new Set(
    [
      OPS.setFillRGBColor,
      OPS.setStrokeRGBColor,
      OPS.setFillGray,
      OPS.setStrokeGray,
      OPS.setFillCMYKColor,
      OPS.setStrokeCMYKColor,
      OPS.setFillColor,
      OPS.setStrokeColor,
      OPS.setFillColorN,
      OPS.setStrokeColorN,
      OPS.setFillColorSpace,
      OPS.setStrokeColorSpace,
      OPS.setGState,
      OPS.setLineWidth,
    ].filter((x) => x != null)
  );
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];

  const addBox = (b) => {
    const w = b.x2 - b.x1;
    const ht = b.y2 - b.y1;
    if (w * ht > pageArea * 0.6) return; // page background / full-page frame
    if (ht <= RULE_THICKNESS && w > 4) h.push({ x1: b.x1, x2: b.x2, y: (b.y1 + b.y2) / 2 });
    else if (w <= RULE_THICKNESS && ht > 4) v.push({ x: (b.x1 + b.x2) / 2, y1: b.y1, y2: b.y2 });
    else if (w > 4 && ht > 4) {
      // Stroked / shaded cell box: its edges are rules.
      h.push({ x1: b.x1, x2: b.x2, y: b.y1 }, { x1: b.x1, x2: b.x2, y: b.y2 });
      v.push({ x: b.x1, y1: b.y1, y2: b.y2 }, { x: b.x2, y1: b.y1, y2: b.y2 });
    }
  };
  const addSegment = (a, b) => {
    if (Math.abs(a[1] - b[1]) <= 0.8 && Math.abs(a[0] - b[0]) > 4) {
      h.push({ x1: Math.min(a[0], b[0]), x2: Math.max(a[0], b[0]), y: (a[1] + b[1]) / 2 });
    } else if (Math.abs(a[0] - b[0]) <= 0.8 && Math.abs(a[1] - b[1]) > 4) {
      v.push({ x: (a[0] + b[0]) / 2, y1: Math.min(a[1], b[1]), y2: Math.max(a[1], b[1]) });
    }
  };

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform && Array.isArray(args) && args.length === 6) ctm = multiply(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      const m = Array.isArray(args?.[0]) && args[0].length === 6 ? args[0] : null;
      if (m) ctm = multiply(ctm, m);
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.constructPath) {
      // Some producers (TI) set the fill colour between the path and the paint op.
      let k = i + 1;
      while (k < fnArray.length && k <= i + 6 && stateOps.has(fnArray[k])) k++;
      if (!paintOps.has(fnArray[k])) continue; // clip / endPath — not drawn
      const ops = args?.[0] || [];
      const coords = args?.[1] || [];
      let j = 0;
      let cur = null;
      for (const op of ops) {
        if (op === OPS.rectangle) {
          const [x, y, w, ht] = coords.slice(j, j + 4);
          j += 4;
          addBox(rectBox(ctm, x, y, w, ht));
          cur = null;
        } else if (op === OPS.moveTo) {
          cur = apply(ctm, coords[j], coords[j + 1]);
          j += 2;
        } else if (op === OPS.lineTo) {
          const next = apply(ctm, coords[j], coords[j + 1]);
          j += 2;
          if (cur) addSegment(cur, next);
          cur = next;
        } else if (op === OPS.curveTo) {
          j += 6;
          cur = null;
        } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
          j += 4;
          cur = null;
        }
      }
    }
  }
  return { h, v };
}

function mergeHRules(rules) {
  const sorted = [...rules].sort((a, b) => b.y - a.y || a.x1 - b.x1);
  const out = [];
  for (const r of sorted) {
    const m = out.find(
      (o) => Math.abs(o.y - r.y) <= MERGE_TOL && r.x1 <= o.x2 + TOUCH_TOL && r.x2 >= o.x1 - TOUCH_TOL
    );
    if (m) {
      m.x1 = Math.min(m.x1, r.x1);
      m.x2 = Math.max(m.x2, r.x2);
    } else out.push({ ...r });
  }
  return out;
}

function mergeVRules(rules) {
  const sorted = [...rules].sort((a, b) => a.x - b.x || a.y1 - b.y1);
  const out = [];
  for (const r of sorted) {
    const m = out.find(
      (o) => Math.abs(o.x - r.x) <= MERGE_TOL && r.y1 <= o.y2 + TOUCH_TOL && r.y2 >= o.y1 - TOUCH_TOL
    );
    if (m) {
      m.y1 = Math.min(m.y1, r.y1);
      m.y2 = Math.max(m.y2, r.y2);
    } else out.push({ ...r });
  }
  return out;
}

/**
 * Group ruling lines into table grids: connected components of touching h/v
 * rules with ≥3 horizontal rules (≥2 rows). Borderless "booktabs" tables (only
 * horizontal rules of equal width, close together) are grouped by spacing.
 */
export function detectTableGrids(rules) {
  const h = mergeHRules(rules?.h || []);
  const v = mergeVRules(rules?.v || []);
  const n = h.length + v.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => {
    parent[find(a)] = find(b);
  };
  const ruledHorizontals = new Set();
  for (let i = 0; i < h.length; i++) {
    for (let k = 0; k < v.length; k++) {
      const hr = h[i];
      const vr = v[k];
      if (
        vr.x >= hr.x1 - TOUCH_TOL &&
        vr.x <= hr.x2 + TOUCH_TOL &&
        hr.y >= vr.y1 - TOUCH_TOL &&
        hr.y <= vr.y2 + TOUCH_TOL
      ) {
        ruledHorizontals.add(i);
        union(i, h.length + k);
      }
    }
  }
  // Borderless tables: stack equal-width horizontal rules that sit close together.
  for (let i = 0; i < h.length; i++) {
    if (ruledHorizontals.has(i)) continue;
    for (let k = i + 1; k < h.length; k++) {
      if (ruledHorizontals.has(k)) continue;
      const a = h[i];
      const b = h[k];
      if (
        Math.abs(a.x1 - b.x1) <= 3 &&
        Math.abs(a.x2 - b.x2) <= 3 &&
        Math.abs(a.y - b.y) <= 45 &&
        a.x2 - a.x1 > 60
      ) {
        union(i, k);
      }
    }
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, { h: [], v: [] });
    if (i < h.length) groups.get(root).h.push(h[i]);
    else groups.get(root).v.push(v[i - h.length]);
  }
  const grids = [];
  for (const g of groups.values()) {
    const x1 = Math.min(...g.h.map((r) => r.x1), ...g.v.map((r) => r.x));
    const x2 = Math.max(...g.h.map((r) => r.x2), ...g.v.map((r) => r.x));
    if (x2 - x1 < 40) continue;
    const edges = g.v.filter((r) => r.y2 - r.y1 >= 16);
    const supported = (x, y) => edges.some((r) =>
      Math.abs(r.x - x) <= TOUCH_TOL && y >= r.y1 - TOUCH_TOL && y <= r.y2 + TOUCH_TOL);
    const horizontal = g.h.filter((r) =>
      r.x2 - r.x1 >= (x2 - x1) * 0.15 || (supported(r.x1, r.y) && supported(r.x2, r.y)));
    const ys = uniqueSorted(horizontal.map((r) => r.y)).reverse(); // top → bottom
    if (ys.length < 3) continue;
    const vertical = g.v.filter((r) =>
      horizontal.filter((line) => line.y >= r.y1 - TOUCH_TOL && line.y <= r.y2 + TOUCH_TOL &&
        r.x >= line.x1 - TOUCH_TOL && r.x <= line.x2 + TOUCH_TOL).length >= 2);
    grids.push({ x1, x2, yTop: ys[0], yBottom: ys[ys.length - 1], rowYs: ys, h: horizontal, v: vertical });
  }
  return grids.sort((a, b) => b.yTop - a.yTop);
}

function uniqueSorted(values) {
  const out = [];
  for (const val of [...values].sort((a, b) => a - b)) {
    if (!out.length || val - out[out.length - 1] > MERGE_TOL) out.push(val);
  }
  return out;
}


const SPAN = Symbol("span");
/** C0 control characters some PDFs map glyphs to ("\u0003Adc") — never content. */
export const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function itemGeom(item) {
  const tr = item.transform || [1, 0, 0, 1, 0, 0];
  const h = Math.abs(item.height || tr[3] || 0) || 8;
  // Rotated / vertical text (landscape tables, axis titles): its x/y/width are
  // not in reading orientation, so it never takes part in row reconstruction.
  const rotated = Math.abs(tr[1]) > 0.01 || Math.abs(tr[2]) > 0.01;
  return { x: tr[4], y: tr[5], w: Number(item.width) || 0, h, rotated };
}

/** Index of the grid a text item belongs to, or -1. */
export function gridIndexForItem(item, grids) {
  if (!grids?.length || !item || !String(item.str || "").trim()) return -1;
  const g = itemGeom(item);
  if (g.rotated) return -1;
  const cy = g.y + g.h * 0.3;
  const cx = g.x + g.w / 2;
  for (let i = 0; i < grids.length; i++) {
    const t = grids[i];
    if (cy <= t.yTop + 1 && cy >= t.yBottom - 1 && cx >= t.x1 - 1 && cx <= t.x2 + 1) return i;
  }
  return -1;
}

/** Join items into one visual line (sorted by x, gap → space). */
function itemsToLine(items) {
  const sorted = [...items].sort((a, b) => a.g.x - b.g.x);
  let text = "";
  let endX = null;
  let prev = null;
  for (const it of sorted) {
    const s = String(it.item.str || "").replace(CONTROL_CHARS, "");
    const exponent = prev && /[-+−]?\d+(?:\.\d+)?$/.test(text) && /^[-+−]?\d{1,3}(?=\D|$)/.test(s) &&
      it.g.x >= endX - 0.5 && it.g.x <= endX + 1 &&
      it.g.y - prev.y >= prev.h * 0.2 && it.g.y - prev.y <= prev.h * 0.65;
    if (exponent) {
      text += "^";
      endX = it.g.x;
    }
    if (endX != null) {
      const gap = it.g.x - endX;
      // Footnote marks ("(1)", "*") are set off by a space so the MPN token
      // they follow stays intact for exact-match search ("STM32L151VC (1)").
      // A bare digit right after a digit is only a footnote when it is set as
      // one (smaller or raised); otherwise it is the next digit of the same
      // number — PowerPoint PDFs emit one item per glyph ("1","8","dB" = 18dB).
      const looksLikeMark =
        /^\(.*\)$|^[*†‡]+$/.test(s.trim()) ||
        /[A-Za-z)]$/.test(text) ||
        (prev && (it.g.h < prev.h * 0.85 || it.g.y - prev.y > prev.h * 0.2));
      const footnote = /^\(?\d{1,2}\)?$|^[*†‡]+$/.test(s.trim()) && /[A-Za-z0-9)]$/.test(text) && looksLikeMark;
      if (!exponent && (footnote || gap > Math.max(0.6, it.g.h * 0.12)) && !/\s$/.test(text) && !/^\s/.test(s)) text += " ";
    }
    text += s;
    endX = Math.max(endX ?? -Infinity, it.g.x + it.g.w);
    if (s.trim()) prev = it.g;
  }
  return text.replace(/\s+/g, " ").trim();
}

// Some PDFs repaint the same text (occasionally with trailing punctuation).
// Match the geometry as well as the text so identical values in distinct cells survive.
function distinctItems(items) {
  const distinct = [];
  for (const it of items.sort((a, b) => a.g.x - b.g.x)) {
    const text = it.item.str.trim();
    let index = distinct.length - 1;
    for (; index >= 0; index--) {
      const other = distinct[index];
      if (it.g.x - other.g.x > 0.25) {
        index = -1;
        break;
      }
      if (Math.abs(other.g.y - it.g.y) > 0.25) continue;
      const otherText = other.item.str.trim();
      if (text === otherText || text === otherText.replace(/[,;:]$/, "") ||
        otherText === text.replace(/[,;:]$/, "")) break;
    }
    if (index === -1) distinct.push(it);
    else if (text.length > distinct[index].item.str.trim().length) {
      distinct[index] = { ...it, g: { ...it.g, x: distinct[index].g.x } };
    }
  }
  return distinct;
}

/**
 * Cluster items into visual lines (top → bottom). Items whose vertical extents
 * overlap by ≥40% of the smaller height share a line, so superscript footnote
 * marks ("STM32L151RC" + raised "(1)") stay on their line.
 */
function clusterBaselines(items) {
  const sorted = [...items].sort((a, b) => b.g.y - a.g.y);
  const lines = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    let same = false;
    if (last) {
      const overlap = Math.min(last.top, it.g.y + it.g.h) - Math.max(last.y, it.g.y);
      same = overlap >= Math.min(last.h, it.g.h) * 0.4 || Math.abs(last.y - it.g.y) <= 1.5;
    }
    if (same) {
      last.items.push(it);
      last.y = Math.min(last.y, it.g.y);
      last.top = Math.max(last.top, it.g.y + it.g.h);
      last.h = last.top - last.y;
    } else lines.push({ y: it.g.y, h: it.g.h, top: it.g.y + it.g.h, items: [it] });
  }
  return lines;
}

function joinCellLines(lines) {
  let out = "";
  for (const l of lines) {
    const t = itemsToLine(l.items);
    if (!t) continue;
    if (!out) out = t;
    else if (/[A-Za-z]-$/.test(out) && /^[a-z]/.test(t)) out += t; // "General-" + "purpose"
    else out += ` ${t}`;
  }
  return out;
}

/** x-interval clusters of items (overlapping / near items = one cell). */
function xClusters(items) {
  const sorted = [...items].sort((a, b) => a.g.x - b.g.x);
  const cells = [];
  let cur = null;
  for (const it of sorted) {
    const gapTol = Math.max(4, it.g.h * 1.2);
    if (cur && it.g.x <= cur.x2 + gapTol) {
      cur.items.push(it);
      cur.x2 = Math.max(cur.x2, it.g.x + it.g.w);
    } else {
      cur = { items: [it], x1: it.g.x, x2: it.g.x + it.g.w };
      cells.push(cur);
    }
  }
  return cells;
}

/**
 * Column slots of a grid: interior vertical rules when the table has them,
 * otherwise the gaps between the header row's cells (borderless tables).
 * @returns {number[]} interior boundaries, ascending
 */
const LIMIT_LABEL = /^(min(?:imum)?|typ(?:ical)?|max(?:imum)?|nom(?:inal)?)\.?$/i;

function gridColumnBounds(grid, bands) {
  const fromRules = uniqueSorted(grid.v.map((r) => r.x)).filter((x) => x > grid.x1 + 2 && x < grid.x2 - 2);
  if (fromRules.length) {
    // Sub-columns without their own rules (TI "MIN TYP MAX" under one device
    // group): short header labels spread across one ruled column add bounds.
    const edges = [grid.x1, ...fromRules, grid.x2];
    const extra = [];
    for (const b of bands.slice(0, 3)) {
      for (let i = 0; i + 1 < edges.length; i++) {
        const inside = b.items.filter((it) => it.g.x >= edges[i] - 1 && it.g.x + it.g.w <= edges[i + 1] + 1);
        // MIN can be close enough to touch the next label's gap threshold.
        const labels = inside.filter((it) => LIMIT_LABEL.test(it.item.str.trim())).sort((a, b) => a.g.x - b.g.x);
        for (let k = 1; k < labels.length; k++) {
          const left = labels[k - 1].g;
          const right = labels[k].g;
          if (Math.abs(left.y - right.y) <= 2 && right.x > left.x + left.w) {
            extra.push((left.x + left.w + right.x) / 2);
          }
        }
      }
    }
    return uniqueSorted([...fromRules, ...extra]);
  }
  const header = bands.find((b) => xClusters(b.items).length >= 2);
  if (!header) return [];
  const cl = xClusters(header.items);
  const out = [];
  for (let i = 1; i < cl.length; i++) out.push((cl[i - 1].x2 + cl[i].x1) / 2);
  return out;
}

function slotOf(x, bounds) {
  const idx = bounds.findIndex((b) => x < b);
  return idx < 0 ? bounds.length : idx;
}

/**
 * Cells of one row band with their slot span. Cells are split by the vertical
 * rules crossing this band (a cell spanning merged columns has no rule inside
 * it), else by x-gaps; a cell covers every slot its extent overlaps.
 */
function bandCells(items, grid, band, bounds, limitSlots = new Map()) {
  const mid = (band.lo + band.hi) / 2;
  const crossing = uniqueSorted(
    grid.v.filter((r) => r.y1 - 1 <= mid && r.y2 + 1 >= mid).map((r) => r.x)
  ).filter((x) => x > grid.x1 + 2 && x < grid.x2 - 2);
  let groups;
  if (crossing.length) {
    const edges = [grid.x1, ...crossing, grid.x2];
    const buckets = Array.from({ length: edges.length - 1 }, (_, i) => ({ x1: edges[i], x2: edges[i + 1], items: [] }));
    for (const it of items) {
      const cx = it.g.x + Math.min(it.g.w, 6) / 2; // start-anchored (wide spanning text)
      buckets[Math.min(buckets.length - 1, slotOf(cx, crossing))].items.push(it);
    }
    groups = [];
    const ruledX = uniqueSorted(grid.v.map((r) => r.x));
    for (const b of buckets.filter((x) => x.items.length)) {
      // A ruled column holding unruled sub-columns (MIN/TYP/MAX): split its
      // values by x so "2" lands under TYP and "10" under MAX.
      const sub = bounds.filter((x) => x > b.x1 + 2 && x < b.x2 - 2);
      const cl = sub.length ? xClusters(b.items) : [];
      // Sub-columns that exist only as header labels (no rule anywhere in the
      // table) are never merged cells: a lone value ("2.5" under TYP only)
      // belongs to the sub-column under its own x, not to all of them —
      // spanning it made "MIN 2.5 | TYP 2.5 | MAX 2.5". A cell between RULED
      // columns with the rule missing in this row is a real merged cell.
      const labelOnly = sub.length > 0 && sub.every((x) => !ruledX.some((r) => Math.abs(r - x) <= MERGE_TOL));
      if (labelOnly) {
        const slots = Array.from({ length: sub.length + 1 }, () => []);
        for (const it of b.items) slots[slotOf(it.g.x + Math.min(it.g.w, 6) / 2, sub)].push(it);
        slots.forEach((members, slot) => {
          if (!members.length) return;
          groups.push({ items: members, x1: (sub[slot - 1] ?? b.x1) + 2, x2: (sub[slot] ?? b.x2) - 2 });
        });
        continue;
      }
      // MIN / TYP / MAX cells merged in this row (TI draws no rule between
      // empty limit cells): one value is ONE limit, aligned under its column
      // (right = MAX, centre = TYP) — never all three. Device / variant
      // columns ("Flash (Kbytes) 256" across STM32 parts) still repeat.
      const bs0 = slotOf(b.x1 + 1.5, bounds);
      const bs1 = slotOf(b.x2 - 1.5, bounds);
      let limits = 0;
      let typSlot = -1;
      for (let s = bs0; s <= bs1; s++) {
        if (!limitSlots.has(s)) continue;
        limits += 1;
        if (limitSlots.get(s) === "typ") typSlot = s;
      }
      const limitValue = cl.length === 1 && /^[-−+±<>≤≥\s]*\d+(?:[.\s]\d+)*$/.test(itemsToLine(cl[0].items));
      if (limitValue && limits >= 2 && typSlot >= 0) {
        // A value CENTRED in a merged cell spanning the limit columns is the
        // typical value (TI "Resolution 16 Bits" centred over COND..MAX);
        // off-centre it is the limit it is aligned under (right = MAX).
        const c = cl[0];
        const centre = (c.x1 + c.x2) / 2;
        if (Math.abs(centre - (b.x1 + b.x2) / 2) <= (b.x2 - b.x1) * 0.12) {
          const lo = typSlot > 0 ? bounds[typSlot - 1] : b.x1;
          const hi = typSlot < bounds.length ? bounds[typSlot] : b.x2;
          groups.push({ ...c, x1: lo + 2, x2: hi - 2 });
          continue;
        }
      }
      if (cl.length >= 2 || (limitValue && limits >= 2)) groups.push(...cl);
      else groups.push(b);
    }
  } else {
    groups = xClusters(items);
  }
  return groups.map((g) => {
    const s0 = slotOf(g.x1 + 1.5, bounds);
    const s1 = Math.max(s0, slotOf(g.x2 - 1.5, bounds));
    return { items: g.items, s0, s1, lines: clusterBaselines(g.items) };
  });
}

/**
 * Rows of one band, as slot arrays. Stacked sub-rows without their own rule
 * ("12-bit ADC / Number of channels", min/max limits "3.5 / -3.5" with units
 * "LSB (max) / LSB (min)", device-summary lists) are split when at least two
 * cells have line-aligned multi-line content; single-line cells (labels, units
 * spanning the sub-rows) are repeated on every sub-row. A cell that merely
 * wraps (long description, "(VR = 80 Vdc)" under a parameter name) is not a
 * sub-row and stays joined.
 */
function bandRows(cells, nSlots, limitSlots) {
  if (!cells.length) return [];
  const spansRows = (cell) => cell.items.every((item) => item.verticalSpan);
  const multi = cells.filter((c) => c.lines.length >= 2 && !spansRows(c));
  // Stacked sub-rows have at least one column of short per-line values
  // ("3.5 / -3.5", "1 / 14", "STM32L151VC"); a wrapped description
  // ("drain-source on-state / resistance") with wrapped conditions does not.
  const hasShortStack = multi.some((c) => c.lines.every((l) => itemsToLine(l.items).length <= 16));
  let anchors = [];
  if (multi.length >= 2 && hasShortStack) {
    const all = [];
    multi.forEach((c, ci) => c.lines.forEach((l) => all.push({ y: l.y, h: l.h, ci })));
    all.sort((a, b) => b.y - a.y);
    const clusters = [];
    for (const l of all) {
      const last = clusters[clusters.length - 1];
      if (last && Math.abs(last.y - l.y) <= Math.max(2.5, Math.min(last.h, l.h) * 0.45)) {
        last.cells.add(l.ci);
      } else clusters.push({ y: l.y, h: l.h, cells: new Set([l.ci]) });
    }
    anchors = clusters.filter((c) => c.cells.size >= 2);
  }
  const place = (row, cell, text) => {
    if (!text) return;
    row[cell.s0] = typeof row[cell.s0] === "string" && row[cell.s0] ? `${row[cell.s0]} ${text}` : text;
    for (let s = cell.s0 + 1; s <= cell.s1 && s < nSlots; s++) if (!row[s]) row[s] = { [SPAN]: cell.s0 };
  };
  if (anchors.length >= 2) {
    const nearest = (y) => anchors.reduce((best, a, i) => (Math.abs(a.y - y) < Math.abs(anchors[best].y - y) ? i : best), 0);
    const rows = anchors.map(() => Array(nSlots).fill(""));
    for (const cell of cells) {
      if (spansRows(cell)) {
        rows.forEach((row) => place(row, cell, joinCellLines(cell.lines)));
      } else if (cell.lines.length >= 2) {
        const per = anchors.map(() => []);
        for (const l of cell.lines) per[nearest(l.y)].push(l);
        per.forEach((ls, i) => place(rows[i], cell, joinCellLines(ls)));
      } else {
        const t = joinCellLines(cell.lines);
        const line = cell.lines[0];
        const row = nearest(line.y);
        const aligned = Math.abs(anchors[row].y - line.y) <= Math.max(2, line.h * 0.35);
        if (limitSlots.has(cell.s0) || aligned) place(rows[row], cell, t);
        else rows.forEach((r) => place(r, cell, t));
      }
    }
    return rows;
  }
  const row = Array(nSlots).fill("");
  for (const cell of cells) place(row, cell, joinCellLines(cell.lines));
  return [row];
}

/** Slot array → "a | b |  | d" (spanned slots omitted, interior empties kept, trailing empties trimmed). */
const isSpan = (c) => c != null && typeof c === "object" && SPAN in c;
const cellText = (c) => (typeof c === "string" ? c : "");

/**
 * Chart-grid detector: cells that are long runs of bare numbers (axis ticks:
 * "8 5 8 0 1.5V 3.3V 7 5 …") or that carry a figure caption.
 */
function isChartGrid(slotRows) {
  const cells = slotRows.flat().map(cellText).filter((t) => t.length > 0);
  if (!cells.length) return false;
  let chartLike = 0;
  for (const t of cells) {
    const toks = t.split(/\s+/).filter(Boolean);
    const numeric = toks.filter((x) => /^[-+−]?\d+(?:\.\d+)?[A-Za-zµ°%]{0,3}$/.test(x)).length;
    const figure = /\bFig(?:ure)?\.?\s*\d+[-–.]?\d*\b/.test(t);
    if ((toks.length >= 20 && numeric / toks.length >= 0.5) || (figure && toks.length >= 12)) chartLike += 1;
  }
  return chartLike >= 1 && chartLike >= cells.length * 0.25;
}

/** Which header cell owns each slot (a header cell spanning slots owns all of them). */
function headerOwners(headerRow) {
  return headerRow.map((c, s) => (isSpan(c) ? c[SPAN] : s));
}

/**
 * Slot array → "a | b |  | d". Every slot keeps its position so values stay
 * under their header column. A value spanning slots that belong to DIFFERENT
 * header columns applies to each of them and is repeated ("Flash (Kbytes) |  |
 * 256 | 256 | 256"); a spanned slot under the SAME header column stays empty.
 */
function rowToText(row, owners) {
  const out = row.map((c, s) => {
    if (!isSpan(c)) return cellText(c);
    const origin = c[SPAN];
    const sameHeader = owners && owners[s] === owners[s - 1];
    const value = cellText(row[origin]);
    // Short values ("256", "2", "32 MHz") are repeated per column; long prose
    // spanning columns is stated once (repeating it only burns tokens).
    // Only short VALUES are repeated (numbers / ranges / sizes) — text labels
    // spanning register bit columns ("Interrupt enable") are stated once.
    return sameHeader || !owners || value.length > 24 || !/\d/.test(value) ? "" : value;
  });
  while (out.length && !out[out.length - 1]) out.pop();
  if (!out.some((c) => c)) return "";
  return out.join(" | ");
}

/**
 * Text of one ruled table, one line per row — or null when the grid is not a
 * data table (chart gridlines, boxed figures: fewer than two rows with ≥2
 * filled cells, or mostly empty bands).
 * @returns {null | { text: string, header: string, slots: number }}
 */
export function renderTableGrid(items, grid) {
  const geo = distinctItems(items
    .filter((item) => String(item.str || "").trim())
    .map((item) => ({ item, g: itemGeom(item) }))
    .filter((it) => !it.g.rotated));
  const ys = grid.rowYs;
  const rowRules = ys.map((y) => grid.h.filter((r) => Math.abs(r.y - y) <= MERGE_TOL));
  const bands = [];
  for (let i = 0; i + 1 < ys.length; i++) bands.push({ hi: ys[i], lo: ys[i + 1], items: [] });
  for (const it of geo) {
    const cy = it.g.y + it.g.h * 0.3;
    let row = bands.findIndex((b) => cy <= b.hi + 1 && cy >= b.lo - 1);
    if (row < 0) row = cy > ys[0] ? 0 : bands.length - 1;
    if (!bands[row]) continue;
    // A partial horizontal rule divides only the cells it crosses. Text in a
    // vertically merged cell belongs to every row spanned by that cell.
    const cx = it.g.x + it.g.w / 2;
    const hasRule = (index) => rowRules[index].some((r) => cx >= r.x1 && cx <= r.x2);
    let first = row;
    let last = row;
    while (first > 0 && !hasRule(first)) first--;
    while (last + 1 < bands.length && !hasRule(last + 1)) last++;
    const member = first === last ? it : { ...it, verticalSpan: true };
    for (let i = first; i <= last; i++) bands[i].items.push(member);
  }
  const filled = bands.filter((b) => b.items.length);
  const bounds = gridColumnBounds(grid, filled);
  const nSlots = bounds.length + 1;
  // Slots headed MIN / TYP / MAX (limit columns) in the header bands → kind.
  const limitSlots = new Map();
  for (const b of filled.slice(0, 3)) {
    for (const it of b.items) {
      const m = LIMIT_LABEL.exec(String(it.item.str || "").trim());
      if (m) limitSlots.set(slotOf(it.g.x + it.g.w / 2, bounds), m[1].toLowerCase().slice(0, 3));
    }
  }
  const rows = [];
  let multiCellRows = 0;
  const slotRows = [];
  for (const b of filled) {
    for (const r of bandRows(bandCells(b.items, grid, b, bounds, limitSlots), nSlots, limitSlots)) {
      if (r.filter((c) => cellText(c)).length >= 2) multiCellRows += 1;
      slotRows.push(r);
    }
  }
  // A device heading can span its limit columns on the line above MIN/TYP/MAX.
  // Keep the group and its labels in one header so chunking can repeat them.
  const [parent, child] = slotRows;
  if (parent && child && !parent.some((c) => LIMIT_LABEL.test(cellText(c))) &&
    child.filter((c) => LIMIT_LABEL.test(cellText(c))).length >= 2) {
    const header = child.map((cell, slot) => {
      const label = cellText(cell);
      const owner = parent[slot];
      const group = cellText(isSpan(owner) ? parent[owner[SPAN]] : owner);
      return LIMIT_LABEL.test(label) && group ? `${group} ${label}` : cell || owner;
    });
    slotRows.splice(0, 2, header);
  }
  const owners = slotRows.length ? headerOwners(slotRows[0]) : null;
  for (const r of slotRows) {
    const t = rowToText(r, owners);
    if (t) rows.push(t);
  }
  const textBandRatio = bands.length ? filled.length / bands.length : 0;
  if (multiCellRows < 2 || (bands.length >= 6 && textBandRatio < 0.3)) return null;
  // A framed prose box (legal notice, long note) is not a data table: a single
  // "row" of 1500+ chars means paragraphs were glued together — keep stream order.
  if (rows.some((r) => r.length > 1500)) return null;
  // A grid of charts ("Typical Characteristics" pages: Figure 6-1 | Figure 6-2)
  // is not a data table either: cells hold whole axis-tick sequences and a
  // figure caption. Keep stream order for those.
  if (isChartGrid(slotRows)) return null;
  // Leading empty slots shared by every row (unused label column) are layout, not data.
  const leadOf = (r) => {
    const parts = r.split(" | ");
    let n = 0;
    while (n < parts.length - 1 && !parts[n].trim()) n++;
    return n;
  };
  const lead = Math.min(...rows.map(leadOf));
  const out = lead > 0 ? rows.map((r) => r.split(" | ").slice(lead).join(" | ")) : rows;
  return { text: out.join("\n"), header: out[0] || "", slots: nSlots - lead };
}

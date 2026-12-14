import crypto from "node:crypto";

import { tokenEstimate } from "./config.js";
import { extractPartCandidates } from "./partNumbers.js";
import { applyChunkContextHeader, deriveDocumentParts, enrichChunkMetadata } from "./ragChunkMetadata.js";

// Was 120: silently truncated 50/89 REI and 13/13 testpack datasheets.
const MAX_CHUNKS_PER_DOC = Number(process.env.RAG_MAX_CHUNKS_PER_DOC) || 2000;

const TABLE_PREAMBLE_CUE =
  /\b(?:speed grades?|timing parameters?|clock signals?|instruction cycle|applies to|adsp-|mc\d|table\s+[ivx\d]+)/i;
const GROUPED_PARTS = /\b[A-Za-z]{2,}[\-/][A-Za-z0-9]+(?:\/[A-Za-z0-9\-]+)+\b/g;
const GROUPED_PARTS_TEST = /\b[A-Za-z]{2,}[\-/][A-Za-z0-9]+(?:\/[A-Za-z0-9\-]+)+\b/;

function linesForPreamble(lines, max = 10) {
  const tail = lines.filter((l) => l.trim()).slice(-max);
  return tail.filter((l) => TABLE_PREAMBLE_CUE.test(l) || GROUPED_PARTS_TEST.test(l));
}

function scopePartsFromText(text = "") {
  const parts = new Set();
  for (const m of String(text).matchAll(GROUPED_PARTS)) {
    for (const p of m[0].split("/")) {
      const token = p.includes("-") ? p : `${m[0].split("/")[0].replace(/\d+.*/, "")}${p}`;
      if (p.length >= 4) parts.add(p.trim());
    }
    parts.add(m[0]);
  }
  for (const p of extractPartCandidates(text, { max: 16 })) {
    parts.add(p);
  }
  return [...parts].slice(0, 24);
}

/* ------------------------------------------------------------------ */
/* Section chunker                                                     */
/*                                                                     */
/* Root-cause fix: the previous splitter flushed a block at every      */
/* blank line and then silently dropped any piece < 40 chars. With the */
/* old extractor's blank line after every line that turned each visual */
/* line into a chunk and deleted every short line (ordering rows, pin  */
/* names, table cells), and the 120-chunk cap truncated longer PDFs.   */
/*                                                                     */
/* Now: lines (with their page) are grouped into blocks; blocks are    */
/* packed up to a target size sized for the MiniLM embedder (~256      */
/* tokens); oversized blocks split on line boundaries (tables repeat   */
/* their header row); NOTHING is dropped; tiny remnants are merged.    */
/* ------------------------------------------------------------------ */

const DEFAULT_CHUNK_TARGET_CHARS = 900;
const DEFAULT_CHUNK_MAX_CHARS = 1400;
const DEFAULT_CHUNK_MERGE_BELOW = 280;

export function sectionChunkTargets(env = process.env) {
  const target = Number(env.RAG_CHUNK_TARGET_CHARS) || DEFAULT_CHUNK_TARGET_CHARS;
  const max = Math.max(target, Number(env.RAG_CHUNK_MAX_CHARS) || DEFAULT_CHUNK_MAX_CHARS);
  const mergeBelow = Number(env.RAG_CHUNK_MERGE_BELOW) || DEFAULT_CHUNK_MERGE_BELOW;
  return { target, max, mergeBelow };
}

function isTableRow(line = "") {
  const t = String(line || "").trim();
  if (!t) return false;
  if (/\t/.test(line) || / \| /.test(t)) return true;
  const cols = line.split(/\s{2,}/).filter(Boolean);
  return cols.length >= 3 && /\d/.test(t);
}

/** Section lines -> blocks split on blank lines; each line keeps its page. */
function sectionLinesToBlocks(sec) {
  const lines =
    Array.isArray(sec.lines) && sec.lines.length
      ? sec.lines
      : String(sec.text || "")
          .split("\n")
          .map((text) => ({ text, page: sec.startPage }));
  const blocks = [];
  let buf = [];
  const flush = () => {
    if (buf.some((l) => l.text.trim())) {
      const tableRows = buf.filter((l) => isTableRow(l.text)).length;
      blocks.push({ lines: buf, isTable: tableRows >= 2 && tableRows / buf.length >= 0.3 });
    }
    buf = [];
  };
  for (const l of lines) {
    const text = String(l.text ?? "").replace(/\s+$/, "");
    if (!text.trim()) {
      flush();
      continue;
    }
    buf.push({ text, page: l.page ?? sec.startPage });
  }
  flush();
  return blocks;
}

/**
 * Size of lines in the active unit: characters by default, or REAL embedding
 * tokens when targets.measure is set (v2 pipeline). Datasheet text is ~2.5
 * chars/token (numbers, MPNs, units), so a char budget overflowed the
 * embedder's window for most table chunks.
 */
function textSize(text, targets) {
  return targets?.measure ? targets.measure(text) : text.length;
}

function linesLength(lines, targets) {
  return lines.reduce((n, l) => n + textSize(l.text, targets) + 1, 0);
}

/** Split an over-budget single line into pieces of ≤ max units (word boundaries). */
function splitLongLine(line, targets) {
  if (!targets?.measure) {
    const out = [];
    for (let i = 0; i < line.text.length; i += targets.target) out.push(line.text.slice(i, i + targets.max));
    return out;
  }
  const words = line.text.split(/(\s+)/);
  const out = [];
  let cur = "";
  for (const w of words) {
    if (cur && textSize(cur + w, targets) > targets.target) {
      out.push(cur.trim());
      cur = "";
    }
    cur += w;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Split one oversized block on line boundaries; tables repeat their header row. */
function splitOversizedBlock(block, targets) {
  const out = [];
  // Repeat the table header row in every split piece — but only a SHORT header
  // (≤25% of the budget); a long first line (glued chart text, wrapped prose)
  // plus the next line would overflow the embedding window.
  // The header may sit under a caption ("Electrical Characteristics (TA=25°C…)" then
  // "Part Number | VR | VBR Min | VBR Max | …"): P6KE pieces lost every column name and
  // the writer read 40.2 V standoff as breakdown. A column-name row may take up to 40%.
  let headerLines = [];
  if (block.isTable) {
    const at = block.lines.slice(0, 3).findIndex((l) => isTableRow(l.text));
    const first = block.lines[0];
    if (at === 0 && textSize(first.text, targets) <= targets.max * 0.25) headerLines = [first];
    else if (at > 0 && /[A-Za-z]{3,}/.test(block.lines[at].text)) {
      const lead = block.lines.slice(0, at + 1);
      if (linesLength(lead, targets) <= targets.max * 0.4) headerLines = lead;
    }
  }
  const header = headerLines.length ? headerLines : null;
  let cur = [];
  for (const line of block.lines) {
    // A single enormous line (rare: unbroken text) is window-split.
    if (textSize(line.text, targets) > targets.max) {
      if (cur.length) out.push({ lines: cur, isTable: block.isTable });
      cur = [];
      for (const piece of splitLongLine(line, targets)) {
        out.push({ lines: [{ text: piece, page: line.page }], isTable: false });
      }
      continue;
    }
    if (cur.length && linesLength(cur, targets) + textSize(line.text, targets) + 1 > targets.max) {
      out.push({ lines: cur, isTable: block.isTable });
      cur = header && !header.includes(line) ? [...header] : [];
    }
    cur.push(line);
  }
  if (cur.length) out.push({ lines: cur, isTable: block.isTable });
  return out;
}

/** Device/series header lines just above a table (multi-device datasheets). */
function tablePreambleScope(prevLines = []) {
  const pre = linesForPreamble(prevLines.map((l) => l.text));
  if (!pre.length) return { preambleText: "", scopeParts: [] };
  const preambleText = pre.join("\n");
  return { preambleText, scopeParts: scopePartsFromText(preambleText) };
}

const TABLE_CAPTION = /^(?:table|tab\.)\s*[ivx\d]+[a-z]?\s*[.:\-–—]/i;

/**
 * Remove and return the trailing table caption (caption line + up to 2 wrapped
 * continuation lines) from a draft's lines, if the draft ends with one.
 */
function takeTrailingCaption(lines) {
  const nonEmpty = [];
  for (let i = lines.length - 1; i >= 0 && nonEmpty.length < 3; i--) {
    if (lines[i].text.trim()) nonEmpty.push(i);
  }
  const capIdx = nonEmpty.find((i) => TABLE_CAPTION.test(lines[i].text.trim()));
  if (capIdx == null) return [];
  // Keep at least one line in the previous draft.
  if (!lines.slice(0, capIdx).some((l) => l.text.trim())) return [];
  return lines.splice(capIdx).filter((l) => l.text.trim());
}

/** Pack blocks of one section into chunk drafts {lines, isTable, scope}. */
function packSection(sec, targets) {
  const drafts = [];
  let cur = { lines: [], tableLines: 0, preambleText: "", scopeParts: [] };
  let history = [];

  const flush = () => {
    if (!cur.lines.length) return;
    drafts.push({
      section: sec.section,
      sectionPath: sec.sectionPath || null,
      lines: cur.lines,
      isTable: cur.tableLines >= 2 && cur.tableLines / cur.lines.length >= 0.3,
      preambleText: cur.preambleText,
      scopeParts: cur.scopeParts,
    });
    cur = { lines: [], tableLines: 0, preambleText: "", scopeParts: [] };
  };

  for (const block of sectionLinesToBlocks(sec)) {
    const pieces = linesLength(block.lines, targets) > targets.max ? splitOversizedBlock(block, targets) : [block];
    for (const piece of pieces) {
      const size = linesLength(piece.lines, targets);
      if (cur.lines.length && linesLength(cur.lines, targets) + size > targets.target) {
        // A table caption ("Table 2. ... device features") must travel with its
        // rows, not stay at the tail of the previous chunk.
        const caption = piece.isTable ? takeTrailingCaption(cur.lines) : [];
        flush();
        if (caption.length) cur.lines.push(...caption, { text: "", page: piece.lines[0].page });
      }
      if (piece.isTable && !cur.preambleText) {
        const pre = tablePreambleScope(history.slice(-10));
        if (pre.scopeParts.length) {
          cur.preambleText = pre.preambleText;
          cur.scopeParts = pre.scopeParts;
        }
      }
      if (cur.lines.length) cur.lines.push({ text: "", page: piece.lines[0].page });
      cur.lines.push(...piece.lines);
      cur.tableLines += piece.lines.filter((l) => isTableRow(l.text)).length;
      history = [...history, ...piece.lines].slice(-14);
      if (linesLength(cur.lines, targets) >= targets.target) flush();
    }
  }
  flush();
  return drafts;
}

/** Merge tiny drafts (headings, single rows) into a neighbour instead of dropping them. */
function mergeSmallDrafts(drafts, targets) {
  const out = [];
  for (const d of drafts) {
    const prev = out[out.length - 1];
    const dLen = linesLength(d.lines, targets);
    if (prev) {
      const prevLen = linesLength(prev.lines, targets);
      const fits = prevLen + dLen <= targets.max;
      if (fits && (dLen < targets.mergeBelow || prevLen < targets.mergeBelow)) {
        prev.lines = [...prev.lines, { text: "", page: d.lines[0].page }, ...d.lines];
        if (prev.section !== d.section) {
          prev.sections = [...new Set([...(prev.sections || [prev.section]), d.section])];
          if (prevLen < dLen) {
            prev.section = d.section;
            prev.sectionPath = d.sectionPath || prev.sectionPath || null;
          }
        }
        prev.isTable = prev.isTable || d.isTable;
        if (!prev.preambleText && d.preambleText) {
          prev.preambleText = d.preambleText;
          prev.scopeParts = d.scopeParts;
        }
        continue;
      }
    }
    out.push({ ...d, sections: d.sections || [d.section] });
  }
  return out;
}

const NOISE_ONLY = /^[\s|·•.\-–—_=*~#]*$/;

function pushChunk(
  out,
  documentMeta,
  chunkIndex,
  { text, section, sectionPath, sections, startPage, endPage, isTable, extractionMode, scopeParts, sectionDeviceHeader }
) {
  const trimmed = String(text || "").trim();
  if (!trimmed || NOISE_ONLY.test(trimmed)) return chunkIndex;
  const chunkId = makeChunkId(documentMeta.documentId, chunkIndex);
  // Scope only from an explicit device header above a table — never from
  // incidental cross-references in prose ("see MC14538"), which would exclude
  // the document's own part from retrieval.
  const scope = scopeParts?.length
    ? scopeParts
    : sectionDeviceHeader
      ? scopePartsFromText(sectionDeviceHeader)
      : [];
  out.push({
    chunk_id: chunkId,
    text: trimmed,
    metadata: {
      ...documentMeta,
      section,
      sectionPath: sectionPath || null,
      sections: sections && sections.length > 1 ? sections.join(" / ") : null,
      page: startPage,
      pageEnd: endPage ?? startPage,
      chunkIndex,
      chunkId,
      isTable: Boolean(isTable),
      extractionMode: extractionMode || documentMeta.extractionMode || "full",
      tokenEstimate: tokenEstimate(trimmed),
      scopeParts: scope.length ? scope.join(", ") : null,
      sectionDeviceHeader: sectionDeviceHeader || null,
    },
  });
  return chunkIndex + 1;
}

export function chunkSections(sections, documentMeta, options = {}) {
  const targets = options.targets || sectionChunkTargets();
  const extractionMode = options.extractionMode || (options.sparse ? "sparse_text" : "full");
  const docMeta = { ...documentMeta, extractionMode };
  const out = [];
  let chunkIndex = 0;

  const drafts = mergeSmallDrafts(
    sections.flatMap((sec) => packSection(sec, targets)),
    targets
  );

  for (const d of drafts) {
    const pages = d.lines.map((l) => l.page).filter((p) => Number.isFinite(p));
    const text = d.lines
      .map((l) => l.text)
      .join("\n")
      .replace(/\n{3,}/g, "\n\n");
    chunkIndex = pushChunk(out, docMeta, chunkIndex, {
      text,
      section: d.section,
      sectionPath: d.sectionPath || null,
      sections: d.sections,
      startPage: pages.length ? Math.min(...pages) : null,
      endPage: pages.length ? Math.max(...pages) : null,
      isTable: d.isTable,
      extractionMode,
      scopeParts: d.scopeParts,
      sectionDeviceHeader: d.preambleText || null,
    });
  }

  // Safety net only: log loudly instead of silently truncating a datasheet.
  const capApplied = out.length > MAX_CHUNKS_PER_DOC;
  if (capApplied) {
    console.warn(
      `[rag:chunk] ${documentMeta.documentId}: ${out.length} chunks exceeds MAX_CHUNKS_PER_DOC=${MAX_CHUNKS_PER_DOC}; keeping all`
    );
  }
  return { chunks: out, chunkCapApplied: capApplied };
}

/**
 * Scanned / fragmented PDFs: one pseudo-section per page, packed with the same
 * size-bounded packer as text PDFs (a whole page is never appended past max).
 */
export function chunkPagesByCharBudget(pages = [], documentMeta, options = {}) {
  const sections = pages
    .filter((p) => String(p.text || "").trim())
    .map((p) => ({
      section: `Page ${p.page}`,
      startPage: p.page,
      lines: String(p.text || "")
        .split("\n")
        .map((text) => ({ text, page: p.page })),
      text: String(p.text || ""),
    }));
  return chunkSections(sections, { ...documentMeta, extractionMode: "page_batch" }, {
    ...options,
    extractionMode: "page_batch",
  });
}

export function buildMetadataFallbackChunks(documentMeta, products = [], reason = "no_extractable_text") {
  const primary = products[0] || {};
  const mfr = primary.manufacturer || documentMeta.manufacturer || "catalog";
  const names = products.map((p) => p.productName).filter(Boolean);
  const related = names.length > 1 ? names.slice(0, 12).join(", ") : null;
  const lines = [
    `Product datasheet record (${mfr}).`,
    primary.productName ? `Primary part: ${primary.productName}.` : null,
    primary.series ? `Series: ${primary.series}.` : null,
    related ? `Related parts on this datasheet: ${related}.` : null,
    documentMeta.pageCount ? `PDF pages: ${documentMeta.pageCount}.` : null,
    primary.datasheetUrl ? `Datasheet URL: ${primary.datasheetUrl}.` : null,
    `Text extraction note: ${reason}. Content may be scanned or image-based; use the PDF URL for full specs.`,
  ].filter(Boolean);

  const text = lines.join("\n");
  const chunkId = makeChunkId(documentMeta.documentId, 0);
  return [
    {
      chunk_id: chunkId,
      text,
      metadata: {
        ...documentMeta,
        section: "Document metadata",
        page: 1,
        chunkIndex: 0,
        chunkId,
        isTable: false,
        extractionMode: "metadata_only",
        tokenEstimate: tokenEstimate(text),
      },
    },
  ];
}

function makeChunkId(documentId, index) {
  return crypto
    .createHash("sha256")
    .update(`${documentId}:${index}`)
    .digest("hex")
    .slice(0, 24);
}

export function attachProductMetadata(chunks, products = [], documentMeta = {}) {
  // Document-level part identity: catalogue base/generic + orderable variants
  // printed in the datasheet (ordering tables). Chunks now cover the full text.
  const fullText = chunks.map((c) => String(c.text || "").replace(/^\[Datasheet: [^\]\n]*\]\n/, "")).join("\n");
  const parts = deriveDocumentParts(fullText, products, documentMeta);
  const docMeta = {
    ...documentMeta,
    documentParts: parts.all.length ? parts.all.join(", ") : null,
  };
  return chunks.map((c) => applyChunkContextHeader(enrichChunkMetadata(c, products, docMeta)));
}

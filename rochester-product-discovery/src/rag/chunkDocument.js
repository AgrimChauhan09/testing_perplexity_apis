import crypto from "node:crypto";

import { chunkCharTargets, tokenEstimate } from "./config.js";
import { extractPartCandidates } from "./partNumbers.js";

const MAX_CHUNKS_PER_DOC = 120;
const MIN_CHUNK_CHARS = 400;

const TABLE_PREAMBLE_CUE =
  /\b(?:speed grades?|timing parameters?|clock signals?|instruction cycle|applies to|adsp-|mc\d|table\s+[ivx\d]+)/i;
const GROUPED_PARTS = /\b[A-Za-z]{2,}[\-/][A-Za-z0-9]+(?:\/[A-Za-z0-9\-]+)+\b/;

function linesForPreamble(lines, max = 10) {
  const tail = lines.filter((l) => l.trim()).slice(-max);
  return tail.filter((l) => TABLE_PREAMBLE_CUE.test(l) || GROUPED_PARTS.test(l));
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

function isTableLikeLine(line = "") {
  const t = line.trim();
  if (!t || t.length < 8) return false;
  if (/\t/.test(line)) return true;
  const cols = line.split(/\s{2,}/).filter(Boolean);
  if (cols.length >= 3 && /\d/.test(t)) return true;
  return false;
}

/** Group consecutive table-like lines; attach device/speed heading lines as table preamble. */
function splitIntoBlocks(text) {
  const lines = text.split("\n");
  const blocks = [];
  let buf = [];
  let tableRun = 0;
  let proseLines = [];

  const flush = (type) => {
    if (!buf.length) return;
    let body = buf.join("\n").trim();
    let preambleText = "";
    let scopeParts = [];
    if (type === "table") {
      const pre = linesForPreamble(proseLines);
      if (pre.length) {
        preambleText = pre.join("\n");
        body = `${preambleText}\n${body}`;
        scopeParts = scopePartsFromText(preambleText);
      }
    }
    blocks.push({ type, text: body, preambleText, scopeParts });
    buf = [];
    tableRun = 0;
  };

  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (tableRun >= 2) flush("table");
      else if (buf.length) flush("prose");
      proseLines = [];
      continue;
    }
    const tableLine = isTableLikeLine(line);
    if (tableLine) {
      if (tableRun === 0 && buf.length) {
        proseLines = [...proseLines, ...buf];
        flush("prose");
      }
      buf.push(line);
      tableRun += 1;
    } else {
      if (tableRun >= 2) flush("table");
      else if (tableRun === 1) {
        buf.push(line);
        tableRun = 0;
        flush("prose");
        proseLines = [];
        continue;
      }
      tableRun = 0;
      buf.push(line);
      proseLines.push(line);
      if (proseLines.length > 14) proseLines.shift();
    }
  }
  if (tableRun >= 2) flush("table");
  else flush("prose");
  return blocks.filter((b) => b.text.length >= 20);
}

function slidingWindows(text, targets) {
  const { target, max, overlap } = targets;
  const step = Math.max(200, target - overlap);
  const out = [];
  if (text.length <= max) return [text];
  for (let i = 0; i < text.length; i += step) {
    out.push(text.slice(i, i + max));
    if (i + max >= text.length) break;
  }
  return out;
}

function chunkBlockText(text, type, section, startPage, targets, blockMeta = {}) {
  if (type === "table" || text.length <= targets.max) {
    return [
      {
        text,
        section,
        startPage,
        isTable: type === "table",
        scopeParts: blockMeta.scopeParts || [],
        sectionDeviceHeader: blockMeta.preambleText || null,
      },
    ];
  }

  const paras = text.split(/\n\n+/);
  const chunks = [];
  let current = "";

  for (const para of paras) {
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length <= targets.target) {
      current = candidate;
      continue;
    }
    if (current.length >= MIN_CHUNK_CHARS) {
      chunks.push({ text: current, section, startPage, isTable: false });
      current = "";
    }
    if (para.length > targets.max) {
      for (const part of slidingWindows(para, targets)) {
        if (part.length >= MIN_CHUNK_CHARS) {
          chunks.push({ text: part, section, startPage, isTable: false });
        }
      }
    } else {
      current = para;
    }
  }
  if (current.length >= MIN_CHUNK_CHARS) {
    chunks.push({ text: current, section, startPage, isTable: false });
  } else if (current && chunks.length) {
    chunks[chunks.length - 1].text += `\n\n${current}`;
  } else if (current) {
    chunks.push({ text: current, section, startPage, isTable: false });
  }
  return chunks;
}

const MIN_CHUNK_CHARS_SPARSE = 20;

function pushChunk(out, documentMeta, chunkIndex, { text, section, startPage, isTable, extractionMode, scopeParts, sectionDeviceHeader }) {
  const trimmed = String(text || "").trim();
  if (trimmed.length < MIN_CHUNK_CHARS_SPARSE) return chunkIndex;
  const chunkId = makeChunkId(documentMeta.documentId, chunkIndex);
  const scope =
    scopeParts?.length ? scopeParts : scopePartsFromText(sectionDeviceHeader || section || trimmed.slice(0, 400));
  out.push({
    chunk_id: chunkId,
    text: trimmed,
    metadata: {
      ...documentMeta,
      section,
      page: startPage,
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

/** When line breaks flush tiny blocks, slide over full section text. */
function chunkSectionSlidingFallbackFixed(sec, documentMeta, out, chunkIndex, targets, extractionMode) {
  const text = String(sec.text || "").trim();
  if (!text) return chunkIndex;
  for (const part of slidingWindows(text, targets)) {
    if (chunkIndex >= MAX_CHUNKS_PER_DOC) break;
    chunkIndex = pushChunk(out, documentMeta, chunkIndex, {
      text: part,
      section: sec.section,
      startPage: sec.startPage,
      isTable: false,
      extractionMode,
    });
  }
  return chunkIndex;
}

export function chunkSections(sections, documentMeta, options = {}) {
  const targets = chunkCharTargets();
  const minChars = options.sparse ? MIN_CHUNK_CHARS_SPARSE : 40;
  const extractionMode = options.sparse ? "sparse_text" : "full";
  const docMeta = { ...documentMeta, extractionMode };
  const out = [];
  let chunkIndex = 0;
  let capApplied = false;

  for (const sec of sections) {
    if (chunkIndex >= MAX_CHUNKS_PER_DOC) {
      capApplied = true;
      break;
    }
    const blocks = splitIntoBlocks(sec.text);
    for (const block of blocks) {
      if (chunkIndex >= MAX_CHUNKS_PER_DOC) {
        capApplied = true;
        break;
      }
      const parts = chunkBlockText(
        block.text,
        block.type,
        sec.section,
        sec.startPage,
        targets,
        { scopeParts: block.scopeParts, preambleText: block.preambleText }
      );
      for (const part of parts) {
        if (chunkIndex >= MAX_CHUNKS_PER_DOC) {
          capApplied = true;
          break;
        }
        if (part.text.length < minChars) continue;
        chunkIndex = pushChunk(out, docMeta, chunkIndex, {
          text: part.text,
          section: part.section,
          startPage: part.startPage,
          isTable: part.isTable,
          extractionMode,
          scopeParts: part.scopeParts,
          sectionDeviceHeader: part.sectionDeviceHeader,
        });
      }
    }
  }

  if (!out.length && sections.some((s) => String(s.text || "").trim().length >= minChars)) {
    for (const sec of sections) {
      if (chunkIndex >= MAX_CHUNKS_PER_DOC) {
        capApplied = true;
        break;
      }
      chunkIndex = chunkSectionSlidingFallbackFixed(sec, docMeta, out, chunkIndex, targets, "sliding_fallback");
    }
  }

  return { chunks: out, chunkCapApplied: capApplied };
}

/**
 * Batch consecutive pages until char budget (scanned / fragmented PDFs).
 */
export function chunkPagesByCharBudget(pages = [], documentMeta, options = {}) {
  const targets = chunkCharTargets();
  const out = [];
  let chunkIndex = 0;
  let capApplied = false;
  let buf = "";
  let startPage = pages[0]?.page || 1;
  let endPage = startPage;

  const flush = () => {
    const text = buf.trim();
    if (text.length < MIN_CHUNK_CHARS_SPARSE) {
      buf = "";
      return;
    }
    if (chunkIndex >= MAX_CHUNKS_PER_DOC) {
      capApplied = true;
      buf = "";
      return;
    }
    const pageLabel = startPage === endPage ? startPage : `${startPage}-${endPage}`;
    chunkIndex = pushChunk(out, { ...documentMeta, extractionMode: "page_batch" }, chunkIndex, {
      text,
      section: `Pages ${pageLabel}`,
      startPage,
      isTable: false,
      extractionMode: "page_batch",
    });
    buf = "";
  };

  for (const page of pages) {
    const t = String(page.text || "").trim();
    if (!t) continue;
    if (!buf) startPage = page.page;
    endPage = page.page;
    const candidate = buf ? `${buf}\n\n${t}` : t;
    if (candidate.length >= targets.target && buf.length >= MIN_CHUNK_CHARS) {
      flush();
      buf = t;
      startPage = page.page;
      endPage = page.page;
    } else {
      buf = candidate;
    }
    if (buf.length >= targets.max) flush();
  }
  flush();

  if (!out.length && pages.length) {
    const joined = pages
      .map((p) => String(p.text || "").trim())
      .filter(Boolean)
      .join("\n\n");
    if (joined.length >= MIN_CHUNK_CHARS_SPARSE) {
      for (const part of slidingWindows(joined, targets)) {
        if (chunkIndex >= MAX_CHUNKS_PER_DOC) {
          capApplied = true;
          break;
        }
        chunkIndex = pushChunk(out, { ...documentMeta, extractionMode: "page_sliding" }, chunkIndex, {
          text: part,
          section: "Document",
          startPage: pages[0].page,
          isTable: false,
          extractionMode: "page_sliding",
        });
      }
    }
  }

  return { chunks: out, chunkCapApplied: capApplied };
}

export function buildMetadataFallbackChunks(documentMeta, products = [], reason = "no_extractable_text") {
  const primary = products[0] || {};
  const names = products.map((p) => p.productName).filter(Boolean);
  const related = names.length > 1 ? names.slice(0, 12).join(", ") : null;
  const lines = [
    "Rochester Electronics (REI) product datasheet record.",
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

export function attachProductMetadata(chunks, products = []) {
  const primary = products[0] || {};
  return chunks.map((c) => ({
    ...c,
    metadata: {
      ...c.metadata,
      productId: primary.productId || null,
      productName: primary.productName || null,
      productGeneric: primary.productGeneric || primary.series || null,
      manufacturer: primary.manufacturer || "REI",
      series: primary.series || null,
      datasheetUrl: primary.datasheetUrl || c.metadata.datasheetUrl || null,
      productUrl: primary.productUrl || null,
      relatedProducts: products.map((p) => ({
        productId: p.productId,
        productName: p.productName,
        series: p.series,
      })),
      productCount: products.length,
    },
  }));
}

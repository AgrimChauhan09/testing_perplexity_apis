/**
 * v2: one canonical PDF → cleaned, sectioned, token-budgeted chunks with typed
 * metadata. Pure per-document work (no global state) so it runs in workers and
 * resumes per document.
 */
import crypto from "node:crypto";

import { autoOcrEnabled, ensureAutoOcrSidecar } from "../autoOcr.js";
import { chunkSections, buildMetadataFallbackChunks } from "../chunkDocument.js";
import { cleanDocumentPages } from "../cleanText.js";
import { SCANNED_CHARS_PER_PAGE } from "../config.js";
import { extractPdfPages } from "../extractPdf.js";
import { loadDoclingTables } from "./doclingTables.js";
import { loadHiddenSpans } from "./hiddenText.js";
import { loadOcrSidecarIfPresent } from "../ocrSidecars.js";
import { extractPartCandidates, normalizePartKey } from "../partNumbers.js";
import { deriveDocumentParts, normalizeManufacturerKey } from "../ragChunkMetadata.js";
import { classifyChunkContent, removeRunningHeadersFooters } from "./documentCleanup.js";
import { PIPELINE_VERSION } from "./config.js";
import { sectionsFromOutline } from "./outlineSections.js";

const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

/** Memoised token counter for one tokenizer (no special tokens; lines are summed). */
export function createTokenMeasure(tokenizer) {
  const cache = new Map();
  return (text) => {
    const t = String(text || "");
    if (!t) return 0;
    let n = cache.get(t);
    if (n == null) {
      n = tokenizer.encode(t, { add_special_tokens: false }).length;
      if (cache.size > 200000) cache.clear();
      cache.set(t, n);
    }
    return n;
  };
}

function shortSectionPath(path = "", max = 90) {
  const parts = String(path || "")
    .split(" > ")
    .map((s) => s.trim())
    .filter(Boolean);
  let out = parts.slice(-2).join(" > ");
  if (out.length > max) out = `${out.slice(0, max - 1)}…`;
  return out;
}

/**
 * Short identity header that is EMBEDDED with the chunk. The full MPN list is
 * NOT in it (it used 50–100 of the 256/512 tokens and made every chunk of a
 * document embed alike); MPNs live in the `mpns` / `chunk_mpns` array fields
 * and in the BM25 text via the chunk body.
 */
export function buildV2Header({ generic, manufacturer, sectionPath, section, page, pageEnd, kind = "datasheet" }) {
  const where = shortSectionPath(sectionPath || section || "");
  const pages = page != null ? (pageEnd != null && pageEnd !== page ? `pp. ${page}-${pageEnd}` : `p. ${page}`) : "";
  const k = kind || "datasheet";
  return `[${[generic ? `${generic} ${k}` : k[0].toUpperCase() + k.slice(1), manufacturer, where, pages].filter(Boolean).join(" | ")}]`;
}

/** Mapping documentType → the word used in chunk headers ("datasheet" unless known otherwise). */
const DOCUMENT_KIND = {
  technicalreference: "technical reference",
  brochure: "brochure",
  catalog: "catalog",
  safetyinstructionmanual: "safety instruction manual",
  usermanual: "user manual",
  manual: "manual",
  applicationnote: "application note",
  whitepaper: "white paper",
  technicalpaper: "technical paper",
  guide: "guide",
  operatinginstructions: "operating instructions",
  installationnote: "installation note",
  accessorysheet: "accessory sheet",
  applicationsolutionbrief: "application brief",
};
export function documentKind(documentType) {
  return DOCUMENT_KIND[String(documentType || "").toLowerCase().replace(/[^a-z]/g, "")] || "datasheet";
}

/**
 * Parts printed in a chunk that belong to this datasheet (family-prefixed or
 * listed in the document's parts), so stray tokens ("DocID022799", "SOD-523")
 * do not become MPNs.
 */
function chunkPartsFor(body, docPartKeys, baseKeys) {
  const out = [];
  const seen = new Set();
  for (const t of extractPartCandidates(body, { max: 200, keepContained: true })) {
    const k = normalizePartKey(t);
    if (seen.has(k)) continue;
    const family = docPartKeys.has(k) || baseKeys.some((b) => k.startsWith(b) && k.length <= b.length + 10);
    if (!family) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= 64) break;
  }
  return out;
}

/**
 * OCR text misreads part numbers ("47038X" → "4703BX"). From OCR'd documents,
 * keep an orderable token only when it is printed at least twice.
 */
function ocrSafeParts(parts, fullText) {
  const counts = new Map();
  for (const t of extractPartCandidates(fullText, { max: 2000, keepContained: true })) {
    const k = normalizePartKey(t);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return parts.filter((p) => (counts.get(normalizePartKey(p)) || 0) >= 2);
}

/**
 * Real text per page AFTER cleaning and running-header removal. Scanned PDFs
 * often carry a text watermark on every page ("Freescale Semiconductor, Inc. /
 * For More Information On This Product") — raw char counts look like a text
 * PDF, so OCR was skipped and the 450-page document produced zero chunks.
 */
function substantiveCharsPerPage(pages) {
  const { pages: clean } = removeRunningHeadersFooters(cleanDocumentPages(pages));
  const total = clean.reduce((n, p) => n + String(p.text || "").replace(/\s+/g, "").length, 0);
  return pages.length ? total / pages.length : 0;
}

/**
 * Share of pages that are effectively image-only. An old scanned datasheet with
 * a text layer only for a header line averages ~150 chars/page — above the
 * average threshold — yet 20 of its 23 pages carry no readable text. A text
 * datasheet has 1000+ chars on most pages (diagram pages are the minority).
 */
const IMAGE_PAGE_MAX_CHARS = Number(process.env.RAG_V2_IMAGE_PAGE_MAX_CHARS || 200);
const IMAGE_PAGE_SHARE_FOR_OCR = Number(process.env.RAG_V2_IMAGE_PAGE_SHARE_FOR_OCR || 0.6);
function imageOnlyPageShare(pages) {
  if (!pages.length) return 0;
  const { pages: clean } = removeRunningHeadersFooters(cleanDocumentPages(pages));
  const low = clean.filter((p) => String(p.text || "").replace(/\s+/g, "").length < IMAGE_PAGE_MAX_CHARS).length;
  return low / pages.length;
}

/**
 * A page whose text layer is GARBLED: fonts without a ToUnicode map decode to
 * symbol soup ("$% $&' &() & &) ($&$ * $ +,-./0123…") in pdf.js and poppler
 * alike — enough characters to look like a text page, none of them readable
 * (Advanced Energy DT72B AC ratio transformer datasheet). Such pages are OCR'd.
 * "|" is ignored: it is our own table-cell separator (drawings / spec tables).
 */
const GARBLED_ODD_SHARE = Number(process.env.RAG_V2_GARBLED_ODD_SHARE || 0.2);
const GARBLED_MAX_WORD_SHARE = Number(process.env.RAG_V2_GARBLED_MAX_WORD_SHARE || 0.15);
export function garbledTextScore(text = "") {
  const s = String(text || "").replace(/\|/g, " ");
  const n = s.replace(/\s+/g, "").length;
  const odd = n ? (s.match(/[$%&'*;?@!<>"#\^`{}~=]/g) || []).length / n : 0;
  const toks = s.split(/\s+/).filter((x) => x.length >= 3 && /[A-Za-z]/.test(x));
  const wordy = toks.filter((x) => /^[(["']?[A-Za-z][a-z]{2,}[)\].,:;'"]*$/.test(x) && /[aeiouy]/i.test(x)).length;
  return { chars: n, odd, wordShare: toks.length ? wordy / toks.length : 0 };
}
/** Drop runs of one repeated Latin-1 glyph (shading / rule filler), keep everything else. */
export function stripFillerGlyphRuns(text = "") {
  return String(text || "")
    .replace(/([À-ÖØ-öø-ÿ])\1+/g, " ")
    // a lone filler glyph left between cells / on its own line on such a page
    .replace(/(^|[\s|])[À-ÖØ-öø-ÿ](?=$|[\s|])/gm, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +\|/g, " |")
    .replace(/\| +/g, "| ");
}

// Fonts whose glyph ids are the character code minus 29 decode as a fixed letter shift:
// "7KHUPDOUHVLVWDQFH" is "Thermalresistance" (Infineon SPW20N60C3). Few odd symbols, so the
// test above passes them; shifted back, the page's datasheet words (Parameter, Symbol, Thermal…) appear.
const shiftBack = (text) =>
  String(text || "").replace(/[!-a]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 29));
const DATASHEET_WORD_RE =
  /(parameter|symbol|values?|unit|conditions|characteristics|typical|gate|drain|source|voltage|current|thermal|avalanche|charge|resistance|ratings?|maximum|temperature|package|page)/gi;
const datasheetWordCount = (text) => new Set((String(text || "").match(DATASHEET_WORD_RE) || []).map((w) => w.toLowerCase())).size;
export function isShiftedTextPage(text = "") {
  if (garbledTextScore(text).chars < 150) return false;
  const plain = datasheetWordCount(text);
  const shifted = datasheetWordCount(shiftBack(text));
  return shifted >= 3 && shifted >= plain + 2;
}

export function isGarbledTextPage(text = "") {
  const g = garbledTextScore(text);
  return (g.chars >= 150 && g.odd > GARBLED_ODD_SHARE && g.wordShare < GARBLED_MAX_WORD_SHARE) || isShiftedTextPage(text);
}

/** Split one over-budget chunk on line, then word, boundaries (metadata copied). */
function enforceBudget(chunk, maxTokens, measure) {
  const body = String(chunk.text || "");
  if (measure(body) <= maxTokens) return [chunk];
  const pieces = [];
  let cur = "";
  const push = () => {
    if (cur.trim()) pieces.push(cur.trim());
    cur = "";
  };
  for (const line of body.split("\n")) {
    const candidate = cur ? `${cur}\n${line}` : line;
    if (measure(candidate) <= maxTokens) {
      cur = candidate;
      continue;
    }
    push();
    if (measure(line) <= maxTokens) {
      cur = line;
      continue;
    }
    for (const word of line.split(/(\s+)/)) {
      if (cur && measure(cur + word) > maxTokens) push();
      cur += word;
    }
  }
  push();
  return pieces.map((text) => ({ ...chunk, text, metadata: { ...chunk.metadata } }));
}

async function extractWithOcr(doc, opts, log) {
  const docling = await loadDoclingTables(opts.doclingDir, doc).catch((e) => {
    log(`[v2] ${doc.documentId.slice(0, 12)} docling sidecar unreadable (${e?.message || e}) — pdf.js only`);
    return null;
  });
  const replacementStats = { used: 0, rejected: 0 };
  const hidden = await loadHiddenSpans(opts.hiddenTextDir, doc).catch(() => null);
  const hiddenStats = { removed: 0, chars: 0 };
  const extracted = await extractPdfPages(doc.pdfPath, {
    tableReplacements: docling?.byPage || null,
    replacementStats,
    hiddenSpans: hidden?.byPage || null,
    hiddenStats,
  });
  // Table shading drawn with a symbol font reaches the text layer as runs of one Latin-1
  // glyph ("ÎÎÎÎ Collector-Emitter Voltage ÎÎÎ | ÎÎÎ 60 ÎÎÎ", onsemi 2N3771/2N3772): it
  // hid the values from search and the writer. Real text never repeats such a glyph.
  for (const p of extracted.pages || []) {
    if (/([À-ÿ])\1/.test(p.text || "")) {
      p.text = stripFillerGlyphRuns(p.text);
      p.charCount = p.text.length;
    }
  }
  extracted.hiddenText = hidden ? { spans: hidden.spans, itemsRemoved: hiddenStats.removed, charsRemoved: hiddenStats.chars } : null;
  extracted.docling = docling
    ? { signature: docling.signature, flaggedPages: docling.pages.length, tablesUsed: replacementStats.used, tablesRejected: replacementStats.rejected }
    : null;
  const stem = doc.sourceFileIds[0];
  const lowText =
    extracted.totalChars < 80 ||
    extracted.avgCharsPerPage < SCANNED_CHARS_PER_PAGE ||
    substantiveCharsPerPage(extracted.pages) < SCANNED_CHARS_PER_PAGE ||
    imageOnlyPageShare(extracted.pages) >= IMAGE_PAGE_SHARE_FOR_OCR;
  const garbledPages = new Set(extracted.pages.filter((p) => isGarbledTextPage(p.text)).map((p) => Number(p.page)));
  if (!lowText && !garbledPages.size) return { ...extracted, ocr: null };
  if (garbledPages.size) log(`[v2] ${doc.documentId.slice(0, 12)} garbled text layer on page(s) ${[...garbledPages].join(",")} → OCR`);
  // Existing sidecar from any copy of this document. It goes through the SAME
  // page-level merge as a fresh OCR run: replacing every page wholesale threw
  // away good text layers (Miller MMP141: 3-page datasheet with plot pages →
  // whole spec table replaced by OCR noise on a re-run).
  let side = null;
  let fromExisting = false;
  if (!garbledPages.size) {
    for (const id of doc.sourceFileIds) {
      const s = await loadOcrSidecarIfPresent(doc.pdfDir, id).catch(() => null);
      if (s?.pages?.length) {
        side = s;
        fromExisting = true;
        break;
      }
    }
  }
  if (!side && (opts.skipOcr || !autoOcrEnabled())) {
    log(`[v2] ${doc.documentId.slice(0, 12)} low text (${extracted.totalChars} chars) — OCR skipped`);
    return { ...extracted, ocr: null };
  }
  if (!side) side = await ensureAutoOcrSidecar(doc.pdfPath, doc.pdfDir, stem, { force: true }).catch(() => null);
  if (side?.pages?.length) {
    const truncated = side.pages.length < extracted.pageCount;
    if (truncated) log(`[v2] ${doc.documentId.slice(0, 12)} OCR covered ${side.pages.length}/${extracted.pageCount} pages (RAG_OCR_MAX_PAGES)`);
    // Page-level merge: a page whose own text layer is substantial keeps it
    // (exact, with table structure); OCR text fills only the image-only pages.
    const ocrByPage = new Map(side.pages.map((p) => [Number(p.page), p]));
    const textLen = (p) => String(p?.text || "").replace(/\s+/g, "").length;
    let ocrPages = 0;
    const merged = (extracted.pages.length ? extracted.pages : side.pages).map((p) => {
      const o = ocrByPage.get(Number(p.page));
      const garbled = garbledPages.has(Number(p.page));
      if (o && ((textLen(p) < IMAGE_PAGE_MAX_CHARS && textLen(o) > textLen(p)) || (garbled && !isGarbledTextPage(o.text) && textLen(o) >= 40))) {
        ocrPages += 1;
        return { ...p, text: o.text, charCount: String(o.text || "").length };
      }
      return p;
    });
    log(`[v2] ${doc.documentId.slice(0, 12)} OCR filled ${ocrPages}/${merged.length} image-only / garbled pages`);
    return { ...extracted, pages: merged, extractionMethod: ocrPages ? (fromExisting ? "ocr_sidecar" : "ocr_auto") : extracted.extractionMethod, ocr: { pages: ocrPages, truncated } };
  }
  return { ...extracted, ocr: null };
}

/**
 * @param {object} doc inventory document (sourceInventory.js)
 * @param {{ measure: (t:string)=>number, budget: ReturnType<import('./config.js').v2TokenBudget>, skipOcr?: boolean, log?: Function }} opts
 */
export async function processDocument(doc, opts) {
  const log = opts.log || (() => {});
  const { measure, budget } = opts;
  let extracted;
  try {
    extracted = await extractWithOcr(doc, opts, log);
  } catch (err) {
    // Corrupt / unparseable PDF ("Invalid PDF structure", broken flate
    // streams): index a catalogue metadata chunk so the part and its datasheet
    // link stay findable, and report it — never fail the whole run.
    log(`[v2] ${doc.documentId.slice(0, 12)} unreadable PDF (${err?.message || err}) → metadata-only`);
    extracted = { pages: [], pageCount: 0, outline: [], extractionMethod: "extract_error", extractError: String(err?.message || err), ocr: null, totalChars: 0 };
  }
  const isOcr = /^ocr/.test(extracted.extractionMethod || "");

  const cleaned = cleanDocumentPages(extracted.pages);
  const { pages, removed } = removeRunningHeadersFooters(cleaned);
  const sections = sectionsFromOutline(pages, isOcr ? [] : extracted.outline || []);

  const products = doc.products || [];
  const primary = products[0] || {};
  const manufacturer = String(primary.manufacturer || doc.defaultManufacturer || "").trim() || null;
  const generic = primary.productGeneric || primary.series || primary.productName || null;
  const datasheetUrl = products.find((p) => p.datasheetUrl)?.datasheetUrl || null;

  // Header tokens come out of the same budget as the body.
  const kind = documentKind(primary.documentType);
  const headerProbe = buildV2Header({ generic, manufacturer, kind, sectionPath: "Xxxxxxxx xxxxxxxxxx > Xxxxxxx xxxxxxxxxxxxxxx", page: 100, pageEnd: 101 });
  const headerTokens = Math.min(budget.headerMax, measure(headerProbe));
  const bodyMax = budget.max - headerTokens;
  const targets = {
    measure,
    max: bodyMax,
    target: Math.min(budget.target, bodyMax),
    mergeBelow: budget.mergeBelow,
  };

  const docMeta = { documentId: doc.documentId, manufacturer, pageCount: extracted.pageCount };
  let { chunks } = chunkSections(sections, docMeta, { targets, extractionMode: isOcr ? "ocr" : "full" });
  // Final guarantee: no chunk body may exceed the budget, whatever the packer did.
  chunks = chunks.flatMap((c) => enforceBudget(c, bodyMax, measure));
  let fallback = false;
  if (!chunks.length) {
    chunks = buildMetadataFallbackChunks({ ...docMeta, datasheetUrl }, products, "no_extractable_text");
    fallback = true;
  }

  const fullText = pages.map((p) => p.text).join("\n");
  let parts = deriveDocumentParts(fullText, products, { series: primary.series }).all;
  if (isOcr) {
    const catalogue = new Set(products.flatMap((p) => [p.productName, p.productGeneric, p.series]).filter(Boolean));
    parts = [...new Set([...parts.filter((p) => catalogue.has(p)), ...ocrSafeParts(parts.filter((p) => !catalogue.has(p)), fullText)])];
  }
  const docPartKeys = new Set(parts.map(normalizePartKey));
  for (const p of products) if (p.productName) docPartKeys.add(normalizePartKey(p.productName));
  // Catalogue names from the crawler mapping are trusted part identities even
  // when short: SEI series "RV", "TR", "SM" (2 letters) and every series a
  // shared PDF covers (aliases). Text-derived candidates keep the 3-char floor.
  const catalogueKeys = new Set(
    products.flatMap((p) => [p.series, p.productGeneric, ...(p.aliases || [])]).filter(Boolean).map(normalizePartKey).filter((k) => k.length >= 2)
  );
  for (const k of catalogueKeys) docPartKeys.add(k);
  const baseKeys = [...new Set(products.flatMap((p) => [p.productGeneric, p.series]).filter(Boolean).map(normalizePartKey))].filter((k) => k.length >= 4);
  const mpns = [...docPartKeys].filter((k) => k.length >= 3 || catalogueKeys.has(k)).slice(0, 256);

  const relatedProducts = products.map((p) => ({
    productId: p.productId || null,
    productName: p.productName || null,
    series: p.series || null,
    manufacturer: p.manufacturer || null,
    productUrl: p.productUrl || null,
  }));

  const out = [];
  chunks.forEach((c, i) => {
    const md = c.metadata || {};
    const body = String(c.text || "").trim();
    const header = buildV2Header({
      generic,
      kind,
      manufacturer,
      sectionPath: md.sectionPath,
      section: md.section,
      page: md.page,
      pageEnd: md.pageEnd,
    });
    const text = `${header}\n${body}`;
    const contentType = fallback ? "metadata_only" : classifyChunkContent(body, md);
    const chunkMpns = chunkPartsFor(body, docPartKeys, baseKeys);
    out.push({
      chunk_id: sha256(`${doc.documentId}:${PIPELINE_VERSION}:${i}`).slice(0, 32),
      document_id: doc.documentId,
      source_file_ids: doc.sourceFileIds,
      profile: doc.profile,
      manufacturer: manufacturer || "",
      manufacturer_key: normalizeManufacturerKey(manufacturer || ""),
      product_name: primary.productName || "",
      product_generic: generic || "",
      related_products: relatedProducts,
      mpns,
      chunk_mpns: chunkMpns,
      document_parts: [...new Set([...parts, ...products.map((p) => p.productName).filter(Boolean)])].join(", "),
      section: md.section || "",
      section_path: md.sectionPath || md.section || "",
      content_type: contentType,
      page: Number.isFinite(md.page) ? md.page : 0,
      page_end: Number.isFinite(md.pageEnd) ? md.pageEnd : Number.isFinite(md.page) ? md.page : 0,
      chunk_index: i,
      page_count: extracted.pageCount || 0,
      is_table: Boolean(md.isTable),
      extraction_method: extracted.extractionMethod || "pdfjs",
      datasheet_url: datasheetUrl || "",
      product_url: primary.productUrl || "",
      token_count: measure(text),
      content_hash: sha256(body),
      pipeline_version: PIPELINE_VERSION,
      text,
    });
  });

  return {
    chunks: out,
    meta: {
      documentId: doc.documentId,
      profile: doc.profile,
      fileName: doc.fileName,
      sourceFileIds: doc.sourceFileIds,
      duplicateCopies: doc.aliases?.length || 0,
      pipelineVersion: PIPELINE_VERSION,
      pageCount: extracted.pageCount,
      extractionMethod: extracted.extractionMethod,
      ocr: extracted.ocr,
      docling: extracted.docling || null,
      hiddenText: extracted.hiddenText || null,
      outlineEntries: (extracted.outline || []).length,
      sectionSource: sections[0]?.source || "none",
      removedBoilerplate: removed.slice(0, 20),
      productCount: products.length,
      mpnCount: mpns.length,
      chunkCount: out.length,
      metadataOnly: fallback,
      extractError: extracted.extractError || null,
      totalChars: pages.reduce((n, p) => n + p.text.length, 0),
    },
  };
}

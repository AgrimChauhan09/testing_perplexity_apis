/**
 * Regression tests for the datasheet extraction → chunking → metadata →
 * whole-datasheet retrieval pipeline (root cause: line-level chunks, dropped
 * short lines, 120-chunk truncation, no part identity in chunk text).
 *
 * Offline: real PDFs from rochester_datasheets/ and other_product_datasheets/,
 * plus the regenerated chunks.jsonl (run `npm run rag:prepare` / `rag:prepare:testpack`).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { RAG_ROOT } from "./config.js";
import { extractPdfPages } from "./extractPdf.js";
import { cleanDocumentPages } from "./cleanText.js";
import { detectSectionsFromPages } from "./detectSections.js";
import { attachProductMetadata, chunkSections, sectionChunkTargets } from "./chunkDocument.js";
import { auditChunks } from "./auditChunkCoverage.js";
import { MANUFACTURER_PROFILES, profileChunksPath } from "./manufacturerProfiles.js";
import {
  ensurePartDocumentEvidence,
  evidenceCoverage,
  findDocumentsForPart,
  needTermsFromQuery,
} from "./retrieval/documentScopedSearch.js";

const REI_DIR = path.join(RAG_ROOT, "rochester_datasheets");
const MC14528B_PDF = path.join(REI_DIR, "4bf310d180ed65a254a01d22b253b2971a084bb00dd2899b1dade055d3025187.pdf");
const MC14538B_PDF = path.join(REI_DIR, "74e8df51b386b875c29bb369129811f1e82715b6e9b89b6c0cca630cee0f7b33.pdf");
const REI_CHUNKS = profileChunksPath(MANUFACTURER_PROFILES.rei);
const TESTPACK_CHUNKS = profileChunksPath(MANUFACTURER_PROFILES.testpack);
const ALL_CHUNKS = [REI_CHUNKS, TESTPACK_CHUNKS];
const HEADER_RE = /^\[Datasheet: [^\]\n]*\]\n/;

async function chunkPdf(pdfPath, products) {
  const doc = await extractPdfPages(pdfPath);
  const pages = cleanDocumentPages(doc.pages);
  const docMeta = {
    documentId: path.basename(pdfPath, ".pdf"),
    datasheetName: products[0]?.productName,
    manufacturer: products[0]?.manufacturer,
    series: products[0]?.series,
    pageCount: doc.pageCount,
  };
  const { chunks } = chunkSections(detectSectionsFromPages(pages), docMeta, {});
  return { pages, chunks: attachProductMetadata(chunks, products, docMeta) };
}

const MC14528B_PRODUCTS = [
  { productName: "MC14528BCPG", productGeneric: "MC14528B", series: "MC14528B", manufacturer: "REI" },
];

function readJsonl(p) {
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test("extraction: one newline per visual line, table columns kept (MC14528B)", async () => {
  const doc = await extractPdfPages(MC14528B_PDF);
  const p1 = doc.pages[0].text;
  assert.match(p1, /Supply Voltage Range = 3\.0 Vdc to 18 Vdc/);
  assert.doesNotMatch(p1, /Dual Monostable\n\nMultivibrator/, "no blank line between every line");
  assert.match(doc.pages[4].text, /MC14528BCPG \| PDIP/, "ordering row keeps its columns");
});

test("chunking keeps every character and every page (MC14528B)", async () => {
  const { pages, chunks } = await chunkPdf(MC14528B_PDF, MC14528B_PRODUCTS);
  const extracted = pages.reduce((n, p) => n + p.charCount, 0);
  const body = chunks.reduce((n, c) => n + c.text.replace(HEADER_RE, "").length, 0);
  assert.ok(body / extracted >= 0.97, `coverage ${(body / extracted).toFixed(3)}`);
  const covered = new Set();
  for (const c of chunks) for (let p = c.metadata.page; p <= c.metadata.pageEnd; p++) covered.add(p);
  for (const p of pages.filter((x) => x.text.trim())) assert.ok(covered.has(p.page), `page ${p.page} uncovered`);
  const { max } = sectionChunkTargets();
  for (const c of chunks) assert.ok(c.text.length <= max + 300, `chunk ${c.text.length} chars`);
  assert.ok(chunks.length < 40, `expected compact chunks, got ${chunks.length}`);
});

test("ordering table rows and spec lines survive with part identity in the text", async () => {
  const { chunks } = await chunkPdf(MC14528B_PDF, MC14528B_PRODUCTS);
  const ordering = chunks.find((c) => /MC14528BCPG \| PDIP/.test(c.text));
  assert.ok(ordering, "ordering row chunk exists");
  assert.match(ordering.text, /500 Units \/ Rail/);
  const supply = chunks.find((c) => /Supply Voltage Range = 3\.0 Vdc to 18 Vdc/.test(c.text));
  assert.ok(supply, "supply-voltage chunk exists");
  assert.match(supply.text, /^\[Datasheet: MC14528B \| Parts: [^\]]*MC14528BCPG[^\]]*\| Section: [^\]]*\| page 1\]/);
  const parts = supply.metadata.documentParts.split(", ");
  for (const p of ["MC14528B", "MC14528BCPG", "MC14528BDG", "MC14528BDR2G"]) assert.ok(parts.includes(p), p);
  assert.ok(!parts.some((p) => /MC14538|\/D$/.test(p)), `no cross-reference or publication numbers: ${parts}`);
});

test("sibling datasheet (MC14538B) does not claim MC14528 part numbers", async () => {
  const { chunks } = await chunkPdf(MC14538B_PDF, [
    { productName: "MC14538BCP", productGeneric: "MC14538B", series: "MC14538B", manufacturer: "REI" },
  ]);
  const parts = chunks[0].metadata.documentParts.split(", ");
  assert.ok(parts.includes("MC14538B"));
  assert.ok(!parts.some((p) => /MC14528/.test(p)), String(parts));
});

test("regenerated indexes: full coverage, no truncation, part identity on every doc", () => {
  for (const [name, p] of [
    ["rei", REI_CHUNKS],
    ["testpack", TESTPACK_CHUNKS],
  ]) {
    const report = auditChunks(readJsonl(p), path.join(path.dirname(p), "extracted"));
    assert.ok(report.coverage.min >= 0.97, `${name} min coverage ${report.coverage.min}`);
    assert.equal(report.docsMissingPages.length, 0, `${name} uncovered pages`);
    assert.equal(report.docsWithoutParts.length, 0, `${name} docs without documentParts`);
    assert.equal(report.under100Pct, 0, `${name} still has <100-char chunks`);
  }
  // A long datasheet that used to be cut at 120 chunks is now complete.
  const md82 = readJsonl(REI_CHUNKS).filter((c) => c.metadata.productName === "MD82C54/B");
  const pages = new Set(md82.map((c) => c.metadata.pageEnd));
  assert.ok(Math.max(...pages) >= 20, `MD82C54/B chunks reach page ${Math.max(...pages)} of 23`);
});

test("testpack: STM32L151VCT6TR maps to the STM32L15xxC datasheet, not the STM32L496 duplicate", () => {
  const rows = readJsonl(TESTPACK_CHUNKS);
  const stm = rows.filter((c) => c.metadata.productName === "STM32L151VCT6TR");
  assert.ok(stm.length > 0);
  assert.ok(stm.every((c) => c.metadata.documentId.startsWith("20a905d0")));
  assert.ok(stm.some((c) => /DocID022799/.test(c.text)));
  assert.ok(!rows.some((c) => c.metadata.documentId === "en.DM00284211"), "duplicate excluded");
});

test("whole-datasheet pass finds the asked spec when global retrieval missed it", async () => {
  const query = "MC14528B supply voltage range datasheet";
  const out = await ensurePartDocumentEvidence({ hits: [], query, requestedPart: "MC14528B", chunksPaths: ALL_CHUNKS });
  assert.ok(out.documentScoped.triggered);
  assert.ok(out.hits.length > 0);
  assert.match(out.hits[0].text, /Supply Voltage Range = 3\.0 Vdc to 18 Vdc/);
  assert.ok(out.coverage.covered, JSON.stringify(out.coverage));
  assert.ok(out.hits.every((h) => !/MC14538B/.test(h.metadata.productName || "")));
});

test("whole-datasheet pass resolves an orderable suffix and finds ordering data", async () => {
  const out = await ensurePartDocumentEvidence({
    hits: [],
    query: "MC14528BCPG package ordering shipping",
    requestedPart: "MC14528BCPG",
    chunksPaths: ALL_CHUNKS,
  });
  assert.ok(out.hits.some((h) => /500 Units \/ Rail/.test(h.text)));
});

test("whole-datasheet pass works on other manufacturers' datasheets", async () => {
  const cases = [
    ["TPS77533PWP", "TPS77533PWP dropout voltage", /dropout/i],
    ["OPA333AID", "OPA333AID input offset voltage", /offset voltage/i],
    ["STM32L151VCT6TR", "STM32L151VCT6TR timers watchdog", /watchdog/i],
  ];
  for (const [part, query, re] of cases) {
    const docs = await findDocumentsForPart(part, ALL_CHUNKS);
    assert.ok(docs.length >= 1, `${part}: no document`);
    const out = await ensurePartDocumentEvidence({ hits: [], query, requestedPart: part, chunksPaths: ALL_CHUNKS });
    assert.ok(out.hits.length, `${part}: no hits`);
    assert.match(out.hits[0].text, re, `${part}: ${out.hits[0].text.slice(0, 160)}`);
  }
});

test("whole-datasheet pass stays correct and fast with the 200k-row TI corpus loaded", async () => {
  const tiChunks = profileChunksPath(MANUFACTURER_PROFILES.ti);
  if (!fs.existsSync(tiChunks)) return;
  const paths = [REI_CHUNKS, tiChunks, TESTPACK_CHUNKS];
  await findDocumentsForPart("MC14528B", paths); // build caches
  const t0 = Date.now();
  const out = await ensurePartDocumentEvidence({
    hits: [],
    query: "MC14528BCPG package shipping options",
    requestedPart: "MC14528BCPG",
    chunksPaths: paths,
  });
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
  assert.ok(out.hits.some((h) => /500 Units \/ Rail/.test(h.text)));
  assert.ok(out.hits.every((h) => /MC14528/.test(h.metadata.documentParts || "")));
});

test("evidence coverage reports missing asked terms", () => {
  const terms = needTermsFromQuery("MC14528B supply voltage range datasheet", "MC14528B");
  assert.deepEqual(terms.sort(), ["range", "supply", "voltage"]);
  const miss = evidenceCoverage([{ text: "Propagation delay 250 ns" }], terms);
  assert.equal(miss.covered, false);
  assert.deepEqual(miss.missing.sort(), ["range", "supply", "voltage"]);
  assert.equal(evidenceCoverage([{ text: "Supply Voltage Range = 3.0 Vdc to 18 Vdc" }], terms).covered, true);
});

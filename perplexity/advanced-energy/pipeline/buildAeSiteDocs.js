/**
 * Advanced Energy support / policy pages + End-of-Life database → v2 shards for Milvus.
 *
 *   python src/advancedEnergy/crawl_ae_site.py          (pages.json)
 *   node src/advancedEnergy/buildAeSiteDocs.js           (this script)
 *   node src/rag/milvus/ingestMilvus.js --out output/rag_v2_ae_site --collection ae_datasheet_chunks_v2 --target ae --skip-audit-gate
 *   (npm run ae:site:crawl | ae:site:build | ae:site:ingest)
 *
 * Writes output/rag_v2_ae_site/docs/<id>.meta.json + .chunks.jsonl in the same
 * row shape as the PDF pipeline, so ingestMilvus.js ingests them unchanged (its
 * own state file → only these documents are touched in the shared collection).
 *
 * - Site pages / policy PDFs: manufacturer_key "advanced_energy_site" (the server
 *   scopes policy questions to it), one chunk per ~1,400 characters of a section.
 * - EOL CSV (advancedenergy.com/en-us/support/end-of-life-product-support/): one
 *   chunk per model, manufacturer_key "advanced_energy_eol", mpns = the model key.
 * Also writes the server's lookup files: perplexity/advanced-energy/data/ae_eol_products.json
 * (exact model → replacement lookup for cross reference) and ae_site_docs.json.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PIPELINE_VERSION } from "../../rochester/pipeline/src/rag/v2/config.js";
import { normalizePartKey } from "../../rochester/pipeline/src/rag/partNumbers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Ingest output stays with the shared ingest toolkit (perplexity/rochester/pipeline/output).
const ROOT = path.resolve(__dirname, "../../rochester/pipeline");
const AE_DIR = path.resolve(__dirname, "../datasheets");
const SERVER_DATA = path.resolve(__dirname, "../data");
const OUT = path.join(ROOT, "output", "rag_v2_ae_site");
export const EOL_PAGE_URL = "https://www.advancedenergy.com/en-us/support/end-of-life-product-support/";
const BRAND = "Advanced Energy";
// Policy clauses run long ("WARRANTY FOR PRODUCTS … 1 year … 180 days … 90 days"): a
// 1,400-char cut split the warranty clause and the answer kept only "90 days". Bigger
// chunks with an overlap keep each clause whole in at least one chunk.
const CHUNK_CHARS = 2000;
const OVERLAP_CHARS = 500;

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const tokens = (s) => Math.ceil(String(s).length / 4);

/** RFC-4180 CSV (quoted fields with commas / newlines / ""), BOM stripped. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let q = false;
  const s = String(text).replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [head, ...body] = rows.filter((r) => r.some((x) => x.trim()));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), String(r[i] ?? "").replace(/\s+/g, " ").trim()])));
}

const clean = (v) => String(v || "").replace(/ /g, " ").replace(/\s+/g, " ").trim();
const noValue = (v) => !v || /^(?:n\/?a|none|-|—)$/i.test(v);

function eolRecords(rows) {
  return rows
    .map((r) => {
      const model = clean(r["Model Number"]);
      let replacement = clean(r["Replacement Product"]);
      let info = clean(r["Replacement Info"]);
      if (/^no\s+replacement/i.test(replacement)) {
        info = info || "No replacement";
        replacement = "";
      }
      return {
        model,
        key: normalizePartKey(model),
        category: clean(r.Category),
        replacement: noValue(replacement) ? "" : replacement,
        date: clean(r.Date),
        info: noValue(info) ? "" : info,
        ltb: clean(r["LTB Period"]),
        status: clean(r.Status).replace(/^end of life$/i, "End of Life").replace(/^eol$/i, "End of Life"),
      };
    })
    .filter((r) => r.model && r.key);
}

function eolChunkText(r) {
  const lines = [
    `[End-of-Life product database | ${BRAND} | ${r.category || "EOL products"}]`,
    `${BRAND} model ${r.model} — listed in the ${BRAND} End-of-Life (EOL) Product Support database.`,
    `Status: ${r.status || "End of Life"}`,
    r.date ? `EOL notice date: ${r.date}` : "",
    r.replacement ? `Replacement product: ${r.replacement}` : `Replacement product: none listed`,
    r.info ? `Replacement info: ${r.info}` : "",
    r.ltb ? `Last-time-buy (LTB) period: ${r.ltb}` : "",
    r.category ? `Product category: ${r.category}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

/** Section text → ≤ CHUNK_CHARS pieces on paragraph / line boundaries. */
function splitText(text, max = CHUNK_CHARS) {
  const paras = String(text).split(/\n{2,}|\n(?=- )/);
  const out = [];
  let cur = "";
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = "";
  };
  for (const p of paras) {
    if (p.length > max) {
      push();
      const lines = p.split("\n");
      for (const l of lines) {
        if (cur.length + l.length + 1 > max) push();
        if (l.length > max) {
          for (let i = 0; i < l.length; i += max) out.push(l.slice(i, i + max));
        } else cur += (cur ? "\n" : "") + l;
      }
      continue;
    }
    if (cur.length + p.length + 2 > max) push();
    cur += (cur ? "\n\n" : "") + p;
  }
  push();
  // each piece starts with the tail of the previous one (cut at a line / word start)
  return out.map((p, i) => {
    if (!i) return p;
    let tail = out[i - 1].slice(-OVERLAP_CHARS);
    const nl = tail.indexOf("\n");
    tail = nl >= 0 && nl < OVERLAP_CHARS / 2 ? tail.slice(nl + 1) : tail.slice(tail.indexOf(" ") + 1);
    return `${tail}\n${p}`;
  });
}

function tidyPageText(text) {
  return String(text)
    .replace(/^Home\n\/[\s\S]*?(?=\n[^/\n][^\n]*\n[^/])/m, "") // breadcrumb
    .replace(/(?:^|\n)(?:\d{1,4}\n){5,}/g, "\n") // pagination runs
    .replace(/\n\|\n/g, " | ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function docTitle(d) {
  const file = decodeURIComponent(String(d.url).split("?")[0].split("/").pop() || "");
  if (d.pdf && /iso-accreditations/.test(d.sourcePage)) {
    const std = (file.match(/ISO[\s_-]*(\d{4,5})/i) || file.match(/(9001|13485|14001|45001)/) || [])[1];
    return `${BRAND} ISO ${std || ""} certificate (${d.title.replace(/\s+/g, " ").slice(0, 60)})`.replace(/\s+/g, " ");
  }
  let t = String(d.title || file).replace(/\s+/g, " ").replace(/\s*View Resource$/i, "").replace(/[,|[\]]+$/g, "").trim();
  if (/^en\s+srv\b/i.test(t)) t = t.replace(/^en\s+srv\s+/i, "").replace(/\bae\b/gi, "AE").replace(/\brf\b/gi, "RF").replace(/^\w/, (c) => c.toUpperCase());
  // Every /services/* page has the same <title>: name it after its URL slug.
  if (!d.pdf && /^Service & Global Support Solutions$/i.test(t) && !/\/services\/$/.test(d.url)) {
    const slug = d.url.replace(/\/$/, "").split("/").pop().replace(/-/g, " ");
    t = `AE Services — ${slug.replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bAe\b/g, "AE")}`;
  }
  return t.slice(0, 120);
}

function baseChunk({ documentId, title, url, sourcePage, method, manufacturerKey, pageCount, mpns = [] }) {
  return {
    document_id: documentId,
    source_file_ids: [documentId.slice(0, 16)],
    profile: "ae",
    manufacturer: BRAND,
    manufacturer_key: manufacturerKey,
    product_name: title.slice(0, 120),
    product_generic: title.slice(0, 120),
    related_products: [],
    mpns,
    chunk_mpns: [],
    document_parts: "",
    content_type: "body",
    page_count: pageCount,
    is_table: false,
    extraction_method: method,
    datasheet_url: url,
    product_url: sourcePage && sourcePage !== url ? sourcePage : "",
    pipeline_version: PIPELINE_VERSION,
  };
}

async function writeDoc(docsDir, documentId, fileName, chunks, extra = {}) {
  const stem = documentId.slice(0, 24);
  await fs.writeFile(path.join(docsDir, `${stem}.chunks.jsonl`), chunks.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");
  await fs.writeFile(
    path.join(docsDir, `${stem}.meta.json`),
    JSON.stringify({ documentId, profile: "ae", fileName, pipelineVersion: PIPELINE_VERSION, chunkCount: chunks.length, status: "done", finishedAt: new Date().toISOString(), ...extra }, null, 1),
    "utf8"
  );
}

async function main() {
  const docsDir = path.join(OUT, "docs");
  await fs.rm(docsDir, { recursive: true, force: true });
  await fs.mkdir(docsDir, { recursive: true });
  await fs.mkdir(SERVER_DATA, { recursive: true });

  // ---- End-of-Life database ----
  const eol = eolRecords(parseCsv(await fs.readFile(path.join(AE_DIR, "end-of-life-products.csv"), "utf8")));
  // One Milvus document per category keeps per-document quotas / deletes small.
  const byCat = new Map();
  for (const r of eol) {
    const cat = r.category || "Other";
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(r);
  }
  let eolChunks = 0;
  for (const [cat, rows] of byCat) {
    const documentId = sha(`ae-eol-database|${cat}`);
    const chunks = rows.map((r, i) => {
      const text = eolChunkText(r);
      return {
        ...baseChunk({ documentId, title: "End-of-Life product database", url: EOL_PAGE_URL, method: "csv", manufacturerKey: "advanced_energy_eol", pageCount: 1, mpns: [r.key] }),
        chunk_id: sha(`${documentId}|${r.key}|${i}`).slice(0, 32),
        product_name: r.model.slice(0, 120),
        chunk_mpns: [r.key, normalizePartKey(r.replacement)].filter(Boolean),
        document_parts: [r.model, r.replacement].filter(Boolean).join(", "),
        section: "End-of-Life products",
        section_path: `End-of-Life products > ${cat}`,
        page: 1,
        page_end: 1,
        chunk_index: i,
        token_count: tokens(text),
        content_hash: sha(text),
        text,
      };
    });
    eolChunks += chunks.length;
    await writeDoc(docsDir, documentId, `end-of-life-products.csv#${cat}`, chunks, { extractionMethod: "csv", pageCount: 1 });
  }
  await fs.writeFile(
    path.join(SERVER_DATA, "ae_eol_products.json"),
    JSON.stringify({ source: EOL_PAGE_URL, builtAt: new Date().toISOString(), count: eol.length, rows: eol.map(({ key, ...r }) => r) }),
    "utf8"
  );

  // ---- Site pages + policy PDFs ----
  const pages = JSON.parse(await fs.readFile(path.join(AE_DIR, "site", "pages.json"), "utf8"));
  const siteDocs = [];
  let siteChunks = 0;
  // Boilerplate blocks printed on many pages ("Get Expert Advice From Our Engineers",
  // newsletter / contact teasers on every product-category page) won the retrieval
  // for support questions and listed AXA / ASA / TF pages as sources. A section text
  // seen on more than 2 pages is kept only on its first page.
  const sectionKey = (s) => sha(String(s.heading || "") + "|" + tidyPageText(s.text).replace(/\s+/g, " ").toLowerCase());
  const sectionPages = new Map();
  for (const d of pages) {
    if (d.pdf) continue;
    for (const k of new Set((d.sections || []).map(sectionKey))) sectionPages.set(k, (sectionPages.get(k) || 0) + 1);
  }
  const boilerSeen = new Set();
  let boilerDropped = 0;
  for (const d of pages) {
    if (!d.pdf) {
      d.sections = (d.sections || []).filter((s) => {
        const k = sectionKey(s);
        if ((sectionPages.get(k) || 0) <= 2) return true;
        // on product-category / application pages a repeated block is never the page's own content
        if (/^(?:Product category|Application)$/.test(d.kind || "") || boilerSeen.has(k)) {
          boilerDropped += 1;
          return false;
        }
        boilerSeen.add(k);
        return true;
      });
    }
  }
  console.log(`[ae-site] boilerplate sections dropped: ${boilerDropped}`);
  for (const d of pages) {
    // The EOL page's HTML holds only page 1 of the client-paginated table — the CSV above is the full table.
    const sections = (d.sections || [])
      .map((s) => ({ ...s, text: tidyPageText(s.text) }))
      .filter((s) => s.text.length >= 60 && !(/end-of-life/.test(d.url) && /Model Number\s*\|/.test(s.text)));
    if (!sections.length) continue;
    const documentId = sha(`ae-site|${d.url.split("?")[0]}`);
    const title = docTitle(d);
    const chunks = [];
    for (const s of sections) {
      for (const piece of splitText(s.text)) {
        const where = [s.heading, d.pdf && s.page ? `p. ${s.page}` : ""].filter(Boolean).join(" | ");
        const text = `[${title} | ${BRAND}${where ? ` | ${where}` : ""}]\n${piece}`;
        chunks.push({
          ...baseChunk({ documentId, title, url: d.url, sourcePage: d.sourcePage, method: d.pdf ? "pymupdf" : "html", manufacturerKey: "advanced_energy_site", pageCount: d.pdf ? Math.max(...sections.map((x) => x.page || 1)) : 1 }),
          chunk_id: sha(`${documentId}|${chunks.length}|${piece.slice(0, 80)}`).slice(0, 32),
          section: (s.heading || d.kind || "").slice(0, 200),
          section_path: [d.kind, s.heading].filter(Boolean).join(" > "),
          page: d.pdf ? s.page || 1 : 0,
          page_end: d.pdf ? s.page || 1 : 0,
          chunk_index: chunks.length,
          token_count: tokens(text),
          content_hash: sha(text),
          text,
        });
      }
    }
    if (!chunks.length) continue;
    siteChunks += chunks.length;
    siteDocs.push({ documentId, title, url: d.url, kind: d.kind, pdf: Boolean(d.pdf), sourcePage: d.sourcePage, chunks: chunks.length });
    await writeDoc(docsDir, documentId, d.url, chunks, { extractionMethod: d.pdf ? "pymupdf" : "html", pageCount: chunks[0].page_count });
  }
  // ---- Product (series) pages: lifecycle, tagline, overview, features, benefits, key specs ----
  // Product-level claims (GaN, USB-C PD3.0, dual MOPP, Level VII …) often appear only here,
  // not in the datasheet text the RAG retrieved — product pages are official AE sources too.
  let productDocs = 0;
  let productChunks = 0;
  const productOut = [];
  const pp = JSON.parse(await fs.readFile(path.join(AE_DIR, "product_pages", "product_pages.json"), "utf8").catch(() => '{"pages":[]}'));
  for (const p of pp.pages || []) {
    const name = clean(p.name).replace(/\s+Series$/i, "");
    if (!name) continue;
    const keys = [...new Set([name, clean(p.series), ...name.split(/[\s/]+/)].map(normalizePartKey).filter((k) => k.length >= 3 && /\d/.test(k)))];
    const body = [
      `${BRAND} product: ${clean(p.name)}${p.status ? ` — lifecycle status on advancedenergy.com: ${clean(p.status)}` : ""}`,
      p.tagline ? `Tagline: ${clean(p.tagline)}` : "",
      p.overview ? `Overview: ${clean(p.overview)}` : "",
      p.features?.length ? `Features:\n${p.features.map((f) => `- ${clean(f)}`).join("\n")}` : "",
      p.benefits?.length ? `Benefits:\n${p.benefits.map((f) => `- ${clean(f)}`).join("\n")}` : "",
      p.specifications?.length ? `Key specifications (product page):\n${p.specifications.map(([k, v]) => `- ${clean(k)}: ${clean(v)}`).join("\n")}` : "",
      p.categoryPath?.length ? `Category: ${p.categoryPath.join(" / ")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const documentId = sha(`ae-product-page|${p.url}`);
    const title = `${clean(p.name)} product page`;
    const chunks = splitText(body, 2400).map((piece, i) => {
      const text = `[${title} | ${BRAND} | advancedenergy.com]\n${piece}`;
      return {
        ...baseChunk({ documentId, title, url: p.url, method: "html", manufacturerKey: "advanced_energy_product_page", pageCount: 1, mpns: keys }),
        chunk_id: sha(`${documentId}|${i}|${piece.slice(0, 60)}`).slice(0, 32),
        product_name: clean(p.name).slice(0, 120),
        product_generic: clean(p.name).slice(0, 120),
        document_parts: clean(p.name),
        section: "Product page",
        section_path: "Product page",
        page: 0,
        page_end: 0,
        chunk_index: i,
        token_count: tokens(text),
        content_hash: sha(text),
        text,
      };
    });
    productDocs += 1;
    productChunks += chunks.length;
    productOut.push({ url: p.url, name: clean(p.name), keys, status: clean(p.status), tagline: clean(p.tagline), overview: clean(p.overview), features: p.features || [], benefits: p.benefits || [], specifications: p.specifications || [], categoryPath: p.categoryPath || [], datasheetGuids: p.datasheetGuids || [], documentId });
    await writeDoc(docsDir, documentId, p.url, chunks, { extractionMethod: "html", pageCount: 1 });
  }
  await fs.writeFile(path.join(SERVER_DATA, "ae_product_pages.json"), JSON.stringify({ builtAt: new Date().toISOString(), count: productOut.length, pages: productOut }), "utf8");
  console.log(`[ae-site] product pages: ${productDocs} docs → ${productChunks} chunks`);

  await fs.writeFile(path.join(SERVER_DATA, "ae_site_docs.json"), JSON.stringify({ builtAt: new Date().toISOString(), docs: siteDocs }, null, 1), "utf8");
  await fs.writeFile(
    path.join(OUT, "run_summary.json"),
    JSON.stringify({ finishedAt: new Date().toISOString(), eolModels: eol.length, eolDocuments: byCat.size, eolChunks, siteDocuments: siteDocs.length, siteChunks }, null, 1),
    "utf8"
  );
  console.log(`[ae-site] EOL: ${eol.length} models → ${eolChunks} chunks in ${byCat.size} docs; site: ${siteDocs.length} docs → ${siteChunks} chunks → ${docsDir}`);
}

main().catch((err) => {
  console.error("[ae-site] build failed:", err);
  process.exitCode = 1;
});

/**
 * Build the Rochester website knowledge index (pages + linked PDFs) used for
 * policy / company / service questions instead of the Perplexity Search API.
 *
 *   node scripts/rochester_site/buildSiteIndex.mjs [--dir server/data/rochester_site]
 *
 * Input : pages.jsonl (crawl_site.py), docs.jsonl (download_docs.py, optional)
 * Output: server/data/rochester_site_index.json.gz
 *         { builtAt, model, dim, chunks:[{id,url,title,kind,section,text}], vectors: base64 Float32 }
 * Embeddings = the server's query model (Xenova/all-MiniLM-L6-v2, 384-d, mean pool, normalized).
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const dir = path.resolve(root, arg("--dir", "server/data/rochester_site"));
const outFile = path.resolve(root, arg("--out", "server/data/rochester_site_index.json.gz"));
const noEmbed = process.argv.includes("--no-embed");

const readJsonl = (f) =>
  fs.existsSync(f)
    ? fs
        .readFileSync(f, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    : [];

// ---------- pages ----------
const rawPages = readJsonl(path.join(dir, "pages.jsonl"));
const byUrl = new Map();
for (const p of rawPages) byUrl.set(p.finalUrl || p.url, p); // last crawl wins
// Listing pages (news index, knowledge-base home) only repeat article teasers.
const LISTING_RE = /^https:\/\/www\.rocelec\.com\/(?:news|resources\/published-articles)$/;
let pages = [...byUrl.values()].filter((p) => String(p.text || "").length > 80 && !LISTING_RE.test(p.finalUrl || p.url));

// Boilerplate = lines repeated on many pages (navigation, footer, newsletter box, banners).
const lineFreq = new Map();
for (const p of pages) {
  for (const l of new Set(String(p.text).split("\n").map((x) => x.trim()).filter(Boolean))) lineFreq.set(l, (lineFreq.get(l) || 0) + 1);
}
const boilerCut = Math.max(6, Math.round(pages.length * 0.08));
const BOILER_RE =
  /^(?:#+\s*)?(?:subscribe to our newsletter|get the latest news, articles, and resources in your inbox weekly\.?|subscribe|read more news|skip to (?:main content|footer)|search|login|show more|ok|more|©.*rochester electronics.*|privacy policy.*\|.*)$/i;
const cleanText = (t) => {
  const out = [];
  for (const raw of String(t).split("\n")) {
    const l = raw.trim();
    if (!l) {
      out.push("");
      continue;
    }
    if (BOILER_RE.test(l)) continue;
    if ((lineFreq.get(l) || 0) >= boilerCut && !/^#/.test(l)) continue;
    if (/^#+\s*$/.test(l) || /^-\s*$/.test(l)) continue;
    out.push(l);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
};

const seenText = new Set();
const pageDocs = [];
for (const p of pages) {
  const text = cleanText(p.text);
  if (text.length < 80) continue;
  const h = crypto.createHash("sha1").update(text).digest("hex");
  if (seenText.has(h)) continue;
  seenText.add(h);
  const url = p.finalUrl || p.url;
  const title = String(p.h1 || p.title || "").replace(/\s+/g, " ").trim() || url;
  pageDocs.push({ url, title, kind: pageKind(url), text, meta: p.metaDescription || "" });
}

function pageKind(url) {
  const u = String(url);
  if (/knowledge\.rocelec\.com/.test(u)) return "knowledge_base";
  if (/\/news\//.test(u)) return "news";
  if (/\/about\/corporate-policies/.test(u)) return "policy";
  if (/\/quality/.test(u)) return "quality";
  if (/\/solutions/.test(u)) return "solutions";
  if (/\/markets/.test(u)) return "markets";
  if (/\/resources/.test(u)) return "resources";
  if (/\/about/.test(u)) return "about";
  if (/\/manufacturers|all-manufacturer/.test(u)) return "manufacturers";
  if (/\/products/.test(u)) return "products";
  return "site";
}

// ---------- chunking ----------
const TARGET = 1000;
const MAX = 1400;
function chunkSections(text) {
  // Split on headings, keep the heading path as section label.
  const blocks = [];
  let cur = { heading: "", lines: [] };
  for (const l of text.split("\n")) {
    const m = l.match(/^(#{1,6})\s+(.*)$/);
    if (m) {
      if (cur.lines.join("").trim()) blocks.push(cur);
      cur = { heading: m[2].trim(), lines: [] };
      continue;
    }
    cur.lines.push(l);
  }
  if (cur.lines.join("").trim()) blocks.push(cur);
  const chunks = [];
  let buf = "";
  let sec = "";
  const flush = () => {
    if (buf.trim()) chunks.push({ section: sec, text: buf.trim() });
    buf = "";
  };
  for (const b of blocks) {
    const body = (b.heading ? `${b.heading}\n` : "") + b.lines.join("\n").replace(/\n{2,}/g, "\n").trim();
    if (buf && buf.length + body.length > TARGET) flush();
    if (!buf) sec = b.heading;
    if (body.length <= MAX) {
      buf += (buf ? "\n\n" : "") + body;
      continue;
    }
    // Long section: split by paragraphs / lines.
    for (const para of body.split(/\n/)) {
      if (buf.length + para.length > TARGET) flush();
      if (!buf) sec = b.heading;
      if (para.length > MAX) {
        for (let i = 0; i < para.length; i += TARGET) {
          buf += para.slice(i, i + TARGET);
          flush();
          sec = b.heading;
        }
      } else buf += (buf ? "\n" : "") + para;
    }
  }
  flush();
  return chunks;
}

const chunks = [];
for (const d of pageDocs) {
  const parts = chunkSections(d.text);
  parts.forEach((c, i) => {
    chunks.push({
      id: `page:${crypto.createHash("sha1").update(d.url).digest("hex").slice(0, 10)}:${i}`,
      url: d.url,
      title: d.title,
      kind: d.kind,
      section: c.section || "",
      text: c.text,
    });
  });
}

// ---------- documents (PDFs) ----------
const docs = readJsonl(path.join(dir, "docs.jsonl"));
const seenSha = new Set();
let docChunks = 0;
for (const d of docs) {
  if (!d.pages?.length || seenSha.has(d.sha256)) continue;
  seenSha.add(d.sha256);
  // Link text first ("Supplier Quality Manual"); a bare file name ("plc 021 re summary r3
  // digital pages") is replaced by the PDF's own title or its first heading line.
  const firstLine = String(d.pages[0] || "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length >= 12 && l.length <= 110 && /[a-z]/.test(l) && !/^(?:www\.|https?:|page \d|©)/i.test(l));
  // "Read White Paper: Avoiding DO-254 Events" → "Avoiding DO-254 Events"; "View product offering" / "Download Article" say nothing.
  const linkTitle = String(d.title || "")
    .replace(/^(?:read|view|download|see)\s+(?:the\s+|our\s+)?(?:full\s+)?(?:case study|white paper|article|brochure|flyer)?\s*[:“"]?\s*/i, "")
    .replace(/[“”"]/g, "")
    .trim();
  const genericLink = !linkTitle || linkTitle.split(/\s+/).length < 3 || /^(?:view|download|read|most recent|product offering|learn more|click)|,$/i.test(linkTitle);
  const fileNameTitle = !d.title || d.title === d.fileName || genericLink;
  if (!fileNameTitle) d.title = linkTitle;
  const pdfTitle = /^[\w\s\-–—:,'’&().®™]{8,110}$/.test(String(d.pdfTitle || "")) && !/^(?:microsoft|untitled|document|adobe|indd)/i.test(d.pdfTitle) && !/\.(?:indd|docx?|pdf)$/i.test(d.pdfTitle) ? d.pdfTitle : "";
  const title = String((fileNameTitle ? pdfTitle || firstLine : d.title) || d.fileName || "Rochester document").replace(/\s+/g, " ").trim();
  const sourcePage = (d.linkedFrom || []).find((u) => /rocelec\.com/.test(u)) || "";
  let buf = "";
  let startPage = 1;
  let i = 0;
  const flush = (page) => {
    const t = buf.replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
    // Navigation-only pages of brochures ("Authorized Distribution Licensed Manufacturing …") carry no facts.
    if (t.length > 200) {
      chunks.push({
        id: `doc:${String(d.sha256).slice(0, 10)}:${i++}`,
        url: d.url,
        sourcePage,
        title,
        kind: "document",
        section: `page ${startPage}${page > startPage ? `-${page}` : ""}`,
        page: startPage,
        text: t,
      });
      docChunks++;
    }
    buf = "";
  };
  d.pages.forEach((pt, pi) => {
    const lines = String(pt || "").split("\n");
    for (const l of lines) {
      if (!buf) startPage = pi + 1;
      buf += l + "\n";
      if (buf.length >= TARGET) flush(pi + 1);
    }
  });
  flush(d.pages.length);
}

console.log(JSON.stringify({ pagesRaw: rawPages.length, pages: pageDocs.length, docs: seenSha.size, chunks: chunks.length, docChunks, boilerCut }));

// ---------- embeddings ----------
let vectors = null;
const dim = 384;
const model = process.env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
if (!noEmbed) {
  const { getTransformersPipeline } = await import("../../../rochester-product-discovery/src/rag/transformersShared.js");
  const pipe = await getTransformersPipeline("feature-extraction", model, {}, process.env);
  const buf = new Float32Array(chunks.length * dim);
  const t0 = Date.now();
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const input = `${c.title}${c.section && c.section !== c.title ? ` — ${c.section}` : ""}\n${c.text}`;
    const out = await pipe(input, { pooling: "mean", normalize: true });
    buf.set(out.data, i * dim);
    if ((i + 1) % 200 === 0) console.log(`embedded ${i + 1}/${chunks.length} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  }
  vectors = Buffer.from(buf.buffer).toString("base64");
}

const payload = { builtAt: new Date().toISOString(), model, dim, chunks, vectors };
fs.writeFileSync(outFile, zlib.gzipSync(JSON.stringify(payload)));
console.log(`wrote ${path.relative(root, outFile)} (${(fs.statSync(outFile).size / 1024).toFixed(0)} KB)`);

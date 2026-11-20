/**
 * SEI / Stackpole Electronics (seielect.com) datasheet crawler — every series, A-Z.
 *
 *   node src/sei/crawlSeiDatasheets.js [--out DIR] [--concurrency 3] [--catalog-only] [--refresh-catalog]
 *
 * The site has no sitemap / robots.txt; the product-series directory is filled
 * from one XML API used by the site itself:
 *   GET /uidata/specfinder/*\/0/2   (family 0 = all: Resistors, Capacitors, Varistors …)
 * Each <record> is one series (title, desc, notes, technology, imcatdesc,
 * filters) with <doc docurl doctypeid docname doctype>. Documents are served
 * from /catalog/<docurl> (doctypeid 6 → /STP/<docurl>).
 * Several series share one PDF (ASR + ASRM → SEI-ASR_ASRM.pdf): each PDF is
 * downloaded once and the mapping lists every series it covers.
 * Videos (mp4 "Misc Support Documents") are not documents and are skipped.
 *
 * Output (default perplexity/sei_stackpole):
 *   pdfs/<Family>/<Technology>/<file>.pdf        spec sheets / data sheets
 *   pdfs/<Family>/Other_Documents/<file>.pdf     application notes, discontinuation notices
 *   sei_datasheet_catalog.json   every series from the API (+ docs, filters)
 *   sei_datasheet_mapping.json   { meta, mapping[] } — v2 RAG pipeline shape
 *   crawl_report.json            counts, failures, skipped non-PDF documents
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SEI_ORIGIN = "https://www.seielect.com";
export const SEI_DATASHEET_DIR = path.resolve(__dirname, "..", "..", "..", "perplexity", "sei_stackpole");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

function parseArgs(argv) {
  const o = { out: SEI_DATASHEET_DIR, concurrency: 3, catalogOnly: false, refreshCatalog: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") o.out = path.resolve(argv[++i]);
    else if (a === "--concurrency") o.concurrency = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--catalog-only") o.catalogOnly = true;
    else if (a === "--refresh-catalog") o.refreshCatalog = true;
  }
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, { as = "text", retries = 4, timeoutMs = 60000 } = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "*/*" }, redirect: "follow", signal: ctrl.signal });
      if (res.status === 404) return { status: 404, body: null };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = as === "buffer" ? Buffer.from(await res.arrayBuffer()) : await res.text();
      return { status: res.status, body, contentType: res.headers.get("content-type") || "" };
    } catch (err) {
      last = err;
    } finally {
      clearTimeout(timer);
    }
    await sleep(1000 * 2 ** attempt + Math.random() * 400);
  }
  throw new Error(`${url}: ${last?.message || last}`);
}

async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    })
  );
}

const readJson = async (p) => {
  try {
    return JSON.parse(await fs.readFile(p, "utf8"));
  } catch {
    return null;
  }
};

const decode = (s = "") =>
  String(s)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
const stripTags = (s = "") => decode(s).replace(/<img[^>]*OhmicSymbol[^>]*>/gi, "Ω").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const folderName = (s) => String(s || "Other").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "Other";

function child(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? decode(m[1]).trim() : "";
}

/** specfinder XML → series records. */
export function parseSpecfinder(xml = "") {
  const out = [];
  for (const m of String(xml).matchAll(/<record>([\s\S]*?)<\/record>/g)) {
    const r = m[1];
    const docs = [...r.matchAll(/<doc\s([^>]*)\/?>/g)].map((d) => Object.fromEntries([...d[1].matchAll(/(\w+)="([^"]*)"/g)].map((a) => [a[1], decode(a[2])])));
    const filters = [...r.matchAll(/<filter>\s*<name>([^<]*)<\/name>\s*<options>([\s\S]*?)<\/options>\s*<\/filter>/g)].map((f) => ({
      name: decode(f[1]).trim(),
      options: [...f[2].matchAll(/<option>([^<]*)<\/option>/g)].map((o) => decode(o[1]).trim()),
    }));
    out.push({
      series: child(r, "title"),
      description: child(r, "desc"),
      notes: stripTags(child(r, "notes")),
      technology: child(r, "technology"),
      family: child(r, "imcatdesc") || "Other",
      familyId: child(r, "imcatid"),
      typeId: child(r, "imtypeid"),
      icon: child(r, "iconurl"),
      parametricSearch: child(r, "inclpmsearch") === "1",
      filters,
      documents: docs
        .filter((d) => d.docurl)
        .map((d) => ({ url: d.docurl, typeId: d.doctypeid, type: d.doctype, name: d.docname })),
    });
  }
  return out;
}

const docUrl = (d) => `${SEI_ORIGIN}${String(d.typeId) === "6" ? "/STP/" : "/catalog/"}${encodeURI(String(d.url).replace(/\\/g, "/").replace(/^\/+/, ""))}`;
const isDatasheetType = (t = "") => /specification sheet|data ?sheet/i.test(t);
const documentType = (t = "") =>
  isDatasheetType(t) ? "DataSheet" : /application note/i.test(t) ? "ApplicationNote" : /discont/i.test(t) ? "DiscontinuationNotice" : "SupportDocument";

async function buildCatalog(opts) {
  const catalogPath = path.join(opts.out, "sei_datasheet_catalog.json");
  const cached = !opts.refreshCatalog && (await readJson(catalogPath));
  if (cached?.series?.length) {
    console.log(`[sei] catalog cached: ${cached.series.length} series (use --refresh-catalog to re-crawl)`);
    return cached;
  }
  const { body } = await fetchWithRetry(`${SEI_ORIGIN}/uidata/specfinder/*/0/2`);
  if (!/<success>\s*1\s*<\/success>/.test(body) && !/<record>/.test(body)) throw new Error("specfinder returned no series");
  const series = parseSpecfinder(body).sort((a, b) => a.series.localeCompare(b.series));
  const catalog = { generatedAt: new Date().toISOString(), source: `${SEI_ORIGIN}/uidata/specfinder/*/0/2`, series };
  await fs.mkdir(opts.out, { recursive: true });
  await fs.writeFile(catalogPath, JSON.stringify(catalog, null, 1), "utf8");
  const perFamily = {};
  for (const s of series) perFamily[s.family] = (perFamily[s.family] || 0) + 1;
  console.log(`[sei] catalog: ${series.length} series`, perFamily);
  return catalog;
}

async function main() {
  const opts = parseArgs(process.argv);
  await fs.mkdir(opts.out, { recursive: true });
  const catalog = await buildCatalog(opts);
  if (opts.catalogOnly) return;

  // One entry per document URL, with every series that lists it.
  const byUrl = new Map();
  const skipped = [];
  for (const s of catalog.series) {
    for (const d of s.documents) {
      const url = docUrl(d);
      if (!/\.pdf$/i.test(d.url)) {
        skipped.push({ series: s.series, url, type: d.type, reason: "not a PDF (video / other media)" });
        continue;
      }
      // The server is case-insensitive: SEI-MG_MGM.PDF and SEI-MG_MGM.pdf are one file.
      const key = url.toLowerCase();
      if (!byUrl.has(key)) byUrl.set(key, { doc: d, url, series: [] });
      byUrl.get(key).series.push(s);
    }
  }
  const items = [...byUrl.values()];
  console.log(`[sei] ${items.length} unique PDF documents (${skipped.length} non-PDF skipped)`);

  const mapping = [];
  const failures = [];
  let downloaded = 0;
  await pool(items, opts.concurrency, async (it) => {
    const primary = it.series[0];
    const type = documentType(it.doc.type);
    const sub = type === "DataSheet" ? folderName(primary.technology || "General") : "Other_Documents";
    const dir = path.join(opts.out, "pdfs", folderName(primary.family), sub);
    const stem = path.basename(String(it.doc.url).replace(/\\/g, "/")).replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9._-]+/g, "_");
    const fileName = `${/^sei/i.test(stem) ? stem : `SEI_${stem}`}.pdf`;
    const full = path.join(dir, fileName);
    try {
      let buf = await fs.readFile(full).catch(() => null);
      if (!buf || buf.subarray(0, 5).toString("latin1") !== "%PDF-") {
        const r = await fetchWithRetry(it.url, { as: "buffer", timeoutMs: 180000 });
        if (r.status === 404 || !r.body) throw new Error("404");
        if (r.body.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`not a PDF (content-type ${r.contentType})`);
        if (r.body.length < 2048) throw new Error(`PDF too small (${r.body.length} bytes)`);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(full, r.body);
        buf = r.body;
        downloaded += 1;
        await sleep(300);
      }
      const names = [...new Set(it.series.map((s) => s.series))];
      mapping.push({
        // v2 pipeline join keys: localPdfStem = file name without .pdf.
        localPdfStem: fileName.replace(/\.pdf$/i, ""),
        productId: `SEI-${names.join("-")}`,
        productName: names.join(", "),
        series: primary.series,
        allSeries: names,
        manufacturer: "Stackpole Electronics",
        datasheetUrl: it.url,
        productUrl: `${SEI_ORIGIN}/`,
        description: primary.description,
        notes: primary.notes,
        category: primary.family,
        technology: primary.technology,
        filters: primary.filters,
        documentType: type,
        documentTitle: `${names.join(" / ")} ${it.doc.name || it.doc.type || "document"}`.trim(),
        localPath: path.relative(opts.out, full).split(path.sep).join("/"),
        sha256: crypto.createHash("sha256").update(buf).digest("hex"),
        bytes: buf.length,
      });
    } catch (err) {
      failures.push({ series: it.series.map((s) => s.series), url: it.url, error: err.message });
      console.warn(`[sei] FAILED ${it.url}: ${err.message}`);
    }
  });
  mapping.sort((a, b) => a.localPath.localeCompare(b.localPath));

  const bySha = new Map();
  for (const r of mapping) bySha.set(r.sha256, [...(bySha.get(r.sha256) || []), r.localPdfStem]);
  const perFolder = {};
  for (const r of mapping) {
    const k = path.dirname(r.localPath);
    perFolder[k] = (perFolder[k] || 0) + 1;
  }
  const covered = new Set(mapping.flatMap((r) => r.allSeries));
  const seriesWithoutPdf = catalog.series.filter((s) => !covered.has(s.series)).map((s) => s.series);

  await fs.writeFile(
    path.join(opts.out, "sei_datasheet_mapping.json"),
    JSON.stringify(
      {
        meta: {
          manufacturer: "Stackpole Electronics (SEI)",
          source: SEI_ORIGIN,
          generatedAt: new Date().toISOString(),
          count: mapping.length,
          pdfRoot: "pdfs/",
          note: "localPdfStem = PDF file name without .pdf. One PDF can cover several series (allSeries).",
        },
        mapping,
      },
      null,
      1
    ),
    "utf8"
  );
  await fs.writeFile(
    path.join(opts.out, "crawl_report.json"),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        series: catalog.series.length,
        uniquePdfDocuments: items.length,
        saved: mapping.length,
        downloadedThisRun: downloaded,
        perDocumentType: mapping.reduce((a, r) => ((a[r.documentType] = (a[r.documentType] || 0) + 1), a), {}),
        perFolder,
        seriesWithoutPdf,
        byteDuplicates: [...bySha.values()].filter((l) => l.length > 1),
        skippedNonPdf: skipped,
        failures,
      },
      null,
      1
    ),
    "utf8"
  );
  console.log(`[sei] done: ${mapping.length} PDFs (${downloaded} downloaded now), ${failures.length} failures`, perFolder);
  if (failures.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[sei] crawl failed:", err);
    process.exitCode = 1;
  });
}

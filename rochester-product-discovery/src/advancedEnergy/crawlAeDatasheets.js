/**
 * Advanced Energy (advancedenergy.com) datasheet crawler.
 *
 *   node src/advancedEnergy/crawlAeDatasheets.js [--limit 100] [--out DIR]
 *        [--concurrency 4] [--refresh-catalog] [--catalog-only]
 *
 * 1. sitemap-en-us.xml → every /en-us/products/… page.
 * 2. Each SERIES page (has <h1 class="[ series-title ]">) → its datasheets:
 *    the "Datasheet" head button + "Product technical document section"
 *    entries with data-document-type="DataSheet". Related-product cards are
 *    ignored (they belong to other series pages). Kentico serves files by the
 *    /getmedia/<GUID>/ part, so documents are de-duplicated by GUID; the file
 *    name in the URL is cosmetic. Non-English versions (Korea / Chinese /
 *    Japanese / German …) are skipped.
 * 3. Picks --limit datasheets balanced across top-level product categories
 *    (series named in the AE POC test plan first), downloads them and checks
 *    every file is a real PDF.
 *
 * Output (default perplexity/datasheets_AE):
 *   pdfs/<category>/AE_<SERIES>_datasheet_<guid8>.pdf
 *   ae_datasheet_catalog.json   every series page + its datasheets (all found)
 *   ae_datasheet_mapping.json   { meta, mapping[] } for the downloaded PDFs —
 *                               the shape the v2 RAG pipeline reads (profile "ae")
 *   crawl_report.json           counts, failures, selection per category
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const AE_ORIGIN = "https://www.advancedenergy.com";
export const AE_DATASHEET_DIR = path.resolve(__dirname, "..", "..", "..", "perplexity", "datasheets_AE");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

function parseArgs(argv) {
  const o = { limit: 100, out: AE_DATASHEET_DIR, concurrency: 4, refreshCatalog: false, catalogOnly: false, reselect: false, allDatasheets: false, docTypes: [], countOnly: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--limit") o.limit = Number(argv[++i]) || 100;
    else if (a === "--out") o.out = path.resolve(argv[++i]);
    else if (a === "--concurrency") o.concurrency = Math.max(1, Number(argv[++i]) || 4);
    else if (a === "--refresh-catalog") o.refreshCatalog = true;
    else if (a === "--catalog-only") o.catalogOnly = true;
    else if (a === "--reselect") o.reselect = true;
    else if (a === "--all-datasheets") o.allDatasheets = true;
    else if (a === "--doc-types") o.docTypes = String(argv[++i] || "").split(",").map((t) => t.trim()).filter(Boolean);
    else if (a === "--count-only") o.countOnly = true;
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
      if (res.status === 404) return { status: 404, body: null, url: res.url };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = as === "buffer" ? Buffer.from(await res.arrayBuffer()) : await res.text();
      return { status: res.status, body, url: res.url, contentType: res.headers.get("content-type") || "" };
    } catch (err) {
      last = err;
    } finally {
      clearTimeout(timer);
    }
    await sleep(1000 * 2 ** attempt + Math.random() * 400);
  }
  throw new Error(`${url}: ${last?.message || last}`);
}

const decode = (s = "") =>
  String(s)
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ")
    .trim();

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`${name}="([^"]*)"`, "i"));
  return m ? decode(m[1]) : "";
};

const NON_ENGLISH =
  /\b(korea|korean|chinese|china|japan|japanese|german|deutsch|french|fran[cç]ais|spanish|italian|russian|simplified|traditional)\b|(^|[\s_\-/])(kr|kor|sc|tc|jp|jpn|zh|zho|chs|cht|cn|de|ger|fr)([\s_\-.]|$)/i;

export function isEnglishDoc(title = "", href = "") {
  const file = decodeURIComponent(String(href).split("/").pop() || "");
  return !NON_ENGLISH.test(title) && !NON_ENGLISH.test(file.replace(/\.pdf$/i, ""));
}

export function getmediaGuid(href = "") {
  const m = String(href).match(/\/(?:getmedia|getattachment)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i);
  return m ? m[1].toLowerCase() : null;
}

/** Category path from the product URL: /en-us/products/<top>/<sub>/…/<series>/ */
export function categoryFromUrl(url) {
  const segs = new URL(url).pathname.split("/").filter(Boolean);
  const i = segs.indexOf("products");
  const rest = i >= 0 ? segs.slice(i + 1) : [];
  return { top: rest[0] || "other", sub: rest[1] || rest[0] || "other", path: rest.map((s) => decodeURIComponent(s)) };
}

/**
 * Parse a product page. Returns null for category / listing pages (no series title).
 */
export function parseSeriesPage(html, pageUrl) {
  const titleM = html.match(/class="\[ series-title \]"[^>]*>([^<]+)/);
  if (!titleM) return null;
  const seriesTitle = decode(titleM[1]);
  const series = seriesTitle.replace(/\s+series$/i, "").trim();
  const description = decode((html.match(/property="og:description" content="([^"]*)"/) || html.match(/name="description" content="([^"]*)"/) || [])[1] || "");
  const pageTitle = decode((html.match(/<title>([^<]*)/) || [])[1] || "");
  const canonical = decode((html.match(/rel="canonical" href="([^"]*)"/) || [])[1] || "") || pageUrl;

  const docs = new Map();
  const anchorRe = /<a\b[^>]*data-document-type="(?:DataSheet|Datasheet)"[^>]*>/gi;
  let m;
  while ((m = anchorRe.exec(html))) {
    const tag = m[0];
    const where = attr(tag, "data-click-location");
    // Related-product cards link OTHER series' datasheets.
    if (!/Datasheet button|technical document/i.test(where)) continue;
    const hrefRaw = attr(tag, "href");
    const guid = getmediaGuid(hrefRaw);
    if (!guid) continue;
    const title = attr(tag, "data-document-title");
    const href = new URL(hrefRaw, AE_ORIGIN).href;
    // Size / date spans follow the link in the technical-document list.
    const tail = html.slice(m.index, m.index + 2500);
    const date = (tail.match(/<span class="mr-2">((?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4})<\/span>/) || [])[1] || null;
    const size = (tail.match(/<span class="mr-2">(\d[\d.]* (?:KB|MB|GB))<\/span>/) || [])[1] || null;
    const prev = docs.get(guid);
    const entry = {
      guid,
      url: href,
      title: title || prev?.title || "",
      headButton: /Datasheet button/i.test(where) || Boolean(prev?.headButton),
      inTechnicalSection: /technical document/i.test(where) || Boolean(prev?.inTechnicalSection),
      date: (where.match(/technical document/i) ? date : null) || prev?.date || null,
      size: (where.match(/technical document/i) ? size : null) || prev?.size || null,
      english: isEnglishDoc(title, href),
    };
    // Prefer the technical-section URL (its file name carries the revision date).
    if (prev && !/technical document/i.test(where)) entry.url = prev.url;
    docs.set(guid, entry);
  }
  // Every other document of the series' technical-document section
  // (TechnicalReference, Brochure, Catalog, SafetyInstructionManual,
  // SafetyCertificate, Software …) — chosen later with --doc-types.
  const others = new Map();
  const otherRe = /<a\b[^>]*data-document-type="([^"]+)"[^>]*>/gi;
  while ((m = otherRe.exec(html))) {
    const type = m[1];
    if (/^data ?sheet$/i.test(type)) continue;
    const tag = m[0];
    if (!/technical document/i.test(attr(tag, "data-click-location"))) continue;
    const hrefRaw = attr(tag, "href");
    const guid = getmediaGuid(hrefRaw);
    if (!guid || others.has(guid) || docs.has(guid)) continue;
    const title = attr(tag, "data-document-title");
    const href = new URL(hrefRaw, AE_ORIGIN).href;
    const tail = html.slice(m.index, m.index + 2500);
    others.set(guid, {
      guid,
      type,
      url: href,
      title,
      date: (tail.match(/<span class="mr-2">((?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4})<\/span>/) || [])[1] || null,
      size: (tail.match(/<span class="mr-2">(\d[\d.]* (?:KB|MB|GB))<\/span>/) || [])[1] || null,
      english: isEnglishDoc(title, href),
      pdf: /\.pdf(?:$|\?)/i.test(new URL(href).pathname),
    });
  }
  return {
    pageUrl: canonical,
    series,
    seriesTitle,
    pageTitle,
    description,
    category: categoryFromUrl(pageUrl),
    datasheets: [...docs.values()],
    documents: [...others.values()],
  };
}

/**
 * Series name as engineers say it: UltraVolt pages are titled just "A",
 * "HVA", "C" … — prefix the brand so the name is unambiguous in answers.
 */
export function displaySeries(page) {
  const name = String(page.series || "").replace(/[®™]/g, "").trim();
  if (/^[A-Z]{1,4}$/i.test(name) || /^Dual Polarity [A-Z]$/i.test(name)) {
    if (/ultra\s*volt/i.test(`${page.description} ${page.pageTitle}`)) return `UltraVolt ${name}`;
  }
  return name;
}

/** The series' main English datasheet: AE's head button, else the newest dated one. */
export function primaryDatasheet(page) {
  const english = page.datasheets.filter((d) => d.english);
  if (!english.length) return null;
  const head = english.find((d) => d.headButton);
  if (head) return head;
  return [...english].sort((a, b) => (Date.parse(b.date || 0) || 0) - (Date.parse(a.date || 0) || 0))[0];
}

// Series / keywords from the AE POC test plan (medical 60601, configurable,
// MIL / VITA DC-DC, HV amplifiers, pyrometry, gas sensing …) go first.
const PRIORITY =
  /\b(lcm|lpp|ncf|mint|cool ?x|imp|neo ?power|ims|xgen|mcs|mcp|vita|mil|rugged|medical|60601|trek|ultravolt|pyrometer|impac|mikron|luxtron|cf|ldo|lcc|csu|xl ?power|excelsys|ul ?series|ae|hv)\b/i;

// Exact series names the AE POC test plan asks about (medical 60601 / CF /
// MOPP, configurable, defense MIL-STD, thermal cameras / pyrometers, HV
// amplifiers for ESD, SCR power control). Always selected first.
export const MUST_SERIES = [
  "LCM300", "LCM600", "LCM1000", "LCM1500", "LCM3000",
  "LPP200", "LPP300", "NCF150", "NCF250", "NCF425", "NCF660",
  "MINT1065", "MINT1110A", "MINT1175", "MINT1275", "MINT1500", "MINT3110",
  "LPS100-M", "NGB1200", "MB65", "SLE33", "SLE65", "ME150",
  "iMP4", "iMP8", "CoolX600", "CoolX1000", "CoolX3000",
  "AEE 15 Watt Medical", "AEE 20 Watt Medical", "ASA 6W - Medical",
  "DF150", "LCC600", "LCC1200",
  "Mikron MCS640", "Mikron MC320", "Mikron MCL640", "FlareSpection Flare Stack Flame Monitoring",
  "Impac IGA 6/23 Series Pyrometers", "Impac 8 Series Pyrometers", "Impac IGA 140/23 Series Pyrometers",
  "Trek 610E", "Trek 20/20C-HS", "Trek 5/80-HS",
  "UltraVolt A", "UltraVolt HVA", "Thyro-PX DC Power Controller",
];

const normSeries = (s) => String(s || "").normalize("NFKC").replace(/[®™]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/** Round-robin over top-level categories, then sub-categories, priority series first. */
export function selectBalanced(candidates, limit, { must = MUST_SERIES } = {}) {
  const mustSet = new Set(must.map(normSeries));
  const mustPicked = [];
  const mustGuids = new Set();
  for (const c of candidates) {
    if (mustPicked.length >= limit) break;
    if (!mustSet.has(normSeries(c.series)) || mustGuids.has(c.doc.guid)) continue;
    mustGuids.add(c.doc.guid);
    mustPicked.push(c);
  }
  candidates = candidates.filter((c) => !mustGuids.has(c.doc.guid));
  const byTop = new Map();
  for (const c of candidates) {
    const top = c.category.top;
    if (!byTop.has(top)) byTop.set(top, new Map());
    const subs = byTop.get(top);
    if (!subs.has(c.category.sub)) subs.set(c.category.sub, []);
    subs.get(c.category.sub).push(c);
  }
  const score = (c) => (PRIORITY.test(`${c.series} ${c.description} ${c.category.path.join(" ")}`) ? 1 : 0);
  // Weight categories by how many series they have (bigger catalogue → more slots).
  const tops = [...byTop.entries()].map(([top, subs]) => {
    for (const list of subs.values()) list.sort((a, b) => score(b) - score(a) || (Date.parse(b.doc.date || 0) || 0) - (Date.parse(a.doc.date || 0) || 0));
    const total = [...subs.values()].reduce((n, l) => n + l.length, 0);
    return { top, subs: [...subs.values()], total, taken: 0, subIdx: 0 };
  });
  const totalAll = tops.reduce((n, t) => n + t.total, 0) || 1;
  for (const t of tops) t.quota = Math.max(3, Math.round((t.total / totalAll) * limit));
  const picked = [...mustPicked];
  const seen = new Set(mustGuids);
  for (const c of mustPicked) {
    const t = tops.find((x) => x.top === c.category.top);
    if (t) t.taken += 1;
  }
  const takeFrom = (t) => {
    for (let tries = 0; tries < t.subs.length; tries++) {
      const list = t.subs[t.subIdx % t.subs.length];
      t.subIdx += 1;
      while (list.length) {
        const c = list.shift();
        if (seen.has(c.doc.guid)) continue;
        seen.add(c.doc.guid);
        picked.push(c);
        t.taken += 1;
        return true;
      }
    }
    return false;
  };
  // Pass 1: quotas; pass 2: fill remaining slots from whatever is left.
  for (const respectQuota of [true, false]) {
    let progress = true;
    while (picked.length < limit && progress) {
      progress = false;
      for (const t of tops) {
        if (picked.length >= limit) break;
        if (respectQuota && t.taken >= t.quota) continue;
        if (takeFrom(t)) progress = true;
      }
    }
  }
  return picked;
}

const slug = (s, max = 60) =>
  String(s || "")
    .replace(/[®™©]/g, "")
    .normalize("NFKD")
    .replace(/[^\w.+-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, max) || "unknown";

export function documentFileName(series, type, guid) {
  return `AE_${slug(series).toUpperCase()}_${slug(type, 30).toLowerCase()}_${guid.slice(0, 8)}.pdf`;
}

export function datasheetFileName(series, guid) {
  return `AE_${slug(series).toUpperCase()}_datasheet_${guid.slice(0, 8)}.pdf`;
}

async function pool(items, concurrency, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function readJson(p) {
  try {
    return JSON.parse(await fs.readFile(p, "utf8"));
  } catch {
    return null;
  }
}

async function buildCatalog(opts) {
  const catalogPath = path.join(opts.out, "ae_datasheet_catalog.json");
  const cached = !opts.refreshCatalog && (await readJson(catalogPath));
  if (cached?.pages?.length) {
    console.log(`[ae] catalog cached: ${cached.pages.length} series pages (use --refresh-catalog to re-crawl)`);
    for (const p of cached.pages) {
      for (const k of ["series", "seriesTitle", "pageTitle", "description"]) p[k] = decode(p[k]);
      for (const d of p.datasheets) d.title = decode(d.title);
    }
    return cached;
  }
  const sm = await fetchWithRetry(`${AE_ORIGIN}/sitemap-en-us.xml`);
  const urls = [...sm.body.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((x) => decode(x[1]))
    .filter((u) => /\/en-us\/products\/[^/]+\/.+/.test(u));
  console.log(`[ae] sitemap: ${urls.length} product URLs`);
  const pages = [];
  const failures = [];
  let done = 0;
  await pool(urls, opts.concurrency, async (u) => {
    try {
      const r = await fetchWithRetry(u);
      if (r.body) {
        const p = parseSeriesPage(r.body, u);
        if (p) pages.push(p);
      }
    } catch (err) {
      failures.push({ url: u, error: err.message });
    }
    done += 1;
    if (done % 50 === 0) console.log(`[ae] pages ${done}/${urls.length} (series ${pages.length})`);
    await sleep(150);
  });
  pages.sort((a, b) => a.pageUrl.localeCompare(b.pageUrl));
  const catalog = { generatedAt: new Date().toISOString(), source: `${AE_ORIGIN}/sitemap-en-us.xml`, productUrls: urls.length, pages, failures };
  await fs.mkdir(opts.out, { recursive: true });
  await fs.writeFile(catalogPath, JSON.stringify(catalog, null, 1), "utf8");
  console.log(`[ae] catalog: ${pages.length} series pages, ${failures.length} page failures → ${catalogPath}`);
  return catalog;
}

async function main() {
  const opts = parseArgs(process.argv);
  await fs.mkdir(opts.out, { recursive: true });
  const catalog = await buildCatalog(opts);
  if (opts.catalogOnly) return;

  // Candidate = (series page, its primary English datasheet). One datasheet can
  // serve several pages (same series filed under two categories): keep all pages.
  const pagesByGuid = new Map();
  const candidates = [];
  for (const page of catalog.pages) {
    const primary = primaryDatasheet(page);
    if (!primary) continue;
    // --all-datasheets: every English datasheet on the page (variants, older
    // revisions of sibling models…), primary first; GUID-deduped across pages.
    const docs = opts.allDatasheets
      ? [primary, ...page.datasheets.filter((d) => d.english && d.guid !== primary.guid)]
      : [primary];
    for (const doc of docs) {
      if (!pagesByGuid.has(doc.guid)) {
        pagesByGuid.set(doc.guid, []);
        candidates.push({ ...page, series: displaySeries(page), doc });
      }
      pagesByGuid.get(doc.guid).push(page);
    }
  }
  // --doc-types TechnicalReference,Brochure,…: other English PDFs of each series page.
  const typeSet = new Set(opts.docTypes.map((t) => t.toLowerCase()));
  const otherCandidates = [];
  if (typeSet.size) {
    for (const page of catalog.pages) {
      for (const doc of page.documents || []) {
        if (!typeSet.has(doc.type.toLowerCase()) || !doc.english || !doc.pdf) continue;
        if (!pagesByGuid.has(doc.guid)) {
          pagesByGuid.set(doc.guid, []);
          otherCandidates.push({ ...page, series: displaySeries(page), doc: { ...doc, documentType: doc.type } });
        }
        pagesByGuid.get(doc.guid).push(page);
      }
    }
    const byType = {};
    for (const c of otherCandidates) byType[c.doc.type] = (byType[c.doc.type] || 0) + 1;
    console.log(`[ae] other documents (${[...typeSet].join(",")}): ${otherCandidates.length}`, byType);
  }
  if (opts.countOnly) {
    const allTypes = {};
    for (const page of catalog.pages)
      for (const d of page.documents || []) {
        const k = `${d.type}${d.english ? "" : " (non-English)"}${d.pdf ? "" : " (not PDF)"}`;
        allTypes[k] = allTypes[k] || new Set();
        allTypes[k].add(d.guid);
      }
    console.log("[ae] unique documents per type on series pages:", Object.fromEntries(Object.entries(allTypes).map(([k, v]) => [k, v.size])));
    return;
  }
  console.log(`[ae] ${candidates.length} unique primary datasheets across ${catalog.pages.length} series pages`);

  const mappingPath = path.join(opts.out, "ae_datasheet_mapping.json");
  // --reselect: choose the set again from scratch (PDFs that drop out are deleted).
  const prior = opts.reselect ? [] : (await readJson(mappingPath))?.mapping || [];
  const have = new Map(prior.map((r) => [r.guid, r]));
  // Keep already-downloaded selections stable; top up to --limit.
  const keep = candidates.filter((c) => have.has(c.doc.guid));
  const fresh = selectBalanced(candidates.filter((c) => !have.has(c.doc.guid)), Math.max(0, opts.limit - keep.length));
  const selected = [...keep, ...fresh].slice(0, opts.limit);
  // Other document types are not rationed: every English PDF of the chosen types.
  selected.push(...otherCandidates);

  const mapping = [];
  const failures = [];
  let downloaded = 0;
  await pool(selected, opts.concurrency, async (c) => {
    const dir = path.join(opts.out, "pdfs", slug(c.category.top, 80));
    const fileName = c.doc.documentType ? documentFileName(c.series, c.doc.documentType, c.doc.guid) : datasheetFileName(c.series, c.doc.guid);
    const full = path.join(dir, fileName);
    try {
      let buf = await fs.readFile(full).catch(() => null);
      if (!buf || buf.subarray(0, 5).toString("latin1") !== "%PDF-") {
        const r = await fetchWithRetry(c.doc.url, { as: "buffer", timeoutMs: 180000 });
        if (r.status === 404 || !r.body) throw new Error("404");
        if (r.body.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`not a PDF (content-type ${r.contentType})`);
        if (r.body.length < 8 * 1024) throw new Error(`PDF too small (${r.body.length} bytes)`);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(full, r.body);
        buf = r.body;
        downloaded += 1;
        await sleep(200);
      }
      const pages = pagesByGuid.get(c.doc.guid) || [c];
      mapping.push({
        // v2 pipeline join keys: localPdfStem = file name without .pdf.
        localPdfStem: fileName.replace(/\.pdf$/i, ""),
        productId: `AE-${c.doc.guid}`,
        productName: c.series,
        series: c.series,
        manufacturer: "Advanced Energy",
        datasheetUrl: c.doc.url,
        productUrl: c.pageUrl,
        relatedProductUrls: pages.map((p) => p.pageUrl),
        seriesTitle: c.seriesTitle,
        description: c.description,
        category: c.category.top,
        subcategory: c.category.sub,
        categoryPath: c.category.path,
        documentType: c.doc.documentType || "DataSheet",
        documentTitle: c.doc.title,
        documentDate: c.doc.date,
        documentSize: c.doc.size,
        guid: c.doc.guid,
        localPath: path.relative(opts.out, full).split(path.sep).join("/"),
        sha256: crypto.createHash("sha256").update(buf).digest("hex"),
        bytes: buf.length,
      });
      console.log(`[ae] ok ${mapping.length}/${selected.length} ${c.category.top}/${fileName}`);
    } catch (err) {
      failures.push({ series: c.series, url: c.doc.url, pageUrl: c.pageUrl, error: err.message });
      console.warn(`[ae] FAILED ${c.series}: ${err.message}`);
    }
  });
  // Series pages AE removed from the site (or a page that failed this run): keep their
  // earlier rows when the PDF is still on disk, flagged delisted — the documents stay
  // in Milvus and model → document lookups (CSV2000BP-3 → CSV datasheet) keep working.
  if (!opts.reselect) {
    const inMapping = new Set(mapping.map((r) => r.guid));
    let delisted = 0;
    for (const r of prior) {
      if (!r?.guid || inMapping.has(r.guid) || !r.localPath) continue;
      const exists = await fs.stat(path.join(opts.out, ...r.localPath.split("/"))).then(() => true, () => false);
      if (!exists) continue;
      mapping.push({ ...r, delisted: true, delistedAt: r.delistedAt || new Date().toISOString() });
      inMapping.add(r.guid);
      delisted += 1;
    }
    if (delisted) console.log(`[ae] kept ${delisted} documents of series no longer on the site (delisted)`);
  }
  mapping.sort((a, b) => a.localPath.localeCompare(b.localPath));

  // Byte-identical PDFs under two series names would be indexed once anyway
  // (the pipeline hashes bytes) — report them so the count is honest.
  const bySha = new Map();
  for (const r of mapping) bySha.set(r.sha256, [...(bySha.get(r.sha256) || []), r.localPdfStem]);
  const byteDuplicates = [...bySha.values()].filter((l) => l.length > 1);

  const perCategory = {};
  for (const r of mapping) perCategory[r.category] = (perCategory[r.category] || 0) + 1;
  await fs.writeFile(
    mappingPath,
    JSON.stringify(
      {
        meta: {
          manufacturer: "Advanced Energy",
          source: AE_ORIGIN,
          generatedAt: new Date().toISOString(),
          count: mapping.length,
          pdfRoot: "pdfs/",
          note: "localPdfStem = PDF file name without .pdf (pdfs/<category>/). Re-run the crawler with a higher --limit to add more; existing files are kept.",
        },
        mapping,
      },
      null,
      1
    ),
    "utf8"
  );
  // Remove PDFs that are no longer in the selection — ONLY with --reselect. A plain
  // re-crawl on 2026-12-01 deleted the CSV / UFE / Apex / Paramount Plus documents
  // because AE took those series pages off the site (404), although the documents
  // were still indexed and answered from.
  const removed = [];
  if (opts.reselect) {
    const keepPaths = new Set(mapping.map((r) => path.join(opts.out, ...r.localPath.split("/"))));
    for (const rel of await fs.readdir(path.join(opts.out, "pdfs"), { recursive: true }).catch(() => [])) {
      const full = path.join(opts.out, "pdfs", String(rel));
      if (!/\.pdf$/i.test(full) || keepPaths.has(full)) continue;
      await fs.rm(full, { force: true });
      removed.push(String(rel));
    }
  }
  if (removed.length) console.log(`[ae] removed ${removed.length} PDFs no longer selected (--reselect)`);

  await fs.writeFile(
    path.join(opts.out, "crawl_report.json"),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        seriesPages: catalog.pages.length,
        seriesWithEnglishDatasheet: candidates.length,
        requested: opts.limit,
        selected: selected.length,
        saved: mapping.length,
        downloadedThisRun: downloaded,
        removedThisRun: removed,
        mustSeriesSelected: mapping.filter((r) => MUST_SERIES.map(normSeries).includes(normSeries(r.series))).map((r) => r.series),
        perCategory,
        byteDuplicates,
        failures,
      },
      null,
      1
    ),
    "utf8"
  );
  console.log(`[ae] done: ${mapping.length} PDFs (${downloaded} downloaded now), ${failures.length} failures`, perCategory);
  if (failures.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[ae] crawl failed:", err);
    process.exitCode = 1;
  });
}

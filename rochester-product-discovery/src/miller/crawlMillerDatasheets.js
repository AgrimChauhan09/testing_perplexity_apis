/**
 * Miller MMIC (millermmic.com) datasheet crawler — A-Z, every product.
 *
 *   node src/miller/crawlMillerDatasheets.js [--out DIR] [--concurrency 4]
 *        [--limit N] [--catalog-only] [--refresh-catalog]
 *
 * The site has no sitemap; product grids are filled from a JSON API:
 * 1. /assets/js/menus.json → category tree (Amplifiers → Low Noise …, Switch, …).
 * 2. /api/product/list/<leafCode>?start=0&length=2000 → every part in that leaf
 *    (rfPn, description, specs, pdf "/pdf/mmic_<x>/<PN>.pdf", s2p, dxf …).
 *    Amplifier leaf lists are parametric filters and overlap heavily, so a part
 *    is filed under ONE primary category (from its description, else the
 *    smallest list containing it); all categories are kept in the mapping.
 * 3. Parts without a pdf in the API get their detail page checked for a
 *    datasheet link (the generic packaging brochure is ignored).
 * 4. Each datasheet is downloaded once (validated %PDF-, size) — re-runs skip
 *    files already on disk.
 *
 * Output (default perplexity/datasheets_miller):
 *   pdfs/<Group>/<Category>/MILLER_<PN>_datasheet.pdf
 *   miller_datasheet_catalog.json   every part from the API (+ specs)
 *   miller_datasheet_mapping.json   { meta, mapping[] } — v2 RAG pipeline shape
 *   crawl_report.json               counts, failures, parts with no datasheet
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MILLER_ORIGIN = "https://millermmic.com";
export const MILLER_DATASHEET_DIR = path.resolve(__dirname, "..", "..", "..", "perplexity", "datasheets_miller");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const IGNORED_PDFS = new Set(["/pdf/Miller_MMIC_Packaging_Solutions.pdf"]);

function parseArgs(argv) {
  const o = { out: MILLER_DATASHEET_DIR, concurrency: 4, limit: Infinity, catalogOnly: false, refreshCatalog: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") o.out = path.resolve(argv[++i]);
    else if (a === "--concurrency") o.concurrency = Math.max(1, Number(argv[++i]) || 4);
    else if (a === "--limit") o.limit = Number(argv[++i]) || Infinity;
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
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "*/*", "X-Requested-With": "XMLHttpRequest" },
        redirect: "follow",
        signal: ctrl.signal,
      });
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

async function readJson(p) {
  try {
    return JSON.parse(await fs.readFile(p, "utf8"));
  } catch {
    return null;
  }
}

const folderName = (s) =>
  String(s || "Other")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "Other";
const safePn = (pn) => String(pn).trim().replace(/[^A-Za-z0-9._-]+/g, "-");

/** menus.json → leaf categories with their group (parent) name. */
function leafCategories(menus) {
  const byCode = Object.fromEntries(menus.menus.map((m) => [m.code, m]));
  const leaves = [];
  for (const entry of menus.products) {
    if (typeof entry === "string") {
      const m = byCode[entry] || { code: entry };
      leaves.push({ code: entry, name: m.shortName || m.name || entry, group: m.shortName || m.name || entry });
    } else {
      for (const child of entry.children || []) {
        const m = byCode[child] || { code: child };
        const group = /^[^a-z]+$/.test(entry.name) ? entry.name.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : entry.name;
        leaves.push({ code: child, name: m.shortName || m.name || child, group });
      }
    }
  }
  // Leaves present in menus but not in the products tree.
  for (const m of menus.menus)
    if (!leaves.some((l) => l.code === m.code) && !menus.products.some((p) => p?.code === m.code))
      leaves.push({ code: m.code, name: m.shortName || m.name, group: m.shortName || m.name });
  return leaves;
}

// Amplifier leaves overlap (parametric filters) → description decides.
const AMP_BY_DESCRIPTION = [
  [/lo[sw]\s*noise/i, "lowNoiseAmplifiers"],
  [/distributed/i, "broadbandDistributedAmplifiers"],
  [/power\s*amp/i, "powerAmplifiers"],
  [/driver/i, "driverAmplifiers"],
  [/gain\s*block/i, "gainBlockAmplifiers"],
];

function primaryCategory(part, leavesByCode, listSize) {
  const cats = part.categories;
  if (cats.length === 1) return cats[0];
  for (const [re, code] of AMP_BY_DESCRIPTION) if (re.test(part.description || "") && cats.includes(code)) return code;
  return [...cats].sort((a, b) => (listSize[a] || 0) - (listSize[b] || 0))[0];
}

async function buildCatalog(opts) {
  const catalogPath = path.join(opts.out, "miller_datasheet_catalog.json");
  const cached = !opts.refreshCatalog && (await readJson(catalogPath));
  if (cached?.parts?.length) {
    console.log(`[miller] catalog cached: ${cached.parts.length} parts (use --refresh-catalog to re-crawl)`);
    return cached;
  }
  const menus = JSON.parse((await fetchWithRetry(`${MILLER_ORIGIN}/assets/js/menus.json`)).body);
  const leaves = leafCategories(menus);
  const leavesByCode = Object.fromEntries(leaves.map((l) => [l.code, l]));
  const parts = new Map();
  const listSize = {};
  const failures = [];
  for (const leaf of leaves) {
    try {
      const r = await fetchWithRetry(`${MILLER_ORIGIN}/api/product/list/${leaf.code}?start=0&length=5000`);
      const data = JSON.parse(r.body);
      const rows = data.aaData || [];
      if (data.recordsTotal != null && rows.length < data.recordsTotal)
        throw new Error(`API returned ${rows.length}/${data.recordsTotal} rows (pagination cap)`);
      listSize[leaf.code] = rows.length;
      for (const row of rows) {
        const pn = String(row.rfPn || "").trim();
        if (!pn) continue;
        const p = parts.get(pn) || { partNumber: pn, categories: [], productUrls: [] };
        if (!p.categories.includes(leaf.code)) p.categories.push(leaf.code);
        p.productUrls.push(`${MILLER_ORIGIN}/product/${leaf.code}/${encodeURIComponent(pn)}`);
        p.description = p.description || row.description || "";
        p.status = p.status || row.status || "";
        p.packaging = p.packaging || row.packaging || "";
        p.productCategory = p.productCategory || row.productCategory || "";
        p.pdf = p.pdf || row.pdf || "";
        p.sParameter = p.sParameter || row.sParameter || "";
        p.dxf = p.dxf || row.dxf || "";
        p.qfnCode = p.qfnCode || row.qfnCode || "";
        p.heatsinkPdfs = p.heatsinkPdfs || row.heatsinkPdfs || "";
        p.replacementPn = p.replacementPn || row.replacementPn || "";
        p.alternativePn = p.alternativePn || row.alternativePn || "";
        // Parametric specs as listed on the site (non-empty fields only).
        p.specs = p.specs || {};
        for (const [k, v] of Object.entries(row)) {
          if (v === null || v === "" || /^(unuse\d|catalogid|supplierid|googleshoppingimage|online|path|detail)$/.test(k)) continue;
          if (["rfPn", "sPn", "pdf", "dxf", "sParameter", "qfnCode", "heatsinkPdfs", "description", "status", "packaging", "productCategory", "replacementPn", "alternativePn"].includes(k)) continue;
          if (p.specs[k] === undefined) p.specs[k] = v;
        }
        parts.set(pn, p);
      }
      console.log(`[miller] ${leaf.group} / ${leaf.name}: ${rows.length} parts`);
    } catch (err) {
      failures.push({ category: leaf.code, error: err.message });
      console.warn(`[miller] category ${leaf.code} FAILED: ${err.message}`);
    }
    await sleep(250);
  }
  for (const p of parts.values()) {
    const code = primaryCategory(p, leavesByCode, listSize);
    p.primaryCategory = code;
    p.category = leavesByCode[code]?.name || code;
    p.group = leavesByCode[code]?.group || p.category;
    p.productUrl = `${MILLER_ORIGIN}/product/${code}/${encodeURIComponent(p.partNumber)}`;
    p.categoryNames = p.categories.map((c) => leavesByCode[c]?.name || c);
  }

  // Parts with no pdf in the API: check the detail page for a datasheet link.
  const missing = [...parts.values()].filter((p) => !p.pdf);
  await pool(missing, opts.concurrency, async (p) => {
    try {
      const r = await fetchWithRetry(p.productUrl);
      const links = [...String(r.body || "").matchAll(/href="(\/pdf\/[^"]+\.pdf)"/gi)].map((m) => m[1]).filter((u) => !IGNORED_PDFS.has(u));
      const own = links.find((u) => u.toLowerCase().includes(p.partNumber.toLowerCase())) || links.find((u) => /\/pdf\/mmic_/i.test(u));
      if (own) p.pdf = own;
    } catch (err) {
      failures.push({ partNumber: p.partNumber, url: p.productUrl, error: err.message });
    }
  });

  const catalog = {
    generatedAt: new Date().toISOString(),
    source: `${MILLER_ORIGIN}/api/product/list/<category>`,
    categories: leaves.map((l) => ({ ...l, parts: listSize[l.code] || 0 })),
    parts: [...parts.values()].sort((a, b) => a.partNumber.localeCompare(b.partNumber)),
    failures,
  };
  await fs.mkdir(opts.out, { recursive: true });
  await fs.writeFile(catalogPath, JSON.stringify(catalog, null, 1), "utf8");
  console.log(`[miller] catalog: ${catalog.parts.length} unique parts, ${catalog.parts.filter((p) => p.pdf).length} with datasheet → ${catalogPath}`);
  return catalog;
}

async function main() {
  const opts = parseArgs(process.argv);
  await fs.mkdir(opts.out, { recursive: true });
  const catalog = await buildCatalog(opts);
  if (opts.catalogOnly) return;

  // One datasheet per PDF URL (no URL is shared today, but stay safe).
  const byPdf = new Map();
  for (const p of catalog.parts) {
    if (!p.pdf) continue;
    if (!byPdf.has(p.pdf)) byPdf.set(p.pdf, []);
    byPdf.get(p.pdf).push(p);
  }
  const selected = [...byPdf.entries()].slice(0, opts.limit);
  const noDatasheet = catalog.parts.filter((p) => !p.pdf).map((p) => ({ partNumber: p.partNumber, category: p.category, productUrl: p.productUrl }));
  console.log(`[miller] ${selected.length} datasheets to fetch (${noDatasheet.length} parts have none on the site)`);

  const mapping = [];
  const failures = [];
  let downloaded = 0;
  await pool(selected, opts.concurrency, async ([pdfPath, partsForPdf]) => {
    const p = partsForPdf[0];
    const groupDir = folderName(p.group);
    const catDir = folderName(p.category);
    const dir = groupDir === catDir ? path.join(opts.out, "pdfs", groupDir) : path.join(opts.out, "pdfs", groupDir, catDir);
    const fileName = `MILLER_${safePn(p.partNumber)}_datasheet.pdf`;
    const full = path.join(dir, fileName);
    const url = new URL(pdfPath, MILLER_ORIGIN).href;
    try {
      let buf = await fs.readFile(full).catch(() => null);
      if (!buf || buf.subarray(0, 5).toString("latin1") !== "%PDF-") {
        const r = await fetchWithRetry(url, { as: "buffer", timeoutMs: 180000 });
        if (r.status === 404 || !r.body) throw new Error("404");
        if (r.body.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error(`not a PDF (content-type ${r.contentType})`);
        if (r.body.length < 4 * 1024) throw new Error(`PDF too small (${r.body.length} bytes)`);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(full, r.body);
        buf = r.body;
        downloaded += 1;
        await sleep(150);
      }
      mapping.push({
        // v2 pipeline join keys: localPdfStem = file name without .pdf.
        localPdfStem: fileName.replace(/\.pdf$/i, ""),
        productId: `MILLER-${p.partNumber}`,
        productName: p.partNumber,
        partNumber: p.partNumber,
        series: p.partNumber,
        otherPartNumbers: partsForPdf.slice(1).map((x) => x.partNumber),
        manufacturer: "Miller MMIC",
        datasheetUrl: url,
        productUrl: p.productUrl,
        relatedProductUrls: p.productUrls,
        description: p.description,
        group: p.group,
        category: p.category,
        categoryCode: p.primaryCategory,
        allCategories: p.categoryNames,
        status: p.status,
        packaging: p.packaging,
        productCategory: p.productCategory,
        replacementPn: p.replacementPn,
        alternativePn: p.alternativePn,
        sParameterUrl: p.sParameter ? new URL(p.sParameter, MILLER_ORIGIN).href : "",
        cadUrl: p.dxf ? new URL(p.dxf, MILLER_ORIGIN).href : "",
        packageOutlineUrl: p.qfnCode ? new URL(p.qfnCode, MILLER_ORIGIN).href : "",
        specs: p.specs,
        documentType: "DataSheet",
        localPath: path.relative(opts.out, full).split(path.sep).join("/"),
        sha256: crypto.createHash("sha256").update(buf).digest("hex"),
        bytes: buf.length,
      });
      if (mapping.length % 25 === 0 || mapping.length === selected.length)
        console.log(`[miller] ok ${mapping.length}/${selected.length} (latest ${path.relative(opts.out, full)})`);
    } catch (err) {
      failures.push({ partNumber: p.partNumber, url, productUrl: p.productUrl, error: err.message });
      console.warn(`[miller] FAILED ${p.partNumber}: ${err.message}`);
    }
  });
  mapping.sort((a, b) => a.localPath.localeCompare(b.localPath));

  const bySha = new Map();
  for (const r of mapping) bySha.set(r.sha256, [...(bySha.get(r.sha256) || []), r.localPdfStem]);
  const byteDuplicates = [...bySha.values()].filter((l) => l.length > 1);
  const perCategory = {};
  for (const r of mapping) {
    const k = r.group === r.category ? r.category : `${r.group} / ${r.category}`;
    perCategory[k] = (perCategory[k] || 0) + 1;
  }

  await fs.writeFile(
    path.join(opts.out, "miller_datasheet_mapping.json"),
    JSON.stringify(
      {
        meta: {
          manufacturer: "Miller MMIC",
          source: MILLER_ORIGIN,
          generatedAt: new Date().toISOString(),
          count: mapping.length,
          pdfRoot: "pdfs/",
          note: "localPdfStem = PDF file name without .pdf (pdfs/<Group>/<Category>/). Re-run the crawler to pick up new parts; existing files are kept.",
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
        uniqueParts: catalog.parts.length,
        partsWithDatasheet: byPdf.size,
        saved: mapping.length,
        downloadedThisRun: downloaded,
        perCategory,
        byteDuplicates,
        noDatasheet,
        catalogFailures: catalog.failures,
        failures,
      },
      null,
      1
    ),
    "utf8"
  );
  console.log(`[miller] done: ${mapping.length} PDFs (${downloaded} downloaded now), ${failures.length} failures`, perCategory);
  if (failures.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("[miller] crawl failed:", err);
    process.exitCode = 1;
  });
}

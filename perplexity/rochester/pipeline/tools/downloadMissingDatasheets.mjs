/**
 * Download the datasheets that are not in Milvus (docs/datasheet_urls_not_in_milvus.json)
 * into datasheets_rest/<sha256(listUrl)>.pdf — kept only on HTTP 200 + "%PDF-" bytes.
 * Widen links (view / embed) are fetched through the direct download form
 * https://rocelec.widen.net/download/rocelec/<assetId>/<name>.pdf (the view page is HTML).
 * Resumable: existing files are skipped; results in datasheets_rest/download_report.json.
 *
 *   node tools/downloadMissingDatasheets.mjs [--limit N] [--concurrency 4]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : d;
};
// --out <dir> (default datasheets_rest), --urls <json: string[] | {url}[] | {urls:[]}> (default docs/datasheet_urls_not_in_milvus.json)
const OUT = path.resolve(arg("--out", path.join(ROOT, "datasheets_rest")));
const REPORT = path.join(OUT, "download_report.json");
const LIMIT = Number(arg("--limit", 0)) || Infinity;
const CONC = Number(arg("--concurrency", 4));
fs.mkdirSync(OUT, { recursive: true });

const urlsJson = JSON.parse(fs.readFileSync(path.resolve(arg("--urls", path.join(ROOT, "docs", "datasheet_urls_not_in_milvus.json"))), "utf8"));
const urls = (Array.isArray(urlsJson) ? urlsJson : urlsJson.urls).map((x) => (typeof x === "string" ? x : x.url)).filter(Boolean).slice(0, LIMIT);
const sha = (u) => crypto.createHash("sha256").update(String(u).trim()).digest("hex");

function candidates(u) {
  // Share links (widen.net/s/<shareId>/<slug>) are not asset ids: they are resolved from the page HTML.
  const m = /widen\.net\/s\//i.test(u)
    ? null
    : String(u).match(/(?:widen\.net|widencdn\.net)\/(?:view|download|content|pdf\/plus)\/(?:pdf\/)?(?:rocelec\/)?([a-z0-9]{10})\/([^?#]+)/i);
  const list = [];
  if (m) list.push(`https://rocelec.widen.net/download/rocelec/${m[1]}/${m[2]}`);
  // maximintegrated.com is retired (Cloudflare 522 after ~20 s): never fetch it directly.
  const dead = /maximintegrated.com|dammedia.osram.info/i.test(u);
  if (!dead) {
    list.push(String(u).replace(/^http:/i, "https:"));
    if (/^http:/i.test(u)) list.push(u);
  }
  // ST: old "content/ccc/…/DM00047334.pdf/files/…" links → public /resource/en/datasheet/DMxxxx.pdf
  const st = String(u).match(/st\.com\/.*?\b((?:DM|CD)\d{6,})\.pdf/i);
  if (st) list.push(`https://www.st.com/resource/en/datasheet/${st[1].toUpperCase()}.pdf`);
  // ST product page (st.com/en/<category>/<part>.html) → its datasheet
  const stProduct = String(u).match(/st\.com\/en\/[^?#]*\/([a-z0-9][a-z0-9_.-]*)\.html/i);
  if (stProduct) list.push(`https://www.st.com/resource/en/datasheet/${stProduct[1].toLowerCase()}.pdf`);
  // Nexperia product / chemical-content page → data sheet asset
  const nx = String(u).match(/nexperia\.com\/(?:product|chemical-content)\/([A-Za-z0-9_.-]+?)(?:\.html)?(?:[?#]|$)/i);
  if (nx) list.push(`https://assets.nexperia.com/documents/data-sheet/${nx[1].toUpperCase()}.pdf`);
  // TI product page → generic-part datasheet redirect
  const tiProduct = String(u).match(/ti\.com\/product\/([A-Za-z0-9_.-]+)/i);
  if (tiProduct) list.push(`https://www.ti.com/lit/gpn/${tiProduct[1].toLowerCase()}`);
  // Maxim (site retired, 522) → same document name on analog.com
  const mx = String(u).match(/maximintegrated\.com\/(?:.*\/)?([^/?#]+)\.pdf/i);
  if (mx) for (const n of [mx[1], mx[1].toUpperCase()]) list.push(`https://www.analog.com/media/en/technical-documentation/data-sheets/${n}.pdf`);
  // ADI product page (403 to bots) → datasheet by product name
  const adi = String(u).match(/analog\.com\/en\/products\/([^/?#]+)\.html/i);
  if (adi) list.push(`https://www.analog.com/media/en/technical-documentation/data-sheets/${adi[1].toUpperCase()}.pdf`);
  // Last resort: Rochester's own Widen copy of the same part's datasheet (catalogue).
  for (const w of catalogueCopies(u)) list.push(w);
  // Retired / blocking sites: archive.org copy (closest snapshot, raw bytes) — same as pdf_link_downloader.py --wayback fallback.
  if (process.env.DL_WAYBACK === "1") list.push(`https://web.archive.org/web/2id_/${String(u).trim()}`);
  return [...new Set(list)];
}

// Part name in the URL ("DS12C887", "LE CG P1AQ", "ad524s") → catalogue parts → their Widen datasheet links.
let byName = null;
function catalogueCopies(u) {
  const stem = decodeURIComponent(String(u).replace(/[?#].*$/, "").split("/").filter(Boolean).pop() || "")
    .replace(/\.(pdf|html?)$/i, "")
    .replace(/_(EN|REI|DS)$/i, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (stem.length < 4 || /^DM\d+$/.test(stem)) return [];
  if (!byName) {
    byName = new Map();
    const gz = path.join(ROOT, "..", "data", "rochester_part_profiles.jsonl.gz");
    if (fs.existsSync(gz)) {
      for (const line of zlib.gunzipSync(fs.readFileSync(gz)).toString("utf8").split("\n")) {
        if (!line) continue;
        const p = JSON.parse(line);
        if (!/widen/i.test(p.datasheetUrl || "")) continue;
        for (const k of new Set([p.generic, p.mpn].map((x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "")))) {
          if (k.length < 4) continue;
          if (!byName.has(k)) byName.set(k, new Set());
          byName.get(k).add(p.datasheetUrl);
        }
      }
    }
  }
  const hits = byName.get(stem) || byName.get(stem.replace(/[A-Z]$/, "")) || new Set();
  return [...hits].slice(0, 2).flatMap((w) => candidatesWiden(w));
}
function candidatesWiden(w) {
  const m = String(w).match(/(?:widen\.net|widencdn\.net)\/(?:view|download|content|pdf\/plus)\/(?:pdf\/)?(?:rocelec\/)?([a-z0-9]{10})\/([^?#]+)/i);
  return m ? [`https://rocelec.widen.net/download/rocelec/${m[1]}/${m[2]}`] : [w];
}

/** PDF links inside an HTML page: Widen signed previews, iframe / embed / object sources, meta refresh, *.pdf hrefs. */
function pdfLinksInHtml(html = "", base = "") {
  const out = [];
  const add = (raw) => {
    if (!raw) return;
    const s = raw.replace(/&amp;/g, "&").replace(/\\u0026/g, "&").replace(/\\\//g, "/").trim();
    try {
      out.push(new URL(s, base).href);
    } catch {
      /* ignore */
    }
  };
  for (const m of html.matchAll(/https:\/\/previews\.[^"'\s<>]*widencdn\.net\/preview\/[^"'\s<>]*\/pdf\/[^"'\s<>]*/gi)) add(m[0]);
  for (const m of html.matchAll(/<(?:iframe|embed|object)[^>]+(?:src|data)=["']([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/http-equiv=["']refresh["'][^>]*content=["'][^"']*url=([^"']+)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/href=["']([^"']+\.pdf(?:\?[^"']*)?)["']/gi)) add(m[1]);
  for (const m of html.matchAll(/["'](https?:\/\/[^"'\s]+\.pdf(?:\?[^"'\s]*)?)["']/gi)) add(m[1]);
  // Datasheet links first; package drawings / brochures / app notes are not the datasheet.
  const rank = (l) => (/previews\..*widencdn/i.test(l) ? 0 : /data-?sheet|\/ds\//i.test(l) ? 1 : 2);
  return [...new Set(out)]
    .filter((l) => !/package-drawing|packag(?:e|ing)[-_ ]?(?:info|outline)|brochure|selection[-_ ]?guide|app(?:lication)?[-_ ]?note|errata|flyer/i.test(l))
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 5);
}

const report = fs.existsSync(REPORT) ? JSON.parse(fs.readFileSync(REPORT, "utf8")) : {};
let i = 0;
let ok = 0;
let fail = 0;
let skipped = 0;
async function one(u) {
  const file = path.join(OUT, `${sha(u)}.pdf`);
  if (fs.existsSync(file) || report[u]?.html) {
    skipped++;
    report[u] = report[u] || { ok: true, file: path.basename(file) };
    return;
  }
  let last = "";
  let htmlPage = null; // first real HTML page of the list URL itself (no PDF behind it → kept as HTML datasheet)
  const queue = candidates(u);
  const tried = new Set();
  // HTML pages (Widen share / viewer pages, vendor landing pages) are followed one level:
  // the PDF link inside the page is added to the queue.
  for (let q = 0; q < queue.length && q < 12; q++) {
    const c = queue[q];
    if (tried.has(c)) continue;
    tried.add(c);
    try {
      const res = await fetch(c, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36", Accept: "application/pdf,text/html,*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(Number(process.env.DL_TIMEOUT_MS || 30_000)),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      if (res.status === 200 && buf.subarray(0, 5).toString() === "%PDF-") {
        fs.writeFileSync(file, buf);
        report[u] = { ok: true, file: path.basename(file), via: c, bytes: buf.length };
        ok++;
        return;
      }
      last = `HTTP ${res.status} ${res.headers.get("content-type") || ""} ${buf.subarray(0, 15).toString().replace(/\s+/g, " ")}`;
      const ct = res.headers.get("content-type") || "";
      if (res.status === 200 && /html/i.test(ct) && !htmlPage && buf.length > 2000) htmlPage = { buf, via: res.url || c };
      if (res.status === 200 && q < 3) for (const link of pdfLinksInHtml(buf.toString("utf8"), res.url || c)) queue.push(link);
    } catch (err) {
      last = String(err?.message || err).slice(0, 120);
    }
  }
  if (htmlPage && !/widen/i.test(htmlPage.via)) {
    // No PDF anywhere: keep the page (vendor product / datasheet page) for HTML ingestion.
    const hf = path.join(OUT, `${sha(u)}.html`);
    fs.writeFileSync(hf, htmlPage.buf);
    report[u] = { ok: false, html: true, file: path.basename(hf), via: htmlPage.via, bytes: htmlPage.buf.length, error: last };
    fail++;
    return;
  }
  report[u] = { ok: false, error: last };
  fail++;
}
async function worker() {
  while (i < urls.length) {
    const u = urls[i++];
    await one(u);
    if ((ok + fail + skipped) % 100 === 0) {
      fs.writeFileSync(REPORT, JSON.stringify(report, null, 1));
      console.log(`[download] ${ok + fail + skipped}/${urls.length} ok ${ok} failed ${fail} skipped ${skipped}`);
    }
  }
}
await Promise.all(Array.from({ length: CONC }, worker));
fs.writeFileSync(REPORT, JSON.stringify(report, null, 1));
console.log(`[download] done ${urls.length}: ok ${ok}, failed ${fail}, already there ${skipped} → ${OUT}`);

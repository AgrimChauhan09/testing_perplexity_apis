/**
 * Datasheet links that are HTML pages (vendor product pages, document viewers) → PDFs the v2 pipeline reads.
 * Runs after tools/downloadMissingDatasheets.mjs on the same --out dir: every report entry with html:true is
 *   1. rendered in headless Chrome (--dump-dom) and searched for datasheet PDF links (JS-built pages hide
 *      them from a plain fetch) → the real PDF is downloaded, or else
 *   2. printed to PDF (--print-to-pdf) — kept only if the page text names one of the URL's catalogue parts
 *      (a redirect to a vendor home page is rejected) and has enough text to be a product page.
 * Output: <sha256(listUrl)>.pdf in the same dir, report entry ok:true via html_pdf_link | html_render.
 *
 *   node tools/batch/htmlToPdf.mjs --dir datasheets_batch5 --urls docs/batch5_datasheet_urls.json [--concurrency 3]
 *   CHROME_PATH overrides the browser (default Chrome, then Edge).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pdfParse = require("pdf-parse");
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const DIR = path.resolve(ROOT, arg("--dir", "datasheets_batch0"));
const URLS = path.resolve(ROOT, arg("--urls", ""));
const CONC = Number(arg("--concurrency", 3));
const REPORT = path.join(DIR, "download_report.json");
const CHROME = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find((p) => p && fs.existsSync(p));
if (!CHROME) throw new Error("No Chrome / Edge found (set CHROME_PATH)");

const sha = (u) => crypto.createHash("sha256").update(String(u).trim()).digest("hex");
const norm = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const report = JSON.parse(fs.readFileSync(REPORT, "utf8"));
const partsByUrl = new Map();
if (fs.existsSync(URLS)) {
  for (const u of JSON.parse(fs.readFileSync(URLS, "utf8")).urls || []) partsByUrl.set(u.url, (u.parts || []).map((p) => p.productName).filter(Boolean));
}

function chrome(args, timeoutMs, profile) {
  return new Promise((resolve) => {
    execFile(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", `--user-data-dir=${profile}`, ...args],
    { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    (err, stdout) => resolve({ err, stdout: String(stdout || "") }));
  });
}

/** Datasheet PDF links in a rendered page; datasheets first, brochures / app notes dropped. */
function pdfLinks(html = "", base = "") {
  const out = new Set();
  const add = (raw) => {
    try { out.add(new URL(raw.replace(/&amp;/g, "&"), base).href); } catch { /* ignore */ }
  };
  for (const m of html.matchAll(/href=["']([^"']+)["']/gi)) {
    const h = m[1];
    if (/\.pdf(?:[?#]|$)/i.test(h) || /\/lit\/(?:gpn|ds)\//i.test(h) || /\/document\/dst\//i.test(h) || /data-?sheet/i.test(h) && /download|\.pdf|document/i.test(h)) add(h);
  }
  const rank = (l) => (/data-?sheet|\/ds\/|\/lit\/gpn|\/dst\//i.test(l) ? 0 : 1);
  return [...out]
    .filter((l) => !/brochure|selection[-_ ]?guide|app(?:lication)?[-_ ]?note|errata|flyer|package|packing|reach|rohs|chemical|quality|reliability|\/apn\//i.test(l))
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 4);
}

async function fetchPdf(url) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36", Accept: "application/pdf,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(Number(process.env.DL_TIMEOUT_MS || 60_000)),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return res.status === 200 && buf.subarray(0, 5).toString() === "%PDF-" ? buf : null;
  } catch {
    return null;
  }
}

async function pdfText(buf) {
  try { return (await pdfParse(buf)).text || ""; } catch { return ""; }
}

let done = 0, viaLink = 0, viaRender = 0, rejected = 0;
async function convert(listUrl, entry, profile) {
  const target = entry.via || listUrl;
  const file = path.join(DIR, `${sha(listUrl)}.pdf`);
  const parts = partsByUrl.get(listUrl) || [];
  const keys = [...new Set(parts.map(norm).filter((k) => k.length >= 4))];
  const namesPart = (text) => {
    const t = norm(text);
    // Orderable suffixes (-Q, TR, packaging) are often missing on the page: accept a 6+ char prefix.
    return !keys.length || keys.some((k) => t.includes(k) || (k.length >= 7 && t.includes(k.slice(0, Math.max(6, k.length - 3)))));
  };
  // 1. rendered DOM → datasheet PDF link
  const dom = await chrome(["--virtual-time-budget=12000", "--dump-dom", target], 60_000, profile);
  for (const link of pdfLinks(dom.stdout, target)) {
    const buf = await fetchPdf(link);
    if (buf && namesPart(await pdfText(buf))) {
      fs.writeFileSync(file, buf);
      report[listUrl] = { ...entry, ok: true, html: false, file: path.basename(file), via: link, from: "html_pdf_link", bytes: buf.length };
      viaLink++;
      return;
    }
  }
  // 2. print the page itself
  const tmp = path.join(os.tmpdir(), `h2p_${sha(listUrl).slice(0, 16)}.pdf`);
  await chrome(["--virtual-time-budget=15000", "--no-pdf-header-footer", `--print-to-pdf=${tmp}`, target], 90_000, profile);
  if (fs.existsSync(tmp)) {
    const buf = fs.readFileSync(tmp);
    fs.rmSync(tmp, { force: true });
    const text = await pdfText(buf);
    const lines = text.split("\n").filter((l) => l.trim().length > 3).length;
    if (lines >= 25 && namesPart(text)) {
      fs.writeFileSync(file, buf);
      report[listUrl] = { ...entry, ok: true, html: false, file: path.basename(file), via: target, from: "html_render", bytes: buf.length };
      viaRender++;
      return;
    }
  }
  report[listUrl] = { ...entry, htmlRejected: true };
  rejected++;
}

const todo = Object.entries(report).filter(([, v]) => v && v.html && !v.ok && !v.htmlRejected);
console.log(`[html2pdf] ${todo.length} HTML datasheet pages in ${DIR} (browser ${path.basename(CHROME)})`);
let i = 0;
async function worker(w) {
  const profile = path.join(os.tmpdir(), `h2p_profile_${w}`);
  while (i < todo.length) {
    const [u, v] = todo[i++];
    await convert(u, v, profile).catch((err) => { report[u] = { ...v, htmlRejected: true, error: String(err?.message || err).slice(0, 120) }; rejected++; });
    done++;
    if (done % 25 === 0) {
      fs.writeFileSync(REPORT, JSON.stringify(report, null, 1));
      console.log(`[html2pdf] ${done}/${todo.length} pdf-link ${viaLink} rendered ${viaRender} rejected ${rejected}`);
    }
  }
}
await Promise.all(Array.from({ length: CONC }, (_, w) => worker(w)));
fs.writeFileSync(REPORT, JSON.stringify(report, null, 1));
console.log(`[html2pdf] done ${todo.length}: pdf-link ${viaLink}, rendered ${viaRender}, rejected ${rejected}`);

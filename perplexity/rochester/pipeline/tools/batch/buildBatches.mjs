/**
 * Every datasheet URL of the 2026-12-04 full re-crawl that is still NOT indexed → manufacturer-grouped
 * batch lists for the generic "batch" ingest profile (RE_BATCH=<n>).
 *
 * Skipped: no URL, URLs listed by an earlier batch (docs/*_datasheet_urls.json), and URLs whose datasheet
 * is already in Milvus (tools/batch/inMilvusByUrl.mjs — exact URL / Widen asset id, both clusters).
 *
 *   node tools/batch/buildBatches.mjs [--size 8000] [--start 3]
 *   → docs/remaining_datasheet_urls.json (all remaining, with manufacturer + kind pdf|html)
 *   → docs/batch<N>_datasheet_urls.json (same shape as mfr_new_datasheet_urls.json), docs/batches_manifest.json
 *
 * Batches keep a manufacturer together where possible (largest first) and put HTML product pages
 * (ti.com/product, renesas.com/…, st.com/en/…) in their own batches: they need tools/batch/htmlToPdf.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { urlsInMilvus } from "./inMilvusByUrl.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const SIZE = Number(arg("--size", 8000));
const START = Number(arg("--start", 3));
const docs = path.join(ROOT, "docs");

const src = JSON.parse(fs.readFileSync(path.join(docs, "datasheet_urls_new_discovered.json"), "utf8")).datasheets;
const earlier = new Set();
for (const f of fs.readdirSync(docs).filter((f) => /_datasheet_urls\.json$/.test(f) && !/^batch\d+_/.test(f) && f !== "datasheet_urls_new_discovered.json")) {
  const j = JSON.parse(fs.readFileSync(path.join(docs, f), "utf8"));
  for (const u of j.urls || []) earlier.add(typeof u === "string" ? u : u.url);
}
const codesOf = (d) => {
  const c = (d.manufacturers || []).flatMap((m) => String(m).split(";")).map((s) => s.trim()).filter(Boolean);
  return c.length ? [...new Set(c)] : ["?"];
};
const isPdfUrl = (u) => /\.pdf(?:[?#]|$)/i.test(u) || /widen(?:cdn)?\.net\//i.test(u) || /\/lit\/(?:gpn|ds|pdf)\//i.test(u) || /dgdl\/|\/docs\/.*\.pdf/i.test(u);

let candidates = [];
let skippedEarlier = 0;
let skippedNoUrl = 0;
for (const d of src) {
  const u = String(d.datasheetUrl || "").trim();
  if (!/^https?:\/\//i.test(u)) { skippedNoUrl++; continue; }
  if (earlier.has(u)) { skippedEarlier++; continue; }
  candidates.push({ url: u, key: d.key, parts: d.parts, manufacturer: codesOf(d)[0], kind: isPdfUrl(u) ? "pdf" : "html" });
}
console.log(`[batches] ${candidates.length} candidates (earlier batches ${skippedEarlier}, no URL ${skippedNoUrl}) — checking Milvus…`);
const inMilvus = await urlsInMilvus(candidates.map((c) => c.url), { log: true });
const remaining = candidates.filter((c) => !inMilvus.has(c.url));
console.log(`[batches] already in Milvus ${inMilvus.size}, remaining ${remaining.length}`);

const byMfr = new Map();
for (const r of remaining) {
  const k = `${r.kind}:${r.manufacturer}`;
  if (!byMfr.has(k)) byMfr.set(k, []);
  byMfr.get(k).push(r);
}
// PDFs first (largest manufacturer first), then HTML pages; fill batches up to SIZE.
const groups = [...byMfr.entries()].sort((a, b) => (a[0].startsWith("pdf") === b[0].startsWith("pdf") ? b[1].length - a[1].length : a[0].startsWith("pdf") ? -1 : 1));
const batches = [];
let cur = null;
for (const [k, list] of groups) {
  const kind = k.split(":")[0];
  for (const r of list) {
    if (!cur || cur.urls.length >= SIZE || cur.kind !== kind) {
      cur = { batch: START + batches.length, kind, urls: [], perMfr: {} };
      batches.push(cur);
    }
    cur.urls.push(r);
    cur.perMfr[r.manufacturer] = (cur.perMfr[r.manufacturer] || 0) + 1;
  }
}
fs.writeFileSync(path.join(docs, "remaining_datasheet_urls.json"), JSON.stringify({ meta: { builtAt: new Date().toISOString(), candidates: candidates.length, alreadyInMilvus: inMilvus.size, remaining: remaining.length }, urls: remaining }));
for (const b of batches) {
  const meta = { builtAt: new Date().toISOString(), source: "datasheet_urls_new_discovered.json", batch: b.batch, kind: b.kind, count: b.urls.length, perMfr: b.perMfr };
  fs.writeFileSync(path.join(docs, `batch${b.batch}_datasheet_urls.json`), JSON.stringify({ meta, urls: b.urls.map(({ url, key, parts }) => ({ url, key, parts })) }));
}
const manifest = batches.map((b) => ({ batch: b.batch, kind: b.kind, count: b.urls.length, perMfr: b.perMfr }));
fs.writeFileSync(path.join(docs, "batches_manifest.json"), JSON.stringify({ builtAt: new Date().toISOString(), size: SIZE, alreadyInMilvus: inMilvus.size, remaining: remaining.length, batches: manifest }, null, 1));
for (const b of manifest) console.log(`batch${b.batch} ${b.kind} ${b.count}`, Object.entries(b.perMfr).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([m, n]) => `${m}:${n}`).join(" "));

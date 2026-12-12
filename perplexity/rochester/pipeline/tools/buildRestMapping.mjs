/**
 * Catalogue products for every PDF in datasheets_rest/ (profile "rest").
 * A file is <sha256(listUrl)>.pdf; its products are the Rochester catalogue parts whose
 * datasheet link is the same document — same Widen asset id or same URL as the list URL
 * OR as the URL the file was actually downloaded from — else parts whose MPN / generic
 * equals the document name in the URL ("DS12C887", "AD524S").
 *
 *   node tools/buildRestMapping.mjs  → datasheets_rest/datasheet_mapping.json
 *   node tools/buildRestMapping.mjs --dir datasheets_rei_new  (profile reinew)
 * Files listed in <dir>/already_in_milvus.json (tools/rei_new/checkExisting.mjs) are left out.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirArg = process.argv.indexOf("--dir");
const DIR = path.resolve(ROOT, dirArg >= 0 ? process.argv[dirArg + 1] : "datasheets_rest");
const skipFile = path.join(DIR, "already_in_milvus.json");
const skipStems = new Set(fs.existsSync(skipFile) ? JSON.parse(fs.readFileSync(skipFile, "utf8")).stems || [] : []);
const report = JSON.parse(fs.readFileSync(path.join(DIR, "download_report.json"), "utf8"));
const widenId = (u) => (String(u).match(/(?:widen\.net|widencdn\.net)\/(?:view|download|content|pdf\/plus)\/(?:pdf\/)?(?:rocelec\/)?([a-z0-9]{10})\//i) || [])[1]?.toLowerCase() || null;
const norm = (u) => String(u).trim().replace(/^http:/i, "https:").replace(/[?#].*$/, "").toLowerCase();
const keysOf = (u) => (u ? [widenId(u) && `w:${widenId(u)}`, `u:${norm(u)}`].filter(Boolean) : []);
const nameKey = (u) =>
  decodeURIComponent(String(u || "").replace(/[?#].*$/, "").split("/").filter(Boolean).pop() || "")
    .replace(/\.(pdf|html?)$/i, "")
    .replace(/_(EN|REI|DS)$/i, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
const sha = (u) => crypto.createHash("sha256").update(String(u).trim()).digest("hex");

const MFR = { TIS: "TIS", ANA: "ANA", MAX: "MAX", STM: "STM", ONS: "ONS", NXP: "NXP", INF: "INF" };
const byUrl = new Map();
const byName = new Map();
const gz = path.join(ROOT, "..", "data", "rochester_part_profiles.jsonl.gz");
for (const line of zlib.gunzipSync(fs.readFileSync(gz)).toString("utf8").split("\n")) {
  if (!line) continue;
  const p = JSON.parse(line);
  const row = {
    productId: p.productId,
    productName: p.mpn,
    series: p.generic || "",
    manufacturer: MFR[p.manufacturer] || p.manufacturer || "",
    productUrl: `https://www.rocelec.com/part/${p.productId}-${p.mpn}`,
  };
  for (const k of keysOf(p.datasheetUrl)) {
    if (!byUrl.has(k)) byUrl.set(k, []);
    byUrl.get(k).push(row);
  }
  for (const k of new Set([p.mpn, p.generic].map((x) => String(x || "").toUpperCase().replace(/[^A-Z0-9]/g, "")))) {
    if (k.length < 4) continue;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(row);
  }
}

const mapping = [];
const stats = { files: 0, byUrl: 0, byDownloadUrl: 0, byName: 0, noProducts: 0, skippedAlreadyInMilvus: 0 };
for (const [listUrl, r] of Object.entries(report)) {
  if (!r.ok) continue;
  const stem = sha(listUrl);
  if (!fs.existsSync(path.join(DIR, `${stem}.pdf`))) continue;
  if (skipStems.has(stem)) {
    stats.skippedAlreadyInMilvus++;
    continue;
  }
  stats.files++;
  let rows = keysOf(listUrl).flatMap((k) => byUrl.get(k) || []);
  let how = "byUrl";
  if (!rows.length && r.via) (rows = keysOf(r.via).flatMap((k) => byUrl.get(k) || [])), (how = "byDownloadUrl");
  if (!rows.length) {
    const n = nameKey(listUrl);
    rows = byName.get(n) || byName.get(n.replace(/[A-Z]$/, "")) || [];
    how = "byName";
  }
  const seen = new Set();
  rows = rows.filter((x) => !seen.has(x.productId) && seen.add(x.productId)).slice(0, 200);
  if (!rows.length) {
    stats.noProducts++;
    // Still indexed (searchable by content); the document name is its only product label.
    mapping.push({ productId: "", productName: nameKey(listUrl), series: nameKey(listUrl), manufacturer: "", datasheetUrl: listUrl, localPdfStem: stem });
    continue;
  }
  stats[how]++;
  for (const x of rows) mapping.push({ ...x, datasheetUrl: listUrl, localPdfStem: stem });
}
fs.writeFileSync(path.join(DIR, "datasheet_mapping.json"), JSON.stringify({ meta: { builtAt: new Date().toISOString(), ...stats }, mapping }, null, 1));
console.log(stats, "rows", mapping.length);

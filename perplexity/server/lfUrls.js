/**
 * Littelfuse datasheet links that open. littelfuse.com's legacy /media?...&filename=
 * links (www. and m.) return 404 ("page-not-found?url=/media…"). The mapping
 * (tools/apply_url_fixes.py) now holds a live link per document — the official
 * /assetdocs/ URL, or the archived copy the PDF was taken from — plus the dead
 * legacyUrls. Milvus chunks still carry the old links, so every URL shown to the
 * user goes through liveLittelfuseUrl().
 */
import fs from "node:fs";
import { RAG_PROFILES } from "./ragProfile.js";

const keyOf = (u) => String(u || "").replace(/#.*$/, "").replace(/^https?:\/\/(?:www\.|m\.)?/i, "").toLowerCase();
const DEAD_RE = /^https?:\/\/(?:www\.|m\.)?littelfuse\.com\/media\?/i;

let cache = { mtime: 0, map: null, byStem: null, archived: null, noAnchor: null };
function load() {
  const path = RAG_PROFILES.littelfuse?.mappingPath;
  if (!path) return cache;
  let mtime = 0;
  try {
    mtime = fs.statSync(path).mtimeMs;
  } catch {
    return cache;
  }
  if (cache.map && cache.mtime === mtime) return cache;
  const map = new Map();
  const byStem = new Map();
  const archived = new Set();
  const noAnchor = new Set();
  try {
    const rows = JSON.parse(fs.readFileSync(path, "utf8")).mapping || [];
    for (const r of rows) {
      const live = r.noLiveLink ? "" : r.datasheetUrl || "";
      if (r.archivedCopy && live) archived.add(keyOf(live));
      if (r.urlRevisionMayDiffer && live) noAnchor.add(keyOf(live));
      for (const u of [...(r.legacyUrls || []), ...(r.sourceUrls || [])]) if (u && u !== live) map.set(keyOf(u), live);
      if (r.localPdfStem) byStem.set(String(r.localPdfStem).toLowerCase(), live);
    }
  } catch (err) {
    console.warn("[Littelfuse urls] mapping unavailable:", err?.message || err);
  }
  cache = { mtime, map, byStem, archived, noAnchor };
  return cache;
}

/** Live link for a Littelfuse datasheet URL ("" when there is none). Keeps #page=. */
export function liveLittelfuseUrl(url = "") {
  const u = String(url || "");
  if (!/littelfuse\.com/i.test(u) || /^https?:\/\/web\.archive\.org\//i.test(u)) return u;
  const frag = (u.match(/#.*$/) || [""])[0];
  const { map, byStem, noAnchor } = load();
  // a newer revision on littelfuse.com: the old page number may point elsewhere
  const withFrag = (live) => (live ? live + (noAnchor?.has(keyOf(live)) ? "" : frag) : "");
  if (map?.has(keyOf(u))) return withFrag(map.get(keyOf(u)));
  if (DEAD_RE.test(u)) {
    const stem = (u.match(/[?&]filename=([^&#]+)/i) || [])[1];
    return withFrag(stem ? byStem?.get(decodeURIComponent(stem).toLowerCase()) : "");
  }
  return u;
}

/** True when the live link is an archived copy (label it so the user knows). */
export function isArchivedLittelfuseCopy(url = "") {
  return Boolean(load().archived?.has(keyOf(url)));
}

/**
 * Rewrites every littelfuse.com /media link in an answer (markdown links and the
 * /api/datasheet/view?url= proxy) to its live link; a link with no live target is
 * removed, keeping its text.
 */
export function rewriteLittelfuseLinks(text = "") {
  let out = String(text || "");
  if (!/littelfuse\.com|datasheet\/view/i.test(out)) return out;
  out = out.replace(/\(archived copy\) \(PDF\)/g, "(archived copy, PDF)");
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, label, href) => {
    let target = href;
    let proxied = false;
    const m = href.match(/\/api\/datasheet\/view\?url=([^&#)]+)[^#)]*(#[^)]*)?/i);
    if (m) {
      try {
        target = decodeURIComponent(m[1]) + (m[2] || "");
        proxied = true;
      } catch {
        return whole;
      }
    }
    if (!/littelfuse\.com/i.test(target)) return whole;
    const live = liveLittelfuseUrl(target);
    if (!live) return label; // no working link: keep the name, drop the 404
    if (!proxied && live === target && !(isArchivedLittelfuseCopy(live) && !/archived/i.test(label))) return whole;
    const lab = isArchivedLittelfuseCopy(live) && !/archived/i.test(label) ? `${label.replace(/\s*\(PDF\)\s*$/i, "")} (archived copy, PDF)` : label;
    return `[${lab}](${live.replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
  });
  // bare dead URLs
  out = out.replace(/(?<!id_\/)https?:\/\/(?:www\.|m\.)?littelfuse\.com\/media\?[^\s)\]]+/gi, (u) => liveLittelfuseUrl(u) || "");
  return out;
}

/**
 * Readable document names: "FUSESTRIPS177-DATASHEETRD1 datasheet" → "FUSESTRIPS177 datasheet",
 * "LF-CC-CD-FUSEBLOCK-DATASHEET-020421-FINAL" → "LF-CC-CD-FUSEBLOCK datasheet".
 */
export function cleanLittelfuseDocName(name = "") {
  let n = String(name || "").trim();
  const m = n.match(/^(.*?)\s+(datasheet|technical reference|catalog|brochure|manual|document)$/i);
  let base = m ? m[1] : n;
  const kind = m ? m[2] : "datasheet";
  base = base
    .replace(/[-_\s]*(?:data[-_\s]?sheets?|datasheet)(?:[-_\s]*rd\d+)?(?:[-_\s]*\d{4,8})?(?:[-_\s]*final)?$/i, "")
    .replace(/[-_\s]*(?:final|update|rev[-_]?\w{1,3})$/i, "")
    .replace(/[-_\s]*rd\d+$/i, "")
    .trim();
  return `${base || n} ${kind}`.trim();
}

/** Junk documents on littelfuse.com ("PROD-TEST", "TEST-ITEM-WITH-ATTACHEMENT") — never a source. */
export function isJunkLittelfuseDoc(name = "") {
  return /^(?:prod[-_\s]?test|test[-_\s]?item|test[-_\s]?doc|sample[-_\s]?test)/i.test(String(name || "").trim());
}

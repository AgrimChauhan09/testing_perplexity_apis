/**
 * Littelfuse datasheet links shown to the user: ONLY live littelfuse.com links.
 *
 * littelfuse.com's legacy /media?...&filename= links (www. and m.) return 404, and
 * ~1,760 of the 7,172 indexed documents (Milvus datasheet_url) still carry one. A
 * web.archive.org copy is not a Littelfuse source either (and its nested
 * "https://…littelfuse.com/media?…" URL broke the widget's link HTML). So:
 *   - a legacy link with a known live /assetdocs/ link → that live link
 *     (lfLiveUrls.json, committed, generated from the crawler mapping — works on
 *     deploy, where the gitignored mapping file is absent);
 *   - otherwise "" → the document is still evidence for the answer, but it is not
 *     listed as a source and no link to it is shown.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { RAG_PROFILES } from "../config/ragProfile.js";

const keyOf = (u) => String(u || "").replace(/#.*$/, "").replace(/^https?:\/\/(?:www\.|m\.)?/i, "").toLowerCase();
const DEAD_RE = /^https?:\/\/(?:www\.|m\.)?littelfuse\.com\/media\?/i;
const ARCHIVE_RE = /^https?:\/\/web\.archive\.org\//i;
const LIVE_RE = /^https?:\/\/(?:www\.)?littelfuse\.com\/(?!media\?)/i;

let bundled = null;
function bundledMap() {
  if (bundled) return bundled;
  bundled = { map: new Map(), noAnchor: new Set() };
  try {
    const j = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../data/lfLiveUrls.json", import.meta.url)), "utf8"));
    for (const [k, v] of Object.entries(j.byUrl || {})) bundled.map.set(k, v);
    for (const k of j.noAnchor || []) bundled.noAnchor.add(k);
  } catch (err) {
    console.warn("[Littelfuse urls] lfLiveUrls.json unavailable:", err?.message || err);
  }
  return bundled;
}

// Local runs may also have the crawler mapping: use its live /assetdocs/ links only.
let cache = { mtime: 0, map: null, byStem: null, noAnchor: null };
function loadMapping() {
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
  const noAnchor = new Set();
  try {
    const rows = JSON.parse(fs.readFileSync(path, "utf8")).mapping || [];
    for (const r of rows) {
      const live = !r.noLiveLink && !r.archivedCopy && LIVE_RE.test(r.datasheetUrl || "") ? r.datasheetUrl : "";
      if (!live) continue;
      if (r.urlRevisionMayDiffer) noAnchor.add(keyOf(live));
      for (const u of [...(r.legacyUrls || []), ...(r.sourceUrls || [])]) if (u && u !== live) map.set(keyOf(u), live);
      if (r.localPdfStem) byStem.set(String(r.localPdfStem).toLowerCase(), live);
    }
  } catch (err) {
    console.warn("[Littelfuse urls] mapping unavailable:", err?.message || err);
  }
  cache = { mtime, map, byStem, noAnchor };
  return cache;
}

/**
 * Live littelfuse.com link for a Littelfuse datasheet URL, or "" when there is none
 * (legacy /media link without a live replacement, or a web.archive.org copy). Keeps #page=.
 */
export function liveLittelfuseUrl(url = "") {
  let u = String(url || "").trim();
  if (!u) return "";
  // web.archive.org/web/<ts>id_/https://www.littelfuse.com/media?… → the original link
  if (ARCHIVE_RE.test(u)) {
    const inner = u.match(/^https?:\/\/web\.archive\.org\/web\/[^/]+\/(https?:\/\/.+)$/i);
    if (!inner || !/littelfuse\.com/i.test(inner[1])) return "";
    u = inner[1];
  }
  if (!/littelfuse\.com/i.test(u)) return u;
  const frag = (u.match(/#.*$/) || [""])[0];
  const b = bundledMap();
  const m = loadMapping();
  const withFrag = (live) => (live ? live + (b.noAnchor.has(keyOf(live)) || m.noAnchor?.has(keyOf(live)) ? "" : frag) : "");
  const k = keyOf(u);
  if (b.map.has(k)) return withFrag(b.map.get(k));
  if (m.map?.has(k)) return withFrag(m.map.get(k));
  if (DEAD_RE.test(u)) {
    const stem = (u.match(/[?&]filename=([^&#]+)/i) || [])[1];
    const live = stem ? m.byStem?.get(decodeURIComponent(stem).toLowerCase()) : "";
    return withFrag(live || "");
  }
  return u;
}

/** Archived copies are never shown any more (kept for callers). */
export function isArchivedLittelfuseCopy() {
  return false;
}

const LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g;

/**
 * Every littelfuse.com link in an answer (markdown links, the /api/datasheet/view?url=
 * proxy, bare URLs) → its live link. A link with no live target keeps its text only,
 * and an "Official sources" entry without a live link is dropped.
 */
export function rewriteLittelfuseLinks(text = "") {
  let out = String(text || "");
  if (!/littelfuse\.com|datasheet\/view|web\.archive\.org/i.test(out)) return out;
  out = out.replace(/\s*\(archived copy(?:, PDF)?\)/gi, (m) => (/PDF/i.test(m) ? " (PDF)" : ""));
  out = out.replace(LINK_RE, (whole, label, href) => {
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
    if (!/littelfuse\.com|web\.archive\.org/i.test(target)) return whole;
    const live = liveLittelfuseUrl(target);
    if (!live) return label; // no live Littelfuse link: keep the name, drop the link
    if (!proxied && live === target) return whole;
    return `[${label}](${live.replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
  });
  // bare archived / dead URLs
  out = out.replace(/https?:\/\/web\.archive\.org\/web\/\S+?(?=[\s)\]"'<]|$)/gi, (u) => liveLittelfuseUrl(u) || "");
  out = out.replace(/https?:\/\/(?:www\.|m\.)?littelfuse\.com\/media\?[^\s)\]"'<]+/gi, (u) => liveLittelfuseUrl(u) || "");
  // Official sources: only entries that still carry a link.
  out = out.replace(/(\n#{1,3}\s*Official sources\s*\n)([\s\S]*?)(?=\n#{1,3}\s|\s*$)/i, (whole, head, body) => {
    const kept = body.split("\n").filter((l) => !/^\s*[-*•]\s+/.test(l) || /\]\(https?:\/\//.test(l));
    return kept.some((l) => /^\s*[-*•]\s+/.test(l)) ? `${head}${kept.join("\n")}` : "";
  });
  return out;
}

/**
 * Readable document names: "FUSESTRIPS177-DATASHEETRD1 datasheet" → "FUSESTRIPS177 datasheet",
 * "LF-CC-CD-FUSEBLOCK-DATASHEET-020421-FINAL" → "LF-CC-CD-FUSEBLOCK datasheet".
 */
export function cleanLittelfuseDocName(name = "") {
  let n = String(name || "").trim();
  // Technical resources ingested next to the datasheets keep their kind in the name.
  const m = n.match(/^(.*?)\s+(datasheet|technical reference|catalog|brochure|manual|document|white paper|technical paper|application note|application brief|guide)$/i);
  let base = m ? m[1] : n;
  let kind = m ? m[2] : "datasheet";
  // "BATTERY ENERGY STORAGE SYSTEMS CAPABILITY GUIDE guide" → no repeated kind word
  if (m && kind !== "datasheet" && new RegExp(`\\b${kind}$`, "i").test(base)) kind = "";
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

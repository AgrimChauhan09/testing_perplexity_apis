/**
 * "## Official sources" for an Miller MMIC RAG answer: one line per
 * document actually used, with every cited section / page, the link opening on
 * the first cited page. Web-fallback pages follow. Replaces the generic block,
 * which de-duplicated by URL and so kept only the first chunk of each PDF.
 */

import { currentRagProfile } from "../config/ragProfile.js";

const safeUrl = (u) => String(u || "").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
const safeLabel = (s) => String(s || "").replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();

/**
 * Website page of the part the user asked about (profiles with partPageUrl,
 * e.g. MILLER millermmic.com/?stockcheck=PART). Orderable part numbers only — a bare
 * series ("RMCF") has no page URL on the site.
 */
export function partPageLinks(partNumber = "", profile = currentRagProfile()) {
  const part = String(partNumber || "").trim();
  if (!profile?.partPageUrl || !part) return [];
  const key = part.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (key.length < 10 || !/[A-Z]/.test(key) || !/\d/.test(key)) return [];
  return [{ url: profile.partPageUrl(part), label: profile.partPageLabel ? profile.partPageLabel(part) : `${part} on ${profile.domain}` }];
}

/** Every link of an "## Official sources" block, in order (for the Sources panel). */
export function officialSourceUrls(block = "") {
  return [...String(block).matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => m[1]);
}

export function buildMillerOfficialSources(rows = [], { max = 6, extraLinks = [] } = {}) {
  const docs = new Map();
  const web = [];
  for (const r of rows || []) {
    const url = String(r?.url || "").trim();
    if (!/^https?:\/\//i.test(url)) continue;
    if (r.millerMilvus) {
      if (!docs.has(url)) {
        docs.set(url, { name: r.docName || String(r.title || "").split(" — ")[0], wheres: [], firstPage: null, pdf: r.isPdf !== false });
      }
      const d = docs.get(url);
      if (r.where && !d.wheres.includes(r.where)) d.wheres.push(r.where);
      const p = Number(r.page);
      if (p > 0 && (!d.firstPage || p < d.firstPage)) d.firstPage = p;
    } else if (!web.some((w) => w.url === url)) {
      web.push({ url, title: safeLabel(r.title || url).slice(0, 90) });
    }
  }
  // Product pages of the series the PDFs belong to (website, not only PDFs).
  const products = new Map();
  for (const r of rows || []) {
    const p = String(r?.productUrl || "").trim();
    // A product page already listed as evidence (Miller product-page rows) is not repeated.
    if (r?.millerMilvus && /^https?:\/\//i.test(p) && !products.has(p) && !docs.has(p) && !web.some((w) => w.url === p)) products.set(p, safeLabel(r.series || currentRagProfile().brand));
  }
  const lines = [];
  for (const [url, d] of docs) {
    const link = `${safeUrl(url)}${d.firstPage && d.pdf ? `#page=${d.firstPage}` : ""}`;
    const where = d.wheres.length ? ` — ${d.wheres.slice(0, 4).join("; ")}` : "";
    lines.push(`- [${safeLabel(d.name)}${d.pdf ? " (PDF)" : ""}](${link})${where}`);
  }
  for (const [url, series] of products) {
    if (lines.length >= max) break;
    lines.push(`- [${series} ${currentRagProfile().productPageLabel}](${safeUrl(url)})`);
  }
  for (const w of web) {
    if (lines.length >= max) break;
    lines.push(`- [${w.title}](${safeUrl(w.url)})`);
  }
  // Website evidence for the asked part (always shown, outside the PDF cap).
  const extra = (extraLinks || []).filter((l) => l?.url && !lines.some((x) => x.includes(safeUrl(l.url))));
  const all = [...lines.slice(0, max), ...extra.map((l) => `- [${safeLabel(l.label)}](${safeUrl(l.url)})`)];
  return all.length ? `## Official sources\n${all.join("\n")}` : "";
}

/** Swap (or insert before Related questions) the Official sources block of a finished answer. */
export function replaceMillerOfficialSources(text = "", block = "") {
  if (!block) return text;
  const body = String(text);
  const re = /\n#{1,3}\s*Official sources\s*\n[\s\S]*?(?=\n#{1,3}\s|\s*$)/i;
  const tidy = (t) => t.replace(/\n{3,}/g, "\n\n");
  if (re.test(body)) return tidy(body.replace(re, `\n${block}\n`));
  const rel = body.search(/\n#{1,3}\s*Related questions/i);
  return tidy(rel >= 0 ? `${body.slice(0, rel)}\n\n${block}\n${body.slice(rel)}` : `${body.trim()}\n\n${block}`);
}

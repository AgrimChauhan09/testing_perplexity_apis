/** Site root / locale root / search page: never a useful source on its own. */
function isWeakRootUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const p = parsed.pathname.replace(/\/+$/, "") || "/";
    if (p === "/" || p === "") return true;
    if (/^\/(en|en-us|en-gb|de|fr|zh|ja)$/i.test(p)) return true;
    if (/\/search\/?$/i.test(p)) return true;
    return false;
  } catch {
    return true;
  }
}
import { splitEmbeddedRelatedQuestions } from "./answerRelatedQuestions.js";
import { extractPartCandidates, normalizePartKey, partPrefixKey } from "./partNumbers.js";
import { naturalizeAssistantVoice } from "./assistantVoice.js";
import { pruneHollowDatasheetSections } from "../answer/rochesterAnswerValidate.js";
import { flattenRochesterResearchHeadings } from "./answerSanitizer.js";
import {
  isDirectDatasheetPdfUrl,
  isRochesterProductPageUrl,
  normalizeRochesterDatasheetUrl,
  sanitizeCitationUrl,
  datasheetUrlMatchesPart,
  catalogDatasheetUrlFromSnippet,
  refineDatasheetUrlForPart,
} from "../answer/rochesterDatasheetUrl.js";
import { lookupTestpackDatasheetUrl } from "./testpackDatasheetRegistry.js";
import {
  applyVerifiedDatasheetsMarkdown,
  consolidateDatasheetMarkdown,
  datasheetPartsForTurn,
  shouldAttachRochesterDatasheet,
  stripDatasheetSections,
} from "../answer/rochesterDatasheetLinkInject.js";
import { buildParametricDatasheetSourcesMarkdown } from "./parametricPresentation.js";
import { rewriteMarkdownDatasheetLinksForBrowser } from "../../../server/datasheetViewRoute.js";
import {
  appendDatasheetSectionLinks,
  buildDatasheetSectionLinks,
  collectVerifiedDatasheetUrls,
  enforceVerifiedDatasheetLinks,
} from "../answer/rochesterDatasheetLinks.js";
import { pickBestDatasheetUrl } from "../answer/rochesterDeterministicAnswers.js";
import {
  formatCommerceNumberRuns,
  formatPriceTiersInline,
  formatPriceTiersMarkdownTable,
  parsePublishedPriceTiers,
  transformInlinePriceTierContent,
} from "../commerce/rochesterPricingPresentation.js";

/** Remove model-written Official sources (often broken after client URL stripping). */
export function stripOfficialSourcesSection(text = "") {
  let out = String(text);
  const tail = /(?=\n#{0,3}\s*Related questions\b|\s*$)/i;
  out = out.replace(new RegExp(`\\n#{1,3}\\s*Official sources[\\s\\S]*?${tail.source}`, "i"), "");
  out = out.replace(new RegExp(`\\nOfficial sources\\s*\\n[\\s\\S]*?${tail.source}`, "i"), "");
  out = out.replace(/\nVideos\s*(\n|$)/gi, "\n");
  return out.replace(/\n---\s*$/, "").trimEnd();
}

/** Product / series tokens from the user question (e.g. lcm300). */
export function extractProductHintsFromQuery(query = "") {
  const q = String(query || "").toLowerCase();
  const hints = new Set();
  const patterns = [
    /\b(lcm\s*\d{3,4})\b/gi,
    /\b(lpp\s*\d{2,4})\b/gi,
    /\b(ncf\s*\d{2,4})\b/gi,
    /\b([a-z]{2,8}\s*\d{2,5}[a-z]?)\b/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(q)) !== null) {
      const compact = m[1].replace(/\s+/g, "").toLowerCase();
      if (compact.length >= 4) hints.add(compact);
    }
  }
  return [...hints];
}

/**
 * ROCHESTER series shapes plus generic catalogue part numbers, so distributor queries
 * such as "NB6L295MMNTXG package" rank their own documents first.
 */
export function extractSearchHints(query = "") {
  const hints = new Set(extractProductHintsFromQuery(query));
  for (const part of extractPartCandidates(query, { max: 4 })) {
    hints.add(normalizePartKey(part));
  }
  return [...hints];
}

/**
 * Drop results that never mention the part. Semantic site search answers a
 * part-number query with "similar" catalogue entries, and quoting those is how
 * an answer ends up describing a different device.
 */
export function filterResultsToPart(results = [], query = "") {
  const list = Array.isArray(results) ? results : [];
  const parts = extractPartCandidates(query, { max: 2 });
  if (!parts.length || !list.length) return { results: list, matched: false };

  const prefixes = parts.map(partPrefixKey);
  const relevant = list.filter((item) => {
    const blob = normalizePartKey(`${item.title || ""} ${item.url || item.link || ""} ${item.snippet || ""}`);
    return prefixes.some((prefix) => blob.includes(prefix));
  });
  // Keep everything when nothing matched: thin evidence beats no evidence.
  return relevant.length ? { results: relevant, matched: true } : { results: list, matched: false };
}

function isDatasheetResult(item = {}) {
  const url = sanitizeCitationUrl(String(item.url || item.link || "").trim());
  if (url && isDirectDatasheetPdfUrl(url)) {
    const mpn = item.listProductMpn || "";
    if (mpn && !datasheetUrlMatchesPart(url, mpn)) return false;
    return true;
  }
  const blob = `${item.title || ""} ${url}`;
  return /\.pdf(\?|$)/i.test(blob) && /datasheet|data sheet|dsheet|\bds\b/i.test(blob);
}

function normalizeSourceUrlKey(url = "") {
  try {
    const u = new URL(String(url).trim());
    u.hash = "";
    u.search = "";
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.hostname.toLowerCase()}${path.toLowerCase()}`;
  } catch {
    return String(url).trim().toLowerCase();
  }
}

function scoreSearchResult(item = {}, hints = []) {
  const title = String(item.title || item.name || "");
  const url = String(item.url || item.link || "");
  const snippet = String(item.snippet || item.content || "");
  const blob = `${title} ${url} ${snippet}`.toLowerCase();
  let score = 0;

  const compactBlob = normalizePartKey(blob);
  for (const hint of hints) {
    const spaced = hint.replace(/(\d+)/, " $1");
    if (blob.includes(hint)) score += 12;
    else if (blob.includes(spaced.trim())) score += 8;
    // Rochester names RE_DSHEET_MC14007UBFELG-ROC.pdf for the MC14007UBDG page,
    // so an exact token match would miss the part's own datasheet.
    else if (hint.length >= 6 && compactBlob.includes(partPrefixKey(hint))) score += 7;
  }

  if (item.officialCatalogRecord || item.sourceType === "catalog") score += 22;
  if (isDatasheetResult(item)) score += 10;
  if (/\.pdf(\?|$)/i.test(url)) score += 4;
  if (/\/products?\//i.test(url)) score += 3;
  if (isWeakRootUrl(url)) score -= 20;

  if (hints.some((h) => /lcm300/.test(h))) {
    if (/lcm600|lcm1000|lcm1500|lcm3000/.test(blob) && !/lcm300/.test(blob)) score -= 15;
  }
  if (hints.some((h) => /lpp300/.test(h))) {
    if (/lpp200|lpp100|lpp\d{3}/.test(blob) && !/lpp300/.test(blob)) score -= 20;
    if (/lcm\d{3}/.test(blob) && !/lpp300/.test(blob)) score -= 12;
  }

  if (isGenericApplicationUrl(url)) score -= 18;
  if (isLowValueSourceUrl(url, title)) score -= 14;
  if (/\/getmedia\//i.test(url) && /\.pdf/i.test(url)) score += 5;

  const strongHint = hints.find((h) => h.length >= 8) || hints[0];
  if (strongHint && strongHint.length >= 8 && !compactBlob.includes(partPrefixKey(strongHint))) {
    score -= 28;
  }

  if (title.length > 8) score += 1;
  return score;
}

/** PDF URL from a search/catalog row (officialTechnicalPdf is a boolean flag, not a URL). */
export function datasheetUrlFromResult(item = {}) {
  const explicit = sanitizeCitationUrl(String(item?.datasheetUrl || item?.metadata?.datasheetUrl || "").trim());
  const url = sanitizeCitationUrl(String(item?.url || item?.link || explicit || "").trim());
  const mpn = String(item.listProductMpn || item.metadata?.productName || "").trim();
  if (!url || !/^https?:\/\//i.test(url) || isUnusableSourceUrl(url)) return "";
  if (!isDirectDatasheetPdfUrl(url)) return "";
  if (item.sourceType === "datasheet" || item.officialTechnicalPdf) {
    // Rows from OUR index carry the datasheet URL from ingest metadata — that
    // URL is authoritative for the document (no filename-vs-MPN heuristic).
    if (item.documentId || item.metadata?.documentId) return url;
    if (mpn) {
      const refined = refineDatasheetUrlForPart(mpn, url);
      if (refined) return refined;
      return "";
    }
    return url;
  }
  if (mpn && !datasheetUrlMatchesPart(url, mpn)) {
    const mapped = lookupTestpackDatasheetUrl(mpn);
    if (mapped && sanitizeCitationUrl(mapped) === url) return url;
    if (mapped && !item?.url) return mapped;
    return "";
  }
  return url;
}

/** Truncated CMS paths and other URLs that must not be shown as datasheets. */
export function isUnusableSourceUrl(url = "") {
  const u = String(url || "").trim();
  if (!/^https?:\/\//i.test(u)) return true;
  const lower = u.toLowerCase();
  if (/\/jcr:content\//i.test(lower) && !/\.pdf(\?|$)/i.test(lower)) return true;
  if (/\.pdf\/jcr:/i.test(lower)) return true;
  if (/\/jcr:content\/t$/i.test(lower)) return true;
  return false;
}

export function isGenericRochesterSourceUrl(url = "", title = "") {
  const path = String(url).toLowerCase();
  const t = String(title).toLowerCase();
  if (/^https?:\/\/(?:www\.)?rocelec\.com\/?$/i.test(String(url).trim())) return true;
  if (/\/knowledge-base\/?$/i.test(path)) return true;
  if (/knowledge\.rocelec\.com/i.test(path) && !/\/part\//i.test(path)) return true;
  if (/featured[-_ ]?products/i.test(t) || /featured[-_ ]?products/i.test(path)) return true;
  if (/\/products\/discrete\/?$/i.test(path)) return true;
  if (/^home\s*-\s*rochester/i.test(t)) return true;
  if (/maxlinear partners/i.test(t)) return true;
  if (/managing your online account/i.test(t)) return true;
  return false;
}

const CATALOG_SNIPPET_FIELDS = [
  "Manufacturer OPN",
  "Rochester SKU",
  "Description",
  "Manufacturer",
  "Category",
  "Package",
  "Packaging",
  "RoHS",
  "Lead-free",
  "Availability",
  "Total inventory on hand",
  "Unit price",
  "Price tiers",
  "ECCN",
  "HTS",
  "TLS360",
  "Datasheet",
];

/** Turn catalogue one-liners into a readable table (and drop broken datasheet URLs). */
export function formatCatalogKvSnippet(snippet = "") {
  const text = String(snippet).replace(/\s+/g, " ").trim();
  if (!/Manufacturer OPN:/i.test(text) && !/Rochester SKU:/i.test(text)) return text;

  const labelPattern = CATALOG_SNIPPET_FIELDS.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(
    "|"
  );
  const re = new RegExp(`\\b(${labelPattern}):\\s*`, "gi");
  const marks = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    marks.push({ label: m[1], colonAt: m.index, valueStart: m.index + m[0].length });
  }
  if (marks.length < 2) return text;

  const rows = [];
  for (let i = 0; i < marks.length; i++) {
    const valueEnd = i + 1 < marks.length ? marks[i + 1].colonAt : text.length;
    const value = text.slice(marks[i].valueStart, valueEnd).trim();
    rows.push({ label: marks[i].label, value });
  }

  const datasheetRow = rows.find((r) => /^datasheet$/i.test(r.label));
  const bodyRows = rows.filter((r) => !/^datasheet$/i.test(r.label));

  const lines = ["## Part details", "", "| Field | Value |", "| --- | --- |"];
  let pricingTable = "";
  for (const row of bodyRows) {
    let val = formatCommerceNumberRuns(row.value.replace(/\|/g, "\\|"));
    if (/^price tiers$/i.test(row.label)) {
      const tiers = parsePublishedPriceTiers(row.value);
      if (tiers.length) {
        val = "See volume pricing table below";
        pricingTable = formatPriceTiersMarkdownTable(tiers);
      }
    }
    lines.push(`| ${row.label} | ${val} |`);
  }
  let out = lines.join("\n");
  if (pricingTable) out += pricingTable;

  const dsBlock = formatDatasheetMarkdownSection(
    rows.find((r) => /manufacturer opn/i.test(r.label))?.value || "this part",
    datasheetRow?.value.match(/https?:\/\/[^\s]+/i)?.[0]
  );
  if (dsBlock) out += `\n\n${dsBlock}`;
  return out;
}

/** ## Datasheet block only when a verified PDF URL exists — never an empty or apology section. */
export function formatDatasheetMarkdownSection(partLabel = "", pdfUrl = "") {
  const part = String(partLabel || "this part").trim();
  const url = sanitizeCitationUrl(String(pdfUrl || "").trim());
  if (!url || !/^https?:\/\//i.test(url) || isUnusableSourceUrl(url)) return "";
  const verified =
    datasheetUrlFromResult({ url, officialTechnicalPdf: true, sourceType: "datasheet" }) ||
    /\.pdf(\?|$)/i.test(url) ||
    /widen\.net/i.test(url);
  if (!verified) return "";
  return `## Datasheet\n\n[${part} datasheet (PDF)](${url})`;
}

/** Rank and filter search hits for Official sources / citations when a part is known. */
export function selectResultsForOfficialSources(results = [], options = {}) {
  const topicHint = String(options.topicHint || "").trim();
  const query = String(options.query || "").trim();
  const rankQuery = topicHint ? `${topicHint} datasheet official` : query;
  let pool = Array.isArray(results) ? results : [];

  if (topicHint) {
    const onTopic = filterResultsToPart(pool, topicHint);
    if (onTopic.matched) {
      pool = onTopic.results;
    } else {
      const prefix = partPrefixKey(topicHint);
      const strict = pool.filter((item) => {
        const blob = normalizePartKey(`${item.title || ""} ${item.url || item.link || ""} ${item.snippet || ""}`);
        return blob.includes(prefix);
      });
      pool = strict.length ? strict : [];
    }
  }

  return rankSearchResultsForQuery(pool, rankQuery);
}

export function isLowValueSourceUrl(url = "", title = "") {
  const path = String(url).toLowerCase();
  const t = String(title).toLowerCase();
  if (/\/videos?\/?$/i.test(path) || t === "videos" || t === "video") return true;
  if (/\/watt-range\//i.test(path) || /\d+\s*-\s*\d+\s*watt/i.test(t)) return true;
  if (/open-frame,\s*low power ac-dc/i.test(t) && !/lpp300|lcm300|datasheet/i.test(t)) return true;
  return false;
}

/** Marketing application pages — not valid spec citations. */
export function isGenericApplicationUrl(url = "") {
  try {
    const path = new URL(String(url)).pathname.toLowerCase();
    if (path.includes("/applications/") && !path.includes("/products/")) return true;
    if (/\/(infusion-pumps|vital-signs|patient-monitoring)\//i.test(path)) return true;
  } catch {
    /* ignore */
  }
  return false;
}

/** Re-order and drop irrelevant search hits before sources / citations. */
export function rankSearchResultsForQuery(results = [], query = "") {
  const hints = extractSearchHints(query);
  const list = Array.isArray(results) ? results : [];
  if (!hints.length) return list;

  return list
    .map((item, idx) => ({ item, idx, score: scoreSearchResult(item, hints) }))
    .filter((row) => row.score > -10)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((row) => row.item);
}

/** RE_DSHEET_MC14007UBFELG-ROC.pdf → "MC14007UBFELG datasheet (PDF)". */
function datasheetTitleFromUrl(url = "") {
  const file = decodeURIComponent(String(url).split("?")[0].split("/").pop() || "");
  const match = /^RE_DSHEET_(.+?)\.pdf$/i.exec(file);
  if (!match) return "";
  const part = match[1].replace(/[-_](ROC[A-Z]?|REI|ROCV)$/i, "").replace(/_/g, " ").trim();
  return part ? `${part} datasheet (PDF)` : "";
}

function humanizeSourceTitle(item = {}, url = "", companyName = "Rochester") {
  let title = String(item.title || item.name || "").replace(/\s+/g, " ").trim();
  const urlLower = url.toLowerCase();

  const datasheetTitle = datasheetTitleFromUrl(url);
  if (datasheetTitle) return datasheetTitle;

  if (!title || /^Rochester\s+lcm\d*$/i.test(title) || title.length < 6) {
    if (/lpp300/.test(urlLower)) title = "LPP300 series product page";
    else if (/lcm300/.test(urlLower)) title = "LCM300 series product page";
    else if (/\.pdf/.test(urlLower)) title = "Product datasheet (PDF)";
    else title = `${companyName} page`;
  }

  if (/\|\s*\d+\s*w/i.test(title) && !/\]\(/.test(title)) {
    title = title.split("|")[0].trim() || title;
  }

  if (/\.pdf(\?|$)/i.test(url) && !/pdf|datasheet|sheet/i.test(title)) {
    title = `${title} (PDF)`;
  }

  if (title.length > 100) title = `${title.slice(0, 97)}…`;
  return title;
}

/** Markdown ## Official sources from ranked search JSON (exact URLs). */
export function buildOfficialSourcesMarkdown(results = [], options = {}) {
  if (options.omitOfficialSources) return "";
  const maxItems = options.maxItems ?? 5;
  const query = options.query ?? "";
  const topicHint = String(options.topicHint || "").trim();
  const ranked = selectResultsForOfficialSources(results, { topicHint, query });

  const lines = ["## Official sources"];
  const seenUrl = new Set();
  const seenTitle = new Set();

  const appendMarkdownBullets = (block = "") => {
    for (const line of String(block).split("\n")) {
      const t = line.trim();
      if (!t.startsWith("- [")) continue;
      const m = /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/.exec(t);
      if (!m) continue;
      const url = sanitizeCitationUrl(m[2]);
      if (!url || seenUrl.has(normalizeSourceUrlKey(url))) continue;
      seenUrl.add(normalizeSourceUrlKey(url));
      lines.push(`- [${m[1]}](${url})`);
    }
  };

  if (options.parametricResearch) {
    appendMarkdownBullets(buildParametricDatasheetSourcesMarkdown(results));
  }

  const listProductMode = ranked.some((row) => row.listProductMpn);

  const usable = (item) => {
    let url = sanitizeCitationUrl(String(item.url || item.link || "").trim());
    if (!url || isWeakRootUrl(url) || isGenericApplicationUrl(url) || isUnusableSourceUrl(url)) {
      return null;
    }
    if (isRochesterProductPageUrl(url)) return null;
    if (listProductMode || item.listProductMpn) {
      url = datasheetUrlFromResult(item) || (item.listProductMpn ? "" : url);
      if (!url || !isDirectDatasheetPdfUrl(url)) return null;
    }
    const title = humanizeSourceTitle(item, url, options.companyName);
    if (isLowValueSourceUrl(url, title) || isGenericRochesterSourceUrl(url, title)) return null;
    // Datasheet chunk rows open on the page the evidence came from.
    if (item.sourceType === "datasheet" && Number(item.pdfPage) > 1 && isDirectDatasheetPdfUrl(url)) {
      url = `${url}#page=${Number(item.pdfPage)}`;
    }
    if (seenUrl.has(normalizeSourceUrlKey(url))) return null;
    if (seenTitle.has(title.toLowerCase())) return null;
    return { url, title };
  };

  const append = (entry) => {
    seenUrl.add(normalizeSourceUrlKey(entry.url));
    seenTitle.add(entry.title.toLowerCase());
    lines.push(`- [${entry.title}](${entry.url})`);
  };

  for (const item of ranked) {
    const entry = usable(item);
    if (!entry) continue;
    append(entry);
    if (lines.length - 1 >= maxItems) break;
  }

  // A truncated list must still expose the datasheet — it is the document the
  // user asked for, and it is what previously went missing.
  if (!lines.some((line) => /\.pdf/i.test(line))) {
    const datasheet = ranked.find((item) => isDatasheetResult(item) && usable(item));
    if (datasheet) append(usable(datasheet));
  }

  if (!lines.some((line) => /\.pdf/i.test(line)) && topicHint) {
    for (const item of ranked) {
      const fromSnippet = catalogDatasheetUrlFromSnippet(item, topicHint);
      if (fromSnippet) {
        append({ url: fromSnippet, title: `${topicHint} datasheet (PDF)` });
        break;
      }
    }
  }
  if (!lines.some((line) => /\.pdf/i.test(line)) && topicHint) {
    const mapped = lookupTestpackDatasheetUrl(topicHint);
    if (mapped) {
      append({ url: mapped, title: `${topicHint} datasheet (PDF)` });
    }
  }

  if (lines.length === 1) return "";
  return lines.join("\n");
}

function stripStraySourceBullets(text = "") {
  return String(text)
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (/^[-*]\s+\*\*.+\*\*\s*[–—-]\s*$/.test(t)) return false;
      if (/^[-*]\s+\*\*.+\*\*\s*[–—-]\s*\)?\.pdf\s*$/i.test(t)) return false;
      if (/^[-*]\s+\[.+\]\(\s*\)\s*$/.test(t)) return false;
      if (/^[-*]\s+/.test(t) && !/\]\(https?:\/\//.test(t)) {
        if (/\|\s*\d+\s*w/i.test(t)) return false;
        if (/^(Medical Grade|Infusion Pumps|Vital Signs)/i.test(t.replace(/^[-*]\s+/, ""))) return false;
        if (/Series\s*\|/i.test(t)) return false;
        if (/\.pdf\s*$/i.test(t) && !/\]\(/.test(t)) return false;
      }
      return true;
    })
    .join("\n");
}

function stripUnusableBareUrls(text = "") {
  return String(text)
    .split("\n")
    .map((line) => {
      let out = line;
      const urls = line.match(/https?:\/\/[^\s)\]>]+/gi) || [];
      for (const url of urls) {
        if (isUnusableSourceUrl(url)) {
          out = out.replace(url, "").replace(/Datasheet:\s*$/i, "").trimEnd();
        }
      }
      return out;
    })
    .filter((line) => line.trim().length > 0 || line === "")
    .join("\n");
}

/** Tighten Groq markdown before appending server-built sources. */
export function polishGroundedAnswerBody(text = "", options = {}) {
  let out = String(text);
  out = out.replace(/\r\n/g, "\n");
  out = out.replace(/^\s*---\s*$/gm, "");
  out = out.replace(/\n---\s*\n/g, "\n\n");
  out = stripStraySourceBullets(out);
  out = stripUnusableBareUrls(out);
  if (
    !options.skipCatalogKvTable &&
    /Manufacturer OPN:/i.test(out) &&
    !/\|\s*Field\s*\|/i.test(out)
  ) {
    out = formatCatalogKvSnippet(out);
  }
  if (!options.skipPriceTierTables) {
    out = transformInlinePriceTierContent(out);
  }
  out = out.replace(/,\s*\./g, ".");
  out = out.replace(/\n{3,}/g, "\n\n");
  out = out
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n");
  out = naturalizeAssistantVoice(out);
  return out.trimEnd();
}

/** Follow-up facet answers: prose only — strip template sections Groq adds anyway. */
export function condenseNarrowFollowUpAnswer(text = "") {
  let body = stripOfficialSourcesSection(String(text));
  body = splitEmbeddedRelatedQuestions(body).answerText;
  body = polishGroundedAnswerBody(body);

  const headingAt = body.search(/(?:^|\n)#{1,3}\s+\S/m);
  // Worked calculations (formula with numbers, LaTeX block, table) ARE the answer to a design
  // follow-up ("what is the dissipation and junction temperature?"): keeping only the lead left
  // "Let's recalculate each item at 1.5 A…" and dropped every result.
  const workedCalc = (s) => /\\\[|\\\(|^\s*\|.*\|\s*$|[=≈]\s*[-−]?\d/m.test(s);
  const calcAfterLead = headingAt > 0 && workedCalc(body.slice(headingAt));
  if (headingAt > 0) {
    const lead = body.slice(0, headingAt).trim();
    // "The pin numbers are as follows:" + ## section: the section IS the answer.
    if (lead.length >= 160 && !/:\s*$/.test(lead) && !calcAfterLead) body = lead;
    else body = body.replace(/\n#{1,3}\s*(?:Related questions|Official sources|Sources)\b[\s\S]*$/i, "").replace(/^#{1,3}\s+/gm, "").trim();
  }
  // Bullet lists carrying values ("- 15 V pins: min 30 / typ 50 / max 90 kΩ") ARE the
  // answer to a narrow spec follow-up: dropping them left "the values are as follows:" with
  // nothing after it. Only value-free bullet lists are trimmed.
  body = body.replace(/^\s*[-*]\s+.+(\n\s*[-*]\s+.+)*$/gm, (block) => (/\d/.test(block) ? block : "")).trim();

  body = body.replace(/\n{3,}/g, "\n\n").trim();
  if (!body) {
    body = polishGroundedAnswerBody(stripOfficialSourcesSection(String(text))).trim();
  }
  // Keep whole sentences only — a hard 500-char cut ended answers mid-word ("… detailed fe…").
  const cap = /^\s*[-*]\s+.*\d/m.test(body) ? 1800 : 900;
  // A worked calculation is not trimmed: a sentence cut drops its result line.
  if (body.length > cap && !workedCalc(body)) {
    const cut = body.slice(0, cap);
    const lastEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(".\n"), cut.lastIndexOf("? "), cut.lastIndexOf("?\n"));
    if (lastEnd > 200) body = cut.slice(0, lastEnd + 1).trim();
  }
  return body;
}

function formatRelatedQuestionsBlock(questions = []) {
  const list = (Array.isArray(questions) ? questions : [])
    .map((q) => String(q || "").trim())
    .filter(Boolean);
  if (!list.length) return "";
  return `\n\n## Related questions\n${list.map((q) => `- ${q}`).join("\n")}`;
}

function pdfUrlForPart(searchResults = [], part = "") {
  return pickBestDatasheetUrl(searchResults, part)?.url || lookupTestpackDatasheetUrl(part) || "";
}

/** Short reply whose purpose is to ask the user which part number they mean. */
export function isPartClarificationReply(text = "") {
  const t = String(text || "").replace(/\n#{1,3}\s*Datasheet\b[\s\S]*$/i, "").trim();
  if (!t || t.length > 600) return false;
  return /\b(please\s+(?:provide|share|specify|confirm|tell me)|could you (?:provide|share|specify|confirm)|which (?:exact )?(?:part|mpn|device|model))\b[^.?\n]*\b(part(?:\s+number)?|mpn|opn|model|device)\b/i.test(
    t
  );
}

function injectVerifiedDatasheetLinks(body = "", searchResults = [], options = {}) {
  let out = String(body || "");
  const userQuery = options.query || options.userQuery || "";
  if (
    !shouldAttachRochesterDatasheet(userQuery, {
      messages: options.messages || [],
      topicHint: options.topicHint || "",
      conversationState: options.conversationState || null,
      searchResults,
    })
  ) {
    return stripDatasheetSections(out);
  }

  const parts = datasheetPartsForTurn(userQuery, {
    topicHint: options.topicHint,
    conversationState: options.conversationState,
    searchResults,
    messages: options.messages || [],
  });
  // A reply that asks the user which part they mean must not carry a PDF for
  // some other part (the "STM32L496 datasheet under 'which MPN?'" bug).
  if (isPartClarificationReply(out)) return stripDatasheetSections(out);
  // Only link a datasheet for a part this turn is actually about: the active
  // topic, a part the user named, or a part the answer itself discusses. The
  // most-frequent MPN in retrieval hits alone is NOT evidence of relevance.
  const bodyKey = normalizePartKey(out);
  const groundedKeys = new Set(
    [options.topicHint, ...extractPartCandidates(userQuery, { max: 4 })]
      .filter(Boolean)
      .map((p) => normalizePartKey(p))
  );
  const entries = parts
    .filter((part) => {
      const key = normalizePartKey(part);
      return key && (groundedKeys.has(key) || bodyKey.includes(key));
    })
    .map((part) => ({ part, url: pdfUrlForPart(searchResults, part) }))
    .filter((row) => row.url);
  if (!entries.length) return out;
  return applyVerifiedDatasheetsMarkdown(out, entries);
}

/**
 * Standard / Pro grounded Groq: polished body + ranked official links from search API.
 */
export function finalizeGroundedSearchAnswer(rawText = "", searchResults = [], options = {}) {
  const {
    relatedQuestions = [],
    query = "",
    topicHint = "",
    narrowFollowUp = false,
    datasheetOnly = false,
    companyName,
  } = options;

  // Only PDFs that evidence vouches for may be links (model-written URLs 404).
  const linkParts = [topicHint, ...extractPartCandidates(query, { max: 4 })].filter(Boolean);
  const verifiedPdfUrls = options.enforceVerifiedPdfLinks
    ? collectVerifiedDatasheetUrls(searchResults, linkParts)
    : null;
  const toBrowser = (text) =>
    rewriteMarkdownDatasheetLinksForBrowser(
      verifiedPdfUrls ? enforceVerifiedDatasheetLinks(text, verifiedPdfUrls) : text,
      "rochester-electronics"
    );

  if (narrowFollowUp && !options.commerceProseTurn) {
    return toBrowser(condenseNarrowFollowUpAnswer(rawText));
  }

  if (
    options.priorAnswerRecall ||
    options.typoSuffixTurn ||
    options.nearMissTurn ||
    options.partIdentityConfirmTurn
  ) {
    const plain = polishGroundedAnswerBody(
      stripOfficialSourcesSection(splitEmbeddedRelatedQuestions(String(rawText)).answerText),
      {
        skipCatalogKvTable: Boolean(
          options.typoSuffixTurn ||
            options.barePartNarrativeTurn ||
            options.nearMissTurn ||
            options.partIdentityConfirmTurn
        ),
      }
    );
    let body = plain.trim();
    if (options.partIdentityConfirmTurn) {
      body = body.replace(/\n##\s*Part details[\s\S]*$/i, "").trim();
    }
    return toBrowser(body);
  }

  const split = splitEmbeddedRelatedQuestions(String(rawText));
  let body = stripOfficialSourcesSection(split.answerText);
  body = polishGroundedAnswerBody(body, {
    skipCatalogKvTable: Boolean(
      options.typoSuffixTurn || options.barePartNarrativeTurn || options.nearMissTurn || options.policyInformationalTurn
    ),
    skipPriceTierTables: Boolean(options.commerceProseTurn),
  });
  if (options.barePartNarrativeTurn) {
    body = body.replace(/\n##\s*Part details[\s\S]*?(?=\n##\s+[A-Za-z]|\s*$)/i, "\n\n").trim();
  }
  if (options.skipDatasheetInject || options.conversationalTurn) {
    body = stripDatasheetSections(body);
  } else if (
    options.pruneHollowDatasheet &&
    !options.datasheetOnly &&
    !options.omitOfficialSources &&
    !options.policyInformationalTurn
  ) {
    body = injectVerifiedDatasheetLinks(body, searchResults, {
      query,
      topicHint,
      messages: options.messages || [],
      conversationState: options.conversationState || null,
    });
  }
  // The model may also write a PDF link itself; never under a "which part?" reply.
  if (isPartClarificationReply(body)) body = stripDatasheetSections(body);
  body = body.replace(/\[([^\]]+)\]\(\s*\)/g, "$1");

  if (datasheetOnly) {
    body = consolidateDatasheetMarkdown(body);
    return toBrowser(body.trim());
  }

  // Drop unverified model-written PDF links BEFORE consolidation keeps them,
  // then link the exact page(s) of the verified datasheet that answered the turn.
  if (verifiedPdfUrls) {
    body = enforceVerifiedDatasheetLinks(body, verifiedPdfUrls);
    const sectionPart = topicHint || linkParts[0] || "";
    const partPdf = sectionPart ? pdfUrlForPart(searchResults, sectionPart) : "";
    if (partPdf && body.includes(partPdf)) {
      body = appendDatasheetSectionLinks(
        body,
        buildDatasheetSectionLinks(searchResults, sectionPart, partPdf)
      );
    }
  }

  if (options.pruneHollowDatasheet) {
    body = pruneHollowDatasheetSections(body);
    body = flattenRochesterResearchHeadings(body);
  }

  let official = buildOfficialSourcesMarkdown(searchResults, {
    query,
    topicHint,
    maxItems: 5,
    companyName,
    parametricResearch: Boolean(options.parametricResearch),
    omitOfficialSources: Boolean(options.omitOfficialSources),
  });
  // "Which part do you mean?" has no subject yet — any source list (shown as
  // Datasheet chips in the widget) would be an unrelated retrieval hit.
  if (official && isPartClarificationReply(body)) official = "";
  // The answer body already exposes the single canonical PDF. Do not print
  // the same datasheet a second time under Official sources.
  if (/^#{1,3}\s*Datasheet\b/im.test(body) && official) {
    const kept = official
      .split("\n")
      .filter((line) => !/datasheet|\.pdf/i.test(line));
    official = kept.length > 1 ? kept.join("\n") : "";
  }
  const related =
    relatedQuestions.length > 0 ? relatedQuestions : split.questions;

  body = consolidateDatasheetMarkdown(body);
  const parts = [body];
  if (official) parts.push("", official);
  const relatedBlock = formatRelatedQuestionsBlock(related);
  if (relatedBlock) parts.push(relatedBlock.trimStart());

  return toBrowser(parts.join("\n").trim());
}

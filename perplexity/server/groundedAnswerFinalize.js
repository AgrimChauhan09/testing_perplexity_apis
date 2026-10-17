import { isWeakAeUrl } from "./aeSearchConfig.js";
import { splitEmbeddedRelatedQuestions } from "./answerRelatedQuestions.js";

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

  for (const hint of hints) {
    const spaced = hint.replace(/(\d+)/, " $1");
    if (blob.includes(hint)) score += 12;
    else if (blob.includes(spaced.trim())) score += 8;
  }

  if (/\.pdf(\?|$)/i.test(url)) score += 4;
  if (/\/products?\//i.test(url)) score += 3;
  if (isWeakAeUrl(url)) score -= 20;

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

  if (title.length > 8) score += 1;
  return score;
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
  const hints = extractProductHintsFromQuery(query);
  const list = Array.isArray(results) ? results : [];
  if (!hints.length) return list;

  return list
    .map((item, idx) => ({ item, idx, score: scoreSearchResult(item, hints) }))
    .filter((row) => row.score > -10)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .map((row) => row.item);
}

function humanizeSourceTitle(item = {}, url = "", companyName = "Advanced Energy") {
  let title = String(item.title || item.name || "").replace(/\s+/g, " ").trim();
  const urlLower = url.toLowerCase();

  if (!title || /^artesyn\s+lcm\d*$/i.test(title) || title.length < 6) {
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
  const maxItems = options.maxItems ?? 5;
  const query = options.query ?? "";
  const ranked = rankSearchResultsForQuery(results, query);

  const lines = ["## Official sources"];
  const seenUrl = new Set();
  const seenTitle = new Set();

  for (const item of ranked) {
    const url = String(item.url || item.link || "").trim();
    const title = humanizeSourceTitle(item, url, options.companyName);
    if (!url || isWeakAeUrl(url) || isGenericApplicationUrl(url)) continue;
    if (isLowValueSourceUrl(url, title)) continue;

    const urlKey = normalizeSourceUrlKey(url);
    if (seenUrl.has(urlKey)) continue;

    const titleKey = title.toLowerCase();
    if (seenTitle.has(titleKey)) continue;

    seenUrl.add(urlKey);
    seenTitle.add(titleKey);
    lines.push(`- [${title}](${url})`);
    if (lines.length - 1 >= maxItems) break;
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

/** Tighten Groq markdown before appending server-built sources. */
export function polishGroundedAnswerBody(text = "") {
  let out = String(text);
  out = out.replace(/\r\n/g, "\n");
  out = out.replace(/^\s*---\s*$/gm, "");
  out = out.replace(/\n---\s*\n/g, "\n\n");
  out = stripStraySourceBullets(out);
  out = out.replace(/,\s*\./g, ".");
  out = out.replace(/\n{3,}/g, "\n\n");
  out = out
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n");
  return out.trimEnd();
}

/** Follow-up facet answers: prose only — strip template sections Groq adds anyway. */
export function condenseNarrowFollowUpAnswer(text = "") {
  let body = stripOfficialSourcesSection(String(text));
  body = splitEmbeddedRelatedQuestions(body).answerText;
  body = polishGroundedAnswerBody(body);

  const headingAt = body.search(/(?:^|\n)#{1,3}\s+\S/m);
  if (headingAt !== -1) {
    body = body.slice(0, headingAt).trim();
  }
  body = body.replace(/^\s*[-*]\s+.+(\n\s*[-*]\s+.+)*$/gm, "").trim();

  body = body.replace(/\n{3,}/g, "\n\n").trim();
  if (body.length > 520) {
    const cut = body.slice(0, 520);
    const lastEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(".\n"));
    body = (lastEnd > 80 ? cut.slice(0, lastEnd + 1) : cut.trim()).trim();
    if (body.length > 500) body = `${body.slice(0, 497).trim()}…`;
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

/**
 * Standard / Pro grounded Groq: polished body + ranked official links from search API.
 */
export function finalizeGroundedSearchAnswer(rawText = "", searchResults = [], options = {}) {
  const { relatedQuestions = [], query = "", narrowFollowUp = false, companyName } = options;

  if (narrowFollowUp) {
    return condenseNarrowFollowUpAnswer(rawText);
  }

  const split = splitEmbeddedRelatedQuestions(String(rawText));
  let body = stripOfficialSourcesSection(split.answerText);
  body = polishGroundedAnswerBody(body);

  const official = buildOfficialSourcesMarkdown(searchResults, { query, maxItems: 5, companyName });
  const related =
    relatedQuestions.length > 0 ? relatedQuestions : split.questions;

  const parts = [body];
  if (official) parts.push("", official);
  const relatedBlock = formatRelatedQuestionsBlock(related);
  if (relatedBlock) parts.push(relatedBlock.trimStart());

  return parts.join("\n").trim();
}

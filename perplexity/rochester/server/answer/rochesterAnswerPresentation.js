/**
 * Final presentation pass for Rochester answers (runs last, on every answer):
 *
 *  1. Drop fields the evidence could not verify — the UI never shows
 *     "Package: not verified in retrieved sources." rows.
 *  2. Datasheet evidence is mandatory on technical answers: link the
 *     retrieved datasheet(s) the answer is grounded on, with page-anchored
 *     "Evidence" links to the exact sections used.
 *  3. Light emphasis so answers are scannable: bold bullet labels, the part
 *     numbers the answer is about, and a few key spec values in prose.
 */
import { datasheetUrlFromResult, isPartClarificationReply } from "../shared/groundedAnswerFinalize.js";
import { appendDatasheetSectionLinks, buildDatasheetSectionLinks } from "./rochesterDatasheetLinks.js";
import { rewriteMarkdownDatasheetLinksForBrowser } from "../../../server/datasheetViewRoute.js";
import { extractPartCandidates, normalizePartKey } from "../shared/partNumbers.js";

// ---------------------------------------------------------------------------
// 1. Unverified fields
// ---------------------------------------------------------------------------

const UNVERIFIED_PHRASE_RE =
  /\b(?:not verified in (?:the )?retrieved (?:sources|evidence)|not (?:specified|stated|listed|available|provided|found|published) in (?:the )?(?:retrieved |available )?(?:sources?|evidence|data|datasheet|documentation|snippets?|excerpts?|search results?))\b/i;

/** A field value that only says "we don't know". */
function isUnverifiedValue(value = "") {
  const v = String(value || "")
    .replace(/\*\*/g, "")
    .replace(/[.;\s]+$/g, "")
    .trim();
  if (!v) return false;
  if (/^(?:unknown|n\/?a|not applicable|tbd|—|-|–)$/i.test(v)) return true;
  // The whole value is the gap phrase (optionally with a short lead-in like "Package details").
  return UNVERIFIED_PHRASE_RE.test(v) && v.replace(UNVERIFIED_PHRASE_RE, "").replace(/[^a-z0-9]/gi, "").length < 25;
}

/**
 * Split into sentences / "; " clauses without breaking decimals or part numbers:
 * "VSD is **1.3 V**; not verified … at 125°C." was split at "1." and everything
 * after the decimal point was dropped, leaving "is given as **1.".
 */
function splitSentenceClauses(line = "") {
  return String(line || "").split(/(?<=[.!?](?:\*\*)?|;)(?=\s+\S)/);
}

function dropUnverifiedSentences(line = "") {
  if (!UNVERIFIED_PHRASE_RE.test(line)) return line;
  const sentences = splitSentenceClauses(line);
  const kept = sentences.filter((s) => !UNVERIFIED_PHRASE_RE.test(s));
  if (!kept.length) return "";
  // A value clause kept from "X is 1.3 V; not verified …" ends in ";": close the sentence.
  return kept.join("").trim().replace(/[;,]\s*$/, ".");
}

/** Remove bullet rows / table rows / sentences whose content is an unverified placeholder. */
export function dropUnverifiedFields(text = "") {
  const src = String(text || "");
  if (!src.trim()) return src;
  const out = [];
  for (const line of src.split("\n")) {
    const bullet = line.match(/^(\s*(?:[-*•]|\d+[.)])\s+)(.*)$/);
    if (bullet) {
      const body = bullet[2];
      const labelled = body.match(/^\**([^:*\n]{1,60}?)\**\s*:\s*\**\s*(.*)$/);
      if (labelled && isUnverifiedValue(labelled[2])) continue;
      if (!labelled && isUnverifiedValue(body)) continue;
      if (UNVERIFIED_PHRASE_RE.test(body)) {
        const kept = dropUnverifiedSentences(body);
        if (!kept || (labelled && isUnverifiedValue(kept.replace(/^[^:]*:/, "")))) continue;
        out.push(`${bullet[1]}${kept}`);
        continue;
      }
      out.push(line);
      continue;
    }
    if (/^\s*\|/.test(line)) {
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      if (cells.length >= 2 && cells.slice(1).every((c) => isUnverifiedValue(c))) continue;
      out.push(line);
      continue;
    }
    if (/^\s*#/.test(line)) {
      out.push(line);
      continue;
    }
    const kept = UNVERIFIED_PHRASE_RE.test(line) ? dropUnverifiedSentences(line) : line;
    if (line.trim() && !kept) continue;
    out.push(kept);
  }
  const cleaned = removeEmptySections(out.join("\n"))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Never blank an answer: if everything was a gap, keep the original wording.
  return cleaned || src.trim();
}

/** Drop "## Heading" blocks left with no content (e.g. a spec section whose rows were all unverified). */
function removeEmptySections(text = "") {
  const lines = String(text || "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^#{1,4}\s+\S/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length || /^#{1,4}\s+\S/.test(lines[j])) continue;
    }
    out.push(lines[i]);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// 2. Mandatory datasheet evidence
// ---------------------------------------------------------------------------

const PDF_LINK_RE = /\]\((?:[^)]*\.pdf[^)]*|[^)]*\/api\/datasheet\/view[^)]*)\)/i;

function rowIdentityKeys(row = {}) {
  // Parametric / non-RAG rows carry the part in `title` and the full-chunk part
  // tokens in `partTokens`; without them the answer was never "grounded" and no
  // datasheet evidence was attached.
  const titlePart = String(row.title || "").split(/\s+[—–-]\s+|\s+\(/)[0].trim();
  const keys = [
    row.listProductMpn,
    row.listProductGeneric,
    titlePart,
    ...String(row.documentParts || "").split(","),
    ...(Array.isArray(row.partTokens) ? row.partTokens : []),
  ]
    .map((p) => normalizePartKey(String(p || "").trim()))
    .filter((k) => k && k.length >= 4);
  return [...new Set(keys)];
}

/**
 * Datasheet documents the answer is actually grounded on: retrieved datasheet
 * rows whose part / generic / orderable parts appear in the answer (or are the
 * active topic). Ranked by how many retrieved chunks back them.
 */
export function groundedDatasheetDocuments(answer = "", searchResults = [], { topicHint = "", max = 2 } = {}) {
  const bodyKey = normalizePartKey(String(answer || ""));
  const topicKey = normalizePartKey(topicHint || "");
  const docs = new Map();
  for (const row of Array.isArray(searchResults) ? searchResults : []) {
    if (!row || row.sourceType !== "datasheet" || row.datasheetUnreachable) continue;
    const url = datasheetUrlFromResult(row);
    if (!url) continue;
    const keys = rowIdentityKeys(row);
    const grounded =
      keys.some((k) => bodyKey.includes(k)) ||
      (topicKey && keys.some((k) => k.includes(topicKey) || topicKey.includes(k)));
    if (!grounded) continue;
    const docKey = url.split("#")[0].toLowerCase();
    const entry = docs.get(docKey) || {
      url,
      part: String(row.listProductMpn || "").trim() || String(row.title || "").split(/\s+[—–-]\s+|\s+\(/)[0].trim(),
      hits: 0,
    };
    entry.hits += 1;
    docs.set(docKey, entry);
  }
  return [...docs.values()].sort((a, b) => b.hits - a.hits).slice(0, max);
}

/**
 * Technical answers must carry the datasheet they rest on, plus page-level
 * evidence links. Never attaches a datasheet the answer does not discuss.
 */
export function ensureDatasheetEvidence(answer = "", searchResults = [], options = {}) {
  let text = String(answer || "").trim();
  if (!text || isPartClarificationReply(text)) return text;
  const docs = groundedDatasheetDocuments(text, searchResults, { topicHint: options.topicHint });
  if (!docs.length) return text;

  for (const doc of docs) {
    const label = `${doc.part || "Part"} datasheet (PDF)`;
    const alreadyLinked =
      text.includes(doc.url) ||
      text.includes(encodeURIComponent(doc.url)) ||
      (doc.part && new RegExp(`\\[[^\\]]*${escapeRe(doc.part)}[^\\]]*\\]\\([^)]*(?:\\.pdf|datasheet/view)`, "i").test(text));
    if (!alreadyLinked) {
      if (/^#{1,3}\s*Datasheet\b/im.test(text)) {
        text = text.replace(
          /(^#{1,3}\s*Datasheet[^\n]*\n[\s\S]*?)(?=\n#{1,3}\s+\S|\s*$)/im,
          (section) => `${section.trimEnd()}\n\n[${label}](${doc.url})`
        );
      } else {
        text = `${text}\n\n## Datasheet\n\n[${label}](${doc.url})`;
      }
    }
    const evidence = buildDatasheetSectionLinks(searchResults, doc.part, doc.url, { max: 2 });
    if (evidence.length) text = appendDatasheetSectionLinks(text, evidence);
  }
  // Rewrite first: Widen share links (Rochester REI datasheets) have no ".pdf"
  // in the URL, so checking before the rewrite dropped every REI evidence block.
  const rewritten = rewriteMarkdownDatasheetLinksForBrowser(text, "rochester-electronics");
  if (!PDF_LINK_RE.test(rewritten)) return answer;
  return rewritten;
}

function escapeRe(s = "") {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// 3. Emphasis
// ---------------------------------------------------------------------------

// Segments that must never be touched: existing bold, links, code, bare URLs.
const PROTECTED_RE = /(\*\*[^*\n]+\*\*|\[[^\]\n]*\]\([^)\n]*\)|`[^`\n]*`|https?:\/\/\S+)/g;

const SPEC_VALUE_RE =
  /(?<![\w.*])((?:[-+±]?\d+(?:[.,]\d+)?\s?(?:to|–|-|…)\s?)?[-+±]?\d+(?:[.,]\d+)?\s?(?:MHz|GHz|kHz|MIPS|mV|V|µA|uA|mA|mW|°C|ns|µs|us|ms|Kbytes|KB|MB|Mbit|Kbit|bytes|kΩ|Ω|pF|nF|µF|-bit))(?![\w*])/g;

function mapUnprotected(line, fn) {
  return line
    .split(PROTECTED_RE)
    .map((seg, i) => (i % 2 === 1 ? seg : fn(seg)))
    .join("");
}

/**
 * Light, deterministic emphasis (the model bolds inconsistently):
 *  - "- Label: value" bullets → "- **Label:** value"
 *  - first mention of each part number the answer is about
 *  - up to `maxSpecs` key spec values (numbers with units) in prose paragraphs
 */
export function emphasizeKeyText(text = "", { parts = [], maxSpecs = 4 } = {}) {
  const src = String(text || "");
  if (!src.trim()) return src;
  const mpns = [
    ...new Set(
      [...parts, ...extractPartCandidates(src.replace(PROTECTED_RE, " "), { max: 6 })]
        .map((p) => String(p || "").trim())
        .filter((p) => p.length >= 4 && /\d/.test(p) && /[A-Za-z]/.test(p))
    ),
  ].sort((a, b) => b.length - a.length);
  const boldedParts = new Set(
    mpns.filter((p) => new RegExp(`\\*\\*[^*\\n]*${escapeRe(p)}[^*\\n]*\\*\\*`).test(src))
  );
  let specsLeft = maxSpecs;
  let inFence = false;

  const lines = src.split("\n").map((line) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence || /^\s*#/.test(line) || /^\s*\|/.test(line) || !line.trim()) return line;

    // Bullet labels.
    const bullet = line.match(/^(\s*(?:[-*•]|\d+[.)])\s+)(?!\*\*)([A-Z][A-Za-z0-9 /&()+,.'-]{1,40}?):\s+(\S.*)$/);
    if (bullet) {
      line = `${bullet[1]}**${bullet[2]}:** ${bullet[3]}`;
    }

    const isBullet = /^\s*(?:[-*•]|\d+[.)])\s+/.test(line);
    line = mapUnprotected(line, (seg) => {
      let s = seg;
      for (const p of mpns) {
        if (boldedParts.has(p)) continue;
        const re = new RegExp(`(?<![\\w*-])${escapeRe(p)}(?![\\w*-])`);
        if (re.test(s)) {
          s = s.replace(re, `**${p}**`);
          boldedParts.add(p);
        }
      }
      if (!isBullet && specsLeft > 0) {
        s = s.replace(SPEC_VALUE_RE, (m) => {
          if (specsLeft <= 0) return m;
          specsLeft -= 1;
          return `**${m}**`;
        });
      }
      return s;
    });
    // Collapse accidental "****" from adjacent bold segments.
    return line.replace(/\*\*\*\*/g, "");
  });
  return lines.join("\n");
}

// ---------------------------------------------------------------------------

/** Apply the whole presentation pass. */
export function presentRochesterAnswer(text = "", searchResults = [], options = {}) {
  let out = String(text || "");
  if (!out.trim()) return out;
  out = dropUnverifiedFields(out);
  if (options.attachDatasheetEvidence) {
    out = ensureDatasheetEvidence(out, searchResults, { topicHint: options.topicHint });
  }
  if (options.emphasize !== false) {
    out = emphasizeKeyText(out, { parts: [options.topicHint].filter(Boolean) });
  }
  return out;
}

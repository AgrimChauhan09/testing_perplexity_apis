/**
 * Vendor-neutral part / program identifiers (NB6L295MMNTXG, STM32L151VCT6TR, TLS360).
 * The Advanced Energy helpers in groundedAnswerFinalize.js only know LCM/LPP/NCF
 * shapes, so distributor catalogues need a generic reader.
 */

/** Compliance references read like part numbers but never identify a product. */
const STANDARD_TOKEN = /^(iec|iso|mil|aec|jedec|ansi|ieee|eccn|astm|ipc|csa|vde|nist)(std|prf|spec|q)?\d/i;
/** "en"/"ul" also prefix real parts, so only the bare standard number counts. */
const AMBIGUOUS_STANDARD_TOKEN = /^(en|ul|din|jis)\d{4,6}(-\d+)?$/i;

const NON_PART_TOKENS = new Set([
  "covid19",
  "base64",
  "sha256",
  "utf8",
  "mp3",
  "mp4",
  "h264",
  "h265",
  "x86",
  "arm64",
  "ipv4",
  "ipv6",
]);

const TOKEN_PATTERN = /\b[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+)*\b/g;

export function isPartLikeToken(token = "") {
  const raw = String(token);
  const maxLen = /^ROCHESTER-TEST-/i.test(raw) ? 48 : 28;
  if (raw.length < 4 || raw.length > maxLen) return false;

  const compact = raw.replace(/[-/]/g, "");
  const digits = (compact.match(/\d/g) || []).length;
  const letters = (compact.match(/[A-Za-z]/g) || []).length;
  if (digits < 2 || letters < 2) return false;

  const lower = compact.toLowerCase();
  if (NON_PART_TOKENS.has(lower)) return false;
  if (STANDARD_TOKEN.test(lower)) return false;
  if (AMBIGUOUS_STANDARD_TOKEN.test(lower)) return false;

  // A product code carries digits past the leading letters ("lcm300"), unlike
  // an ordinary word that merely happens to end in a number ("step2").
  return /\d/.test(raw.slice(1));
}

/** Part numbers, series, and program codes named in free text, newest first. */
export function extractPartCandidates(text = "", { max = 6 } = {}) {
  const source = String(text || "");
  const found = [];
  const seen = new Set();

  for (const match of source.matchAll(TOKEN_PATTERN)) {
    const token = match[0];
    if (!isPartLikeToken(token)) continue;
    const key = normalizePartKey(token);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(token);
    if (found.length >= max) break;
  }

  return found;
}

export function normalizePartKey(token = "") {
  return String(token).toLowerCase().replace(/[-/\s]/g, "");
}

/**
 * Rochester hosts RE_DSHEET_MC14007UBFELG-ROC.pdf for the MC14007UBDG page, so
 * an exact token match misses the document. Compare on the stable prefix.
 */
export function partPrefixKey(token = "") {
  const key = normalizePartKey(token);
  if (key.length <= 6) return key;
  return key.slice(0, Math.max(6, key.length - 4));
}

export function textMentionsPart(text = "", token = "") {
  const blob = normalizePartKey(text);
  if (!blob) return false;
  const key = normalizePartKey(token);
  if (!key) return false;
  return blob.includes(key) || blob.includes(partPrefixKey(key));
}

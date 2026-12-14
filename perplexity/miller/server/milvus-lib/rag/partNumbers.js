const UNICODE_DASH_RE = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
// A "." joins a token only BETWEEN TWO DIGITS (ADM7171ACPZ-3.3-R7, LP2985-1.8):
// voltage-variant MPNs were truncated at the dot; "Fig.10" / "LM317." are not parts.
const TOKEN_PATTERN = /\b[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+)*\b/g;
const DIGIT_LED_TOKEN_PATTERN = /\b\d+[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+)*\b/g;
const PREFIXED_CATALOG_PART =
  /\b(5962-\d[A-Za-z0-9-]+|3B47-[A-Za-z0-9-]+|5962-\d{7}[A-Za-z0-9]+)\b/gi;

function sanitizePartTypography(text = "") {
  return String(text || "").replace(UNICODE_DASH_RE, "-").replace(/\s+/g, " ").trim();
}

export function normalizePartKey(token = "") {
  return String(token).toLowerCase().replace(/[-/\s]/g, "");
}

function isPartLikeToken(token = "") {
  const raw = String(token);
  if (raw.length < 4 || raw.length > 32) return false;
  const compact = raw.replace(/[-/]/g, "");
  const digits = (compact.match(/\d/g) || []).length;
  const letters = (compact.match(/[A-Za-z]/g) || []).length;
  if (digits < 2) return false;
  if (letters < 2 && !/^\d/.test(raw)) return false;
  return /\d/.test(raw.slice(1));
}

function pushPartToken(found, seen, token) {
  if (!isPartLikeToken(token)) return;
  const key = normalizePartKey(token);
  if (seen.has(key)) return;
  seen.add(key);
  found.push(token);
}

/**
 * @param {{ max?: number, keepContained?: boolean }} [opts]
 *   keepContained: keep a token even when a longer token contains it. Needed for
 *   datasheet part lists — "STM32L151VC" (reference) and "STM32L151VCT6"
 *   (orderable) are BOTH documented parts; folding dropped the reference.
 */
export function extractPartCandidates(text = "", { max = 6, keepContained = false } = {}) {
  const source = sanitizePartTypography(text);
  const found = [];
  const seen = new Set();
  for (const match of source.matchAll(PREFIXED_CATALOG_PART)) {
    pushPartToken(found, seen, match[1]);
    if (found.length >= max) return found.slice(0, max);
  }
  for (const match of source.matchAll(TOKEN_PATTERN)) {
    pushPartToken(found, seen, match[0]);
    if (found.length >= max) break;
  }
  if (found.length < max) {
    for (const match of source.matchAll(DIGIT_LED_TOKEN_PATTERN)) {
      pushPartToken(found, seen, match[0]);
      if (found.length >= max) break;
    }
  }
  return (keepContained ? found : dropPartCandidatesContainedInLongerMpns(found)).slice(0, max);
}

function dropPartCandidatesContainedInLongerMpns(candidates = []) {
  const list = Array.isArray(candidates) ? candidates : [];
  const keyed = list.map((part) => ({ part, key: normalizePartKey(part) }));
  return keyed
    .filter((item, i) => {
      for (let j = 0; j < keyed.length; j++) {
        if (i === j) continue;
        const other = keyed[j];
        if (
          other.key.length > item.key.length &&
          item.key.length >= 4 &&
          other.key.includes(item.key)
        ) {
          return false;
        }
      }
      return true;
    })
    .map((x) => x.part);
}


const UNICODE_DASH_RE = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
// A "." joins a token only BETWEEN TWO DIGITS (ADM7171ACPZ-3.3-R7, LP2985-1.8):
// voltage-variant MPNs were truncated at the dot; "Fig.10" / "LM317." are not parts.
const TOKEN_PATTERN = /\b[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+)*\b/g;
const DIGIT_LED_TOKEN_PATTERN = /\b\d+[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+)*\b/g;
const PREFIXED_CATALOG_PART =
  /\b(5962-\d[A-Za-z0-9-]+|3B47-[A-Za-z0-9-]+|5962-\d{7}[A-Za-z0-9]+)\b/gi;

export function sanitizePartTypography(text = "") {
  return String(text || "").replace(UNICODE_DASH_RE, "-").replace(/\s+/g, " ").trim();
}

export function normalizePartKey(token = "") {
  return String(token).toLowerCase().replace(/[-/\s]/g, "");
}

export function partPrefixKey(token = "") {
  const key = normalizePartKey(token);
  if (key.length <= 6) return key;
  return key.slice(0, Math.max(6, key.length - 4));
}

/** Stable stem for sibling detection (ADSP-2101 → adsp2101, not adsp21). */
export function corePartKey(token = "") {
  const key = normalizePartKey(token);
  const m = key.match(/^([a-z]{2,6}\d{3,5})/);
  return m ? m[1] : key.slice(0, 10);
}

export function partsSameCatalogVariant(a = "", b = "") {
  const ca = corePartKey(a);
  const cb = corePartKey(b);
  if (ca === cb) return true;
  const na = normalizePartKey(a);
  const nb = normalizePartKey(b);
  if (na === nb) return true;
  if (na.startsWith(cb) || nb.startsWith(ca)) return true;
  return false;
}

export function isPartLikeToken(token = "") {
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

export function dropPartCandidatesContainedInLongerMpns(candidates = []) {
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

const NON_MPN_CAPTURE_WORDS = new Set([
  "this",
  "that",
  "it",
  "its",
  "the",
  "same",
  "part",
  "product",
  "device",
  "chip",
  "one",
]);

function catalogPartFromCapture(raw = "") {
  const candidate = String(raw || "")
    .replace(/[?.!,]+$/, "")
    .trim();
  if (candidate.length < 4) return "";
  if (NON_MPN_CAPTURE_WORDS.has(candidate.toLowerCase())) return "";
  return isPartLikeToken(candidate) ? candidate : "";
}

export function extractRequestedCatalogPart(query = "") {
  const source = sanitizePartTypography(query);
  const [fromTokens] = extractPartCandidates(source, { max: 1 });
  if (fromTokens) return fromTokens;

  const specOf = source.match(
    /\b(?:spec(?:ification)?s?|details?|info(?:rmation)?|data)\s+(?:of|for|on)\s+([A-Za-z0-9][A-Za-z0-9\-/]+)/i
  );
  if (specOf?.[1]) {
    const candidate = catalogPartFromCapture(specOf[1]);
    if (candidate) return candidate;
  }
  return "";
}

export function textMentionsPart(text = "", token = "") {
  const blob = normalizePartKey(text);
  if (!blob) return false;
  const key = normalizePartKey(token);
  if (!key) return false;
  if (blob.includes(key)) return true;
  // Prefix fallback (suffix variants) must keep the core part number: a 6-char
  // prefix alone made MC14538B match MC14536B ("mc1453").
  return blob.includes(partPrefixKey(key)) && blob.includes(corePartKey(key));
}

/** Same base device: equal suffix-trimmed prefix AND equal core part number. */
function samePartPrefix(a = "", b = "") {
  return partPrefixKey(a) === partPrefixKey(b) && corePartKey(a) === corePartKey(b);
}

/** True when catalogue token matches primary MPN, series, or generic family field. */
export function metadataMatchesPart(meta = {}, requested = "") {
  if (!requested) return true;
  const fields = [
    meta.productId,
    meta.productName,
    meta.productGeneric,
    meta.series,
    meta.datasheetName,
    meta.datasheetUrl,
    meta.fileName,
  ].filter(Boolean);
  for (const f of fields) {
    if (textMentionsPart(f, requested) || textMentionsPart(requested, f)) return true;
    if (samePartPrefix(f, requested)) return true;
  }
  if (meta.relatedProducts) {
    try {
      const related =
        typeof meta.relatedProducts === "string" ?
          JSON.parse(meta.relatedProducts)
        : meta.relatedProducts;
      if (Array.isArray(related)) {
        for (const p of related) {
          if (textMentionsPart(p.productName, requested)) return true;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return false;
}

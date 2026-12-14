/**
 * Vendor-neutral part / program identifiers (NB6L295MMNTXG, STM32L151VCT6TR, TLS360).
 * The Rochester helpers in groundedAnswerFinalize.js only know LCM/LPP/NCF
 * shapes, so distributor catalogues need a generic reader.
 */

/** Compliance references read like part numbers but never identify a product. */
// A standard is the body prefix plus a number ("iso9001", "iec61000-4-2", "aecq100",
// "milprf38535"). An ordering code continues with letters after its digits: ISO7741QDBQQ1,
// ISO1050DUB (TI isolators) were rejected as "ISO standards" and the turn asked "which part?".
const STANDARD_TOKEN = /^(iec|iso|mil|aec|jedec|ansi|ieee|eccn|astm|ipc|csa|vde|nist)(std|prf|spec|q)?\d[\d\-:.]*$/i;
/** "en"/"ul" also prefix real parts, so only the bare standard number counts. */
const AMBIGUOUS_STANDARD_TOKEN = /^(en|ul|din|jis)\d{4,6}(-\d+)?$/i;

const NON_PART_TOKENS = new Set([
  // Rochester's "Through Life Support 360" lifecycle program, not an MPN.
  "tls360",
  // SAE / IATF quality and anti-counterfeit standards ("stored under AS6496" became a stock lookup).
  "as6496",
  "as6081",
  "as6171",
  "as6174",
  "as5553",
  "as5553a",
  "as5553b",
  "as9100",
  "as9100d",
  "as9120",
  "as9120a",
  "as9120b",
  "iatf16949",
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

// A "." joins a token only BETWEEN TWO DIGITS (ADM7171ACPZ-3.3-R7, LP2985-1.8):
// voltage-variant MPNs were truncated at the dot ("ADM7171ACPZ-3"), while
// "Fig.10" or a sentence-final "LM317." must not become part numbers.
// The decimal may carry the reel / option suffix glued on ("ADP1713AUJZ-0.75R7"):
// stopping at "0.75" left a non-boundary, so the match fell back to "ADP1713AUJZ-0".
const TOKEN_PATTERN = /\b[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+[A-Za-z0-9]*)*\b/g;
/** Analog Devices–style OPNs: 3B47-B-11, 5962-1222402V9A */
const DIGIT_LED_TOKEN_PATTERN = /\b\d+[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+[A-Za-z0-9]*)*\b/g;
/** Full MIL-style catalogue numbers (must run before digit-led suffix tokens like 8757102XA). */
const PREFIXED_CATALOG_PART =
  /\b(5962-\d[A-Za-z0-9-]+|3B47-[A-Za-z0-9-]+|5962-\d{7}[A-Za-z0-9]+)\b/gi;

const UNICODE_DASH_RE = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

/** JEDEC / catalogue package codes (PQFP132, TQFP64) — not orderable MPNs. */
export function isJedecPackageToken(token = "") {
  const raw = String(token || "").trim();
  if (!raw || raw.length < 4 || raw.length > 18) return false;
  return /^(?:[A-Z]{0,3})?(?:PQFP|TQFP|LQFP|VQFP|MQFP|HQFP|QFP|QFN|VQFN|WQFN|DFN|WSON|SOIC|TSSOP|SSOP|MSOP|QSOP|SOP|BGA|FBGA|PBGA|LFBGA|TFBGA|UBGA|DIP|PDIP|CDIP|PLCC|CLCC)[-_]?\d{1,4}(?:[-/][A-Z0-9]{1,6})?$/i.test(
    raw
  );
}

/** Normalize typography so catalogue tokens match (3B47‑B‑11 → 3B47-B-11). */

export function sanitizePartTypography(text = "") {
  return String(text || "").replace(UNICODE_DASH_RE, "-").replace(/\s+/g, " ").trim();
}

export function isPartLikeToken(token = "") {
  const raw = String(token);
  const maxLen = /^ROCHESTER-TEST-/i.test(raw) ? 48 : 28;
  if (raw.length < 4 || raw.length > maxLen) return false;

  const compact = raw.replace(/[-/]/g, "");
  // "10 Hz-10 kHz" is a frequency band: "Hz-10" replaced the active part (AD534LDZ) and
  // retrieval searched every datasheet for "hz10".
  if (/^[kmg]?hz[-/]?\d/i.test(raw)) return false;
  // A value with a unit ("600V", "3.3V", "100mA", "48VDC", "2.4GHz") is a requirement, not an MPN.
  if (/^\d+(?:\.\d+)?(?:[kmuµnp]?(?:v|a|w|hz|f|h|ohms?)|vac|vdc|db|dbm|ppm)$/i.test(compact)) return false;
  const digits = (compact.match(/\d/g) || []).length;
  const letters = (compact.match(/[A-Za-z]/g) || []).length;
  if (digits < 2) return false;
  if (letters < 2 && !/^\d/.test(raw)) return false;
  if (letters < 1 && /^\d/.test(raw)) return false;

  const lower = compact.toLowerCase();
  if (NON_PART_TOKENS.has(lower)) return false;
  // Family wildcards ("ADSP-21xx", "74HCxx", "LM78xx") name a family, not an orderable part.
  if (/\dx{2,}$/i.test(compact) || /[a-z]x{2,}\d*$/i.test(compact) && /\d/.test(compact.replace(/x+\d*$/i, ""))) return false;
  if (STANDARD_TOKEN.test(lower)) return false;
  if (AMBIGUOUS_STANDARD_TOKEN.test(lower)) return false;
  if (isJedecPackageToken(raw)) return false;
  if (/^(?:com\/)?part\//i.test(raw)) return false;

  // CDN/DAM asset ids in PDF URLs (e.g. widenet …/mvjd1j55ya/) — not manufacturer OPNs.
  if (!/^5962-|^3B47-|^ROCHESTER-TEST-/i.test(raw)) {
    const upper = (raw.match(/[A-Z]/g) || []).length;
    if (upper < 2 && raw.length >= 8 && /[a-z].*\d|\d.*[a-z]/i.test(compact)) {
      return false;
    }
  }

  // A product code carries digits past the leading letters ("lcm300"), unlike
  // an ordinary word that merely happens to end in a number ("step2").
  return /\d/.test(raw.slice(1));
}

/** Remove URLs before tokenizing so path segments are not treated as MPNs. */
export function stripUrlsForPartExtraction(text = "") {
  return String(text || "")
    .replace(/https?:\/\/[^\s)\]>]+/gi, " ")
    .replace(/\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Prefer parts the user named in-thread over longer accidental tokens from assistant URLs. */
export function preferPartCandidate(candidates = [], preferParts = []) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (!list.length) return "";
  const prefer = new Set(
    (Array.isArray(preferParts) ? preferParts : []).map((p) => normalizePartKey(p)).filter(Boolean)
  );
  const ranked = [...list].sort((a, b) => {
    const aHit = prefer.has(normalizePartKey(a)) ? 1 : 0;
    const bHit = prefer.has(normalizePartKey(b)) ? 1 : 0;
    if (aHit !== bHit) return bHit - aHit;
    return normalizePartKey(b).length - normalizePartKey(a).length;
  });
  return ranked[0] || "";
}

/** Strip catalogue URL path junk so UI shows TPS77533PWP, not com/part/TPS77533PWP. */
export function sanitizeDisplayMpn(token = "") {
  let raw = String(token || "").trim();
  if (!raw) return "";
  raw = raw.replace(/^https?:\/\/[^/]+\//i, "").replace(/^www\./i, "");
  const pathTail = /(?:^|\/)part\/([^/?#\s]+)$/i.exec(raw);
  if (pathTail?.[1]) raw = pathTail[1];
  raw = raw.replace(/^(?:com\/)?part\//i, "");
  const salesforceSlug = /^01t[\w]+-(.+)$/i.exec(raw);
  if (salesforceSlug?.[1] && isPartLikeToken(salesforceSlug[1])) return salesforceSlug[1];
  if (isPartLikeToken(raw)) return raw;
  const [candidate] = extractPartCandidates(raw, { max: 1 });
  if (candidate) return candidate;
  return raw.replace(/^(?:com\/)?part\//i, "").trim();
}

/** Part numbers, series, and program codes named in free text, newest first. */
// Package designators are not part numbers ("available in TO-220 package" answered
// "We do not list TO-220 exactly").
const PACKAGE_DESIGNATOR_RE = /^(?:TO|SOT|SOD|SC|DO|SMA|SMB|SMC|SO|SOIC|SOP|SSOP|TSSOP|HTSSOP|MSOP|VSSOP|QSOP|SON|VSON|WSON|HVSON|DIP|PDIP|CDIP|SDIP|POWERDIP|POWERSO|HSOP|PLCC|QFN|VQFN|DFN|QFP|LQFP|TQFP|BGA|LGA|CSP|WLCSP|DPAK|D2PAK|TSOP|TSOT|CERDIP|LCC|CLCC|SIP|ZIP)-?\d{1,3}[A-Z]{0,3}(?:-\d{1,3})?$/i;
// Vendor package codes with a pin count (TI "DBQ-16", "DWW-16", "DW-16") are only
// packages when the text itself says so: "DBQ-16 (16-pin SSOP)", "the DWW-16
// package". Treating them as parts turned a follow-up into a part comparison.
const SHORT_PACKAGE_CODE_RE = /^[A-Z]{1,4}-\d{1,3}$/i;
function textCallsTokenPackage(source = "", token = "") {
  const t = String(token).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `${t}\\W{0,6}(?:\\(\\s*\\d{1,3}[- ]?(?:pin|lead|ball)|package|pkg)|\\b(?:package|pkg)\\W{0,6}${t}\\b`,
    "i"
  ).test(source);
}
/**
 * True when `token` is a package designator, or a short vendor package code that
 * `text` itself calls a package. For callers that extract from a fragment (a bold
 * span) and still have the surrounding text.
 */
export function isPackageCodeInText(token = "", text = "") {
  const t = String(token || "").trim();
  if (!t) return false;
  if (PACKAGE_DESIGNATOR_RE.test(t)) return true;
  return SHORT_PACKAGE_CODE_RE.test(t) && textCallsTokenPackage(sanitizePartTypography(String(text || "")), t);
}
// Interface / qualification standards are not parts: "on an RS-485 bus" made RS-485 a
// "user part", and a later "under what conditions are they specified" became an
// SN75176ADR-vs-RS-485 comparison with invented values.
const STANDARD_DESIGNATOR_RE =
  /^(?:(?:EIA|TIA|EIA\/TIA|ANSI\/TIA)[-/]?)?RS-?\d{3}[A-Z]?$|^(?:EIA|TIA)-?\d{3}[A-Z]?$|^AEC-?Q\d{3}[A-Z]?$|^(?:IEC|EN|ISO|IPC|UL|CISPR)-?\d{2,5}(?:-\d{1,3})*$|^JESD\d{1,3}[A-Z]?(?:-[A-Z0-9]+)?$|^MIL-(?:STD|PRF)-\d+[A-Z]?$/i;
export function isStandardDesignator(token = "") {
  const t = String(token || "").trim();
  if (STANDARD_DESIGNATOR_RE.test(t)) return true;
  // "RS-422/RS-485", "RS-232/RS-485": every slash-separated piece is a standard.
  const pieces = t.split("/").map((p) => p.trim()).filter(Boolean);
  return pieces.length > 1 && pieces.every((p) => STANDARD_DESIGNATOR_RE.test(p));
}
// Register values / addresses ("0xF380", "0x0100", "0b1010", "3Fh") are not parts: a
// TMP117 register question made 0xF380 the active part for the rest of the thread.
const NUMERIC_LITERAL_RE = /^(?:0x[0-9a-f]+|0b[01]+|[0-9a-f]{1,8}h)$/i;
// Component values ("100k", "4.7kΩ", "2R2", "4K7", "10uF", "100nF") are values, not parts.
const COMPONENT_VALUE_RE = /^\d+(?:[.,]\d+)?(?:[kKMGmunpµμ]|meg)?(?:Ω|ohms?|F|H|Hz)?$|^\d+[RKkM]\d+$|^\d+(?:[.,]\d+)?[munpµμ]?[FH]$/;

function pushPartToken(found, seen, token, max) {
  if (!isPartLikeToken(token)) return;
  if (PACKAGE_DESIGNATOR_RE.test(String(token || "").trim())) return;
  if (isStandardDesignator(token)) return;
  if (NUMERIC_LITERAL_RE.test(String(token || "").trim()) || COMPONENT_VALUE_RE.test(String(token || "").trim())) return;
  const key = normalizePartKey(token);
  if (seen.has(key)) return;
  seen.add(key);
  found.push(token);
}

export function extractPartCandidates(text = "", { max = 6 } = {}) {
  const source = sanitizePartTypography(stripUrlsForPartExtraction(text));
  const found = [];
  const seen = new Set();

  for (const match of source.matchAll(PREFIXED_CATALOG_PART)) {
    pushPartToken(found, seen, match[1], max);
    if (found.length >= max) break;
  }

  for (const match of found.length >= max ? [] : source.matchAll(TOKEN_PATTERN)) {
    pushPartToken(found, seen, match[0], max);
    const glued = splitGluedSearchVerbToken(match[0]);
    if (glued) pushPartToken(found, seen, glued, max);
    if (found.length >= max) break;
  }
  if (found.length < max) {
    for (const match of source.matchAll(DIGIT_LED_TOKEN_PATTERN)) {
      pushPartToken(found, seen, match[0], max);
      if (found.length >= max) break;
    }
  }

  return dropPartCandidatesContainedInLongerMpns(
    found.filter((p) => !(SHORT_PACKAGE_CODE_RE.test(p) && textCallsTokenPackage(source, p)))
  ).slice(0, max);
}

/** Drop digit-led suffix tokens (e.g. 120DM/B inside AM27C010-120DM/B). */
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

/** "findstm32l151…" without a space — peel common search verbs off the MPN token. */
function splitGluedSearchVerbToken(token = "") {
  const raw = String(token || "").trim();
  const m = /^(?:find|search|lookup|locate|show|get|need|want)([A-Za-z0-9].+)$/i.exec(raw);
  if (!m?.[1]) return "";
  const rest = m[1].replace(/[?.!,]+$/, "").trim();
  return isPartLikeToken(rest) ? rest : "";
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

const BACK_REFERENCE_RE =
  /\b(?:this|that|the same|my)\s+(?:exact\s+)?(?:part|device|chip|ic|regulator|controller|timer|converter|driver|sensor|reference|transceiver|design|circuit|one)\b|\b(?:it|its|it's)\b/i;

/**
 * True when a follow-up names `part` only as a component or a comparison point for the
 * part already under discussion: "which catch diode - can I use a 1N5400?", "compared
 * with the L version and with the TPS25944", "How is the UC3845 different?". Such a
 * part must not become (and stay) the active part: LM2596 follow-ups were answered from
 * a 1N5400 datasheet. Only meaningful when the thread already has a part; a switch
 * ("… instead", "what about X") is not secondary.
 */
export function isSecondaryPartMention(text = "", part = "") {
  const t = sanitizePartTypography(String(text || ""));
  const p = String(part || "").trim();
  if (!t || !p) return false;
  if (/\binstead\b|\bwhat about\b|\bswitch(?:ing)? to\b|\breplace (?:it|this)\b/i.test(t)) return false;
  const esc = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const before = `(?:use|using|with|pair(?:ed)? with|add|compared (?:with|to)|versus|vs\\.?|than|or)\\s+(?:a|an|the|one)?\\s*`;
  if (new RegExp(`\\b${before}${esc}(?![A-Za-z0-9])`, "i").test(t) && BACK_REFERENCE_RE.test(t.replace(new RegExp(esc, "gi"), " "))) return true;
  if (new RegExp(`\\b(?:can|could|should|may)\\s+I\\s+use\\s+(?:a|an|the)?\\s*${esc}(?![A-Za-z0-9])`, "i").test(t)) return true;
  if (new RegExp(`\\bhow\\s+(?:is|does|do)\\s+(?:the\\s+)?${esc}(?![A-Za-z0-9])[^?.]{0,40}\\b(?:differ|different|compare)`, "i").test(t)) return true;
  return false;
}

/**
 * Parts a user message is ABOUT: its named parts minus secondary mentions. With
 * `hasPriorPart` false (first part of the thread) every named part counts.
 */
export function extractSubjectPartCandidates(text = "", { max = 6, hasPriorPart = false } = {}) {
  const parts = extractPartCandidates(text, { max });
  if (!hasPriorPart) return parts;
  return parts.filter((p) => !isSecondaryPartMention(text, p));
}

/** Part number in "specs of …" / "details for …" when token rules miss unicode or digit-led OPNs. */
export function extractRequestedCatalogPart(query = "") {
  const source = sanitizePartTypography(query);
  const aboutPart = source.match(/\btell me about\s+([A-Za-z0-9][A-Za-z0-9\-/]+)/i);
  if (aboutPart?.[1]) {
    const candidate = catalogPartFromCapture(aboutPart[1]);
    if (candidate) return candidate;
  }

  const [fromTokens] = extractPartCandidates(source, { max: 1 });
  if (fromTokens) return fromTokens;

  const findPart = source.match(
    /\b(?:find|search|lookup|locate|show|get)\s+([A-Za-z0-9][A-Za-z0-9\-/]+)/i
  );
  if (findPart?.[1]) {
    const candidate = findPart[1].replace(/[?.!,]+$/, "").trim();
    if (isPartLikeToken(candidate)) return candidate;
  }

  const specOf = source.match(
    /\b(?:spec(?:ification)?s?|details?|info(?:rmation)?|data)\s+(?:of|for|on)\s+([A-Za-z0-9][A-Za-z0-9\-/]+)/i
  );
  if (specOf?.[1]) {
    const candidate = catalogPartFromCapture(specOf[1]);
    if (candidate) return candidate;
  }

  const partLabel = source.match(/\b(?:part|mpn|opn|sku)\s+#?\s*([A-Za-z0-9][A-Za-z0-9\-/]+)/i);
  if (partLabel?.[1]) {
    const candidate = partLabel[1].replace(/[?.!,]+$/, "").trim();
    if (isPartLikeToken(candidate)) return candidate;
  }

  return "";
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

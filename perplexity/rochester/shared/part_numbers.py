"""Vendor-neutral part / program identifiers (port of server/shared/partNumbers.js).

NB6L295MMNTXG, STM32L151VCT6TR, TLS360 … The Rochester helpers in grounded_answer_finalize only
know LCM/LPP/NCF shapes, so distributor catalogues need a generic reader.
"""
from __future__ import annotations

from ..util.jsre import escape, find_all, match_all, replace, rx, search, test

# Compliance references read like part numbers but never identify a product.
STANDARD_TOKEN = rx(r"^(iec|iso|mil|aec|jedec|ansi|ieee|eccn|astm|ipc|csa|vde|nist)(std|prf|spec|q)?\d[\d\-:.]*$", "i")
# "en"/"ul" also prefix real parts, so only the bare standard number counts.
AMBIGUOUS_STANDARD_TOKEN = rx(r"^(en|ul|din|jis)\d{4,6}(-\d+)?$", "i")

NON_PART_TOKENS = {
    "tls360",
    "as6496", "as6081", "as6171", "as6174", "as5553", "as5553a", "as5553b",
    "as9100", "as9100d", "as9120", "as9120a", "as9120b", "iatf16949",
    "covid19", "base64", "sha256", "utf8", "mp3", "mp4", "h264", "h265", "x86", "arm64", "ipv4", "ipv6",
}

TOKEN_PATTERN = rx(r"\b[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+[A-Za-z0-9]*)*\b", "g")
DIGIT_LED_TOKEN_PATTERN = rx(r"\b\d+[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+[A-Za-z0-9]*)*\b", "g")
PREFIXED_CATALOG_PART = rx(r"\b(5962-\d[A-Za-z0-9-]+|3B47-[A-Za-z0-9-]+|5962-\d{7}[A-Za-z0-9]+)\b", "gi")
UNICODE_DASH_RE = rx(r"[‐-―−﹘﹣－]", "g")

_JEDEC_RE = rx(
    r"^(?:[A-Z]{0,3})?(?:PQFP|TQFP|LQFP|VQFP|MQFP|HQFP|QFP|QFN|VQFN|WQFN|DFN|WSON|SOIC|TSSOP|SSOP|MSOP|QSOP|SOP|BGA|FBGA|PBGA|LFBGA|TFBGA|UBGA|DIP|PDIP|CDIP|PLCC|CLCC)[-_]?\d{1,4}(?:[-/][A-Z0-9]{1,6})?$",
    "i",
)


def is_jedec_package_token(token: str = "") -> bool:
    """JEDEC / catalogue package codes (PQFP132, TQFP64): not orderable MPNs."""
    raw = str(token or "").strip()
    if not raw or len(raw) < 4 or len(raw) > 18:
        return False
    return test(_JEDEC_RE, raw)


def sanitize_part_typography(text: str = "") -> str:
    """Normalize typography so catalogue tokens match (3B47‑B‑11 → 3B47-B-11)."""
    out = replace(str(text or ""), UNICODE_DASH_RE, "-", "g")
    return replace(out, r"\s+", " ", "g").strip()


def is_part_like_token(token: str = "") -> bool:
    raw = str(token)
    max_len = 48 if test(r"^ROCHESTER-TEST-", raw, "i") else 28
    if len(raw) < 4 or len(raw) > max_len:
        return False
    compact = replace(raw, r"[-/]", "", "g")
    # "10 Hz-10 kHz" is a frequency band, not a part.
    if test(r"^[kmg]?hz[-/]?\d", raw, "i"):
        return False
    # A value with a unit ("600V", "3.3V", "100mA", "48VDC", "2.4GHz") is a requirement.
    if test(r"^\d+(?:\.\d+)?(?:[kmuµnp]?(?:v|a|w|hz|f|h|ohms?)|vac|vdc|db|dbm|ppm)$", compact, "i"):
        return False
    digits = len(find_all(r"\d", compact, "g"))
    letters = len(find_all(r"[A-Za-z]", compact, "g"))
    if digits < 2:
        return False
    if letters < 2 and not test(r"^\d", raw):
        return False
    if letters < 1 and test(r"^\d", raw):
        return False
    lower = compact.lower()
    if lower in NON_PART_TOKENS:
        return False
    # Family wildcards ("ADSP-21xx", "74HCxx", "LM78xx") name a family, not an orderable part.
    if test(r"\dx{2,}$", compact, "i") or (
        test(r"[a-z]x{2,}\d*$", compact, "i") and test(r"\d", replace(compact, r"x+\d*$", "", "i"))
    ):
        return False
    if test(STANDARD_TOKEN, lower):
        return False
    if test(AMBIGUOUS_STANDARD_TOKEN, lower):
        return False
    if is_jedec_package_token(raw):
        return False
    if test(r"^(?:com\/)?part\/", raw, "i"):
        return False
    # CDN/DAM asset ids in PDF URLs (widen …/mvjd1j55ya/): not manufacturer OPNs.
    if not test(r"^5962-|^3B47-|^ROCHESTER-TEST-", raw, "i"):
        upper = len(find_all(r"[A-Z]", raw, "g"))
        if upper < 2 and len(raw) >= 8 and test(r"[a-z].*\d|\d.*[a-z]", compact, "i"):
            return False
    # A product code carries digits past the leading letters ("lcm300"), unlike "step2".
    return test(r"\d", raw[1:])


def strip_urls_for_part_extraction(text: str = "") -> str:
    """Remove URLs before tokenizing so path segments are not treated as MPNs."""
    out = replace(str(text or ""), r"https?:\/\/[^\s)\]>]+", " ", "gi")
    out = replace(out, r"\[[^\]]*\]\([^)]+\)", " ", "g")
    return replace(out, r"\s+", " ", "g").strip()


def prefer_part_candidate(candidates=None, prefer_parts=None) -> str:
    """Prefer parts the user named in-thread over longer accidental tokens from assistant URLs."""
    lst = [c for c in (candidates or []) if c]
    if not lst:
        return ""
    prefer = {normalize_part_key(p) for p in (prefer_parts or []) if normalize_part_key(p)}
    ranked = sorted(lst, key=lambda p: (0 if normalize_part_key(p) in prefer else 1, -len(normalize_part_key(p))))
    return ranked[0] if ranked else ""


def sanitize_display_mpn(token: str = "") -> str:
    """Strip catalogue URL path junk so UI shows TPS77533PWP, not com/part/TPS77533PWP."""
    raw = str(token or "").strip()
    if not raw:
        return ""
    raw = replace(raw, r"^https?:\/\/[^/]+\/", "", "i")
    raw = replace(raw, r"^www\.", "", "i")
    tail = search(r"(?:^|\/)part\/([^/?#\s]+)$", raw, "i")
    if tail and tail.group(1):
        raw = tail.group(1)
    raw = replace(raw, r"^(?:com\/)?part\/", "", "i")
    sf = search(r"^01t[\w]+-(.+)$", raw, "i")
    if sf and sf.group(1) and is_part_like_token(sf.group(1)):
        return sf.group(1)
    if is_part_like_token(raw):
        return raw
    cands = extract_part_candidates(raw, max=1)
    if cands:
        return cands[0]
    return replace(raw, r"^(?:com\/)?part\/", "", "i").strip()


# Package designators are not part numbers ("available in TO-220 package").
PACKAGE_DESIGNATOR_RE = rx(
    r"^(?:TO|SOT|SOD|SC|DO|SMA|SMB|SMC|SO|SOIC|SOP|SSOP|TSSOP|HTSSOP|MSOP|VSSOP|QSOP|SON|VSON|WSON|HVSON|DIP|PDIP|CDIP|SDIP|POWERDIP|POWERSO|HSOP|PLCC|QFN|VQFN|DFN|QFP|LQFP|TQFP|BGA|LGA|CSP|WLCSP|DPAK|D2PAK|TSOP|TSOT|CERDIP|LCC|CLCC|SIP|ZIP)-?\d{1,3}[A-Z]{0,3}(?:-\d{1,3})?$",
    "i",
)
# Vendor package codes with a pin count (TI "DBQ-16") are packages only when the text says so.
SHORT_PACKAGE_CODE_RE = rx(r"^[A-Z]{1,4}-\d{1,3}$", "i")


def _text_calls_token_package(source: str = "", token: str = "") -> bool:
    t = escape(str(token))
    return test(
        rf"{t}\W{{0,6}}(?:\(\s*\d{{1,3}}[- ]?(?:pin|lead|ball)|package|pkg)|\b(?:package|pkg)\W{{0,6}}{t}\b",
        source,
        "i",
    )


def is_package_code_in_text(token: str = "", text: str = "") -> bool:
    t = str(token or "").strip()
    if not t:
        return False
    if test(PACKAGE_DESIGNATOR_RE, t):
        return True
    return test(SHORT_PACKAGE_CODE_RE, t) and _text_calls_token_package(sanitize_part_typography(str(text or "")), t)


STANDARD_DESIGNATOR_RE = rx(
    r"^(?:(?:EIA|TIA|EIA\/TIA|ANSI\/TIA)[-/]?)?RS-?\d{3}[A-Z]?$|^(?:EIA|TIA)-?\d{3}[A-Z]?$|^AEC-?Q\d{3}[A-Z]?$|^(?:IEC|EN|ISO|IPC|UL|CISPR)-?\d{2,5}(?:-\d{1,3})*$|^JESD\d{1,3}[A-Z]?(?:-[A-Z0-9]+)?$|^MIL-(?:STD|PRF)-\d+[A-Z]?$",
    "i",
)


def is_standard_designator(token: str = "") -> bool:
    t = str(token or "").strip()
    if test(STANDARD_DESIGNATOR_RE, t):
        return True
    pieces = [p.strip() for p in t.split("/") if p.strip()]
    return len(pieces) > 1 and all(test(STANDARD_DESIGNATOR_RE, p) for p in pieces)


# Register values / addresses ("0xF380", "0b1010", "3Fh") are not parts.
NUMERIC_LITERAL_RE = rx(r"^(?:0x[0-9a-f]+|0b[01]+|[0-9a-f]{1,8}h)$", "i")
# Component values ("100k", "4.7kΩ", "2R2", "4K7", "10uF", "100nF") are values, not parts.
COMPONENT_VALUE_RE = rx(r"^\d+(?:[.,]\d+)?(?:[kKMGmunpµμ]|meg)?(?:Ω|ohms?|F|H|Hz)?$|^\d+[RKkM]\d+$|^\d+(?:[.,]\d+)?[munpµμ]?[FH]$")
# Pin / bit ranges ("A2-A0", "D7-D0", "B15-B13", "VID4-VID0", "P1.0-P1.7") name pins or bits, not parts.
PIN_RANGE_RE = rx(r"^([A-Z]{1,4})(\d{1,2})[-–−:/]\1(\d{1,2})$", "i")


def _push_part_token(found: list, seen: set, token: str) -> None:
    if not is_part_like_token(token):
        return
    t = str(token or "").strip()
    if test(PACKAGE_DESIGNATOR_RE, t):
        return
    if is_standard_designator(token):
        return
    if test(NUMERIC_LITERAL_RE, t) or test(PIN_RANGE_RE, t) or test(COMPONENT_VALUE_RE, t):
        return
    key = normalize_part_key(token)
    if key in seen:
        return
    seen.add(key)
    found.append(token)


def extract_part_candidates(text: str = "", *, max: int = 6) -> list[str]:  # noqa: A002 — mirrors JS option
    source = sanitize_part_typography(strip_urls_for_part_extraction(text))
    found: list[str] = []
    seen: set[str] = set()
    for m in match_all(PREFIXED_CATALOG_PART, source):
        _push_part_token(found, seen, m.group(1))
        if len(found) >= max:
            break
    if len(found) < max:
        for m in match_all(TOKEN_PATTERN, source):
            _push_part_token(found, seen, m.group(0))
            glued = _split_glued_search_verb_token(m.group(0))
            if glued:
                _push_part_token(found, seen, glued)
            if len(found) >= max:
                break
    if len(found) < max:
        for m in match_all(DIGIT_LED_TOKEN_PATTERN, source):
            _push_part_token(found, seen, m.group(0))
            if len(found) >= max:
                break
    kept = [p for p in found if not (test(SHORT_PACKAGE_CODE_RE, p) and _text_calls_token_package(source, p))]
    return drop_part_candidates_contained_in_longer_mpns(kept)[:max]


def drop_part_candidates_contained_in_longer_mpns(candidates=None) -> list[str]:
    """Drop digit-led suffix tokens (e.g. 120DM/B inside AM27C010-120DM/B)."""
    lst = list(candidates or [])
    keyed = [(p, normalize_part_key(p)) for p in lst]
    out = []
    for i, (part, key) in enumerate(keyed):
        drop = any(
            j != i and len(ok) > len(key) and len(key) >= 4 and key in ok for j, (_, ok) in enumerate(keyed)
        )
        if not drop:
            out.append(part)
    return out


def _split_glued_search_verb_token(token: str = "") -> str:
    """"findstm32l151…" without a space: peel common search verbs off the MPN token."""
    raw = str(token or "").strip()
    m = search(r"^(?:find|search|lookup|locate|show|get|need|want)([A-Za-z0-9].+)$", raw, "i")
    if not m or not m.group(1):
        return ""
    rest = replace(m.group(1), r"[?.!,]+$", "").strip()
    return rest if is_part_like_token(rest) else ""


NON_MPN_CAPTURE_WORDS = {"this", "that", "it", "its", "the", "same", "part", "product", "device", "chip", "one"}


def _catalog_part_from_capture(raw: str = "") -> str:
    candidate = replace(str(raw or ""), r"[?.!,]+$", "").strip()
    if len(candidate) < 4:
        return ""
    if candidate.lower() in NON_MPN_CAPTURE_WORDS:
        return ""
    return candidate if is_part_like_token(candidate) else ""


BACK_REFERENCE_RE = rx(
    r"\b(?:this|that|the same|my)\s+(?:exact\s+)?(?:part|device|chip|ic|regulator|controller|timer|converter|driver|sensor|reference|transceiver|design|circuit|one)\b|\b(?:it|its|it's)\b",
    "i",
)


def is_secondary_part_mention(text: str = "", part: str = "") -> bool:
    """True when a follow-up names `part` only as a component / comparison point for the part
    already under discussion ("can I use a 1N5400?", "How is the UC3845 different?")."""
    t = sanitize_part_typography(str(text or ""))
    p = str(part or "").strip()
    if not t or not p:
        return False
    if test(r"\binstead\b|\bwhat about\b|\bswitch(?:ing)? to\b|\breplace (?:it|this)\b", t, "i"):
        return False
    esc = escape(p)
    before = r"(?:use|using|with|pair(?:ed)? with|add|compared (?:with|to)|versus|vs\.?|than|or)\s+(?:a|an|the|one)?\s*"
    if test(rf"\b{before}{esc}(?![A-Za-z0-9])", t, "i") and test(BACK_REFERENCE_RE, replace(t, esc, " ", "gi")):
        return True
    if test(rf"\b(?:can|could|should|may)\s+I\s+use\s+(?:a|an|the)?\s*{esc}(?![A-Za-z0-9])", t, "i"):
        return True
    # "the datasheet link says TLV431A-Q1" / "the PDF is titled X": the user quotes a document label, not a new subject.
    if test(rf"\b(?:datasheet|data\s*sheet|link|pdf|sheet|document|title|header)\s+(?:\w+\s+){{0,2}}(?:says|shows|reads|lists|names|is\s+(?:titled|labell?ed|for))\s+(?:the\s+)?{esc}(?![A-Za-z0-9])", t, "i"):
        return True
    if test(rf"\bhow\s+(?:is|does|do)\s+(?:the\s+)?{esc}(?![A-Za-z0-9])[^?.]{{0,40}}\b(?:differ|different|compare)", t, "i"):
        return True
    return False


def extract_subject_part_candidates(text: str = "", *, max: int = 6, has_prior_part: bool = False) -> list[str]:  # noqa: A002
    parts = extract_part_candidates(text, max=max)
    if not has_prior_part:
        return parts
    return [p for p in parts if not is_secondary_part_mention(text, p)]


def extract_requested_catalog_part(query: str = "") -> str:
    """Part number in "specs of …" / "details for …" when token rules miss unicode / digit-led OPNs."""
    source = sanitize_part_typography(query)
    about = search(r"\btell me about\s+([A-Za-z0-9][A-Za-z0-9\-/]+)", source, "i")
    if about and about.group(1):
        c = _catalog_part_from_capture(about.group(1))
        if c:
            return c
    from_tokens = extract_part_candidates(source, max=1)
    if from_tokens:
        return from_tokens[0]
    find = search(r"\b(?:find|search|lookup|locate|show|get)\s+([A-Za-z0-9][A-Za-z0-9\-/]+)", source, "i")
    if find and find.group(1):
        c = replace(find.group(1), r"[?.!,]+$", "").strip()
        if is_part_like_token(c):
            return c
    spec_of = search(r"\b(?:spec(?:ification)?s?|details?|info(?:rmation)?|data)\s+(?:of|for|on)\s+([A-Za-z0-9][A-Za-z0-9\-/]+)", source, "i")
    if spec_of and spec_of.group(1):
        c = _catalog_part_from_capture(spec_of.group(1))
        if c:
            return c
    label = search(r"\b(?:part|mpn|opn|sku)\s+#?\s*([A-Za-z0-9][A-Za-z0-9\-/]+)", source, "i")
    if label and label.group(1):
        c = replace(label.group(1), r"[?.!,]+$", "").strip()
        if is_part_like_token(c):
            return c
    return ""


def normalize_part_key(token="") -> str:
    """JS String(token).toLowerCase().replace(/[-/\\s]/g, "")."""
    return replace(str("" if token is None else token).lower(), r"[-/\s]", "", "g")


def part_prefix_key(token: str = "") -> str:
    """Stable prefix: Rochester hosts RE_DSHEET_MC14007UBFELG-ROC.pdf for the MC14007UBDG page."""
    key = normalize_part_key(token)
    if len(key) <= 6:
        return key
    return key[: max(6, len(key) - 4)]


def text_mentions_part(text: str = "", token: str = "") -> bool:
    blob = normalize_part_key(text)
    if not blob:
        return False
    key = normalize_part_key(token)
    if not key:
        return False
    return key in blob or part_prefix_key(key) in blob

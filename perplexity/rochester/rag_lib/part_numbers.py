"""Part-number helpers of the ingest / Milvus-search library (port of pipeline/src/rag/partNumbers.js).

Not the same rules as rochester.shared.part_numbers (the chat server's reader): this one is
what searchMilvus uses to pick the MPN filter and what the ingest used to fill `mpns`.
"""
from __future__ import annotations

import json

from ..util.jsre import find_all, match_all, replace, rx, search, test

UNICODE_DASH_RE = rx(r"[‐-―−﹘﹣－]", "g")
TOKEN_PATTERN = rx(r"\b[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+)*\b", "g")
DIGIT_LED_TOKEN_PATTERN = rx(r"\b\d+[A-Za-z][A-Za-z0-9]*(?:[-/][A-Za-z0-9]+|(?<=\d)\.\d+)*\b", "g")
PREFIXED_CATALOG_PART = rx(r"\b(5962-\d[A-Za-z0-9-]+|3B47-[A-Za-z0-9-]+|5962-\d{7}[A-Za-z0-9]+)\b", "gi")


def sanitize_part_typography(text: str = "") -> str:
    out = replace(str(text or ""), UNICODE_DASH_RE, "-", "g")
    return replace(out, r"\s+", " ", "g").strip()


def normalize_part_key(token="") -> str:
    return replace(str("" if token is None else token).lower(), r"[-/\s]", "", "g")


def part_prefix_key(token: str = "") -> str:
    key = normalize_part_key(token)
    if len(key) <= 6:
        return key
    return key[: max(6, len(key) - 4)]


def core_part_key(token: str = "") -> str:
    """Stable stem for sibling detection (ADSP-2101 → adsp2101, not adsp21)."""
    key = normalize_part_key(token)
    m = search(r"^([a-z]{2,6}\d{3,5})", key)
    return m.group(1) if m else key[:10]


def parts_same_catalog_variant(a: str = "", b: str = "") -> bool:
    ca, cb = core_part_key(a), core_part_key(b)
    if ca == cb:
        return True
    na, nb = normalize_part_key(a), normalize_part_key(b)
    if na == nb:
        return True
    return na.startswith(cb) or nb.startswith(ca)


def is_part_like_token(token: str = "") -> bool:
    raw = str(token)
    if len(raw) < 4 or len(raw) > 32:
        return False
    compact = replace(raw, r"[-/]", "", "g")
    digits = len(find_all(r"\d", compact, "g"))
    letters = len(find_all(r"[A-Za-z]", compact, "g"))
    if digits < 2:
        return False
    if letters < 2 and not test(r"^\d", raw):
        return False
    return test(r"\d", raw[1:])


def _push(found: list, seen: set, token: str) -> None:
    if not is_part_like_token(token):
        return
    key = normalize_part_key(token)
    if key in seen:
        return
    seen.add(key)
    found.append(token)


def extract_part_candidates(text: str = "", *, max: int = 6, keep_contained: bool = False) -> list[str]:  # noqa: A002
    """keep_contained: keep a token even when a longer token contains it (datasheet part lists:
    "STM32L151VC" reference and "STM32L151VCT6" orderable are BOTH documented parts)."""
    source = sanitize_part_typography(text)
    found: list[str] = []
    seen: set[str] = set()
    for m in match_all(PREFIXED_CATALOG_PART, source):
        _push(found, seen, m.group(1))
        if len(found) >= max:
            return found[:max]
    for m in match_all(TOKEN_PATTERN, source):
        _push(found, seen, m.group(0))
        if len(found) >= max:
            break
    if len(found) < max:
        for m in match_all(DIGIT_LED_TOKEN_PATTERN, source):
            _push(found, seen, m.group(0))
            if len(found) >= max:
                break
    return (found if keep_contained else drop_part_candidates_contained_in_longer_mpns(found))[:max]


def drop_part_candidates_contained_in_longer_mpns(candidates=None) -> list[str]:
    keyed = [(p, normalize_part_key(p)) for p in (candidates or [])]
    out = []
    for i, (part, key) in enumerate(keyed):
        if not any(j != i and len(ok) > len(key) and len(key) >= 4 and key in ok for j, (_, ok) in enumerate(keyed)):
            out.append(part)
    return out


NON_MPN_CAPTURE_WORDS = {"this", "that", "it", "its", "the", "same", "part", "product", "device", "chip", "one"}


def _catalog_part_from_capture(raw: str = "") -> str:
    candidate = replace(str(raw or ""), r"[?.!,]+$", "").strip()
    if len(candidate) < 4 or candidate.lower() in NON_MPN_CAPTURE_WORDS:
        return ""
    return candidate if is_part_like_token(candidate) else ""


def extract_requested_catalog_part(query: str = "") -> str:
    source = sanitize_part_typography(query)
    toks = extract_part_candidates(source, max=1)
    if toks:
        return toks[0]
    m = search(r"\b(?:spec(?:ification)?s?|details?|info(?:rmation)?|data)\s+(?:of|for|on)\s+([A-Za-z0-9][A-Za-z0-9\-/]+)", source, "i")
    if m and m.group(1):
        c = _catalog_part_from_capture(m.group(1))
        if c:
            return c
    return ""


def text_mentions_part(text: str = "", token: str = "") -> bool:
    blob = normalize_part_key(text)
    if not blob:
        return False
    key = normalize_part_key(token)
    if not key:
        return False
    if key in blob:
        return True
    # Prefix fallback keeps the core part number: a 6-char prefix alone made MC14538B match MC14536B.
    return part_prefix_key(key) in blob and core_part_key(key) in blob


def _same_part_prefix(a: str = "", b: str = "") -> bool:
    return part_prefix_key(a) == part_prefix_key(b) and core_part_key(a) == core_part_key(b)


def metadata_matches_part(meta: dict | None = None, requested: str = "") -> bool:
    """True when catalogue token matches primary MPN, series, or generic family field."""
    if not requested:
        return True
    meta = meta or {}
    fields = [meta.get(k) for k in ("productId", "productName", "productGeneric", "series", "datasheetName",
                                    "datasheetUrl", "fileName") if meta.get(k)]
    for f in fields:
        if text_mentions_part(f, requested) or text_mentions_part(requested, f):
            return True
        if _same_part_prefix(f, requested):
            return True
    related = meta.get("relatedProducts")
    if related:
        try:
            if isinstance(related, str):
                related = json.loads(related)
            if isinstance(related, list):
                for p in related:
                    if isinstance(p, dict) and text_mentions_part(p.get("productName") or "", requested):
                        return True
        except ValueError:
            pass
    return False

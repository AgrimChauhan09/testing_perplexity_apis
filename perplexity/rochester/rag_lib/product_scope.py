"""Product scope of datasheet chunks (ports of pipeline/src/rag/productScope.js and
pipeline/src/rag/retrieval/productContextFilter.js)."""
from __future__ import annotations

from ..util.jsre import rx, search, split, test
from .part_numbers import (core_part_key, extract_part_candidates, extract_requested_catalog_part, metadata_matches_part, normalize_part_key,
                           parts_same_catalog_variant, text_mentions_part)

# Parenthetical device lists: (ADSP-2101/2105/2111) or ADSP-2103/2162/2164
_PAREN_DEVICE_LIST = r"\(([A-Za-z]{1,6}[\-/][A-Za-z0-9]+(?:\s*[\/,]\s*[A-Za-z0-9\-\/]+)+)\)"
_SLASH_DEVICE_LIST = r"\b([A-Za-z]{2,}[\-/][A-Za-z0-9]+(?:\/[A-Za-z0-9\-]+){1,8})\b"


def resolve_query_part(query: str = "") -> str:
    return extract_requested_catalog_part(query) or (extract_part_candidates(query, max=1) or [""])[0]


def expand_grouped_part_list(raw: str = "") -> list[str]:
    base = str(raw or "").strip()
    if "/" not in base:
        return [base]
    m = search(r"^([A-Za-z]{2,}[\-/])(.+)$", base)
    if not m:
        return [base]
    prefix = m.group(1)
    return [s if "-" in s else f"{prefix}{s}" for s in (x.strip() for x in m.group(2).split("/")) if s]


def extract_named_parts_from_header(text: str = "") -> list[str]:
    source = str(text or "")[:800]
    found: dict[str, bool] = {}
    for m in rx(_PAREN_DEVICE_LIST, "gi").finditer(source):
        for p in expand_grouped_part_list("".join(m.group(1).split())):
            found[normalize_part_key(p)] = True
    for m in rx(_SLASH_DEVICE_LIST, "g").finditer(source):
        for p in expand_grouped_part_list(m.group(1)):
            if len(split(p, r"[-/]")) >= 2:
                found[normalize_part_key(p)] = True
    for p in extract_part_candidates(source, max=12):
        found[normalize_part_key(p)] = True
    return list(found)


def _part_family_key(token: str = "") -> str:
    key = normalize_part_key(token)
    m = search(r"^([a-z]{2,}\d{3,4})", key)
    return m.group(1) if m else key[:8]


def chunk_header_conflicts_with_part(chunk_text: str = "", section: str = "", requested: str = "") -> bool:
    """Reject chunks whose leading header scopes timing/spec tables to sibling parts only."""
    if not requested:
        return False
    head = f"{section}\n{str(chunk_text or '')[:600]}"
    cue = test(r"\b(?:SPECIFICATIONS|TIMING PARAMETERS|Clock Signals)\b", head, "i") or test(r"\([A-Za-z0-9\-\/]{8,}\)", head)
    for m in rx(_PAREN_DEVICE_LIST, "gi").finditer(head):
        expanded = expand_grouped_part_list("".join(m.group(1).split()))
        if len(expanded) < 2 or any(parts_same_catalog_variant(p, requested) for p in expanded):
            continue
        if all(_part_family_key(p).startswith(_part_family_key(requested)[:4]) for p in expanded) and cue:
            return True
    return False


def parse_scope_parts_metadata(meta=None) -> list[str]:
    raw = (meta or {}).get("scopeParts") or (meta or {}).get("scope_parts") or ""
    return [s.strip() for s in str(raw).split(",") if s.strip()] if raw else []


def chunk_scope_includes_part(meta=None, chunk_text: str = "", requested: str = "") -> bool:
    meta = meta or {}
    if not requested:
        return True
    scoped = parse_scope_parts_metadata(meta)
    if scoped:
        return any(text_mentions_part(p, requested) for p in scoped)
    if meta.get("sectionDeviceHeader") and text_mentions_part(meta["sectionDeviceHeader"], requested):
        return True
    return not chunk_header_conflicts_with_part(chunk_text, meta.get("section") or "", requested)


def chunk_conflicts_with_requested_part(hit=None, requested: str = "") -> bool:
    """True when chunk text/metadata clearly belongs to a different catalogue part than requested."""
    hit = hit or {}
    if not requested:
        return False
    text = hit.get("text") or ""
    md = hit.get("metadata") or {}
    section = hit.get("section") or md.get("section") or ""
    direct = (metadata_matches_part(md, requested) or text_mentions_part(text, requested)
              or text_mentions_part(md.get("productName") or hit.get("product") or "", requested)
              or text_mentions_part(md.get("sectionDeviceHeader") or "", requested)
              or text_mentions_part(md.get("scopeParts") or md.get("scope_parts") or "", requested))
    if not direct and not md.get("productName") and not hit.get("product"):
        return True
    if chunk_header_conflicts_with_part(text, section, requested):
        return True
    if not chunk_scope_includes_part(md, text, requested):
        return not (metadata_matches_part(md, requested) or text_mentions_part(text, requested))
    header_parts = extract_named_parts_from_header(f"{section}\n{text[:700]}")
    if header_parts:
        req_key = core_part_key(requested)
        siblings = all(core_part_key(p)[:4] == req_key[:4] for p in header_parts)
        if siblings and len(header_parts) <= 6 and not any(text_mentions_part(p, requested) for p in header_parts) \
                and test(r"\b(?:SPECIFICATION|TIMING|ELECTRICAL|CHARACTERISTIC)\b", section + text[:400], "i"):
            return True
    field = md.get("productName") or hit.get("product") or ""
    if field and not text_mentions_part(field, requested) and not metadata_matches_part(md, requested):
        fk, rk = core_part_key(field), core_part_key(requested)
        if len(fk) >= 5 and len(rk) >= 5 and fk != rk and not text_mentions_part(text, requested):
            return True
    if not metadata_matches_part(md, requested) and not text_mentions_part(text, requested):
        rk, bk = core_part_key(requested), core_part_key(md.get("productName") or hit.get("product") or "")
        if len(bk) >= 5 and len(rk) >= 5 and bk != rk and not text_mentions_part(f"{section}\n{text[:500]}", requested):
            return True
    return False


def score_product_scope_fit(hit=None, requested: str = "") -> int:
    hit = hit or {}
    if not requested:
        return 0
    md = hit.get("metadata") or {}
    score = 0
    if metadata_matches_part(md, requested):
        score += 3
    if text_mentions_part(hit.get("text") or "", requested):
        score += 2
    if text_mentions_part(md.get("productName") or "", requested):
        score += 2
    if chunk_scope_includes_part(md, hit.get("text") or "", requested):
        score += 1
    if chunk_conflicts_with_requested_part(hit, requested):
        score -= 8
    return score


def filter_results_for_product_scope(results=None, requested_part: str = "", strict: bool = True) -> list:
    """Drop cross-product chunks for exact part-number queries; keep a best-effort scoped set."""
    results = list(results or [])
    req = str(requested_part or "").strip()
    if not req or strict is False:
        return results
    kept = [h for h in results if not chunk_conflicts_with_requested_part(h, req)]
    if kept:
        return sorted(kept, key=lambda h: -score_product_scope_fit(h, req))
    meta = sorted([h for h in results if metadata_matches_part(h.get("metadata") or {}, req)], key=lambda h: -score_product_scope_fit(h, req))
    if meta:
        return meta
    rescored = sorted(((h, score_product_scope_fit(h, req)) for h in results), key=lambda x: -x[1])
    return [h for h, f in rescored if f > 0]

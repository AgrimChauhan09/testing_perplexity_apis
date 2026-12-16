"""Structured validation: sources, cross-part integrity, comparisons and phrasing.

Port of server/answer/rochesterEvidenceValidation.js.
"""
from __future__ import annotations

from ..catalog.catalog_filters import snippet_field
from ..shared.assistant_voice import NOT_VERIFIED_IN_SOURCES
from ..shared.part_numbers import extract_part_candidates, normalize_part_key, part_prefix_key
from ..util.jsre import escape, match_all, replace, rx, test
from .datasheet_url import (datasheet_url_matches_part, is_direct_datasheet_pdf_url, is_rochester_product_page_url,
                            sanitize_citation_url)

DATASHEET_DENIAL_RE = rx(r"\b(?:the )?datasheet (?:does not|doesn't|did not) specify\b", "gi")
UNSUPPORTED_COMPARE_RE = rx(r"\b(drop[- ]in|pin[- ]compatible|equivalent|same as|identical to|direct replacement for|interchangeable with)\b", "i")
RELATIONSHIP_SUBJECT_RE = rx(r"\b(?:parts?|devices?|chips?|ics?|replacements?|alternatives?|substitutes?|footprints?|pinouts?|packages?|sockets?|second[- ]source|cross[- ]reference)\b", "i")


def classify_rochester_source_kind(url: str = "", item=None) -> str:
    item = item or {}
    u = sanitize_citation_url(str(url or item.get("url") or item.get("link") or "").strip())
    if not u:
        return "unknown"
    if is_direct_datasheet_pdf_url(u):
        return "datasheet_pdf"
    if is_rochester_product_page_url(u) or item.get("officialCatalogRecord") or item.get("sourceType") == "catalog":
        return "product_page"
    return "datasheet_pdf" if test(r"\.pdf(\?|$)", u, "i") else "external"


def find_malformed_markdown_links(text: str = "") -> list[dict]:
    issues = []
    for m in match_all(r"\[[^\]]*\]\(([^)]*)\)", str(text or ""), "g"):
        href = str(m.group(1) or "").strip()
        if not href or not test(r"^https?:\/\/", href, "i"):
            issues.append({"href": href, "reason": "empty_or_non_http"})
        if test(r"[<>\"\s]", href):
            issues.append({"href": href, "reason": "invalid_characters"})
    return issues


def strip_malformed_markdown_links(text: str = "") -> str:
    out = replace(str(text or ""), r"\[[^\]]*\]\(\s*\)", lambda m: replace(m.group(0), r"\(\s*\)", "", ""), "g")

    def fix(m):
        u = str(m.group(1) or "").strip()
        if not u or not test(r"^https?:\/\/", u, "i") or test(r"[<>\"\s]", u):
            return replace(m.group(0), r"\]\([^)]*\)", "]", "")
        return m.group(0)

    return replace(out, r"\[[^\]]*\]\(([^)]*)\)", fix, "g")


def enforce_retrieval_gap_phrasing(text: str = "") -> str:
    out = DATASHEET_DENIAL_RE.sub(NOT_VERIFIED_IN_SOURCES, str(text or ""))
    out = replace(out, r"\bnot stated in the datasheet\.?", f"{NOT_VERIFIED_IN_SOURCES}.", "gi")
    return replace(out, r"\bnot specified in (?:the )?(?:available )?(?:data|documentation|records)\.?", f"{NOT_VERIFIED_IN_SOURCES}.", "gi")


def _mpn_from_row(row) -> str:
    row = row or {}
    return (str(row.get("listProductMpn") or "").strip() or snippet_field(row.get("snippet"), "Manufacturer OPN")
            or (extract_part_candidates(str(row.get("title") or ""), max=1) or [""])[0] or "")


def validate_search_result_source_integrity(results=None) -> dict:
    issues = []
    for row in results if isinstance(results, list) else []:
        mpn = _mpn_from_row(row)
        url = sanitize_citation_url(row.get("url") or row.get("link") or "")
        if not mpn or not url:
            continue
        if is_direct_datasheet_pdf_url(url) and not datasheet_url_matches_part(url, mpn):
            issues.append({"mpn": mpn, "url": url, "reason": "datasheet_url_part_mismatch"})
        if row.get("sourceType") == "datasheet" and is_rochester_product_page_url(url):
            issues.append({"mpn": mpn, "url": url, "reason": "product_page_marked_as_datasheet"})
    return {"ok": not issues, "issues": issues}


def detect_unsupported_relationship_claims(text: str = "", results=None) -> dict:
    if not UNSUPPORTED_COMPARE_RE.search(str(text or "")):
        return {"flagged": False, "reason": ""}
    blob = "\n".join(f"{r.get('title') or ''} {r.get('snippet') or ''}" for r in (results if isinstance(results, list) else [])).lower()
    explicit = (test(r"\b(equivalent|alternate|replacement|substitute|same part|drop-in|pin compatible)\b", blob, "i")
                or test(r"\bManufacturer OPN:.*\b(same|alternate|equivalent)\b", blob, "i"))
    if explicit:
        return {"flagged": False, "reason": ""}
    return {"flagged": True, "reason": "equivalence_or_compatibility_claim_without_record_evidence"}


def soften_unsupported_relationship_claims(text: str = "") -> str:
    out = []
    for line in str(text or "").split("\n"):
        if not UNSUPPORTED_COMPARE_RE.search(line) or (not extract_part_candidates(line, max=1) and not RELATIONSHIP_SUBJECT_RE.search(line)):
            out.append(line)
            continue
        out.append(UNSUPPORTED_COMPARE_RE.sub(lambda m: f"{m.group(0)} (compatibility must be verified from official documentation)", line, count=1))
    return "\n".join(out)


def detect_cross_part_field_leakage(answer_text: str = "", results=None) -> dict:
    text = str(answer_text or "")
    field_by = {}
    for row in results if isinstance(results, list) else []:
        mpn = _mpn_from_row(row)
        if not mpn:
            continue
        sn = row.get("snippet")
        field_by[normalize_part_key(mpn)] = {"mpn": mpn, "package": snippet_field(sn, "Package"),
                                             "manufacturer": snippet_field(sn, "Manufacturer"), "description": snippet_field(sn, "Description")}
    mentioned = extract_part_candidates(text, max=8)
    if len(mentioned) < 2:
        return {"ok": True, "issues": []}
    issues = []
    for mpn in mentioned:
        rec = field_by.get(normalize_part_key(mpn))
        if not rec or not rec["package"]:
            continue
        pkg = rec["package"].strip()
        if len(pkg) < 3:
            continue
        other = next((p for p in mentioned if normalize_part_key(p) != normalize_part_key(mpn)), None)
        if not other:
            continue
        orec = field_by.get(normalize_part_key(other))
        if not orec or not orec["package"] or normalize_part_key(orec["package"]) == normalize_part_key(pkg):
            continue
        if test(f"{part_prefix_key(mpn)}[\\s\\S]{{0,120}}\\*\\*Package:\\*\\*\\s*{escape(pkg)}", text, "i"):
            issues.append({"mpn": mpn, "other": other, "field": "Package", "reason": "possible_cross_part_attribute"})
    return {"ok": not issues, "issues": issues}


def apply_rochester_evidence_safeguards(text: str = "", search_results=None, user_query: str = "") -> str:
    results = search_results or []
    out = strip_malformed_markdown_links(enforce_retrieval_gap_phrasing(str(text or "")))
    rel = detect_unsupported_relationship_claims(out, results)
    server_classified = test(r"\|\s*(?:Rochester match status|Match class|Field\s*\|\s*Value)\s*\|", out, "i")
    if rel["flagged"] and not server_classified:
        out = soften_unsupported_relationship_claims(out)
    return out.strip()


def validate_retrieval_payload(results=None) -> dict:
    return validate_search_result_source_integrity(results)

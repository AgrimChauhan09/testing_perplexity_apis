"""Which evidence backend answers a turn, and whether rows satisfy that need
(port of server/rag/rochesterRetrievalSourceSelection.js)."""
from __future__ import annotations

from ..intent.claim_context import is_sourcing_documentation_follow_up
from ..intent.engineering_signals import mask_engineering_how_much
from ..intent.query_constraints import build_merged_parametric_user_query
from ..prompts.rochester_prompt import is_rochester_parametric_engineering_query
from ..rag_lib.query_router import classify_retrieval_query
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part
from ..util.jsre import test
from .policy_evidence import is_rochester_policy_only_turn

COMMERCE, DATASHEET_TECH, EXTERNAL_SOURCING = "commerce", "datasheet_tech", "external_sourcing"
EXTERNAL_LIFECYCLE, EXTERNAL_MANUFACTURER = "external_lifecycle", "external_manufacturer"
EXTERNAL_ALTERNATIVES, EXTERNAL_GENERAL, PARAMETRIC = "external_alternatives", "external_general", "parametric"
ROCHESTER_EVIDENCE_NEED = {"COMMERCE": COMMERCE, "DATASHEET_TECH": DATASHEET_TECH, "EXTERNAL_SOURCING": EXTERNAL_SOURCING,
                           "EXTERNAL_LIFECYCLE": EXTERNAL_LIFECYCLE, "EXTERNAL_MANUFACTURER": EXTERNAL_MANUFACTURER,
                           "EXTERNAL_ALTERNATIVES": EXTERNAL_ALTERNATIVES, "EXTERNAL_GENERAL": EXTERNAL_GENERAL, "PARAMETRIC": PARAMETRIC}

LIVE_COMMERCE_RE = r"\b(stock|inventory|in[- ]?stock|availability|unit price|pricing|priced|how much|\bcost\b|moq|quote|lead time)\b"
TECHNICAL_DOCUMENT_RE = r"\b(datasheet|data sheet|\bpdf\b|pinout|package|operating voltage|supply voltage|electrical characteristics|timing|specification)\b"
SOURCING_RE = (r"\b(not a broker|broker[- ]sourced|authorized(?:\s+source|\s+sourcing|\s+distribution)?|original manufacturer|oem(?:\s+part)?|"
               r"traceab(?:le|ility)|authentic(?:ity)?|counterfeit|grey market|gray market|franchised|direct from (?:the )?manufacturer)\b")
LIFECYCLE_RE = r"\b(obsolete|obsolescence|discontinued|eol|end[- ]of[- ]life|lifecycle|nrnd|last time buy|ltb|active status|production status)\b"
MANUFACTURER_ID_RE = r"\b(who makes|who manufactures|which manufacturer|manufacturer of|made by|brand (?:is|for)|original equipment)\b"
ALTERNATIVES_RE = r"\b(alternative|substitute|replacement|cross[- ]ref|pin[- ]compatible|drop[- ]in|equivalent part|similar part)\b"
PRONOUN_RE = r"\b(this|that|it|these|those|the same)\b"


def _active_part(q="", topic_hint=""):
    q = str(q or "").strip()
    return str(topic_hint or "").strip() or extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0] or ""


def _merged(q, messages):
    return build_merged_parametric_user_query(messages, q) or str(q or "")


def classify_rochester_evidence_need(user_query: str = "", topic_hint: str = "", messages=None):
    messages = messages or []
    q = str(user_query or "").strip()
    if not q:
        return None
    if test(LIVE_COMMERCE_RE, mask_engineering_how_much(q), "i") and not test(r"\bhow does\b", q, "i"):
        if _active_part(q, topic_hint) or test(PRONOUN_RE, q, "i"):
            return {"need": COMMERCE, "kind": "commercial", "reason": "live_pricing_inventory"}
    if is_rochester_parametric_engineering_query(q) or is_rochester_parametric_engineering_query(_merged(q, messages)):
        return {"need": PARAMETRIC, "kind": "parametric", "reason": "parametric_engineering"}
    if test(TECHNICAL_DOCUMENT_RE, q, "i") and not test(SOURCING_RE, q, "i") and not test(LIFECYCLE_RE, q, "i"):
        return {"need": DATASHEET_TECH, "kind": "product", "reason": "technical_documentation"}
    part = _active_part(q, topic_hint)
    sourcing_fu = is_sourcing_documentation_follow_up(q, messages)
    doc_fu = bool(part and test(r"\b(document(?:ation|s)?|proof|evidence|certificate|coc|traceability|lot(?:\s+code)?|date code|packing|reel)\b", q, "i")
                  and test(r"\b(that|this|it|part|previous|above)\b", q, "i") and not test(SOURCING_RE, q, "i") and not sourcing_fu)
    if doc_fu:
        return {"need": DATASHEET_TECH, "kind": "product_documentation", "reason": "active_part_documentation_follow_up"}
    if ((is_rochester_policy_only_turn(q, topic_hint, messages) and not doc_fu) or test(SOURCING_RE, q, "i")
            or (test(SOURCING_RE, _merged(q, messages), "i") and part) or (sourcing_fu and part)):
        return {"need": EXTERNAL_SOURCING, "kind": "sourcing_documentation" if sourcing_fu else "service_policy",
                "reason": "authorized_vs_broker_or_sourcing"}
    if test(LIFECYCLE_RE, q, "i") or (test(LIFECYCLE_RE, _merged(q, messages), "i") and part):
        return {"need": EXTERNAL_LIFECYCLE, "kind": "service_policy", "reason": "lifecycle_status"}
    if test(MANUFACTURER_ID_RE, q, "i") and (part or test(PRONOUN_RE, q, "i")):
        return {"need": EXTERNAL_MANUFACTURER, "kind": "product_identity", "reason": "manufacturer_identification"}
    if test(ALTERNATIVES_RE, q, "i"):
        return {"need": EXTERNAL_ALTERNATIVES, "kind": "product_research", "reason": "alternatives_research"}
    if classify_retrieval_query(q)["route"] == "theory" and not part and not test(TECHNICAL_DOCUMENT_RE, q, "i"):
        return {"need": DATASHEET_TECH, "kind": "general_theory", "reason": "general_theory"}
    if part and (test(PRONOUN_RE, q, "i") or len(q) < 80):
        if test(r"\b(sourc|broker|authorized|lifecycle|obsolete|manufacturer)\b", q, "i"):
            return {"need": EXTERNAL_GENERAL, "kind": "service_policy", "reason": "short_part_follow_up_research"}
    return None


def _row_text(r):
    return f"{r.get('title') or ''} {r.get('snippet') or ''} {r.get('url') or ''}".lower()


def _has_catalog_manufacturer(rows):
    return any((r.get("officialCatalogRecord") or r.get("sourceType") == "catalog") and test(r"\bmanufacturer\b", _row_text(r), "i")
               and len(_row_text(r)) > 40 for r in rows)


def _has_sourcing(rows):
    return any(test(r"\bauthorized|not a broker|broker|franchised|traceab|original manufacturer|lifecycle|discontinu|obsolete|eol\b", _row_text(r), "i")
               and len(_row_text(r)) > 30 for r in rows)


def _has_technical(rows, part=""):
    ds = [r for r in rows if r.get("sourceType") == "datasheet" or r.get("officialTechnicalPdf")]
    if not ds:
        return False
    pk = str(part or "").lower()
    if pk:
        return any(pk[:min(len(pk), 8)] in _row_text(r) for r in ds)
    return any(test(r"\bvoltage|package|mhz|ma\b|operating|temperature|pin|specification\b", _row_text(r), "i")
               and not test(r"^amplifiers amplifier\.ti\.com", _row_text(r).strip(), "i") for r in ds)


def evidence_insufficient_for_need(evidence_need=None, search_results=None, user_query: str = "", topic_hint: str = "") -> bool:
    """True when existing rows cannot ground the classified need."""
    if not (evidence_need or {}).get("need"):
        return False
    rows = search_results if isinstance(search_results, list) else []
    part = _active_part(user_query, topic_hint)
    need = evidence_need["need"]
    if need == COMMERCE:
        return not any(r.get("officialCatalogRecord") or r.get("sourceType") == "catalog" for r in rows)
    if need in (DATASHEET_TECH, PARAMETRIC):
        return not _has_technical(rows, part)
    if need == EXTERNAL_MANUFACTURER:
        return not _has_catalog_manufacturer(rows) and not _has_sourcing(rows)
    if need in (EXTERNAL_SOURCING, EXTERNAL_LIFECYCLE, EXTERNAL_ALTERNATIVES, EXTERNAL_GENERAL):
        if any(r.get("ragPerplexityFallback") or r.get("sourceType") == "site_search" for r in rows):
            return False
        return not _has_sourcing(rows) and not any(r.get("sourceType") == "policy" for r in rows)
    return False


def resolve_preferred_retrieval_source(evidence_need=None) -> str:
    need = (evidence_need or {}).get("need")
    if not need or need in (PARAMETRIC, DATASHEET_TECH, EXTERNAL_MANUFACTURER):
        return "datasheet_rag"
    if need == COMMERCE:
        return "commerce"
    return "perplexity_research"

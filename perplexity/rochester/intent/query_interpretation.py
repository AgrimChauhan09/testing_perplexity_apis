"""Route each Rochester turn to its evidence backend (port of server/intent/rochesterQueryInterpretation.js):
site/policy search, datasheet RAG (Milvus), parametric RAG or the live commerce crawler."""
from __future__ import annotations

import os

from ..answer.deterministic_answers import is_rochester_catalog_lookup_query
from ..commerce.commerce_intent import product_list_count_from_query
from ..prompts.rochester_prompt import is_rochester_parametric_engineering_query
from ..rag.policy_evidence import is_rochester_policy_only_turn
from ..rag.retrieval_mode_context import resolve_rochester_retrieval_mode
from ..rag.retrieval_source_selection import (EXTERNAL_ALTERNATIVES, EXTERNAL_GENERAL, EXTERNAL_LIFECYCLE, EXTERNAL_MANUFACTURER,
                                              EXTERNAL_SOURCING, classify_rochester_evidence_need, evidence_insufficient_for_need)
from ..rag_lib.query_router import classify_retrieval_query
from ..shared.conversation_context import slice_messages_for_active_topic_window
from ..shared.conversation_entities import (collect_recommended_mpns_from_thread, is_compare_closest_matches_query,
                                            pending_commerce_quantity_awaiting_mpn)
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part, normalize_part_key
from ..util.jsre import replace, test
from .claim_context import is_sourcing_documentation_follow_up
from .engineering_signals import mask_engineering_how_much
from .intent_classifier import get_rochester_llm_intent, is_device_behaviour_misread_as_commerce, is_device_behaviour_misread_as_policy
from .product_memory import (is_prior_product_list_follow_up, is_procurement_quantity_follow_up, is_stock_or_price_follow_up,
                             requires_fresh_catalog_search)
from .query_constraints import build_merged_parametric_user_query

ROCHESTER_RETRIEVAL = {"TAVILY_WEB": "tavily_web", "PERPLEXITY_SITE_SEARCH": "perplexity_site_search", "PERPLEXITY_WEB": "perplexity_site_search",
                       "ROCHESTER_COMMERCE": "rochester_commerce", "DATASHEET_RAG": "datasheet_rag"}
PERPLEXITY_GROUNDED, DATASHEET_RAG, PARAMETRIC_RAG, COMMERCE_LIVE = "perplexity_grounded", "datasheet_rag", "parametric_rag", "commerce_live"
ROCHESTER_QUERY_ROUTE = {"PERPLEXITY_GROUNDED": PERPLEXITY_GROUNDED, "DATASHEET_RAG": DATASHEET_RAG, "PARAMETRIC_RAG": PARAMETRIC_RAG,
                         "COMMERCE_LIVE": COMMERCE_LIVE}


def is_rochester_datasheet_rag_mode(request_override: str = "") -> bool:
    return resolve_rochester_retrieval_mode(request_override) in ("datasheet_rag", "milvus_rag")


def _tavily_only() -> bool:
    return str(os.environ.get("ROCHESTER_RETRIEVAL_MODE") or "").strip().lower() == "tavily_only"


THEORY_RE = r"\b(how does|how do|how can|what is|what are|what's|why |explain|describe|tell me about|difference between|compared to|versus)\b"
LIVE_COMMERCE_RE = (r"\b(stock|inventory|in[- ]?stock|out of stock|availability|available now|unit price|unit cost|pricing|priced|list price|moq|quote|"
                    r"rfq|how much|\bcost\b|cost per|lead[- ]?times?|allocate|market price|market pricing|distributor price|unit pricing|"
                    r"deliver(?:y|ed|ies)?|ship(?:s|ped|ping|ment|ments)?|dispatch(?:ed)?)\b")


def _live_commerce_ask(q="") -> bool:
    return test(LIVE_COMMERCE_RE, mask_engineering_how_much(q), "i")


PRONOUN_COMMERCE_RE = r"\b(its|their|this part|that part|the same part|this product|that product)\b"
SUPPORT_INFORMATIONAL_RE = (r"\b(help center|knowledge base|contact support|customer support|return policy|warranty|password reset|how do i (?:upload|order|register)|"
                            r"portal help|sales team|corporate policies|upload (?:a |my |our )?(?:list|bom|file|spreadsheet|excel|csv)|bulk (?:upload|search|quote|order)|"
                            r"product list|parts? list|shortfalls?|(?:lines?|items?) (?:that )?(?:cannot|can't|could not) be (?:filled|fulfilled|supplied)|partial(?:ly)? fill\w*)\b")
BARE_REFERRING_FOLLOW_UP_RE = (r"^(?:(?:and|so|ok(?:ay)?|then)[,\s]+)?(?:what else|anything else|what (?:other )?(?:info(?:rmation)?|details?)|what do you need|"
                               r"how (?:do|can) (?:i|we) (?:confirm|proceed|request|do) (?:that|this|it)|can you confirm (?:that|this|it)|is that (?:possible|confirmed|guaranteed)|"
                               r"how long (?:would|will) (?:that|it) take)\b[^?]{0,80}\??$")
TECHNICAL_DOCUMENT_RE = (r"\b(datasheet|data sheet|\bpdf\b|pinout|package|operating voltage|supply voltage|dropout|rds\(?on\)?|electrical characteristics|timing|"
                         r"temperature rating|specification)\b")
DOCUMENTATION_FOLLOW_UP_RE = r"\b(document(?:ation|s)?|proof|evidence|certificate|coc|traceability|lot(?:\s+code)?|date code|packing|reel)\b"
REFERENCE_FOLLOW_UP_RE = r"\b(that|this|it|previous|above|item|part|product)\b"


def _prior_user_turn(messages, current=""):
    users = [str(m.get("content") or "").strip() for m in (messages or []) if (m or {}).get("role") == "user"]
    if users and users[-1] == str(current or "").strip():
        users.pop()
    return users[-1] if users else ""


def _first(q):
    return (extract_part_candidates(q, max=1) or [""])[0]


def classify_rochester_informational_kind(user_query: str = "", topic_hint: str = "", messages=None):
    q = str(user_query or "").strip()
    if not q:
        return None
    if is_sourcing_documentation_follow_up(q, messages or []):
        return {"kind": "sourcing_documentation", "reason": "claim_documentation_follow_up"}
    if topic_hint and test(DOCUMENTATION_FOLLOW_UP_RE, q, "i") and test(REFERENCE_FOLLOW_UP_RE, q, "i"):
        return {"kind": "product_documentation", "reason": "active_part_documentation_follow_up"}
    if is_rochester_policy_only_turn(q, topic_hint, messages or []):
        return {"kind": "service_policy", "reason": "policy_or_lifecycle"}
    if test(SUPPORT_INFORMATIONAL_RE, q, "i") and not test(TECHNICAL_DOCUMENT_RE, q, "i"):
        return {"kind": "service_policy", "reason": "support_or_workflow"}
    routing = classify_retrieval_query(q)
    named = routing["detectedPart"] or extract_requested_catalog_part(q) or _first(q) or None
    if routing["route"] == "theory" and not named and not test(TECHNICAL_DOCUMENT_RE, q, "i"):
        return {"kind": "general_theory", "reason": "general_electronics_theory"}
    return None


def route_from_llm_intent(llm, q: str = "", topic_hint: str = "", messages=None):
    base = {"llmIntent": llm, "reason": f"llm_{llm.get('intent')}"}
    it = llm.get("intent")
    if it == "commerce":
        if is_device_behaviour_misread_as_commerce(llm, q, topic_hint):
            return {**base, "reason": "llm_commerce_device_behaviour", "route": DATASHEET_RAG, "kind": "product",
                    "evidenceNeed": classify_rochester_evidence_need(q, topic_hint, messages)}
        return {**base, "route": COMMERCE_LIVE, "kind": "commercial"}
    if it == "policy":
        if is_device_behaviour_misread_as_policy(llm, q, topic_hint):
            return {**base, "reason": "llm_policy_device_behaviour", "route": DATASHEET_RAG, "kind": "product",
                    "evidenceNeed": classify_rochester_evidence_need(q, topic_hint, messages)}
        return {**base, "route": PERPLEXITY_GROUNDED, "kind": "service_policy", "evidenceNeed": classify_rochester_evidence_need(q, topic_hint, messages)}
    if it == "parametric":
        return {**base, "route": PARAMETRIC_RAG, "kind": "parametric"}
    if it == "part_technical":
        return {**base, "route": DATASHEET_RAG, "kind": "product", "evidenceNeed": classify_rochester_evidence_need(q, topic_hint, messages)}
    if it == "general_theory":
        return {**base, "route": DATASHEET_RAG, "kind": "general_theory", "evidenceNeed": classify_rochester_evidence_need(q, topic_hint, messages)}
    return None


def interpret_rochester_query_route(user_query: str = "", messages=None, *, topic_hint: str = "", _inherited: bool = False,
                                    ignore_llm_intent: bool = False, llm_intent=None, **_):
    """Maps a user turn to product RAG, live commerce, parametric RAG or site search. `llm_intent` = the classifier result
    for this turn (Node reads it from its per-request cache)."""
    messages = messages or []
    q = str(user_query or "").strip()
    topic_hint = str(topic_hint or "").strip()
    if not q:
        return {"route": DATASHEET_RAG, "kind": None, "reason": "empty_query"}
    if not _inherited and not ignore_llm_intent:
        llm = llm_intent if llm_intent is not None else get_rochester_llm_intent(q, messages)
        routed = route_from_llm_intent(llm, q, topic_hint, messages) if llm else None
        if routed:
            return routed
    if is_rochester_catalog_lookup_query(q):
        return {"route": COMMERCE_LIVE, "kind": "availability", "reason": "catalog_part_lookup"}
    if (is_procurement_quantity_follow_up(q) or is_stock_or_price_follow_up(q)) and (topic_hint or _first(q)):
        return {"route": COMMERCE_LIVE, "kind": "quantity_pricing", "reason": "procurement_follow_up"}
    if test(BARE_REFERRING_FOLLOW_UP_RE, q, "i") and not _first(q) and not _inherited:
        prev = _prior_user_turn(messages, q)
        if prev:
            pr = interpret_rochester_query_route(prev, messages, topic_hint=topic_hint, _inherited=True)
            if pr["route"] in (COMMERCE_LIVE, PERPLEXITY_GROUNDED):
                return {**pr, "reason": f"follow_up_of_{pr['reason']}"}
    if _live_commerce_ask(q) and not test(THEORY_RE, q, "i") and not is_rochester_policy_only_turn(q, topic_hint):
        named = extract_requested_catalog_part(q) or _first(q) or topic_hint
        if named or test(PRONOUN_COMMERCE_RE, q, "i"):
            return {"route": COMMERCE_LIVE, "kind": "commercial", "reason": "live_stock_or_pricing"}
    merged = build_merged_parametric_user_query(messages, q)
    if (is_compare_closest_matches_query(q) and not _first(q) and merged and merged != q
            and is_rochester_parametric_engineering_query(replace(merged, r"\bcompare\b", " ", "gi"))):
        return {"route": PARAMETRIC_RAG, "kind": "parametric", "reason": "compare_closest_matches"}
    if is_rochester_parametric_engineering_query(q) or (merged and merged != q and is_rochester_parametric_engineering_query(merged)):
        return {"route": PARAMETRIC_RAG, "kind": "parametric", "reason": "parametric_engineering"}
    need = classify_rochester_evidence_need(q, topic_hint, messages)
    if need and need["need"] in (EXTERNAL_SOURCING, EXTERNAL_LIFECYCLE, EXTERNAL_ALTERNATIVES, EXTERNAL_GENERAL):
        return {"route": PERPLEXITY_GROUNDED, "kind": need["kind"], "reason": need["reason"], "evidenceNeed": need}
    info = classify_rochester_informational_kind(q, topic_hint, messages)
    if info and info["kind"] == "service_policy":
        return {"route": PERPLEXITY_GROUNDED, "kind": info["kind"], "reason": info["reason"], "evidenceNeed": need}
    if info:
        return {"route": DATASHEET_RAG, "kind": info["kind"], "reason": info["reason"], "evidenceNeed": need}
    if need and need["need"] == EXTERNAL_MANUFACTURER:
        return {"route": DATASHEET_RAG, "kind": need["kind"], "reason": need["reason"], "evidenceNeed": need}
    return {"route": DATASHEET_RAG, "kind": "product", "reason": "default_product_rag", "evidenceNeed": need}


def build_rochester_informational_search_query(user_query: str = "", query_route=None, topic_hint: str = "") -> str:
    q = str(user_query or "").strip()
    if not q:
        return q
    llm_q = str(((query_route or {}).get("llmIntent") or {}).get("siteQuery") or "").strip()
    if llm_q:
        return llm_q if test(r"rochester", llm_q, "i") else f"{llm_q} Rochester Electronics"
    part = str(_first(q) or topic_hint or "").strip()
    kind = (query_route or {}).get("kind")
    if kind in ("service_policy", "sourcing_documentation"):
        pre = f"{part} " if part and part.lower() not in q.lower() else ""
        return replace(f"{pre}{q} Rochester Electronics rocelec.com", r"\s+", " ", "g").strip()
    if kind == "product_documentation":
        if part and part.lower() not in q.lower():
            return f"{part} {q} Rochester Electronics rocelec.com"
        return replace(f"{q} Rochester Electronics rocelec.com", r"\s+", " ", "g").strip()
    return q


def _assistant_summaries(messages, max_turns=2, per=320):
    scoped = slice_messages_for_active_topic_window(messages or [])
    out = []
    for m in [m for m in scoped if (m or {}).get("role") == "assistant"][-max_turns:]:
        t = replace(replace(str(m.get("content") or ""), r"\n##\s*Related questions[\s\S]*$", "", "i"), r"\s+", " ", "g").strip()[:per]
        if t:
            out.append(f"Assistant said: {t}")
    return " ".join(out)


def build_rochester_rag_perplexity_fallback_query(user_query: str = "", messages=None, topic_hint: str = "") -> str:
    messages = messages or []
    q = str(user_query or "").strip()
    merged = build_merged_parametric_user_query(messages, q)
    out = merged if merged and len(merged) > len(q) + 8 else q
    ctx = _assistant_summaries(messages)
    rec = collect_recommended_mpns_from_thread(messages, 6)
    part = str(topic_hint or "").strip() or (rec[0] if rec else "") or _first(q) or ""
    if ctx and ctx[:40] not in out:
        out = f"{out} {ctx}".strip()
    if is_compare_closest_matches_query(q):
        out = replace(f"{merged or q} {q}", r"\s+", " ", "g").strip()
        if rec:
            out += f" Prior recommended parts: {', '.join(rec)}."
        out += " Compare the closest matching parts for these requirements, with datasheet specifications."
    elif part and part.lower() not in out.lower():
        out = f"{part} {out}"
    return replace(f"{out} Rochester Electronics rocelec.com component selection engineering", r"\s+", " ", "g").strip()[:1200]


def rows_have_datasheet_for_part(rows=None, part_key: str = "") -> bool:
    want = normalize_part_key(part_key)
    if not want:
        return True

    def same(k):
        n = normalize_part_key(k)
        return len(n) >= 4 and (n.startswith(want) or want.startswith(n))

    return any((r.get("sourceType") == "datasheet" or r.get("officialTechnicalPdf"))
               and any(k and same(k) for k in [r.get("listProductMpn"), *(r.get("partTokens") if isinstance(r.get("partTokens"), list) else [])])
               for r in rows or [])


def is_weak_rochester_datasheet_rag_evidence(search_results=None, rag_route: str = "", scope_validation=None, parametric_exact_matches=None,
                                             user_query: str = "", query_route=None, rag_theory_only_turn: bool = False, topic_hint: str = "",
                                             messages=None, evidence_need=None) -> bool:
    qr = query_route or {}
    if qr.get("route") in (PERPLEXITY_GROUNDED, COMMERCE_LIVE):
        return False
    need = evidence_need or qr.get("evidenceNeed") or classify_rochester_evidence_need(user_query, topic_hint, messages)
    rows = search_results if isinstance(search_results, list) else []
    if need and evidence_insufficient_for_need(need, rows, user_query, topic_hint):
        return True
    if any(r.get("ragPerplexityFallback") or r.get("sourceType") == "site_search" for r in rows):
        return False
    if parametric_exact_matches == 0:
        return True
    asked = normalize_part_key(topic_hint or _first(user_query) or "")
    if len(asked) >= 4 and not rows_have_datasheet_for_part(rows, asked):
        return True
    if rag_theory_only_turn and not rows:
        return True
    ds = [r for r in rows if r.get("sourceType") == "datasheet" or r.get("officialTechnicalPdf")]
    if str(rag_route or "").lower() == "theory" and not ds:
        return True
    if not rows:
        return True
    cat = [r for r in rows if r.get("officialCatalogRecord") or r.get("sourceType") == "catalog"]
    if not ds and not cat:
        return True
    if scope_validation and scope_validation.get("pass") is False:
        try:
            conflicts = int(float(scope_validation.get("conflictCount") or 0))
        except (TypeError, ValueError):
            conflicts = 0
        return not (len(ds) >= 1 and conflicts <= max(1, len(ds) // 2))
    if is_rochester_parametric_engineering_query(user_query) and parametric_exact_matches is None and not ds:
        return True
    return False


def perplexity_domain_filter_for_query_route(query_route=None, client_config=None):
    domains = list((client_config or {}).get("domains") or []) or ["rocelec.com"]
    if (query_route or {}).get("kind") == "general_theory":
        raw = str(os.environ.get("ROCHESTER_THEORY_SEARCH_DOMAINS") or "").strip()
        if not raw or raw.lower() in ("none", "off"):
            return None
        return [s.strip() for s in raw.split(",") if s.strip()]
    if "knowledge.rocelec.com" not in domains:
        domains.append("knowledge.rocelec.com")
    return domains


def dedupe_search_results_by_url(rows=None) -> list:
    seen, out = set(), []
    for r in rows or []:
        k = str(r.get("url") or r.get("link") or "").strip().lower()
        if k and k in seen:
            continue
        if k:
            seen.add(k)
        out.append(r)
    return out


def needs_live_commerce_evidence(user_query: str = "", messages=None, **opts) -> bool:
    q = str(user_query or "").strip()
    if not q:
        return False
    topic_hint = opts.get("topic_hint") or ""
    qr = interpret_rochester_query_route(user_query, messages, topic_hint=topic_hint, llm_intent=opts.get("llm_intent"))
    if qr["route"] == PERPLEXITY_GROUNDED:
        return False
    if qr["route"] == DATASHEET_RAG and is_rochester_datasheet_rag_mode() and qr.get("kind") == "product":
        return False
    if is_rochester_catalog_lookup_query(q) or is_procurement_quantity_follow_up(q):
        return True
    if is_stock_or_price_follow_up(q) and len(normalize_part_key(topic_hint)) >= 6:
        return True
    if is_rochester_datasheet_rag_mode():
        return qr["route"] == COMMERCE_LIVE
    if _tavily_only() or opts.get("skip_site_search"):
        return False
    if opts.get("catalog_list_continuation") and _live_commerce_ask(q):
        return True
    if is_prior_product_list_follow_up(q) and requires_fresh_catalog_search(q):
        return True
    pk = normalize_part_key(extract_requested_catalog_part(q) or _first(q) or "")
    tk = normalize_part_key(topic_hint)
    if _live_commerce_ask(q) and not test(THEORY_RE, q, "i"):
        return True
    if _live_commerce_ask(q) and (len(pk) >= 6 or len(tk) >= 6 or test(PRONOUN_COMMERCE_RE, q, "i")):
        return True
    return bool(opts.get("requires_fresh_catalog_search") and (len(pk) >= 6 or len(tk) >= 6))


def interpret_rochester_retrieval_strategy(user_query: str = "", messages=None, **opts) -> dict:
    messages = messages or []
    topic_hint = str(opts.get("topic_hint") or "").strip()
    qr = interpret_rochester_query_route(user_query, messages, topic_hint=topic_hint, llm_intent=opts.get("llm_intent"))

    def out(strategy, reason, supplement):
        return {"strategy": strategy, "reason": reason, "commerceSupplement": supplement, "queryRoute": qr}

    if qr["route"] == PERPLEXITY_GROUNDED:
        return out(ROCHESTER_RETRIEVAL["PERPLEXITY_SITE_SEARCH"], qr["reason"], False)
    llm_routed = bool(qr.get("llmIntent"))
    has_part = bool(topic_hint or _first(user_query))
    if not llm_routed and is_rochester_catalog_lookup_query(user_query):
        return out(ROCHESTER_RETRIEVAL["ROCHESTER_COMMERCE"], "catalog_part_availability", True)
    if not llm_routed and is_procurement_quantity_follow_up(user_query) and has_part:
        return out(ROCHESTER_RETRIEVAL["ROCHESTER_COMMERCE"], "quantity_pricing_live_catalog", True)
    if not llm_routed and pending_commerce_quantity_awaiting_mpn(messages, user_query) and has_part:
        return out(ROCHESTER_RETRIEVAL["ROCHESTER_COMMERCE"], "pending_quantity_named_mpn", True)
    if is_rochester_datasheet_rag_mode():
        if qr["route"] == COMMERCE_LIVE:
            return out(ROCHESTER_RETRIEVAL["ROCHESTER_COMMERCE"], qr["reason"], True)
        if qr["route"] == PARAMETRIC_RAG:
            return out(ROCHESTER_RETRIEVAL["DATASHEET_RAG"], "parametric_datasheet_rag", False)
        if (product_list_count_from_query(user_query) or {}).get("count"):
            return out(ROCHESTER_RETRIEVAL["DATASHEET_RAG"], "datasheet_rag_product_list", True)
        return out(ROCHESTER_RETRIEVAL["DATASHEET_RAG"], "datasheet_rag_poc", False)
    if needs_live_commerce_evidence(user_query, messages, **opts):
        return out(ROCHESTER_RETRIEVAL["ROCHESTER_COMMERCE"], "live_stock_or_pricing", True)
    return out(ROCHESTER_RETRIEVAL["TAVILY_WEB"], "default_tavily_web", False)


def rochester_uses_commerce_crawler(retrieval=None) -> bool:
    return bool((retrieval or {}).get("commerceSupplement"))

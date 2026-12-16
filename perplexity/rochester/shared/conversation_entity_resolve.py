"""Resolve which MPN a follow-up refers to (port of server/shared/conversationEntityResolve.js)."""
from __future__ import annotations

from ..util.jsre import test
from .conversation_context import (extract_last_user_query, family_subject_of_answer, is_company_follow_up, pick_message_scope_for_search,
                                   product_order_for_follow_up, resolve_company_topic_from_messages, strip_related_questions_section)
from .conversation_entities import collect_user_introduced_parts, resolve_ordinal_product_index
from .part_numbers import extract_part_candidates, normalize_part_key

PRONOUN_RE = r"\b(it|its|it's|this|that|the same|same part|that part|what about it)\b"


def _before_ref(text="") -> bool:
    return test(r"\b(before|prior to|preceding)\b", str(text or ""), "i")


def _product_before_anchor(messages, anchor_part):
    order = product_order_for_follow_up(messages)
    if not order or not anchor_part:
        return ""
    key = normalize_part_key(anchor_part)
    idx = next((i for i, p in enumerate(order) if normalize_part_key(p) == key), -1)
    return order[idx - 1] if idx > 0 else ""


def _scoped(lst, q):
    scope = pick_message_scope_for_search(lst, q)
    return scope, resolve_company_topic_from_messages([*scope, {"role": "user", "content": q}])


def resolve_active_part_for_follow_up(messages=None, user_query: str = "") -> str:
    from ..commerce.commerce_intent import is_rochester_catalog_discovery_turn
    from ..intent.product_memory import is_prior_product_list_follow_up, is_procurement_quantity_follow_up

    lst = messages if isinstance(messages, list) else []
    q = str(user_query or extract_last_user_query(lst)).strip()
    if not q or is_prior_product_list_follow_up(q):
        return ""
    order = product_order_for_follow_up(lst)
    if test(r"\b(this|that)\s+product\b", q, "i") and order:
        _, scoped = _scoped(lst, q)
        return scoped or order[-1]
    if is_rochester_catalog_discovery_turn(q):
        return ""
    user_parts = collect_user_introduced_parts(lst)
    if _before_ref(q):
        anchor = (extract_part_candidates(q, max=1) or [""])[0]
        if anchor:
            before = _product_before_anchor(lst, anchor)
            if before:
                return before
    oi = resolve_ordinal_product_index(q)
    if oi >= 0 and oi < len(order) and order[oi]:
        return order[oi]
    if is_company_follow_up(q) and is_procurement_quantity_follow_up(q) and not extract_part_candidates(q, max=1):
        intro = collect_user_introduced_parts(lst)
        if intro:
            return sorted(intro, key=lambda s: -len(str(s)))[0]
    if test(r"\b(that same|the same)\s+product\b", q, "i"):
        prior = lst[:-1]
        users = [m for m in prior if (m or {}).get("role") == "user"]
        prev = str(users[-1].get("content") or "") if users else ""
        if prev:
            r = resolve_active_part_for_follow_up(prior, prev)
            if r:
                return r
    if test(r"\b(discussed earlier|we discussed|power[- ]management)\b", q, "i") and test(r"\bsecond\b", q, "i") and len(order) > 1:
        return order[1]
    pq = (extract_part_candidates(q, max=1) or [""])[0]
    if pq and not _before_ref(q):
        return pq
    if test(r"\b(other one|the other|other part)\b", q, "i") and len(order) >= 2:
        _, current = _scoped(lst, q)
        ck = normalize_part_key(current)
        idx = next((i for i, p in enumerate(order) if normalize_part_key(p) == ck), -1)
        if idx >= 0:
            return order[1 if idx == 0 else 0] or order[0]
        return order[-2] or order[0]
    if test(r"\bprevious\b", q, "i") and test(r"\b(one|part|product)\b", q, "i") and len(order) >= 2:
        _, sp = _scoped(lst, q)
        idx = next((i for i, p in enumerate(order) if normalize_part_key(p) == normalize_part_key(sp)), -1) if sp else -1
        if idx > 0:
            return order[idx - 1]
        return order[-2] or ""
    scope, sp = _scoped(lst, q)
    if sp and not _before_ref(q) and not is_rochester_catalog_discovery_turn(q):
        return sp
    sup = collect_user_introduced_parts(scope)
    if len(sup) == 1:
        return sup[0]
    pronoun = is_company_follow_up(q) or test(PRONOUN_RE, q, "i") or test(r"\b(this|that|its?)\s+(part|product)\b", q, "i")
    if pronoun:
        for m in reversed(lst[:-1]):
            if (m or {}).get("role") != "assistant":
                continue
            body = strip_related_questions_section(str(m.get("content") or ""))
            cands = extract_part_candidates(body, max=5)
            fam = family_subject_of_answer(body)
            if fam:
                return fam
            if cands:
                return sorted(cands, key=lambda a: -len(normalize_part_key(a)))[0]
        if order:
            return order[-1]
        if user_parts:
            return user_parts[-1]
    return ""

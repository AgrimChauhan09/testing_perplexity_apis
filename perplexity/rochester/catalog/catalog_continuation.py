"""Multi-turn product-list pagination ("5 more") — keep taxonomy/package filters and skip prior rows
(port of server/catalog/rochesterCatalogContinuation.js)."""
from __future__ import annotations

from ..commerce.commerce_intent import is_rochester_browse_query, plan_rochester_commerce_search, product_list_count_from_query
from ..intent.conversation_state import build_rochester_conversation_state
from ..shared.conversation_context import slice_messages_for_active_topic
from ..shared.part_numbers import normalize_part_key
from ..util.jsre import search, test

_COUNT_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10}
_N = r"(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)"


def _messages_for_continuation_lookup(messages=None) -> list:
    lst = messages if isinstance(messages, list) else []
    last_user = next((m for m in reversed(lst) if (m or {}).get("role") == "user"), None)
    if last_user and is_catalog_list_more_request(last_user.get("content")):
        return lst
    return slice_messages_for_active_topic(lst)


def _parse_count_token(token) -> int:
    raw = str(token or "").lower()
    if test(r"^\d+$", raw):
        return min(20, max(1, int(raw)))
    return min(20, _COUNT_WORDS.get(raw) or 5)


def is_catalog_list_more_request(query="") -> bool:
    """User wants another page of the same catalogue list (not "more memory" comparisons)."""
    q = str(query or "").strip()
    if not q or len(q) > 160:
        return False
    if test(r"\bmore\s+(memory|voltage|capacity|details|information|specs?)\b", q, "i"):
        return False
    if test(r"\b(which|compare|versus|vs\.?|larger|smaller|higher|lower)\b", q, "i") and test(r"\bmore\b", q, "i"):
        return False
    return (test(rf"\b{_N}\s+more\b", q, "i") or test(rf"\b(?:another|next)\s+{_N}\b", q, "i")
            or test(r"\b(?:give|show|get|find|list)\s+(?:me\s+)?(?:\d{1,2}\s+)?more\b", q, "i")
            or test(r"\bmore\s+(?:products?|parts?|options?|items?|op[- ]?amps?|ics?)\b", q, "i")
            or test(r"^\s*(?:can you\s+)?(?:give|show)\s+me\s+more\b", q, "i"))


def parse_catalog_list_more_count(query=""):
    q = str(query or "")
    m = search(rf"\b{_N}\s+more\b", q, "i") or search(rf"\b(?:another|next)\s+{_N}\b", q, "i")
    if m:
        return _parse_count_token(m.group(1))
    plan = product_list_count_from_query(q)
    if plan and plan.get("explicit"):
        return plan.get("count")
    if test(r"\bmore\b", q, "i"):
        return 5
    return None


def _assistant_listed_products(content="") -> bool:
    t = str(content or "")
    return test(r"\|\s*#\s*\|.*part\s*number", t, "i") or (test(r"verified Rochester product", t, "i") and test(r"\|\s*1\s*\|", t))


def find_last_catalog_list_user_query(messages=None) -> str:
    """Last user turn that started a catalogue product list (before a "more" follow-up)."""
    lst = _messages_for_continuation_lookup(messages)
    for i in range(len(lst) - 1, -1, -1):
        msg = lst[i]
        if (msg or {}).get("role") != "user":
            continue
        q = str(msg.get("content") or "").strip()
        if not q or is_catalog_list_more_request(q):
            continue
        plan = plan_rochester_commerce_search(q)
        if not (plan.get("explicitProductCount") or plan.get("taxonomyId") or is_rochester_browse_query(q)):
            continue
        nxt = next((m for m in lst[i + 1:] if (m or {}).get("role") == "assistant"), None)
        if nxt and _assistant_listed_products(nxt.get("content")):
            return q
        if plan.get("explicitProductCount") or plan.get("taxonomyId"):
            return q
    return ""


def resolve_catalog_list_continuation(messages=None, user_query: str = ""):
    """{baseUserQuery, count, excludeMpns, excludePartKeys} or None."""
    if not is_catalog_list_more_request(user_query):
        return None
    base = find_last_catalog_list_user_query(messages)
    if not base:
        return None
    count = parse_catalog_list_more_count(user_query) or 5
    state = build_rochester_conversation_state(_messages_for_continuation_lookup(messages))
    exclude = list(state.get("priorRecommendedMpns") or [])
    keys = list(dict.fromkeys(k for k in (normalize_part_key(p) for p in exclude) if k))
    return {"baseUserQuery": base, "count": count, "excludeMpns": exclude, "excludePartKeys": keys}

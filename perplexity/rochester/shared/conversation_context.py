"""Thread / topic resolution for follow-ups (port of server/shared/conversationContext.js)."""
from __future__ import annotations

from ..util.jsre import match_all, replace, rx, search, split, test
from .conversation_entities import (collect_recent_assistant_product_order, collect_recommended_mpns_from_thread,
                                    collect_user_introduced_parts, is_compare_closest_matches_query,
                                    is_comparison_or_plural_reference_query, is_ordinal_product_reference_query,
                                    parse_ordered_products_from_assistant_body, pending_commerce_quantity_awaiting_mpn,
                                    resolve_comparison_pair_from_thread)
from .part_numbers import (extract_part_candidates, extract_requested_catalog_part, extract_subject_part_candidates,
                           normalize_part_key, part_prefix_key, prefer_part_candidate, strip_urls_for_part_extraction)


# --- lazy deps (modules ported later; each degrades to the JS default when missing) -----------
def _is_explicit_topic_switch(q):
    from ..intent.conversational_intent import is_explicit_topic_switch_request
    return is_explicit_topic_switch_request(q)


def _is_commerce_pricing_table_follow_up(q):
    try:
        from ..intent.product_memory import is_commerce_pricing_table_follow_up
    except ImportError:  # pragma: no cover - until product memory is ported
        return False
    return is_commerce_pricing_table_follow_up(q)


def _resolve_active_part_for_follow_up(messages, q):
    try:
        from .conversation_entity_resolve import resolve_active_part_for_follow_up
    except ImportError:  # pragma: no cover
        return ""
    return resolve_active_part_for_follow_up(messages, q)


def _build_merged_parametric_user_query(messages, q):
    try:
        from ..intent.query_constraints import build_merged_parametric_user_query
    except ImportError:  # pragma: no cover
        return ""
    return build_merged_parametric_user_query(messages, q)


def _extract_product_hints_from_query(q):
    try:
        from .grounded_answer_finalize import extract_product_hints_from_query
    except ImportError:  # pragma: no cover
        return []
    return extract_product_hints_from_query(q)


def _lst(messages):
    return messages if isinstance(messages, list) else []


def _first(text, max_=1):
    return (extract_part_candidates(str(text or ""), max=max_) or [""])[0]


def _words(q: str) -> int:
    return len(split(q, r"\s+"))


def _user_has_part(m) -> bool:
    return (m or {}).get("role") == "user" and bool(extract_part_candidates((m or {}).get("content") or "", max=1))


def _recent_part_from_thread(messages) -> str:
    lst = _lst(messages)
    intro = collect_user_introduced_parts(lst)
    if intro:
        return intro[-1]
    for m in reversed(lst):
        p = _first((m or {}).get("content"))
        if p and len(p) >= 6:
            return p
    return ""


def is_manufacturer_brand_confirm_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 160:
        return False
    return (test(r"\b(is that|is this|is it)\b", q, "i") and test(r"\bpart\b", q, "i")
            and test(r"\b(stmicro|stmicroelectronics|manufacturer|made by)\b", q, "i"))


FACET_ATTRIBUTE_RE = rx(r"\b(lead[- ]?free|pb[- ]?free|rohs|reach|halogen[- ]?free|msl|moisture(?:\s+sensitivity)?|eccn|hts|aec[- ]?q|automotive|package|manufacturer|category|pinout|pin count|clock|frequency|voltage|temperature|compliant|compliance|lifecycle|obsolete|eol|description)\b", "i")


def is_attribute_facet_question(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 240:
        return False
    if test(r"\b(tell me about|explain|describe|full spec|all spec|technical overview|more details|deep dive|specifications?)\b", q, "i"):
        return False
    if test(r"\b(compare|versus|vs\.?|difference between)\b", q, "i"):
        return False
    yes_no = test(r"^(?:is|are|does|do|can|has|have|was|were)\b", q, "i")
    what_facet = test(r"\bwhat(?:'s| is| about)\b", q, "i") and bool(FACET_ATTRIBUTE_RE.search(q))
    return bool(FACET_ATTRIBUTE_RE.search(q)) and (yes_no or what_facet or test(r"\b(this|that|it|its|the part)\b", q, "i")
                                                   or bool(extract_part_candidates(q, max=1)))


def _is_facet_attribute_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 240:
        return False
    if is_ordinal_product_reference_query(q) or is_manufacturer_brand_confirm_follow_up(q) or is_attribute_facet_question(q):
        return True
    if test(r"\b(who|what)\s+is\b", q, "i") and test(r"\b(manufacturer|category|package|rohs|description)\b", q, "i"):
        return True
    if test(r"\b(stock|availability|price|pricing|inventory|in stock|units available)\b", q, "i"):
        return False
    if test(r"\b(full|complete|all)\s+(spec|detail)", q, "i") or test(r"\b(give|show|list|tell me)\s+(me\s+)?(the\s+)?(spec|detail)", q, "i"):
        return False
    return any(test(p, q, "i") for p in (
        r"\b(what is|what's|and)\s+(its|their|the)\s+(category|package|manufacturer|rohs|description)\b",
        r"\bwhat about\s+(its|their|the)\s+(category|package|manufacturer|rohs|description)\b",
        r"\b(its|their)\s+(category|package|manufacturer|rohs|voltage|frequency|memory|price|stock)\b",
        r"\bwhat was its\s+(category|package|price|stock|voltage)\b", r"\boperating voltage\b"))


def strip_related_questions_section(content="") -> str:
    return replace(str(content), r"\n##\s*Related questions[\s\S]*$", "", "i").strip()


def is_new_topic_user_query(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) < 12 or extract_part_candidates(q, max=1):
        return False
    words = _words(q)
    discovery = test(r"\b(find|show me|give me|list|recommend|suggest|looking for|need a|need an|search for)\b", q, "i")
    if discovery and words >= 10 and test(r"\b(regulator|ldo|mosfet|op[- ]?amp|microcontroller|mcu|sensor|transistor|diode|capacitor|inductor|igbt|gan|sic|amplifier)\b", q, "i"):
        return True
    if is_company_follow_up(q) or is_ordinal_product_reference_query(q):
        return False
    if (test(r"\b(who|what)\s+is\b", q, "i") and test(r"\b(manufacturer|category|package|rohs|voltage|description)\b", q, "i")
            and test(r"\b(product|part|item|one)\b", q, "i")):
        return False
    return ((discovery or (test(r"\b(what is|who is|how do|how does|explain|tell me about|describe)\b", q, "i") and words >= 7))
            and not test(r"\bshow me\s+(its|the|their|this|that)\b", q, "i"))


def _is_catalog_list_pagination_request(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 160:
        return False
    if test(r"\bmore\s+(memory|voltage|capacity|details|information|specs?)\b", q, "i"):
        return False
    return (test(r"\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+more\b", q, "i")
            or test(r"\b(?:give|show|get)\s+(?:me\s+)?(?:\d{1,2}\s+)?more\b", q, "i")
            or test(r"\bmore\s+(?:products?|parts?|options?|items?|op[- ]?amps?)\b", q, "i"))


def is_refining_prior_product_search(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 220:
        return False
    if _is_catalog_list_pagination_request(q) or is_company_follow_up(q) or COMPANY_FOLLOW_UP_PRONOUN.search(q):
        return True
    if test(r"\b(from (the )?(list|table|above|those|these)|of those|among (those|these)|which one|pick one|the (first|second|third|cheapest|best))\b", q, "i"):
        return True
    if is_ordinal_product_reference_query(q):
        return True
    for p in (r"\b(also|instead|rather|same criteria|same filters|keep (the )?filters|still|narrow|filter|only show|show only)\b",
              r"\bfind\s+(one|a part|something)\s+(that|with|under|in|from)\b", r"\b(any|another)\s+(that|with|in)\b",
              r"\b(whole|full|entire)\s+(of\s+the\s+)?quantity\b", r"\bcan\s+you\s+supply\b"):
        if test(p, q, "i"):
            return True
    return test(r"\b(supply|fulfill|ship|allocate)\b", q, "i") and test(r"\b(whole|full|all|quantity|units?)\b", q, "i")


def part_discussed_earlier_in_thread(messages=None, part: str = "") -> bool:
    key = normalize_part_key(part)
    if not key:
        return False
    for m in _lst(messages)[:-1]:
        if (m or {}).get("role") not in ("user", "assistant"):
            continue
        if any(normalize_part_key(p) == key for p in extract_part_candidates(str(m.get("content") or ""), max=8)):
            return True
    return False


def is_repeat_catalog_part_lookup(text: str = "", messages=None) -> bool:
    q = str(text or "").strip()
    part = _first(q)
    if not part:
        return False
    polite = (test(r"^\s*(can|could)\s+you\s+(find|look\s*up|show|get|check)\b", q, "i")
              or test(r"^\s*(do\s+you\s+have|is\s+.+\s+available)\b", q, "i")
              or test(r"^\s*i(?:'m| am)\s+looking\s+for\b", q, "i"))
    return polite and part_discussed_earlier_in_thread(messages, part)


def is_standalone_topic_anchor(text: str = "", messages=None) -> bool:
    q = str(text or "").strip()
    if not q:
        return False
    lst = _lst(messages)
    if _is_commerce_pricing_table_follow_up(q) and _recent_part_from_thread(lst):
        return False
    if _is_explicit_topic_switch(q):
        return True
    if _is_catalog_list_pagination_request(q):
        return False
    if (not extract_part_candidates(q, max=1) and any(_user_has_part(m) for m in lst[:-1])
            and not test(r"\b(?:find|recommend|suggest|alternatives?|replacements?|substitutes?|cross[- ]?ref\w*|looking\s+for|search\s+for|list|show\s+me|other\s+(?:parts|options|products))\b", q, "i")
            and (test(r"\b(?:this|that|the\s+same)\s+(?:exact\s+)?(?:part|device|chip|ic|grade|variant|version|package|one)\b|\b(?:it|its|it's)\b", q, "i")
                 or test(r"\d\s*(?:[pnuµμmkKM]?(?:V|A|W|Ω|ohms?|Hz|F|s)\b|°\s?C|%)", q))):
        return False
    if (len(q) >= 60
            and test(r"^(?:i\s+(?:need|want|am|have|require)(?!\s+(?:to|the|it|its|this|that)\b)|we\s+need(?!\s+(?:to|the|it|its|this|that)\b)|find|looking\s+for|recommend|suggest|my\s+(?:bom|board|design|customer))\b", q, "i")
            and not test(r"\b(?:these|those|them|it|its|(?:this|that)\s+(?:part|variant|version|device|chip|ic|one|option|grade|model)|same|above|previous|earlier|listed)\b", q, "i")):
        return True
    prior = lst[:-1]
    prior_has_part = any(_user_has_part(m) for m in prior)
    named = (extract_subject_part_candidates(q, max=3, has_prior_part=prior_has_part) or [""])[0]
    if (named and any((m or {}).get("role") == "user" for m in prior) and not part_discussed_earlier_in_thread(lst, named)
            and not pending_commerce_quantity_awaiting_mpn(lst, q)):
        return True
    if is_new_topic_user_query(q):
        return True
    if is_company_follow_up(q) or is_refining_prior_product_search(q):
        return False
    if extract_subject_part_candidates(q, max=3, has_prior_part=prior_has_part):
        named = _first(q)
        if is_repeat_catalog_part_lookup(q, lst) or pending_commerce_quantity_awaiting_mpn(lst, q):
            return False
        if named and part_discussed_earlier_in_thread(lst, named) and is_attribute_facet_question(q):
            return False
        if is_attribute_facet_question(q) and not test(r"\b(tell me about|what is this part|explain this part)\b", q, "i"):
            return False
        return True
    if is_new_topic_user_query(q) or test(r"\b(find|show|list|give me|looking for|search for)\b", q, "i"):
        return True
    if test(r"\bgive\s+(?:me\s+)?\d{1,2}\s+(?:different\s+)?(?:products?|parts?)\b", q, "i"):
        return True
    if test(r"\bshow\s+\d{1,2}\s+", q, "i") and test(r"\b(ldo|regulator|options?|products?|parts?)\b", q, "i"):
        return True
    return (_words(q) >= 5 and test(r"\b(explain|describe|tell me about|what is|what are|how does|how do)\b", q, "i")
            and not COMPANY_FOLLOW_UP_PRONOUN.search(q) and not is_ordinal_product_reference_query(q)
            and not is_refining_prior_product_search(q))


def slice_messages_for_active_topic(messages=None) -> list:
    lst = _lst(messages)
    start = 0
    for i, m in enumerate(lst):
        if (m or {}).get("role") != "user":
            continue
        q = str(m.get("content") or "").strip()
        if not q:
            continue
        if is_standalone_topic_anchor(q, lst[:i + 1]) or _is_explicit_topic_switch(q):
            start = i
    return lst[start:]


TOPIC_USER_TURN_WINDOW = 10


def slice_messages_for_active_topic_window(messages=None, max_user_turns=TOPIC_USER_TURN_WINDOW) -> list:
    lst = slice_messages_for_active_topic(messages)
    try:
        cap = max(1, int(max_user_turns) or TOPIC_USER_TURN_WINDOW)
    except (TypeError, ValueError):
        cap = TOPIC_USER_TURN_WINDOW
    if not lst:
        return lst
    count, start = 0, 0
    for i in range(len(lst) - 1, -1, -1):
        if (lst[i] or {}).get("role") != "user":
            continue
        count += 1
        if count > cap:
            start = i + 1
            break
    return lst[start:]


def collect_canonical_assistant_product_order(messages=None, max_: int = 12) -> list[str]:
    best: list[str] = []
    for m in slice_messages_for_active_topic(messages):
        if (m or {}).get("role") != "assistant":
            continue
        order = parse_ordered_products_from_assistant_body(str(m.get("content") or ""))
        if len(order) > len(best):
            best = order
    return best[:max_]


def product_order_for_follow_up(messages=None) -> list[str]:
    canonical = collect_canonical_assistant_product_order(messages)
    if len(canonical) >= 2:
        return canonical
    return collect_recent_assistant_product_order(messages) or collect_user_introduced_parts(messages)


def list_topic_anchor_indices(messages=None) -> list[int]:
    lst = _lst(messages)
    idx = []
    for i, m in enumerate(lst):
        if (m or {}).get("role") != "user":
            continue
        q = str(m.get("content") or "").strip()
        if not q:
            continue
        if is_standalone_topic_anchor(q, lst[:i + 1]):
            idx.append(i)
        if _is_explicit_topic_switch(q):
            idx.append(i)
    if not idx:
        first = next((i for i, m in enumerate(lst) if (m or {}).get("role") == "user"), -1)
        if first >= 0:
            idx.append(first)
    return idx


def slice_messages_for_topic_at(messages=None, anchor_index: int = 0) -> list:
    lst = _lst(messages)
    anchors = list_topic_anchor_indices(lst)
    pos = anchors.index(anchor_index) if anchor_index in anchors else -1
    end = anchors[pos + 1] if pos >= 0 and pos + 1 < len(anchors) else len(lst)
    return lst[max(0, anchor_index):end]


TOPIC_STOP_WORDS = {"about", "also", "and", "are", "can", "could", "do", "does", "for", "have", "how", "is", "show", "that", "the",
                    "this", "what", "when", "where", "which", "with", "you", "your"}


def _topic_blob_at(lst, anchor_index: int) -> str:
    return "\n".join(strip_related_questions_section(str(m.get("content") or ""))
                     for m in slice_messages_for_topic_at(lst, anchor_index)
                     if m and m.get("role") in ("user", "assistant")).lower()


def _score_topic_anchor(messages, anchor_index: int, user_query: str, exclude_blob: str = "") -> float:
    lst = _lst(messages)
    sl = slice_messages_for_topic_at(lst, anchor_index)
    blob = _topic_blob_at(lst, anchor_index)
    q = str(user_query or "").strip().lower()
    if not q or not blob:
        return 0

    def shared(term):
        return bool(exclude_blob) and term in exclude_blob

    score = 0.0
    for term in SEARCH_INTENT_TERMS:
        if term in q and term in blob and not shared(term):
            score += 3
    anchor_q = str((lst[anchor_index] if anchor_index < len(lst) else {}).get("content") or "").lower()
    for tok in split(anchor_q, r"\s+"):
        t = replace(tok, r"[^a-z0-9]", "", "gi")
        if len(t) >= 5 and t not in TOPIC_STOP_WORDS and t in q and not shared(t):
            score += 4
    topic_part = resolve_company_topic_from_messages([*sl, {"role": "user", "content": user_query}])
    if topic_part:
        key = part_prefix_key(topic_part)
        named = key in normalize_part_key(q)
        in_topic = normalize_part_key(topic_part) in normalize_part_key(blob)
        if len(key) >= 6 and (named or (not exclude_blob and in_topic)):
            score += 12
    return score + anchor_index / 10_000


def pick_topic_anchor_index_for_follow_up(messages=None, user_query: str = "") -> int:
    lst = _lst(messages)
    anchors = list_topic_anchor_indices(lst)
    if not anchors:
        return 0
    if len(anchors) == 1:
        return anchors[0]
    q = str(user_query or "").strip().lower()
    if test(r"\b(first|earliest|originally|initial)\b", q, "i") and test(r"\b(part|question|one|topic|query|mpn|product)\b", q, "i"):
        return anchors[0]
    if test(r"\b(previous|prior|earlier|before that|back to|go back)\b", q, "i"):
        return anchors[-2] if len(anchors) >= 2 else anchors[0]
    parts_q = [normalize_part_key(p) for p in extract_part_candidates(user_query, max=2)]
    if parts_q:
        for a in reversed(anchors):
            sl = slice_messages_for_topic_at(lst, a)
            ap = _first(lst[a].get("content"))
            tp = resolve_company_topic_from_messages(sl)
            if any(normalize_part_key(p) in parts_q for p in (ap, tp) if p):
                return a
    latest = anchors[-1]
    latest_blob = _topic_blob_at(lst, latest)
    best_idx, best = latest, _score_topic_anchor(lst, latest, user_query)
    for ai in anchors[:-1]:
        s = _score_topic_anchor(lst, ai, user_query, latest_blob)
        if s >= 4 and s > best:
            best, best_idx = s, ai
    if COMPANY_FOLLOW_UP_PRONOUN.search(user_query) and not any(t in q for t in SEARCH_INTENT_TERMS) and best < 4:
        return anchors[-1]
    return best_idx


def pick_message_scope_for_search(messages=None, user_query: str = "", advanced_energy: bool = False) -> list:
    q = str(user_query or "").strip()
    lst = _lst(messages)
    if is_standalone_topic_anchor(q, lst):
        return slice_messages_for_active_topic(messages)
    follow = (not is_new_topic_user_query(q) and is_likely_product_follow_up(q)) if advanced_energy else is_company_follow_up(q)
    if not follow or extract_part_candidates(q, max=1):
        return slice_messages_for_active_topic(messages)
    anchors = list_topic_anchor_indices(messages)
    if len(anchors) <= 1:
        return slice_messages_for_active_topic(messages)
    if is_prior_answer_recall_follow_up(q) or is_typo_clarification_follow_up(q):
        return slice_messages_for_topic_at(messages, anchors[-1])
    return slice_messages_for_topic_at(messages, pick_topic_anchor_index_for_follow_up(messages, user_query))


def should_contextualize_search_query(user_query: str = "", messages=None, is_follow_up=False,
                                      is_narrow_follow_up=False, advanced_energy=False) -> bool:
    q = str(user_query or "").strip()
    if not q or is_standalone_topic_anchor(q, messages or []):
        return False
    if is_follow_up or is_narrow_follow_up:
        return True
    if advanced_energy:
        if not is_new_topic_user_query(q) and is_likely_product_follow_up(q):
            return True
    elif is_company_follow_up(q):
        return True
    return len(q) <= 140 and bool(COMPANY_FOLLOW_UP_PRONOUN.search(q)) and not extract_part_candidates(q, max=1)


def extract_last_user_query(messages=None) -> str:
    m = next((m for m in reversed(_lst(messages)) if m and m.get("role") == "user"), None)
    return str(m.get("content") or "").strip() if m else ""


def is_likely_product_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 160 or _extract_product_hints_from_query(q):
        return False
    return ("?" in q or test(r"^(can you|tell me|what about|how about|and the|also|please explain|ans\b)", q, "i")
            or test(r"\b(its|it'?s)\s+(output|input|max|maximum)\b", q, "i")
            or test(r"\b(output power|input voltage|input range|efficiency|dimensions|dimension|specifications?|specs?|datasheet|output current|max current|derating|temperature|compliance|60601|emi|isolation|leakage|form factor|mounting|model|rating|voltage|current|power)\b", q, "i"))


def is_narrow_spec_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 140:
        return False
    if test(r"\b(full spec|all spec|everything|complete spec|specifications of|tell me about|what are the spec)", q, "i"):
        return False
    return (test(r"\b(maximum|max|minimum|min)?\s*(output power|output current|input voltage|efficiency|dimensions|leakage|emi class)\b", q, "i")
            or test(r"\b(and\s+)?its\s+(maximum|max)?\s*(output power|output current|power)\b", q, "i")
            or test(r"\bwhat is the\s+(maximum|max)\s+(output power|power rating)\b", q, "i"))


def should_use_narrow_answer_mode(messages=None, user_query: str = "") -> bool:
    if not is_narrow_spec_follow_up(user_query):
        return False
    return any(m and m.get("role") == "assistant" and len(str(m.get("content") or "").strip()) >= 20 for m in _lst(messages))


_HINT_PATTERNS = [rx(p, "i") for p in (
    r"\*\*(?:Rochester\s+)?(LPP|LCM|NCF|LGA|ME|NCFS)\s*(\d{2,5}[A-Z]?)\s*(?:series)?\*\*",
    r"\b(?:Rochester\s+)?(LPP|LCM|NCF)\s*(\d{2,5}[A-Z]?)\s+series\b",
    r"\bThe\s+(LPP|LCM|NCF)\s*(\d{2,5}[A-Z]?)\s+series\b",
    r"\bThe\s+(LPP|LCM|NCF)(\d{2,5}[A-Z]?)\s+is\b")]


def _hints_from_message_content(content="") -> list[str]:
    cleaned = strip_related_questions_section(content)
    fq = _extract_product_hints_from_query(cleaned)
    if fq:
        return fq
    for r in _HINT_PATTERNS:
        m = r.search(cleaned)
        if m:
            compact = replace(m.group(1) or "", r"\s+", "", "g") + replace(m.group(2) or "", r"\s+", "", "g")
            if len(compact) >= 4:
                return [compact.lower()]
    return []


def resolve_topic_hint_from_messages(messages=None) -> str:
    lst = [m for m in slice_messages_for_active_topic(messages) if m and m.get("role") in ("user", "assistant")]
    for i in range(len(lst) - 1, max(-1, len(lst) - 15), -1):
        h = _hints_from_message_content(lst[i].get("content") or "")
        if h:
            return h[0]
    return ""


def format_topic_label(topic_hint: str = "") -> str:
    t = str(topic_hint or "").strip().lower()
    if not t:
        return ""
    m = search(r"^([a-z]+)(\d+[a-z]?)$", t, "i")
    return f"{m.group(1).upper()}{m.group(2).upper()}" if m else t.upper()


COMPANY_FOLLOW_UP_PRONOUN = rx(r"\b(it|its|it's|they|them|their|this|that|these|those|same|above|there|which one|the first|the second)\b", "i")
COMPANY_DETAIL_FOLLOW_UP = rx(r"\b(in\s+details?|more\s+details?|detailed|details|elaborate|expand(\s+on)?|more\s+info(rmation)?|tell\s+me\s+more|full\s+(specs?|specifications|details)|explain\s+(more|further|them|it|these|those|both))\b", "i")
COMPANY_DETAIL_NEW_TOPIC = rx(r"\babout\s+(?!(it|them|these|those|this|that|both|the\s+above)\b)\w+", "i")
COMPANY_FOLLOW_UP_LEAD = rx(r"^(and|also|what about|how about|then|so|ok|okay|but|why|how|does|do|is|are|can|could|which|more|tell me more|explain)\b", "i")
COMPANY_SPEC_FOLLOW_UP = rx(r"\b(datasheet|package|pinout|pin count|pins?|stock|availability|price|pricing|cost|lifecycle|rohs|lead[- ]free|ecc\s*n|msl|moisture|packaging|lead time|moq|voltage|current|temperature|replacement|alternative|cross reference|units?|quantity|qty|pieces?|pcs|order|quote|supply|ship|allocate|fulfill)\b", "i")
COMPANY_PROCUREMENT_FOLLOW_UP = rx(r"\b\d[\d,]*\s*units?\b|\bneed\s+[\d,]+|\b(want|require)\s+[\d,]+\s*(units?|pcs?|pieces?)?\b|\b(whole|full)\s+quantity\b|\b(supply|fulfill|ship)\b.*\b(whole|full|all|quantity|units?)\b|\b(can|could)\s+(i|we)\s+get\b|\bfor\s+a\s+prototype\b|\banother\s+[\d,]+\b|\bprototype\b[^.]{0,40}\b(later|\d)", "i")
COMPANY_AVAILABILITY_FILTER_FOLLOW_UP = rx(r"\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b.*\b(available|in\s+stock|stocked)\b|\b(available|in\s+stock)\s+(only|now)\b", "i")
COMPANY_DENIAL_REASSURANCE_FOLLOW_UP = rx(r"\b(are you sure|you sure|really don'?t|still don'?t|don'?t you have|do you actually have|sure you don'?t)\b", "i")


def is_denial_reassurance_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 120 or is_part_identity_confirmation_follow_up(q):
        return False
    return bool(COMPANY_DENIAL_REASSURANCE_FOLLOW_UP.search(q))


def is_part_identity_confirmation_follow_up(text: str = "", messages=None) -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 180 or test(r"\b(stock|price|pricing|cost|inventory|in stock)\b", q, "i"):
        return False
    named = _first(q)
    if not named or len(named) < 4:
        return False
    sure = test(r"\b(are you sure|you sure)\b", q, "i")
    asks = ((sure and test(r"\b(it\s+is|that's|this\s+is|the\s+right)\b", q, "i"))
            or test(r"\b(is it really|confirm (that )?it is|confirm (this|that) (is|part))\b", q, "i")
            or (sure and normalize_part_key(named) in normalize_part_key(q)))
    if not asks:
        return False
    tp = (resolve_authoritative_listed_mpn_from_thread(messages or [], q)
          or resolve_part_from_last_assistant(messages or [], q) or "")
    if tp and normalize_part_key(tp) == normalize_part_key(named):
        return True
    return sure and test(r"\bit\s+is\b", q, "i")


def is_prior_answer_recall_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 200:
        return False
    return any(test(p, q, "i") for p in (
        r"\b(complete|full|exact|correct)\s+part\s+number\b",
        r"\bwhat\s+(is\s+the\s+)?part\s+number\s+(you\s+found|did\s+you\s+find)\b",
        r"\bwhich\s+part\s+(number\s+)?(did\s+you\s+find|was\s+that|you\s+(found|meant))\b",
        r"\bwhat\s+was\s+the\s+(correct|right|full)\s+(mpn|opn|sku)\b", r"\bpart\s+number\s+you\s+found\b"))


def resolve_part_from_last_assistant(messages=None, user_query: str = "") -> str:
    scoped = pick_message_scope_for_search(messages, user_query or extract_last_user_query(messages))
    user_parts = collect_user_introduced_parts(scoped)
    history = [m for m in scoped if m and m.get("role") in ("user", "assistant")][:-1]
    for m in reversed(history):
        if m.get("role") != "assistant":
            continue
        body = strip_urls_for_part_extraction(strip_related_questions_section(str(m.get("content") or "")))
        bold = [x.group(1).strip() for x in match_all(r"\*\*([^*]{4,28})\*\*", body, "g")]
        bold = [t for t in bold if _first(t)]
        merged = [*bold, *extract_part_candidates(body, max=8)]
        if not merged:
            continue
        return prefer_part_candidate(merged, user_parts)
    return ""


def is_typo_clarification_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 200:
        return False
    return any(test(p, q, "i") for p in (
        r"\b(miss(ed|ing)?\s+(a\s+)?character|missed\s+(a\s+)?letter|wrong\s+(letter|suffix|character)|typo|spelling|spell(ed)?\s+wrong|additional\s+character|extra\s+character|forgot\s+(a\s+)?character|transpos|mistyped)\b",
        r"\b(may have|might have|probably)\s+missed\b", r"\bcharacter\s+at\s+the\s+end\b", r"\bdid\s+i\s+mean\b"))


def resolve_authoritative_listed_mpn_from_thread(messages=None, user_query: str = "") -> str:
    corrected = resolve_likely_corrected_part_from_thread(messages, user_query)
    if corrected:
        return corrected
    scoped = pick_message_scope_for_search(messages, user_query or extract_last_user_query(messages))
    user_parts = collect_user_introduced_parts(scoped)
    if len(user_parts) == 1:
        return user_parts[0]
    if len(user_parts) > 1:
        last_user = next((m for m in reversed(scoped) if (m or {}).get("role") == "user"), None)
        fl = _first((last_user or {}).get("content"))
        if fl:
            return fl
    history = [m for m in scoped if m and m.get("role") in ("user", "assistant")][:-1]
    for m in reversed(history):
        if m.get("role") != "assistant":
            continue
        body = strip_urls_for_part_extraction(strip_related_questions_section(str(m.get("content") or "")))
        for p in (r"closest catalogue match is \*\*([^*]+)\*\*", r"exact listing is \*\*([^*]+)\*\*",
                  r"full manufacturer part number[^*]*\*\*([^*]+)\*\*"):
            x = search(p, body, "i")
            if x and x.group(1).strip():
                return x.group(1).strip()
        fp = search(r"\bfor \*\*([^*]+)\*\*", body, "i")
        if fp and fp.group(1).strip():
            p = _first(fp.group(1))
            if p:
                return p
        fam = family_subject_of_answer(body)
        if fam:
            return fam
        parts = extract_part_candidates(body, max=8)
        if parts:
            return prefer_part_candidate(parts, user_parts)
        break
    return prefer_part_candidate(user_parts or [], user_parts) or resolve_part_from_last_assistant(messages, user_query)


def resolve_likely_corrected_part_from_thread(messages=None, user_query: str = "") -> str:
    scoped = pick_message_scope_for_search(messages, user_query or extract_last_user_query(messages))
    history = [m for m in scoped if m and m.get("role") in ("user", "assistant")][:-1]
    if not history:
        return ""
    wrong = ""
    for m in reversed(history):
        if m.get("role") == "user":
            p = _first(m.get("content"))
            if p:
                wrong = p
                break
    if not wrong:
        return ""
    wk = normalize_part_key(wrong)
    for m in reversed(history):
        if m.get("role") != "assistant":
            continue
        body = strip_related_questions_section(m.get("content") or "")
        if wk in normalize_part_key(body) and not test(
                r"closest (?:catalogue )?match|nearest Rochester|not listed exactly|do not list \*\*|no exact (?:hit|match)|did you mean|suffix match|not match a Rochester line|could not find \*\*|does not show \*\*",
                body, "i"):
            break
        best = ""
        for c in extract_part_candidates(body, max=10):
            k = normalize_part_key(c)
            if not k or k == wk:
                continue
            if (k.startswith(wk) or wk.startswith(k)
                    or (part_prefix_key(c) == part_prefix_key(wrong) and abs(len(k) - len(wk)) <= 3)):
                if not best or len(k) > len(normalize_part_key(best)):
                    best = c
        if best:
            return best
        break
    return ""


def is_company_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 220:
        return False
    if extract_part_candidates(q, max=1) and not is_attribute_facet_question(q) and not _is_facet_attribute_follow_up(q):
        return False
    words = _words(q)
    if (is_typo_clarification_follow_up(q) or is_prior_answer_recall_follow_up(q) or is_comparison_or_plural_reference_query(q)
            or is_denial_reassurance_follow_up(q) or is_ordinal_product_reference_query(q)):
        return True
    if test(r"\b(who|what)\s+is\b", q, "i") and test(r"\b(manufacturer|category|package|rohs|description|voltage)\b", q, "i"):
        return True
    if (test(r"\b(the\s+)?(\d{1,2}|first|second|third|fourth|fifth)\s+(product|part|item)\b", q, "i")
            or test(r"\b(product|part|item)\s+(\d{1,2}|one|two|three|four|five)\b", q, "i")):
        return True
    if test(r"\b(manufacturer|category|package|rohs)\b", q, "i") and test(r"\b(product|part|item)\b", q, "i"):
        return True
    if test(r"\b(cheapest|lowest price|most expensive|highest price|priciest)\b", q, "i") or COMPANY_FOLLOW_UP_PRONOUN.search(q):
        return True
    if COMPANY_DETAIL_FOLLOW_UP.search(q) and words <= 14 and not COMPANY_DETAIL_NEW_TOPIC.search(q):
        return True
    if COMPANY_PROCUREMENT_FOLLOW_UP.search(q) and words <= 20:
        return True
    if test(r"\b(can|could)\s+i\s+get\b", q, "i") and test(r"\d[\d,]*", q):
        return True
    if COMPANY_AVAILABILITY_FILTER_FOLLOW_UP.search(q) and words <= 16:
        return True
    if COMPANY_SPEC_FOLLOW_UP.search(q) and words <= 20:
        return True
    return words <= 12 and bool(COMPANY_FOLLOW_UP_LEAD.search(q)) and bool(COMPANY_SPEC_FOLLOW_UP.search(q))


def is_narrow_company_follow_up(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or len(q) > 140:
        return False
    if test(r"\b(full spec|all spec|everything|complete spec|specifications of|tell me about|what are the spec)\b", q, "i"):
        return False
    if is_attribute_facet_question(q):
        return True
    if COMPANY_PROCUREMENT_FOLLOW_UP.search(q) or COMPANY_AVAILABILITY_FILTER_FOLLOW_UP.search(q):
        return not test(r"\b(compare|versus|vs\.?)\b", q, "i")
    if test(r"\b(datasheet|data sheet|pdf)\b", q, "i") and test(r"\b(show|get|send|give|link|download|open|view)\b", q, "i"):
        return False
    if is_comparison_or_plural_reference_query(q):
        return False
    if test(r"\b(and\s+)?(its|their)\s+(category|package|stock|price|pricing|manufacturer|description)\b", q, "i"):
        return True
    if test(r"\bwhat(?:'s| is)\s+(?:the\s+)?(its|their)\s+(category|package|stock|price)\b", q, "i"):
        return True
    return bool(COMPANY_SPEC_FOLLOW_UP.search(q)) and not test(r"\b(compare|versus|vs\.?|and also|as well as|including)\b", q, "i")


SEARCH_INTENT_TERMS = ["datasheet", "specification", "package", "pinout", "stock", "availability", "price", "pricing",
                       "lead time", "lifecycle", "obsolete", "end of life", "eol", "replacement", "cross reference",
                       "alternative", "rohs", "lead free", "temperature", "voltage", "current", "manufacturer",
                       "authorized", "traceability", "certification", "packaging", "pin count", "moq", "units",
                       "quantity", "supply", "order", "quote"]


def build_part_search_query(user_query: str = "", part: str = "") -> str:
    tok = str(part or "").strip()
    if not tok:
        return str(user_query or "").strip()
    raw = str(user_query or "")
    if "," in raw:
        focus = raw[raw.rindex(",") + 1:].strip()
    elif "?" in raw:
        focus = raw[:raw.rindex("?") + 1]
    else:
        focus = raw
    text = focus.lower()
    intents = [t for t in SEARCH_INTENT_TERMS if t in text][:3]
    if not intents and "manufacturer" in text:
        intents.append("manufacturer")
    if not intents and "package" in text and "packaging" not in text:
        intents.append("package")
    if not intents and "category" in text:
        intents.append("category")
    if len(intents) < 3 and (COMPANY_PROCUREMENT_FOLLOW_UP.search(text) or test(r"\b(can|could)\s+i\s+get\b", text, "i")):
        for t in ("stock", "availability", "quantity", "quote"):
            if t not in intents and len(intents) < 3:
                intents.append(t)
    return " ".join([tok, *intents]).strip()


def resolve_active_topic_part(messages=None, user_query: str = "") -> str:
    named = extract_requested_catalog_part(user_query)
    if named:
        return named
    tp = resolve_company_topic_from_messages([*slice_messages_for_active_topic(messages), {"role": "user", "content": user_query}])
    return tp or _resolve_active_part_for_follow_up(messages, user_query) or ""


def is_family_designation_token(token: str = "") -> bool:
    t = str(token or "").strip()
    if test(r"^\d{1,2}X[A-Z]{1,2}\d{2,}[A-Z0-9]*$", t):
        return True
    return len(t) >= 5 and test(r"[A-Z]", t) and test(r"\d", t) and "x" in t and test(r"^[A-Za-z0-9-]+$", t)


def family_subject_of_answer(body: str = "") -> str:
    text = str(body or "")
    opening = text[:240]
    return next((c for c in extract_part_candidates(text, max=8) if is_family_designation_token(c) and c in opening), "")


def resolve_company_topic_from_messages(messages=None) -> str:
    scoped = slice_messages_for_active_topic(messages)
    history = [m for m in scoped if m and m.get("role") in ("user", "assistant")][:-1][-40:]
    full = _lst(messages)
    user_turns = [m for m in history if m.get("role") == "user"]
    all_user_parts = [p for p in (_first(m.get("content")) for m in full[:-1] if (m or {}).get("role") == "user") if p]
    for ut in reversed(user_turns):
        at = next((i for i, m in enumerate(full) if m is ut), -1)
        has_prior = any(_user_has_part(m) for m in full[:max(0, at)])
        part = (extract_subject_part_candidates(ut.get("content") or "", max=3, has_prior_part=has_prior) or [""])[0]
        if not part:
            continue
        key = normalize_part_key(part)
        fuller = ""
        if len(key) >= 3:
            fuller = next((p for p in reversed(all_user_parts)
                           if len(normalize_part_key(p)) > len(key) and normalize_part_key(p).startswith(key)), "")
        return fuller or part
    for m in reversed(history):
        if m.get("role") != "assistant":
            continue
        body = strip_related_questions_section(m.get("content") or "")
        fam = family_subject_of_answer(body)
        if fam:
            return fam
        p = _first(body[:600])
        if p:
            return p
    return ""


def _last_standalone_user_question(messages) -> str:
    prior = [q for q in (str(m.get("content") or "").strip() for m in slice_messages_for_active_topic(messages)
                         if m and m.get("role") == "user") if q][:-1]
    for q in reversed(prior):
        if not is_company_follow_up(q):
            return q
    return prior[-1] if prior else ""


def _res(uq, sq, hint, fu, nfu):
    return {"userQuery": uq, "searchQuery": sq, "topicHint": hint, "isFollowUp": fu, "isNarrowFollowUp": nfu}


def _resolve_company_search_query(messages, user_query):
    lst = _lst(messages)
    if _is_explicit_topic_switch(user_query):
        return _res(user_query, user_query, "", False, False)
    if is_standalone_topic_anchor(user_query, lst):
        return _res(user_query, user_query, _first(user_query), False, False)
    parts_q = extract_part_candidates(user_query, max=2)
    if is_comparison_or_plural_reference_query(user_query):
        cmp_ = resolve_comparison_pair_from_thread(messages, user_query)
        if len(cmp_["pair"]) == 2:
            a, b = cmp_["pair"]
            return _res(user_query, f"{a} {b} compare specifications package stock", a, True, False)
        if is_compare_closest_matches_query(user_query):
            rec = collect_recommended_mpns_from_thread(messages, 4)
            anchor = ((rec[0] if rec else "") or _resolve_active_part_for_follow_up(messages, user_query)
                      or resolve_company_topic_from_messages(messages))
            merged = _build_merged_parametric_user_query(messages, user_query)
            return _res(user_query, merged or replace(f"{anchor} {user_query}", r"\s+", " ", "g").strip(), anchor or "", True, False)
    if parts_q:
        part = parts_q[0]
        discussed = part_discussed_earlier_in_thread(messages, part)
        facet = is_attribute_facet_question(user_query) or _is_facet_attribute_follow_up(user_query)
        return _res(user_query, build_part_search_query(user_query, part), part, discussed or facet,
                    facet or (discussed and is_narrow_company_follow_up(user_query)))
    if not is_company_follow_up(user_query):
        return _res(user_query, user_query, "", False, False)
    scope = pick_message_scope_for_search(messages, user_query)
    hint = _resolve_active_part_for_follow_up(messages, user_query) or resolve_company_topic_from_messages(scope)
    auth = resolve_authoritative_listed_mpn_from_thread(messages, user_query)
    if auth:
        hint = auth
    elif is_typo_clarification_follow_up(user_query) or is_prior_answer_recall_follow_up(user_query):
        corr = resolve_likely_corrected_part_from_thread(messages, user_query) or resolve_part_from_last_assistant(messages, user_query)
        if corr:
            hint = corr
    anchor = hint or _last_standalone_user_question(scope)
    if not anchor:
        return _res(user_query, user_query, "", False, False)
    sq = build_part_search_query(user_query, hint) if hint else replace(f"{anchor} {user_query}", r"\s+", " ", "g").strip()[:300]
    has_prior = any(m and m.get("role") == "assistant" and len(str(m.get("content") or "").strip()) >= 20 for m in lst)
    denial = has_prior and is_denial_reassurance_follow_up(user_query)
    typo, recall = is_typo_clarification_follow_up(user_query), is_prior_answer_recall_follow_up(user_query)
    facet = _is_facet_attribute_follow_up(user_query)
    return _res(user_query, sq, hint, True,
                not typo and not recall and (denial or facet or (has_prior and is_narrow_company_follow_up(user_query))))


def resolve_grounded_search_query(messages=None, advanced_energy: bool = False) -> dict:
    uq = extract_last_user_query(messages)
    if not uq:
        return {"userQuery": "", "searchQuery": "", "topicHint": "", "isFollowUp": False}
    if not advanced_energy:
        return _resolve_company_search_query(messages, uq)
    scope = pick_message_scope_for_search(messages, uq, advanced_energy=True)
    hints = _extract_product_hints_from_query(uq)
    follow = not is_new_topic_user_query(uq) and is_likely_product_follow_up(uq)
    hint = (hints[0] if hints else "") or (resolve_topic_hint_from_messages(scope) if follow else "")
    sq = uq
    if hint and hint not in hints:
        sq = f"{format_topic_label(hint)} {uq} Rochester Electronics official datasheet specifications".strip()
    elif follow and hint:
        sq = replace(f"{format_topic_label(hint)} {uq}", r"\s+", " ", "g").strip()
    narrow = should_use_narrow_answer_mode(scope, uq)
    return {"userQuery": uq, "searchQuery": sq, "topicHint": hint, "isFollowUp": bool((follow and hint) or narrow),
            "isNarrowFollowUp": narrow}

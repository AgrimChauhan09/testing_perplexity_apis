"""Multi-product thread memory for comparisons and ambiguous pronouns
(port of server/shared/conversationEntities.js)."""
from __future__ import annotations

from ..util.jsre import match_all, replace, rx, search, test
from .part_numbers import extract_part_candidates, is_package_code_in_text, normalize_part_key


def _first_part(text: str) -> str:
    return (extract_part_candidates(text, max=1) or [""])[0]


def _strip_related(content="") -> str:
    return replace(str(content), r"\n##\s*Related questions[\s\S]*$", "", "i").strip()


def is_memory_clarify_only_answer(text: str = "") -> bool:
    t = str(text or "").strip()
    if not t or len(t) > 320:
        return False
    return any(test(p, t, "i") for p in (r"Ask which two parts or records to compare", r"Ask which two orderable part numbers to compare",
                                          r"Ask which second orderable MPN to compare", r"Ask one short clarification: which two parts to compare"))


def _looks_like_measurement(token="") -> bool:
    t = str(token or "").strip()
    return (test(r"^[munpµk]?(?:v|a|w|hz|ohm|Ω)\s*\/\s*\d", t, "i")
            or test(r"^\d+(?:\.\d+)?\s*(?:[munpµk]?(?:v|a|w|hz|f|h|s|b)|kb|mb|°c|c|ppm)$", t, "i")
            or test(r"^\d{1,3}-?(?:qfp|lqfp|tqfp|soic|ssop|tssop|qfn|dfn|bga|fbga|dip|pdip|sot|son|lcc|plcc)$", t, "i"))


def collect_recommended_mpns_from_thread(messages=None, max_: int = 8) -> list[str]:
    ordered, seen = [], set()

    def push(part):
        k = normalize_part_key(part)
        if not k or k in seen:
            return
        seen.add(k)
        ordered.append(part)

    for msg in messages if isinstance(messages, list) else []:
        if (msg or {}).get("role") != "assistant":
            continue
        body = _strip_related(str(msg.get("content") or ""))
        for m in match_all(r"\*\*([A-Z0-9][A-Z0-9._\-/]{4,})\*\*", body, "g"):
            part = _first_part(m.group(1))
            if part and not _looks_like_measurement(part) and not is_package_code_in_text(part, body):
                push(part)
        for part in parse_ordered_products_from_assistant_body(body):
            push(part)
            if len(ordered) >= max_:
                return ordered
    return ordered[:max_]


def is_compare_closest_matches_query(text: str = "") -> bool:
    q = str(text or "").strip()
    return test(r"\bcompare\b", q, "i") and test(r"\b(closest|three|3|matches|alternatives|options)\b", q, "i")


def collect_user_introduced_parts(messages=None, max_: int = 8) -> list[str]:
    seen, ordered = set(), []
    for msg in messages if isinstance(messages, list) else []:
        if (msg or {}).get("role") != "user":
            continue
        for part in extract_part_candidates(str(msg.get("content") or ""), max=3):
            k = normalize_part_key(part)
            if not k or k in seen:
                continue
            seen.add(k)
            ordered.append(part)
            if len(ordered) >= max_:
                return ordered
    return ordered


def parse_ordered_products_from_assistant_body(text: str = "") -> list[str]:
    body = _strip_related(str(text or ""))
    ordered, seen = [], set()

    def push(part):
        k = normalize_part_key(part)
        if not k or k in seen or is_package_code_in_text(part, body):
            return
        seen.add(k)
        ordered.append(part)

    for line in body.split("\n"):
        t = line.strip()
        if not t:
            continue
        numbered = search(r"^(\d+)[.)]\s+(.+)$", t)
        bullet = search(r"^(?:[-*•]|•)\s+(.+)$", t)
        segment = numbered.group(2) if numbered else bullet.group(1) if bullet else ""
        if segment:
            lm = search(r"^\*\*([^*]{1,60}):\*\*", segment) or search(r"^([A-Za-z][\w ()/-]{1,40}):\s", segment)
            label = lm.group(1) if lm else ""
            if label and test(r"[a-z]", label):
                continue
            part = _first_part(segment)
            if part and not _looks_like_measurement(part):
                push(part)
            continue
        lead = search(r"^#{1,4}\s+\**([A-Z0-9][A-Z0-9._\-/]{4,})\**(?:\s+[A-Z]{1,4})?(?:\s*[(—–-].*)?\s*$", t)
        if lead:
            part = _first_part(lead.group(1))
            if part:
                push(part)
            continue
        dash = search(r"^([A-Z0-9][A-Z0-9._\-/]{4,})\s*[—–-]\s+", t)
        if dash:
            part = _first_part(dash.group(1))
            if part:
                push(part)
            continue
        if test(r"^[A-Z0-9][A-Z0-9._\-/]{5,}(?:\s+[A-Z]{1,4})?\s*$", t):
            part = _first_part(t)
            if part:
                push(part)
            continue
        if "|" not in t:
            continue
        cells = [c.strip() for c in t.split("|") if c.strip()]
        if len(cells) < 2 or all(test(r"^:?-{3,}:?$", c) for c in cells):
            continue
        if test(r"^#?\s*part\b|^opn\b|^mpn\b", cells[0], "i"):
            continue
        if test(r"^(attribute|spec|parameter|field|property)\b", cells[0], "i"):
            for cell in cells[1:]:
                hp = _first_part(cell)
                if hp:
                    push(hp)
            continue
        if test(r"^\d+$", cells[0]):
            part = _first_part(cells[1] or " ".join(cells))
            if part:
                push(part)
            continue
        part = _first_part(" ".join(cells))
        if part:
            push(part)
    return ordered


def parse_product_listing_table_header(cells=None) -> dict:
    cells = cells or []
    idx = {"part": -1, "manufacturer": -1, "package": -1, "category": -1, "description": -1, "stock": -1, "price": -1}
    for i, cell in enumerate(cells):
        c = replace(cell, r"\*+", "", "g").strip().lower()
        if test(r"part\s*number|^opn$|^mpn$", c):
            idx["part"] = i
        elif test(r"^manufacturer$", c):
            idx["manufacturer"] = i
        elif test(r"^package$", c):
            idx["package"] = i
        elif test(r"^category$|^technology", c):
            idx["category"] = i
        elif test(r"^description$", c):
            idx["description"] = i
        elif test(r"^stock$|availability", c):
            idx["stock"] = i
        elif test(r"^price$|pricing", c):
            idx["price"] = i
    if idx["part"] < 0 and len(cells) >= 2:
        idx["part"] = 1
    return idx


def collect_recent_assistant_product_order(messages=None, max_: int = 8) -> list[str]:
    for m in reversed(messages if isinstance(messages, list) else []):
        if (m or {}).get("role") != "assistant":
            continue
        order = parse_ordered_products_from_assistant_body(str(m.get("content") or ""))
        if order:
            return order[:max_]
    return []


ORDINAL_INDEX = {"first": 0, "second": 1, "third": 2, "fourth": 3, "fifth": 4}


def resolve_ordinal_product_index(user_query: str = "") -> int:
    q = str(user_query or "").lower()
    if test(r"\b(?:top|best|recommended)\s+(?:pick|choice|option|candidate|recommendation)\b", q):
        return 0
    if not test(r"\b(one|part|product|item|pick|choice|option|candidate)\b", q):
        return -1
    for word, idx in ORDINAL_INDEX.items():
        if test(rf"\b{word}\b", q):
            return idx
    for pat in (r"\b(\d+)(?:st|nd|rd|th)\b", r"\b(\d{1,2})\s+(?:product|part|item|one)\b", r"\b(?:product|part|item)\s+(\d{1,2})\b",
                r"\bof\s+(?:the\s+)?(\d{1,2})\s+(?:product|part|item|one)\b"):
        m = search(pat, q)
        if m:
            return max(0, int(m.group(1)) - 1)
    return -1


def is_ordinal_product_reference_query(user_query: str = "") -> bool:
    return resolve_ordinal_product_index(user_query) >= 0


def collect_assistant_named_parts(messages=None, max_: int = 8) -> list[str]:
    seen, ordered = set(), []
    for msg in messages if isinstance(messages, list) else []:
        if (msg or {}).get("role") != "assistant":
            continue
        body = _strip_related(str(msg.get("content") or ""))[:2000]
        for part in extract_part_candidates(body, max=4):
            k = normalize_part_key(part)
            if not k or k in seen:
                continue
            seen.add(k)
            ordered.append(part)
            if len(ordered) >= max_:
                return ordered
    return ordered


def is_comparison_or_plural_reference_query(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q:
        return False
    return (test(r"\b(both|them|they|these two|those two|the two|compare|comparison|difference between|diff between|versus|vs\.?)\b", q, "i")
            or test(r"\bwhat(?:'s| is) the difference\b", q, "i"))


def is_comparison_summary_request(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q:
        return False
    if test(r"\b(summar(?:y|ise|ize)|conclusion|takeaway|wrap(?:ping)?\s*up|bottom\s*line|overall)\b", q, "i"):
        return (test(r"\b(comparison|compare|versus|vs\.?|difference|table|these|them|both)\b", q, "i")
                or test(r"^(?:summar(?:ise|ize)|conclusion|takeaway|wrap it up)[\s!.?]*$", q, "i"))
    return test(r"\b(what(?:'s| is)\s+the\s+conclusion|which\s+(?:should|would)\s+i\s+(?:pick|choose|use))\b", q, "i")


def extract_last_comparison_summary(messages=None) -> str:
    for m in reversed(messages if isinstance(messages, list) else []):
        if (m or {}).get("role") != "assistant":
            continue
        body = str(m.get("content") or "")
        match = search(r"#{1,3}\s*Summary\s*\n+([\s\S]*?)(?=\n#{1,3}\s|\s*$)", body, "i")
        prose = replace(replace(str(match.group(1) if match else ""), r"\[[^\]]+\]\([^)]+\)", "", "g"), r"For order-specific confirmation[\s\S]*", "", "i").strip()
        if len(prose) >= 60 and not test(r"^\|", prose) and not test(r"^\s*\|", prose):
            return f"## Summary\n\n{str(match.group(1)).strip()}"
    return ""


def parse_last_comparison_pair_from_thread(messages=None) -> list[str]:
    for m in reversed(messages if isinstance(messages, list) else []):
        if (m or {}).get("role") != "assistant":
            continue
        body = _strip_related(str(m.get("content") or ""))
        h = search(r"\|\s*Attribute\s*\|\s*([A-Za-z0-9][A-Za-z0-9._\-/]{3,})\s*\|\s*([A-Za-z0-9][A-Za-z0-9._\-/]{3,})\s*\|", body, "i")
        if h:
            a, b = _first_part(h.group(1)), _first_part(h.group(2))
            if a and b and a.upper() != b.upper():
                return [a, b]
        vs = search(r"\*\*([A-Za-z0-9][A-Za-z0-9._\-/]{3,})\*\*\s+(?:vs\.?|versus)\s+\*\*([A-Za-z0-9][A-Za-z0-9._\-/]{3,})\*\*", body, "i")
        if vs:
            a, b = _first_part(vs.group(1)), _first_part(vs.group(2))
            if a and b:
                return [a, b]
    return []


def parse_requested_unit_count(text: str = ""):
    raw = str(text or "")
    if test(r"[°º]|celsius|fahrenheit|\b(?:mhz|khz|ghz|mv|mA|uA|µa)\b", raw, "i") and not test(r"\b(?:units?|pcs|pieces?|qty|quantity)\b", raw, "i"):
        return None
    q = raw.replace(",", "")
    for pat in (r"\b(\d{1,9})\s*(?:units?|pcs|pieces?|qty)\b",
                r"\b(?:need|order|buy|want|purchase|require)\s+(?!to\b)(?:about|around|approximately\s+)?(\d{1,9})\b",
                r"\b(\d{1,9})\s*[- ]?\s*(?:unit|units)\s*build\b", r"\b(?:and\s+)?for\s+(\d{1,9})\b", r"\b(?:what|how)\s+about\s+(\d{1,9})\b"):
        m = search(pat, q, "i")
        if m:
            return int(m.group(1))
    return None


def pending_commerce_quantity_awaiting_mpn(messages=None, user_query: str = ""):
    if not extract_part_candidates(user_query, max=1):
        return None
    last_assistant = prior_user = ""
    seen_current = False
    for m in reversed(messages if isinstance(messages, list) else []):
        if not m:
            continue
        if m.get("role") == "user" and not seen_current:
            seen_current = True
            continue
        if m.get("role") == "assistant" and seen_current and not last_assistant:
            last_assistant = str(m.get("content") or "")
            continue
        if m.get("role") == "user" and seen_current and last_assistant and not prior_user:
            prior_user = str(m.get("content") or "")
            break
    if not test(r"which.{0,120}(part(?:\s+number)?|mpn|sku|orderable)", last_assistant, "i") and not test(r"orderable part number should i use", last_assistant, "i"):
        return None
    return parse_requested_unit_count(prior_user)


def is_same_part_equivalence_question(text: str = "") -> bool:
    return test(r"\b(same part|same sku|same as|equivalent|alternate sku|rosfgd|duplicate)\b", str(text or ""), "i")


def _longest_assistant_product_order(messages=None, max_: int = 12) -> list[str]:
    best: list[str] = []
    for m in messages if isinstance(messages, list) else []:
        if (m or {}).get("role") != "assistant":
            continue
        order = parse_ordered_products_from_assistant_body(str(m.get("content") or ""))
        if len(order) > len(best):
            best = order
    return best[:max_]


PACKAGE_CODE_RE = rx(r"^(?:TO|SOT|SOD|SOIC|SO|DIP|PDIP|CDIP|CERDIP|QFN|VQFN|DFN|TDFN|UDFN|WSON|SON|LQFP|TQFP|QFP|BGA|FBGA|LGA|TSSOP|SSOP|MSOP|TSOP|SC|DO|SMA|SMB|SMC|TSOT|WLCSP|PLCC|LCC|DPAK|D2PAK|HSOP|PSOP|SIP|ZIP)[-\s]?\d", "i")


def is_package_designation(token: str = "") -> bool:
    s_ = str(token or "").strip()
    return bool(PACKAGE_CODE_RE.search(s_)) or test(r"^\d{1,3}-(?:CDIP|DIP|SOIC|QFN|DFN|TSSOP|SSOP|LQFP|TQFP|BGA|LGA|LCC|PLCC)\b", s_, "i")


def is_same_part_plural_question(user_query: str = "") -> bool:
    q = str(user_query or "")
    if len(extract_part_candidates(q, max=2)) >= 2:
        return False
    if test(r"\b(?:another|other|alternative|second|different)\s+(?:part|mpn|opn|device|chip|ic|model|manufacturer)s?\b|\b(?:vs\.?|versus)\s", q, "i"):
        return False
    if test(r"\b(?:two|three|four|\d+|several|multiple|many)\s+of\s+(?:them|these|those|it)\b|\bcascad\w*|\bin\s+(?:series|parallel)\b|\bshare\s+(?:one|a|the|same)\b", q, "i"):
        return True
    return test(r"\b(?:grades?|versions?|variants?|suffix(?:es)?|speed\s+grades?|temperature\s+grades?|ordering\s+codes?)\b", q, "i")


_EMPTY = {"pair": [], "needsClarification": False, "clarifyPrompt": ""}


def resolve_comparison_pair_from_thread(messages=None, user_query: str = "") -> dict:
    if is_same_part_plural_question(user_query):
        return dict(_EMPTY)
    out = _resolve_pair_inner(messages, user_query)
    if any(is_package_designation(p) for p in (out.get("pair") or [])):
        return dict(_EMPTY)
    if len(out.get("pair") or []) == 2 and same_datasheet_family(out["pair"][0], out["pair"][1]):
        return dict(_EMPTY)
    return out


def _resolve_pair_inner(messages, user_query: str) -> dict:
    user_parts = collect_user_introduced_parts(messages)
    q = replace(str(user_query or "").strip(), r"\bboth\s+(?:the\s+)?(?:sides?|ends?|channels?|supplies|supply\s+rails?|rails?|directions?|edges?|inputs?|outputs?|modes?|polarities|voltages?|temperatures?|conditions?|loads?|pins?)\b", " ", "gi")
    order = _longest_assistant_product_order(messages)
    if test(r"\bcompare\b", q, "i") and len(order) >= 2:
        if (test(r"\bfirst\s+(two|2)\b", q, "i") or test(r"\bfirst\s+and\s+second\b", q, "i")
                or (test(r"\bfirst\b", q, "i") and test(r"\btwo\b", q, "i") and not test(r"\bthird\b", q, "i")) or test(r"\bearly\s+5\b", q, "i")):
            return {"pair": order[:2], "needsClarification": False, "clarifyPrompt": ""}
    named = extract_part_candidates(q, max=2)
    comparison_intent = test(r"\bcompare\b|\bversus\b|\bvs\.?\b|\bdifference between\b", q, "i") or is_comparison_or_plural_reference_query(q)
    if len(named) >= 2 and comparison_intent:
        return {"pair": named[:2], "needsClarification": False, "clarifyPrompt": ""}
    if is_comparison_summary_request(q):
        prior = parse_last_comparison_pair_from_thread(messages)
        if len(prior) == 2:
            return {"pair": prior, "needsClarification": False, "summaryOnly": True,
                    "clarifyPrompt": f"Summarize the comparison of **{prior[0]}** vs **{prior[1]}** only."}
    single = test(r"\b(it|its|it's|this (?:part|device|chip|ic|one))\b", q, "i") and not test(r"\b(both|them|they|their|these|those|the two|each|either|other)\b", q, "i")
    if single and not named:
        return dict(_EMPTY)
    if len(user_parts) >= 2 and test(r"\b(both|them|they|these two|those two|the two)\b", q, "i") and (is_comparison_or_plural_reference_query(q) or test(r"\bcompare\b", q, "i")):
        pair = user_parts[-2:]
        return {"pair": pair, "needsClarification": False,
                "clarifyPrompt": f"Compare only **{pair[0]}** and **{pair[1]}** — the two parts the user has been discussing. Do not introduce other SKUs."}
    if len(user_parts) == 2 and (is_comparison_or_plural_reference_query(q) or test(r"\bcompare\b", q, "i")):
        pair = user_parts[-2:]
        return {"pair": pair, "needsClarification": False, "clarifyPrompt": f"Compare only **{pair[0]}** and **{pair[1]}** — do not introduce other SKUs."}
    if is_comparison_summary_request(q) and len(named) < 2:
        return {"pair": [], "needsClarification": True,
                "clarifyPrompt": "Ask which two orderable MPNs the summary should cover — a prior comparison table was not found."}
    if is_comparison_or_plural_reference_query(q) or test(r"\bcompare\b", q, "i"):
        if is_compare_closest_matches_query(q) and len(named) < 2:
            return dict(_EMPTY)
        recommended = collect_recommended_mpns_from_thread(messages, 6)
        refers = test(r"\b(both|them|they|these|those|the\s+two|you\s+(?:recommended|suggested|listed|mentioned|gave|showed)|above|previous|earlier)\b", q, "i")
        if len(named) < 2 and len(recommended) >= 2 and (refers or len(user_parts) < 2):
            extra = [p for p in named if not any(normalize_part_key(r) == normalize_part_key(p) for r in recommended)]
            pair = (extra + recommended)[:2]
            return {"pair": pair, "needsClarification": False,
                    "clarifyPrompt": f"Compare **{pair[0]}** and **{pair[1]}** — the parts recommended earlier in this conversation."}
        if len(named) == 1 and not test(r"\b(?:another|other|alternative|second|different|similar)\s+(?:part|mpn|opn|device|chip|ic|model)s?\b|\b(?:vs\.?|versus)\s|\bwith\s+(?:another|other|a\s+different)\b", q, "i"):
            return dict(_EMPTY)
        if (len(named) <= 1 and test(r"\b(?:grades?|versions?|variants?|suffix(?:es)?|options?|speed\s+grades?|temperature\s+grades?|ordering\s+codes?)\b", q, "i")
                and not test(r"\b(?:another|other|alternative|second|different)\s+(?:part|mpn|opn|device|chip|ic|model|manufacturer)s?\b", q, "i")):
            return dict(_EMPTY)
        known = (named[0] if named else "") or (user_parts[-1] if user_parts else "")
        return {"pair": [], "needsClarification": True,
                "clarifyPrompt": (f"Ask which second orderable MPN to compare with **{known}**. Do not invent a second SKU and do not treat a package code as a part number."
                                  if known else "Ask which two orderable part numbers to compare. Do not guess SKUs or package codes that were not named by the user.")}
    return dict(_EMPTY)


def build_underspecified_comparison_reply(known_part: str = "") -> str:
    known = str(known_part or "").strip()
    if known:
        return f"I can run a comparison, but I need two orderable part numbers. You were looking at **{known}**. What is the second MPN you want to compare it with?"
    return "I can compare two Rochester parts side by side — which two orderable MPNs should I use?"


def same_datasheet_family(a: str = "", b: str = "") -> bool:
    x, y = normalize_part_key(a), normalize_part_key(b)
    if not x or not y or x == y:
        return False
    for ln in range(min(len(x), len(y)), 4, -1):
        for i in range(0, len(x) - ln + 1):
            sub = x[i:i + ln]
            if test(r"\d", sub) and test(r"[A-Z]", sub, "i") and sub in y:
                return True
    return False

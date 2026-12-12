"""Conversation-scoped technical constraints (port of server/intent/rochesterQueryConstraints.js)."""
from __future__ import annotations

import math

from ..shared.conversation_context import slice_messages_for_active_topic_window
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part, is_part_like_token
from ..util.js import js_round, num_str
from ..util.jsre import match_all, replace, rx, search, test

REPLACE_PRIOR_RE = r"\b(instead|rather than|forget|ignore|drop|without|no longer|not the|switch to|change to|replace)\b"
PRODUCT_TYPE_RE = (r"\b(ldo|linear regulator|low[- ]?dropout|regulator|mosfet|fet|mcu|microcontroller|memory|sram|flash|eeprom|op[- ]?amp|"
                   r"operational amplifier|sensor|adc|dac|diode|transistor|igbt|gan|timer|clock|driver|supervisor|connector|relay)\b")
PACKAGE_RE = r"\b(soic|sot[- ]?\d+|qfn|dfn|msop|tssop|bga|wlcsp|dip|pdip|to-?\d{2,3}|surface[- ]?mount|smd|through[- ]?hole)\b"
_DEG = r"(?:°|deg(?:ree)?s?\s*)?"


def _parse_temperature_range(q=""):
    m = search(rf"(?:^|[\s(,])(-?\d+)\s*{_DEG}(?:to|through|-)\s*(-?\d+)\s*{_DEG}c\b", str(q or ""), "i")
    if not m:
        return None, None
    return int(m.group(1)), int(m.group(2))


def parse_operating_temp_min_c_from_query(text: str = ""):
    """Single-point minimum operating temperature (e.g. "needs to operate at −40°C")."""
    q = str(text or "").replace("−", "-")
    lo, hi = _parse_temperature_range(q)
    if lo is not None and hi is not None:
        return min(lo, hi)
    m = search(rf"\b(?:must|should|needs?\s+to|has\s+to|required\s+to)\s+(?:operate|work|run|function|survive)\s+(?:at|down\s+to|from|over|up\s+to|between)\s*(-?\d+)\s*{_DEG}c\b", q, "i")
    if m:
        return int(m.group(1))
    s = replace(q, rf"\bt\s?[ajc]\s*=\s*-?\d+\s*{_DEG}\s*c\b", " ", "gi")
    s = replace(s, rf"-?\d+\s*{_DEG}c\s+(?:ambient|air|case|junction)\b", " ", "gi")
    s = replace(s, rf"\b(?:ambient|junction|case|die)(?:\s+temperature)?\s+(?:of|at|=)\s*-?\d+\s*{_DEG}c\b", " ", "gi")
    s = replace(s, rf"\bat\s+-?\d+\s*{_DEG}c\b(?=[^.?!]*\b(?:rise|dissipat|junction|thermal|derat|recovery|loss)\b)", " ", "gi")
    s = replace(s, rf"\b(?:rise|dissipat\w*|junction|thermal|derat\w*|recovery|loss)\b[^.?!]{{0,60}}?\bat\s+-?\d+\s*{_DEG}c\b", " ", "gi")
    if test(r"\b(?:operate|operating)\s+at\b", s, "i") or test(r"\b(?:temp|temperature|industrial|extended|cold)\b", s, "i"):
        m = search(rf"(-?\d+)\s*{_DEG}c\b", s, "i")
        if m:
            return int(m.group(1))
    return None


MIN_CURRENT_RE = r"\b(?:at least|minimum|≥|>=|min\.?)\s*(\d+(?:\.\d+)?)\s*(ma|a|ua|µa|μa)\b"


def _num(s):
    f = float(s)
    return int(f) if f.is_integer() else f


def _parse_current_ma(m):
    if not m:
        return None
    n = _num(m.group(1))
    unit = str(m.group(2) or "ma").lower()
    if unit == "a":
        return n * 1000
    if unit in ("ua", "µa", "μa"):
        return n / 1000
    return n


def _empty():
    return {"productTypes": [], "outputVoltageV": None, "minOutputCurrentMa": None, "packageHints": [], "tempMinC": None, "tempMaxC": None,
            "minFlashKb": None, "namedPart": ""}


def extract_constraints_from_text(text: str = "") -> dict:
    """Hard constraints from one user message (generic, no part-specific rules)."""
    from ..catalog.catalog_filters import extract_output_voltage_hint
    q = str(text or "").strip()
    out = _empty()
    if not q:
        return out
    cand = extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0] or ""
    out["namedPart"] = cand if is_part_like_token(cand) else ""
    m = search(PRODUCT_TYPE_RE, q, "i")
    if m:
        out["productTypes"].append(replace(m.group(1).lower(), r"\s+", " ", "g"))
    v = extract_output_voltage_hint(q)
    if v is not None:
        out["outputVoltageV"] = v
    ma = _parse_current_ma(search(MIN_CURRENT_RE, q, "i"))
    if ma is not None:
        out["minOutputCurrentMa"] = ma
    for pm in match_all(PACKAGE_RE, q, "gi"):
        pkg = str(pm.group(0) or "").strip()
        if pkg and pkg.lower() not in out["packageHints"]:
            out["packageHints"].append(pkg.lower())
    out["tempMinC"], out["tempMaxC"] = _parse_temperature_range(q)
    only = parse_operating_temp_min_c_from_query(q)
    if only is not None and out["tempMinC"] is None:
        out["tempMinC"] = only
    if test(r"\bindustrial\s+temperature\b", q, "i") and out["tempMinC"] is None:
        out["tempMinC"] = -40
    fm = search(r"\b(?:at least|minimum|≥|>=)\s*(\d+(?:\.\d+)?)\s*(kb|mb)\s*(?:of\s+)?flash\b", q, "i")
    if fm:
        n = float(fm.group(1))
        out["minFlashKb"] = int(js_round(n * 1024) if fm.group(2).lower() == "mb" else js_round(n))
    return out


def _merge_arr(prev, nxt, rep):
    if not nxt:
        return list(prev)
    if rep or not prev:
        return list(dict.fromkeys(nxt))
    return list(dict.fromkeys([*prev, *nxt]))


def _merge_scalar(prev, nxt, rep):
    return prev if nxt is None or nxt == "" else nxt


def merge_conversation_constraints(messages=None, user_query: str = "") -> dict:
    scoped = slice_messages_for_active_topic_window(messages or [])
    texts = [t for t in [*(str(m.get("content") or "").strip() for m in scoped if (m or {}).get("role") == "user"), str(user_query or "").strip()] if t]
    merged = _empty()
    for t in texts:
        c = extract_constraints_from_text(t)
        rep = test(REPLACE_PRIOR_RE, t, "i")
        merged = {"productTypes": _merge_arr(merged["productTypes"], c["productTypes"], rep),
                  **{k: _merge_scalar(merged[k], c[k], rep) for k in ("outputVoltageV", "minOutputCurrentMa", "tempMinC", "tempMaxC", "minFlashKb")},
                  "packageHints": _merge_arr(merged["packageHints"], c["packageHints"], rep),
                  "namedPart": c["namedPart"] or merged["namedPart"]}
    # keep the JS key order
    return {k: merged[k] for k in _empty()}


def classify_rochester_query_intent(user_query: str = "", messages=None) -> dict:
    """Catalogue listing ("give me N products") vs parametric technical selection."""
    from ..commerce.commerce_intent import product_list_count_from_query
    q = str(user_query or "").strip()
    plan = product_list_count_from_query(q)
    c = merge_conversation_constraints(messages, q)
    hard = (c["outputVoltageV"] is not None or c["minOutputCurrentMa"] is not None or c["tempMinC"] is not None or c["minFlashKb"] is not None
            or bool(c["productTypes"]))
    count = (plan or {}).get("count")
    if count and not hard:
        return {"kind": "catalog_list", "requestedCount": count, "constraints": c}
    if hard or test(r"\b(find|recommend|suggest|need|looking for|filter|match)\b", q, "i"):
        return {"kind": "technical_selection", "requestedCount": count or None, "constraints": c}
    if c["namedPart"]:
        return {"kind": "part_brief", "requestedCount": None, "constraints": c}
    return {"kind": "general", "requestedCount": count or None, "constraints": c}


def augment_search_query_with_constraints(base_query: str = "", constraints=None) -> str:
    c = constraints or {}
    parts = [str(base_query or "").strip()]
    if c.get("outputVoltageV") is not None:
        parts.append(f"{num_str(c['outputVoltageV'])} V")
    if c.get("minOutputCurrentMa") is not None:
        parts.append(f"{num_str(c['minOutputCurrentMa'])} mA")
    parts += list(c.get("productTypes") or []) + list(c.get("packageHints") or [])
    if c.get("tempMinC") is not None and c.get("tempMaxC") is not None:
        parts.append(f"{num_str(c['tempMinC'])}C to {num_str(c['tempMaxC'])}C")
    elif c.get("tempMinC") is not None:
        parts.append(f"{num_str(c['tempMinC'])}C min")
    if c.get("minFlashKb") is not None:
        parts.append(f"{num_str(c['minFlashKb'])} KB flash minimum")
    return " ".join(p for p in parts if p).strip()


def build_merged_parametric_user_query(messages=None, user_query: str = "") -> str:
    """Full engineering-selection text for parametric RAG (cumulative user turns in topic)."""
    scoped = slice_messages_for_active_topic_window(messages or [])
    lines = [t for t in (str(m.get("content") or "").strip() for m in scoped if (m or {}).get("role") == "user") if t]
    tail = str(user_query or "").strip()
    if tail and (not lines or lines[-1] != tail):
        lines.append(tail)
    return replace(" ".join(lines), r"\s+", " ", "g").strip()[:900]


def format_constraints_for_synthesis(constraints=None) -> str:
    c = constraints or {}
    lines = []
    if c.get("productTypes"):
        lines.append(f"Product type filters (cumulative): {', '.join(c['productTypes'])}")
    if c.get("outputVoltageV") is not None:
        lines.append(f"Required output voltage: {num_str(c['outputVoltageV'])} V")
    if c.get("minOutputCurrentMa") is not None:
        lines.append(f"Minimum output/load current: {num_str(c['minOutputCurrentMa'])} mA")
    if c.get("packageHints"):
        lines.append(f"Package preferences: {', '.join(c['packageHints'])}")
    if c.get("tempMinC") is not None and c.get("tempMaxC") is not None:
        lines.append(f"Operating temperature span mentioned: {num_str(c['tempMinC'])} °C to {num_str(c['tempMaxC'])} °C")
    elif c.get("tempMinC") is not None:
        lines.append(f"Minimum operating temperature required: {num_str(c['tempMinC'])} °C")
    if c.get("minFlashKb") is not None:
        lines.append(f"Minimum program flash: {num_str(c['minFlashKb'])} KB")
    if not lines:
        return ""
    return ("ACTIVE TECHNICAL CONSTRAINTS (from this conversation — treat as hard filters unless evidence proves a row fails):\n"
            + "\n".join(f"- {line}" for line in lines))

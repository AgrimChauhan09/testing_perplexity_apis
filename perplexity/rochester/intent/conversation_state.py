"""Structured multi-turn constraints (port of server/intent/rochesterConversationState.js)."""
from __future__ import annotations

from ..shared.conversation_entities import collect_user_introduced_parts, parse_ordered_products_from_assistant_body
from ..shared.part_numbers import extract_part_candidates
from ..util.js import num_str
from ..util.jsre import replace, rx, search, test
from .claim_context import extract_last_rochester_claim
from .intent import classify_rochester_intent

FLASH_RE = rx(r"\b(?:at least|>=|≥|minimum|min\.?)\s*(\d+(?:\.\d+)?)\s*(?:kb|k\s*b)\s*(?:of\s+)?flash\b", "i")
FLASH_RE2 = rx(r"\bflash\b[^.]{0,40}\b(?:at least|>=|≥|minimum)\s*(\d+(?:\.\d+)?)\s*(?:kb|k\s*b)\b", "i")
TEMP_RANGE_RE = rx(r"[−-]?\d+\s*°?\s*c\s*to\s*[+]?\s*\d+\s*°?\s*c", "i")
INDUSTRIAL_TEMP_RE = rx(r"\bindustrial[- ]temperature\b", "i")


def _n(s: str):
    f = float(s)
    return int(f) if f.is_integer() else f


def _empty_state() -> dict:
    return {"partNumbers": [], "manufacturerFilter": None, "requireInStock": False, "flashMinKb": None, "temperatureNote": None,
            "supplyVoltageV": None, "railToRail": False, "lowOffset": False, "gateDriveV": None, "loadVoltageV": None, "loadCurrentA": None,
            "package": None, "quantity": None, "targetDeliveryNote": None, "rohsRequired": False, "reachRequired": False, "complianceNotes": [],
            "lowPowerMcu": False, "priorRecommendedMpns": [], "threadPartHistory": [], "removedManufacturerOnly": False, "removedConstraints": [],
            "intentPrimary": None, "intentSecondary": [], "lastClaimType": None, "lastClaimText": ""}


def _mpns_from_assistant_table(content="") -> list[str]:
    mpns = []
    for line in str(content or "").split("\n"):
        if "|" not in line or test(r"part number", line, "i"):
            continue
        cells = [c.strip() for c in line.split("|") if c.strip()]
        if len(cells) < 2:
            continue
        p = extract_part_candidates(cells[1] or cells[0], max=1)
        if p:
            mpns.append(p[0])
    return mpns[:12]


def _parse_flash_min_kb(t=""):
    m = FLASH_RE.search(t) or FLASH_RE2.search(t) or search(r"\b(\d+)\s*(?:kb|k\s*b)\s+flash\b", t, "i")
    return _n(m.group(1)) if m else None


def _parse_temperature(t=""):
    if TEMP_RANGE_RE.search(t):
        m = search(r"([−-]?\d+)\s*°?\s*c\s*to\s*([+]?\s*\d+)\s*°?\s*c", t, "i")
        if m:
            return f"{m.group(1).replace('−', '-', 1)}°C to {replace(m.group(2), r'\s+', '', 'g')}°C"
    if INDUSTRIAL_TEMP_RE.search(t):
        return "industrial temperature rating"
    m = search(r"\boperate at\s*([−-]?\d+)\s*°?\s*c\b", t, "i")
    if m:
        return f"operating down to {m.group(1).replace('−', '-', 1)}°C"
    return None


_RM = r"\b(?:no longer|remove|drop|without)\b[^.]{0,40}"


def _apply_user_turn(state: dict, text="") -> dict:
    t = str(text or "").strip()
    if not t:
        return state
    for p in extract_part_candidates(t, max=3):
        if p not in state["partNumbers"]:
            state["partNumbers"].append(p)
    if test(r"\bonly\s+stmicro(?:electronics)?\b", t, "i"):
        state["manufacturerFilter"], state["removedManufacturerOnly"] = "STMicroelectronics", False
    if test(r"\b(include other manufacturers|other manufacturers|remove.*manufacturer|not only\s+stmicro)\b", t, "i"):
        state["manufacturerFilter"], state["removedManufacturerOnly"] = None, True
    if (test(r"\b(only\s+show|show\s+only|filter\s+to|limit\s+to)\b.*\b(available|in\s+stock|stocked)\b", t, "i")
            or test(r"\b(available|in\s+stock)\s+(only|now)\b", t, "i") or test(r"\b(?:that are|which are)\s+in stock\b", t, "i")):
        state["requireInStock"] = True
    fl = _parse_flash_min_kb(t)
    if fl is not None:
        state["flashMinKb"] = fl
    tp = _parse_temperature(t)
    if tp:
        state["temperatureNote"] = tp
    if test(r"\blow[- ]power\b", t, "i") and test(r"\bmicrocontroller|mcu\b", t, "i"):
        state["lowPowerMcu"] = True
    if test(r"\bsingle\s+5\s*v\b", t, "i") or test(r"\b5\s*v\s+supply\b", t, "i"):
        state["supplyVoltageV"] = 5
    if test(r"\brail[- ]to[- ]rail\b", t, "i"):
        state["railToRail"] = True
    if test(r"\blow\s+offset\b", t, "i"):
        state["lowOffset"] = True
    if test(r"\b3\.3\s*v\b", t, "i") and test(r"\b(gate|microcontroller|logic)\b", t, "i"):
        state["gateDriveV"] = 3.3
    if test(r"\b24\s*v\b", t, "i") and test(r"\b(load|switch)\b", t, "i"):
        state["loadVoltageV"] = 24
    lr = search(r"\b(\d+(?:\.\d+)?)\s*a?\s*(?:to|–|-)\s*(\d+(?:\.\d+)?)\s*a\b", t, "i")
    la = search(r"\b(\d+(?:\.\d+)?)\s*a\b", t, "i")
    at = search(r"\bat\s+(\d+(?:\.\d+)?)\s*a\b", t, "i")
    if lr and test(r"\bload\b", t, "i"):
        state["loadCurrentA"] = f"{lr.group(1)} to {lr.group(2)}"
    elif la and test(r"\bload\b", t, "i"):
        state["loadCurrentA"] = _n(la.group(1))
    elif at:
        state["loadCurrentA"] = _n(at.group(1))
    qty = search(r"\b([\d,]+)\s*(?:units?|pcs|pieces)\b", t, "i")
    if qty:
        state["quantity"] = qty.group(1).replace(",", "")
    if test(r"\brohs[- ]?compliant\b", t, "i"):
        state["rohsRequired"] = True
    if test(r"\breach\b", t, "i") and test(r"\b(compliant|require)", t, "i"):
        state["reachRequired"] = True
    if test(r"\b(itar|ear|eccn|aerospace|automotive|medical|defense)\b", t, "i"):
        note = search(r"\b(itar|ear|eccn|aerospace|automotive|medical|defense)[^.]{0,60}", t, "i")
        if note:
            state["complianceNotes"].append(note.group(0).strip()[:80])
    d = search(r"\b(deliver|delivery|ship)\b[^.]{0,40}\b(by|before|on)\s+([A-Za-z0-9 ,/-]+)", t, "i")
    if d:
        state["targetDeliveryNote"] = d.group(0).strip()[:100]
    if test(r"\b(same package|package as)\b", t, "i"):
        state["package"] = state["package"] or "same as current device (user-stated)"
    keep_temp = test(r"\bkeep\b[^.]{0,40}\b(?:temperature|industrial)\b", t, "i")
    keep_stock = test(r"\bkeep\b[^.]{0,40}\b(?:in\s+stock|stock)\b", t, "i")
    if test(_RM + r"\bflash\b", t, "i"):
        state["flashMinKb"] = None
        state["removedConstraints"].append("flash")
    if not keep_temp and test(_RM + r"\b(?:temperature|industrial)\b", t, "i"):
        state["temperatureNote"] = None
        state["removedConstraints"].append("temperature")
    if test(_RM + r"\brohs\b", t, "i"):
        state["rohsRequired"] = False
        state["removedConstraints"].append("rohs")
    if test(_RM + r"\bmanufacturer\b", t, "i"):
        state["manufacturerFilter"], state["removedManufacturerOnly"] = None, True
        state["removedConstraints"].append("manufacturer")
    if not keep_stock and test(_RM + r"\b(?:in\s+stock|stock\s+filter)\b", t, "i"):
        state["requireInStock"] = False
        state["removedConstraints"].append("in_stock")
    return state


def build_rochester_conversation_state(messages=None, user_query: str = "") -> dict:
    from ..shared.conversation_context import (is_standalone_topic_anchor, pick_message_scope_for_search,
                                               slice_messages_for_active_topic)
    state = _empty_state()
    all_ = messages if isinstance(messages, list) else []
    q = str(user_query or "").strip()
    if q:
        lst = slice_messages_for_active_topic(all_) if is_standalone_topic_anchor(q, all_) else pick_message_scope_for_search(all_, q)
    else:
        lst = slice_messages_for_active_topic(all_)
    state["threadPartHistory"] = collect_user_introduced_parts(lst)
    for msg in lst:
        if not msg:
            continue
        if msg.get("role") == "user":
            _apply_user_turn(state, msg.get("content"))
        elif msg.get("role") == "assistant":
            ft = _mpns_from_assistant_table(msg.get("content"))
            fl = parse_ordered_products_from_assistant_body(msg.get("content") or "")
            if len(fl) >= len(ft):
                state["priorRecommendedMpns"] = fl[:12]
            elif ft:
                state["priorRecommendedMpns"] = ft
    last_user = next((m for m in reversed(lst) if (m or {}).get("role") == "user"), None)
    claim = extract_last_rochester_claim(lst[:-1])
    state["lastClaimType"], state["lastClaimText"] = claim.get("type"), claim.get("text")
    c = classify_rochester_intent((last_user or {}).get("content") or "", state)
    state["intentPrimary"], state["intentSecondary"] = c["primary"], c["secondary"]
    state["searchAugment"] = _build_search_augment(state)
    state["promptBlock"] = format_state_for_prompt(state)
    return state


def _s(v) -> str:
    return num_str(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else str(v)


def _build_search_augment(state) -> str:
    p = []
    if state["manufacturerFilter"]:
        p.append(state["manufacturerFilter"])
    if state["requireInStock"]:
        p.append("in stock")
    if state["flashMinKb"]:
        p.append(f"{_s(state['flashMinKb'])}KB flash")
    if state["temperatureNote"]:
        p.append(state["temperatureNote"])
    if state["supplyVoltageV"]:
        p.append(f"{_s(state['supplyVoltageV'])}V")
    if state["gateDriveV"]:
        p.append(f"{_s(state['gateDriveV'])}V gate logic")
    if state["loadVoltageV"]:
        p.append(f"{_s(state['loadVoltageV'])}V load")
    if state["partNumbers"]:
        p.append(state["partNumbers"][0])
    return " ".join(p).strip()


def format_state_for_prompt(state) -> str:
    if not state:
        return ""
    lines = ["ACTIVE CONVERSATION CONSTRAINTS (mandatory on this turn):"]

    def add(label, value):
        if value is not None and value != "" and value is not False:
            lines.append(f"- {label}: {_s(value)}")

    g = state.get
    add("Part number(s)", ", ".join(g("partNumbers") or []) or None)
    add("Manufacturer filter", g("manufacturerFilter"))
    if g("removedManufacturerOnly") and not g("manufacturerFilter"):
        lines.append("- Manufacturer filter: removed (keep all other constraints below)")
    add("In stock only", "yes" if g("requireInStock") else None)
    add("Flash (minimum)", f"{_s(g('flashMinKb'))} KB" if g("flashMinKb") is not None else None)
    add("Temperature", g("temperatureNote"))
    add("Supply voltage", f"{_s(g('supplyVoltageV'))} V" if g("supplyVoltageV") is not None else None)
    add("Rail-to-rail", "required" if g("railToRail") else None)
    add("Low offset", "required" if g("lowOffset") else None)
    add("Gate drive (logic)", f"{_s(g('gateDriveV'))} V" if g("gateDriveV") is not None else None)
    add("Load", f"{_s(g('loadVoltageV'))} V" if g("loadVoltageV") is not None else None)
    if g("loadCurrentA") is not None:
        lines.append(f"- Load current: {_s(g('loadCurrentA'))} A")
    add("Package", g("package"))
    add("Quantity", g("quantity"))
    add("RoHS required", "yes" if g("rohsRequired") else None)
    add("REACH required", "yes" if g("reachRequired") else None)
    if g("complianceNotes"):
        lines.append(f"- Compliance / qualification notes: {'; '.join(g('complianceNotes'))}")
    add("Target delivery", g("targetDeliveryNote"))
    add("Low-power MCU", "yes" if g("lowPowerMcu") else None)
    if g("intentPrimary"):
        lines.append(f"- Conversation intent (latest turn): {g('intentPrimary')}")
    if g("priorRecommendedMpns"):
        lines.append(f"- Prior recommended parts (order): {', '.join(g('priorRecommendedMpns'))}")
    if g("threadPartHistory"):
        lines.append(f"- Parts in this topic only (order): {', '.join(g('threadPartHistory'))}")
    lines += ["- Treat each requirement above as a HARD filter unless the user marked it optional (apply internally — do not print a requirement checklist table).",
              "- In the user-facing answer, mention only specs you can verify from catalogue/datasheet results; omit unverified fields instead of listing Unknown or Not listed.",
              "- Rank exact vs partial matches in your reasoning, but describe outcomes in natural prose and Attribute | Value tables.",
              "- When the user removes only the manufacturer filter, keep temperature, stock, flash, voltage, and package constraints."]
    return "\n".join(lines)

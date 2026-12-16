"""Rochester part finder (port of server/rag/rochesterPartFinder.js).

Resolver tasks "find_parts" / "replacement": candidates from the part-profile index, stock and
price always LIVE from the catalogue for the shortlisted ids.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import logging
import math
import os
import time

from ..catalog.catalog import fetch_rochester_catalog_products, fetch_rochester_catalog_rows_by_ids
from ..catalog.part_index import (close_spelling, families_for_manufacturer_name, is_identifier_term, manufacturer_named_in_text,
                                  part_key, pick_live_product, profile_from_catalog_product, same_or_suffix_part)
from ..node_platform.market_pricing import exact_mpn_key, get_market_availability, mpn_match, suffix_difference
from ..shared.part_numbers import extract_part_candidates
from ..util.js import num, num_str, to_fixed
from ..util.jsre import escape, match_all, replace, rx, search, split, test
from .part_source import (device_group_phrases, get_part_profile, part_source_mode, part_source_ready, replacement_candidates,
                          requirement_candidates, technology_group_names)
from .source_part_specs import lookup_source_part_specs
from .spec_verify import (datasheet_feature, rank_attribute_for_query, read_attribute_from_datasheets, requirement_label,
                          spec_requirement_text, verify_requirements)

log = logging.getLogger("rochester.part_finder")
NL = "\n"
__all__ = ["is_identifier_term"]


def _s(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return num_str(v)
    return str(v)


def _pick(snippet, label) -> str:
    m = search(rf"^{label}:\s*(.+)$", str(snippet or ""), "mi")
    return m.group(1).strip() if m else ""


def live_facts(row) -> dict:
    s = (row or {}).get("snippet") or ""
    stock_txt = _pick(s, "Total inventory on hand")
    stock = None
    if stock_txt != "":
        digits = replace(stock_txt, r"[^0-9]", "", "g")
        stock = int(digits) if digits else 0
    m = _pick(s, "Manufacturer")
    om = search(r"original manufacturer\s+(.+)$", m, "i")
    return {"mpn": _pick(s, "Manufacturer OPN"), "manufacturer": om.group(1).strip() if om else m, "description": _pick(s, "Description"),
            "package": _pick(s, "Package"), "availability": _pick(s, "Availability"), "stock": stock, "unitPrice": _pick(s, "Unit price"),
            "priceTiers": _pick(s, "Price tiers"), "lifecycle": _pick(s, "Manufacturer life cycle"), "url": (row or {}).get("url")}


def _truthy(v) -> bool:
    return bool(v) and v != 0


def cell(v, limit: int = 90) -> str:
    t = _s(v) if _truthy(v) else "—"
    return replace(replace(t, r"\|", "/", "g"), r"\s+", " ", "g").strip()[:limit] or "—"


def part_finder_applies(intent) -> bool:
    r = (intent or {}).get("resolution")
    if not r or os.environ.get("ROCHESTER_PART_FINDER") == "0":
        return False
    if not part_source_ready():
        return False
    if r.get("task") == "replacement":
        return bool(r.get("replacementFor") or intent.get("part"))
    return bool(r.get("technologyGroups") or r.get("deviceType"))


def parts_shown_in_last_answer(messages=None) -> list[str]:
    last = next((m for m in reversed(messages if isinstance(messages, list) else []) if (m or {}).get("role") == "assistant"), None)
    text = last.get("content") if last and isinstance(last.get("content"), str) else ""
    out = []
    for line in text.split("\n"):
        m = search(r"^\|\s*\**([A-Z0-9][A-Z0-9#+/.,()\\\-]{3,40}?)\**\s*\|", line)
        if m and not test(r"^(MPN|PART|---)", m.group(1), "i"):
            out.append(m.group(1))
    return list(dict.fromkeys(out))


MCU_DEVICE_RE = r"\b(?:micro[-\s]?controllers?|mcus?|micro[-\s]?processors?|mpus?)\b"
MCU_GROUPS = ["32-Bit", "16-Bit", "8-Bit", "64-Bit", "Other/Misc MCU-MPU"]
QUALIFIER_TERM_RE = (r"^(?:(?:industrial|automotive|military|mil|commercial|extended|wide)[-\s]*(?:temp(?:erature)?(?:[-\s]*(?:range|grade|rated))?|grade|rated)?"
                     r"|temp(?:erature)?[-\s]*(?:range|grade|rated)?|in[-\s]?stock|available(?:\s+now)?|stocked|low[-\s]?power|rohs(?:[-\s]compliant)?)$")
MANUFACTURER_WORD_RE = (r"^(?:st|stm|stmicro(?:electronics)?|st\s*micro(?:electronics)?|texas\s+instruments|ti|nxp|freescale|motorola|microchip|atmel|infineon|"
                        r"cypress|renesas|analog\s+devices|adi|maxim|linear(?:\s+technology)?|onsemi|on\s+semi(?:conductor)?|intel|amd|xilinx|lattice|silicon\s+labs|"
                        r"nordic|toshiba|rohm|nexperia|vishay|rochester(?:\s+electronics)?)$")
FILLER_WORD_RE = (r"\b(?:family|families|series|compatible|compatibility|architecture|based|type|style|devices?|components?|parts?|ics?|chips?|or\s+similar|"
                  r"similar|equivalent|legacy|preferably)\b")
GENERIC_TERM_RE = (r"^(?:power\s+)?(?:transistors?|devices?|components?|ics?|chips?|parts?|logic)$|^(?:ambient|isolation|isolate|firmware(?:\s+storage)?|storage|"
                   r"long[-\s]?term(?:\s+availability)?|availability|high[-\s]?availability|production|embedded|gateway|digital|signal|control|linux|industrial|"
                   r"automotive|precision|motor[-\s]?drive)$")


def normalize_finder_resolution(res=None, user_query: str = "") -> dict:
    r = dict(res or {})
    groups = r.get("technologyGroups") if isinstance(r.get("technologyGroups"), list) else []
    dtype = str(r.get("deviceType") or "")
    if test(MCU_DEVICE_RE, dtype, "i") and not test(r"\b\d{1,2}[-\s]?bit\b", dtype, "i") and all(test(r"mcu|mpu|bit$", str(g), "i") for g in groups):
        r["technologyGroups"] = list(dict.fromkeys([*groups, *MCU_GROUPS]))
    mfr = str(r.get("manufacturer") or "").lower()
    device = dtype.lower()
    terms = []
    for t in (r.get("mustTerms") if isinstance(r.get("mustTerms"), list) else []):
        s = clean_must_term(t, mfr)
        if not s or test(QUALIFIER_TERM_RE, s, "i") or test(MANUFACTURER_WORD_RE, s, "i") or test(GENERIC_TERM_RE, s, "i"):
            continue
        l = s.lower()
        if mfr and (l == mfr or l in mfr):
            continue
        if device and (l == device or l in device):
            continue
        terms.append(s)
    r["mustTerms"] = list(dict.fromkeys(terms))
    if (test(r"\blinux\b", str(user_query or ""), "i") and any(test(r"bit$|mcu|mpu", str(g), "i") for g in r.get("technologyGroups") or [])
            and not any(test(r"cortex-?a|powerpc|x86|mips", t, "i") for t in r["mustTerms"])):
        r["mustTerms"] = [*[t for t in r["mustTerms"] if not test(r"^arm$", t, "i")], "Cortex-A"]
    r["technologyGroups"] = expand_sibling_groups(r.get("technologyGroups"), r.get("deviceType"), user_query)
    q = str(user_query or "")
    is_mcu = test(MCU_DEVICE_RE, f"{q} {r.get('deviceType') or ''}", "i") or any(test(r"bit$|mcu", str(g), "i") for g in r["technologyGroups"])
    bits = search(r"\b(8|16|32|64)[-\s]?bit\b", q, "i")
    if is_mcu and bits:
        r["technologyGroups"] = ["32-Bit", "32-Bit, FP"] if bits.group(1) == "32" else [f"{bits.group(1)}-Bit"]
    elif not is_mcu and test(r"\b(?:eprom|uv[-\s]?prom|otp\s+(?:eprom|prom|memory))\b", q, "i") and not test(r"\bflash\b", q, "i"):
        r["technologyGroups"] = ["OTP/EPROMs/UVPROMs"]
    elif not is_mcu and test(r"\bsram\b", q, "i") and not test(r"\bnon[-\s]?volatile|nvsram\b", q, "i"):
        r["technologyGroups"] = ["SRAM"]
    r["strictGroups"] = bool((is_mcu and bits) or any(g in ("OTP/EPROMs/UVPROMs", "SRAM") for g in r["technologyGroups"]))
    r["specRequirements"] = normalize_spec_requirements(r.get("specRequirements"), " | ".join(_s(x) for x in [r.get("deviceType"), *r["technologyGroups"]]))
    if test(r"\bnegative\b|(?:^|[\s(])[-−]\s?\d+(?:\.\d+)?\s?V\b", q, "i"):  # "-5 V" rail: keep the sign the descriptions use
        r["specRequirements"] = [{**x, "value": -abs(num(x.get("value")))} if x.get("_descField") == "vout" and num(x.get("value")) else x
                                 for x in r["specRequirements"]]
    return r


def clean_must_term(term="", mfr="") -> str:
    s = str(term or "").strip()
    if not s:
        return ""
    words = split(s, r"\s+", "")
    if len(words) > 1:
        s = " ".join(w for w in words if not test(MANUFACTURER_WORD_RE, w, "i") and not (mfr and w.lower() == mfr))
    s = replace(s, FILLER_WORD_RE, " ", "gi")
    s = replace(replace(replace(s, r"[-–\s]+$", "", "g"), r"^[-–\s]+", "", "g"), r"\s{2,}", " ", "g").strip()
    return s


AVOID_BY_KIND = [
    (r"opto|photo[-\s]?coupler|isolat", ["gate driver", "gate drivers", "triac"], r"\b(?:gate|igbt|mosfet\s+driv|triac|scr|ac\s+load)\b"),
    (r"\bmux|multiplexer", ["decoder"], r"\bdecod"),
    (r"temp(?:erature)?\s*sens", ["fan controller"], r"\bfan\b"),
]


def avoid_terms_for(r=None, user_query="") -> list[str]:
    r = r or {}
    kind = " | ".join(_s(x) for x in [r.get("deviceType"), *(r.get("technologyGroups") or [])])
    out = []
    for k, avoid, unless in AVOID_BY_KIND:
        if test(k, kind, "i") and not test(unless, str(user_query or ""), "i"):
            out += avoid
    return out


SIBLING_GROUPS = [
    (r"flash", r"\b(?:serial|parallel|spi|qspi|nand|nor)\b", ["Serial Flash", "Parallel Flash"]),
    (r"eeprom|eprom", r"\b(?:serial|parallel|i2c|i²c|spi|microwire)\b", ["Serial EEPROMs", "OTP/EPROMs/UVPROMs"]),
    (r"non[-\s]?volatile|nvram|nv\s*memory|nv\s*sram", r"\bnvram\b|\bsram\b",
     ["Non-Volatile SRAMs", "Other/Misc NV memory", "FRAM", "Serial EEPROMs", "OTP/EPROMs/UVPROMs", "Parallel Flash", "Serial Flash"]),
    (r"opto|photo[-\s]?coupler", None, ["Optocouplers", "Optocouplers/Photo Ics", "Photo Ics"]),
    (r"digital\s+isolator", None, ["Digital Isolators"]),
    (r"mux|multiplexer|demultiplexer", None, ["Switch/Mux/Demux/Decode", "Multiplexers/Switches", "Analog Multiplexers", "Analog Switches"]),
    (r"temp(?:erature)?\s*sens|thermistor|thermal", None, ["Temp Sensors/Thermal Mgmnt", "Temperature Sensors"]),
    (r"current[-\s]?sense", None, ["Sense/Feedback Amps", "Instrumentation Amplifiers"]),
    (r"tvs|esd|surge|transient|protection", None, ["ESD/TVS/Surge/OVP", "Diode Arrays"]),
    (r"^logic(?:\s+(?:device|ic|gate))?s?$|logic\s+gates?", None, ["Logic Gates", "Buffers/Drivers/Transceivers", "Inverters", "Flip-Flops/Latches", "Other/Misc Logic"]),
    (r"^dsps?$|digital\s+signal\s+processor", None, ["Other/Misc DSP", "16-Bit", "32-Bit", "32-Bit, FP"]),
]


def expand_sibling_groups(groups=None, device_type="", user_query="") -> list[str]:
    lst = [g for g in groups if g] if isinstance(groups, list) else []
    out = dict.fromkeys(lst)
    for re_, unless, gs in SIBLING_GROUPS:
        if not (test(re_, str(device_type or ""), "i") or any(test(re_, g, "i") for g in lst)):
            continue
        if unless and test(unless, str(user_query or device_type or ""), "i"):
            continue
        for g in gs:
            out[g] = None
    return list(out)


VETO_KIND_RE = r"flash|eeprom|eprom|memory|sram|nvram|fram|logic|gates?\b|buffer|inverter|flip|latch|tvs|esd|surge|transient|zener|diode|protection|mosfet|transistor|igbt|\bfets?\b"
REGULATOR_RE = r"\b(?:regulators?|ldos?|linear\s+reg\w*)\b"


def normalize_spec_requirements(reqs=None, device_type="") -> list[dict]:
    regulator = test(REGULATOR_RE, str(device_type or ""), "i")
    veto_kind = not regulator and test(VETO_KIND_RE, str(device_type or ""), "i")
    out = []
    for q in (reqs if isinstance(reqs, list) else []):
        r = dict(q)
        p = str(r.get("parameter") or "").lower()
        unit = str(r.get("unit") or "")
        if r.get("comparison") == "about" and test(r"^[kmµu]?v$", unit, "i") and test(r"supply|logic|operating|input\s+voltage|v\s?cc|v\s?dd", p, "i") \
                and not test(r"output|reference|threshold|trip|reset", p, "i"):
            r["comparison"] = "within"  # a supply the part must run from is an operating point inside its range, not a nominal value
        if r.get("comparison") == "within" and test(r"^[kmµu]?v$", unit, "i") and test(r"supply|logic|operating|input\s+voltage", p, "i"):
            r["synonyms"] = list(dict.fromkeys([*(r.get("synonyms") or []), "VCC", "VDD", "supply voltage"]))  # symbols every datasheet prints for a rail
        if r.get("comparison") == "within" or r.get("valueMax") is not None:  # a range / "must work at" requirement stays as stated
            out.append(r)
            continue
        if test(r"^°?c$", unit.replace("°", "", 1), "i") or test(r"°c", unit, "i"):
            if num(r.get("value")) <= 0:
                r["parameter"] = r.get("parameter") or "operating temperature"
                r["comparison"] = "at_most"
            elif test(r"temp", p) and r.get("comparison") != "at_most":
                r["comparison"] = "at_least"
            out.append(r)
            continue
        veto = {"_descVeto": "vmin"} if veto_kind else {}
        if test(r"^[kmµu]?v$", unit, "i"):
            if not regulator and test(r"\b(?:supply|vcc|vdd|operating\s+voltage)\b", p):
                out.append({**r, "comparison": "about", **veto})
            elif test(r"\b(?:input|vin|supply)\b", p):
                out.append({**r, "comparison": "at_least", **veto})
            elif regulator and (not p or test(r"\b(?:output|vout|fixed)\b", p)):
                out.append({**r, "parameter": "output voltage", "comparison": "about", "_descField": "vout"})
            elif veto_kind and r.get("comparison") != "at_most" and (not p or test(
                    r"supply|operat|vcc|vdd|working|stand-?off|drain|vds|breakdown|reverse|collector|vce|rated|system|line|rail", p)):
                out.append({**r, "_descVeto": "vmin"})
            else:
                out.append(r)
            continue
        if test(r"^[kmµu]?a$", unit, "i") and regulator and (not p or test(r"\b(?:output|load|current|iout)\b", p)):
            out.append({**r, "parameter": r.get("parameter") or "output current", "comparison": "at_least", "_descField": "iout"})
            continue
        if test(r"^(?:[kmg](?:i?b|bit|bits)?|bits?|bytes?|[kmg]bytes?)$", replace(unit, r"\s+", "", "g"), "i") or test(r"capacity|density|memory\s+size", p):
            cmp_ = "at_least" if r.get("comparison") == "about" else (r.get("comparison") or "at_least")
            out.append({**r, "parameter": "capacity", "comparison": cmp_, "_descField": "capacity"})
            continue
        out.append(r)
    return out


def _to_base(value, unit) -> float:
    u = str(unit or "")
    k = 1e-3 if test(r"^m", u) else 1e-6 if test(r"^[µu]", u) else 1e3 if test(r"^k", u, "i") else 1
    return num(value) * k


def _mult(u) -> int:
    return 2 ** 30 if test(r"^g", u, "i") else 2 ** 20 if test(r"^m", u, "i") else 2 ** 10 if test(r"^k", u, "i") else 1


def description_bits(text="") -> list:
    d = str(text or "")
    out = []
    for m in match_all(r"(\d+(?:\.\d+)?)\s?-?\s?(k|m|g|kilo|mega|giga)\s?-?\s?(?:bits?|b)(?![a-z])", d, "gi"):
        whole = m.group(0)
        is_bytes = False if whole.endswith("b") else whole.endswith("B")
        out.append(float(m.group(1)) * _mult(m.group(2)) * (8 if is_bytes else 1))
    for m in match_all(r"(\d+)\s?(k|m|g)\s?x\s?(\d+)(?![\d])", d, "gi"):
        out.append(int(m.group(1)) * _mult(m.group(2)) * int(m.group(3)))
    return out


def device_head_noun(device_type="", user_query="") -> list[str]:
    words = [w for w in split(str(device_type or "").strip(), r"\s+", "") if w]
    if len(words) < 2:
        return []
    head = replace(words[-1], r"(?<=[a-z0-9])s$", "", "i")

    def said(w):
        return test(rf"(?<![A-Za-z0-9]){escape(w)}", str(user_query or ""), "i")

    if len(head) < 3 or not said(head):
        return []
    return [head] if any(not said(w) for w in words[:-1]) else []


REPLACEMENT_CUE_RE = r"\b(?:replac\w*|alternat\w*|substitut\w*|equivalents?|cross[-\s]?ref\w*|second[-\s]?sources?|drop[-\s]?in|pin[-\s]?compatible|instead\s+of|swap)\b"
ROCHESTER_AS_MAKER_RE = "|".join([r"rochester(?:\s+electronics)?(?:'s)?\s*[-–—\s]\s*(?:manufactured|built|made|branded)",
                                  r"manufacturer\s*(?:=|:|is|of|as)\s*[\"']?rochester", r"(?:manufactured|built|made|produced)\s+by\s+rochester",
                                  r"licensed|replicat"])


def _is_c(unit) -> bool:
    return test(r"°?c$", str(unit or ""), "i")


def apply_turn_overrides(res=None, user_query="") -> dict:
    res = res or {}
    r = {**res, "specRequirements": list(res.get("specRequirements") or [])}
    q = str(user_query or "")
    if test(r"^rochester(?:\s+electronics)?$", str(r.get("manufacturer") or "").strip(), "i") and not test(ROCHESTER_AS_MAKER_RE, q, "i"):
        r["manufacturer"] = ""
    repl_for = str(r.get("replacementFor") or "").strip()
    if r.get("task") == "replacement" and repl_for and repl_for.lower() in q.lower() and not test(REPLACEMENT_CUE_RE, q, "i"):
        r["task"] = "find_parts"
        r["replacementFor"] = ""
        if not any(part_key(t) == part_key(repl_for) for t in r.get("mustTerms") or []):
            r["mustTerms"] = [*(r.get("mustTerms") or []), repl_for]
    if isinstance(r.get("mustTerms"), list):
        r["mustTerms"] = [t for t in r["mustTerms"] if not (
            (requested_package(str(t or "").strip()) and len(split(str(t or "").strip(), r"\s+", "")) <= 3)
            or test(r"^\d+\s?[km]\s?[x×]\s?\d+$", str(t or "").strip(), "i") or test(r"^\d{2,3}\s?ns$", str(t or "").strip(), "i"))]
    mm = search(r"\b\d+\s?(?:KB|kB|K\s?bytes?|kilobytes?)\s+(otp|eprom|flash|rom)\b", q, "i")
    if mm:
        mem = mm.group(1)

        def is_mem(t):
            return test(rf"^{mem}(?:\s+(?:memory|program\s+memory))?$", str(t or "").strip(), "i")

        if isinstance(r.get("mustTerms"), list):
            r["mustTerms"] = [t for t in r["mustTerms"] if not is_mem(t)]
        if isinstance(r.get("datasheetFeatures"), list):
            r["datasheetFeatures"] = [f for f in r["datasheetFeatures"] if not is_mem(f if isinstance(f, str) else (f or {}).get("feature"))]
    if r.get("inStockRequired") and not test(
            r"\bin[-\s]?stock\b|\bfrom\s+stock\b|\bstocked\b|\bon\s+hand\b|\bavailable\b|\bavailability\b|\bready\s+to\s+ship\b", q, "i"):
        r["inStockRequired"] = False
    if isinstance(r.get("datasheetFeatures"), list):
        r["datasheetFeatures"] = [f for f in r["datasheetFeatures"] if not requested_package(f if isinstance(f, str) else (f or {}).get("feature") or "")]
    # backstops when the resolver left the operating temperature out: one "within" requirement (cold end, hot end or both)
    temps = [s for s in r["specRequirements"] if _is_c(s.get("unit"))]
    cold = search(r"([-−–])\s?(\d{1,3})\s?°?\s?C\b", q, "i")
    hot = search(r"(?:\+|up\s+to\s+|to\s+)(\d{2,3})\s?°?\s?C\b", q, "i")
    grade = search(r"\b(industrial|automotive|military|mil)[-\s]*(?:temp(?:erature)?|grade|rated)\b", q, "i")
    if grade:
        g = grade.group(1)
        lo, hi = (-40, 125) if test(r"automotive", g, "i") else (-55, 125) if test(r"mil", g, "i") else (-40, 85)
        r["specRequirements"] = [*[s for s in r["specRequirements"] if not _is_c(s.get("unit"))],
                                 {"parameter": "operating temperature", "synonyms": ["TA"], "value": lo, "valueMax": hi, "unit": "°C", "comparison": "within", "mandatory": True}]
    elif (cold or hot) and not temps:
        lo = -int(cold.group(2)) if cold else None
        hi = int(hot.group(1)) if hot else None
        r["specRequirements"].append({"parameter": "operating temperature", "synonyms": ["TA"], "value": lo if lo is not None else hi,
                                      **({"valueMax": hi} if lo is not None and hi is not None else {}), "unit": "°C", "comparison": "within", "mandatory": True})
    named = "" if test(r"\b(?:different|other|another|any|alternative)\s+(?:manufacturers?|makers?|vendors?|brands?|suppliers?)\b|\bsecond[-\s]source\b", q, "i") \
        else manufacturer_named_in_text(q)
    if named:
        want = families_for_manufacturer_name(named)
        have = families_for_manufacturer_name(r.get("manufacturer") or "")
        if not r.get("manufacturer") or r.get("differentManufacturer") or not any(f in want for f in have):
            r["manufacturer"] = named
            r["differentManufacturer"] = False
    elif not r.get("manufacturer") and not r.get("differentManufacturer") and test(ROCHESTER_AS_MAKER_RE, q, "i") and not test(r"licensed|replicat", q, "i"):
        r["manufacturer"] = "Rochester Electronics"
    if test(r"\b(?:include|add|also|any|all)\s+(?:other\s+|the\s+other\s+|all\s+)?manufacturers?\b|\bany\s+manufacturer\b|\bother\s+manufacturers?\s+too\b", q, "i"):
        r["manufacturer"] = ""
        r["differentManufacturer"] = False
        r["excludeShownParts"] = False
    return r


COUNT_FEATURE_RE = r"\b(\d|one|two|three|four|five|six|seven|eight)[-\s]?(terminals?|pins?|leads?)\b"


def features_for(terms=None) -> list:
    out = []
    for t in terms or []:
        f = datasheet_feature(t) if isinstance(t, str) else datasheet_feature((t or {}).get("feature"), (t or {}).get("variants"))
        if f and not any(x["text"].pattern == f["text"].pattern or x["key"].lower() == f["key"].lower() for x in out):
            out.append({**f, "mandatory": isinstance(t, str) or (t or {}).get("mandatory") is not False})
    return out


def device_type_feature(r=None):
    """The device type the user asked for, checked in each candidate's datasheet title / opening pages (a CAN transceiver,
    not an RS-485 one filed in the same catalogue group)."""
    r = r or {}
    if not r.get("deviceType"):
        return None
    f = datasheet_feature(r["deviceType"], r.get("deviceTypeVariants") or [])
    return {**f, "key": f"device type: {r['deviceType']}", "headOnly": True, "mandatory": True} if f else None


def user_written_terms(r=None, user_query="", messages=None) -> dict:
    """Never search on a part number / family stem the user did not write: identifier must-terms the resolver produced that
    appear in no user message are dropped."""
    r = dict(r or {})
    said = " ".join([str(user_query or ""), *(str(m.get("content") or "") for m in (messages or []) if (m or {}).get("role") == "user")])
    said_key = part_key(said)
    r["mustTerms"] = [t for t in r.get("mustTerms") or [] if not is_identifier_term(t) or part_key(replace(str(t), r"x+$", "", "i")) in said_key]
    return r


_QUALIFIER_STOP = set("""low high fast slow wide narrow small large big tiny max maximum min minimum total typical nominal peak rms data logic supply
output input operating working side bus rail rated rating required minimal ultra very good better best higher lower faster smaller larger
with without and the for any some more less dual single quad""".split())


def spec_qualifier_features(reqs=None, user_query="") -> list:
    """A qualifier the user wrote right before a requirement's noun ("5 kVrms reinforced isolation", "galvanic isolation",
    "open-drain output") is a requirement of its own: checked in the datasheet as a feature, even when the resolver left it out."""
    from .spec_verify import _GENERIC_PARAM_WORDS
    q = str(user_query or "")
    out = []
    for x in reqs or []:
        nouns = [w for w in split(str(x.get("parameter") or "").lower(), r"[^a-z0-9]+", "") if len(w) >= 4 and w not in _GENERIC_PARAM_WORDS]
        for n in nouns:
            for m in match_all(rf"\b([a-z][a-z-]{{3,}})\s+{escape(n)}\b", q, "gi"):
                adj = m.group(1).lower()
                if adj in _QUALIFIER_STOP or adj in nouns or test(r"^(?:[kmµu]?(?:v|a|w|hz)(?:rms|pk)?|mbps|kbps|gbps|bps)$", adj, "i"):
                    continue
                out.append({"feature": f"{adj} {n}", "variants": [], "mandatory": x.get("mandatory", True) is not False})
    return out


def extract_datasheet_features(r=None, user_query="") -> dict:
    r = r or {}
    terms = r.get("mustTerms") if isinstance(r.get("mustTerms"), list) else []
    counted = [f"{m.group(1)}-{replace(m.group(2).lower(), r's$', '', '')}" for m in match_all(COUNT_FEATURE_RE, str(user_query or ""), "gi")]
    features = features_for([*(r.get("datasheetFeatures") if isinstance(r.get("datasheetFeatures"), list) else []), *counted,
                             *spec_qualifier_features(r.get("specRequirements"), user_query)])
    if not features:
        return {**r, "datasheetFeatures": []}
    return {**r, "mustTerms": [t for t in terms if not any(f["text"].search(str(t)) for f in features)], "datasheetFeatures": features}


def live_manufacturer_matches(live_name="", wanted="") -> bool:
    want = families_for_manufacturer_name(wanted)
    if not want or "REI" in want or not str(live_name or "").strip():
        return True
    got = families_for_manufacturer_name("Analog Devices" if test(r"^analog$", str(live_name).strip(), "i") else live_name)
    return not got or any(f in want for f in got)


def discovery_query_for(r=None, user_query="") -> str:
    """What a matching datasheet's opening pages say: the device type, its other names, the qualitative features and
    interfaces asked for. Numbers stay out (they are verified per parameter, and they pull in unrelated datasheets)."""
    r = r or {}
    parts = [r.get("deviceType"), *(r.get("deviceTypeVariants") or []), *[f["key"] for f in r.get("datasheetFeatures") or []],
             *(r.get("mustTerms") or []), *[m.group(0) for m in match_all(INTERFACE_RE, str(user_query or ""), "gi")]]
    return " ".join(dict.fromkeys(_s(x) for x in parts if x))[:300] or str(user_query or "")[:300]


def relevance_query_for(r=None, user_query="") -> str:
    r = r or {}
    parts = [r.get("deviceType"), *[f["key"] for f in r.get("datasheetFeatures") or []], *(r.get("mustTerms") or []), r.get("packageHint"),
             str(user_query or "")[:300]]
    return " ".join(_s(x) for x in parts if x)[:400]


INTERFACE_RE = r"\b(?:I2C|I²C|SPI|SMBus|PMBus|UART|I3C|CAN\s?FD|LIN|USB|LVDS|1-Wire|RS-?485|RS-?232)\b"
from ..catalog.part_index import text_tokens as _text_tokens  # noqa: E402

_PLAIN_STOP = set("and for the with both not but any all are can from into that this have need needed what which".split())
_QUERY_STOP = set("the and for with from that this need needs want use used using under over than least most have has into tray tube reel each "
                  "pack package recommend suggest find parts part options option looking best show list "
                  # generic electrical words: shared by almost every description, so they never decide the device kind
                  "current voltage supply output input low high internal external thermal power regulation range temperature single dual "
                  "max min typical error readout digital analog preferred possible small smaller available stock".split())


def _query_words(text="") -> set:
    from ..catalog.part_index import text_tokens
    return {w for w in text_tokens(text) if len(w) >= 3 and not test(r"^\d", w) and w not in _QUERY_STOP}


async def _safe(coro, default=None):
    try:
        return await coro
    except Exception:  # noqa: BLE001
        return default


def _rel_rank(p):
    rel = p.get("_relevance")
    return rel["rank"] if rel and rel.get("rank") is not None else 1e9


_APPLICATION_RE = rx(r"^\s*(?:for|in|used\s+in|on)\s+(?:an?\s+|the\s+)?|\b(?:board|system|application|design|project)s?\s*$", "i")


def _enough_evidence(p) -> bool:
    """A close match must still be close: the device type is confirmed (or not asked) and at most one other mandatory
    requirement is unknown. Parts with little datasheet evidence (an RS-232 driver listed for an isolated CAN request,
    a part with no indexed datasheet) are left out of the table."""
    checks = p.get("_checks") or []
    open_ = [x for x in checks if x.get("mandatory") and x["status"] == "not_found"]
    device_open = any(str(x.get("key") or "").startswith("device type:") for x in open_)
    return p.get("_verdict") == "full" or (len(open_) <= 1 and not (device_open and len(open_) >= 1 and
                                                                     sum(1 for x in checks if x.get("mandatory") and x["status"] == "verified") < 3))


def _verdict_key(p) -> tuple:
    """Fully verified first, then the most mandatory requirements verified, the most optional ones, the fewest unknowns,
    datasheet relevance / discovery rank; stock is left to the caller as the last tie-break."""
    checks = p.get("_checks") or []
    mand = [x for x in checks if x.get("mandatory")]
    opt = [x for x in checks if not x.get("mandatory")]
    order = {"full": 0, "partial": 1}.get(p.get("_verdict"), 2)
    device_open = any(str(x.get("key") or "").startswith("device type:") and x["status"] != "verified" for x in checks)
    return (order, device_open, -sum(1 for x in mand if x["status"] == "verified"), -sum(1 for x in opt if x["status"] == "verified"),
            sum(1 for x in mand if x["status"] != "verified"), min(_rel_rank(p), p.get("_docHit") or 1e9))


async def _verify_pool(pool, spec_reqs, features, device_feat, r, user_query) -> list:
    """Every requested parameter checked in each candidate's own datasheet (spec_verify.verify_requirements). Parts whose
    datasheet fails a mandatory requirement are dropped; the rest carry _checks / _verdict. Datasheet-discovered parts are
    checked first, then the catalogue pool; a second batch is checked when fewer than 3 parts are fully verified."""
    pkg = requested_package(f"{user_query} {r.get('packageHint') or ''}")
    other = r.get("otherRequirements") or []

    def extra(p):
        out = [{"key": f"{x} (not checkable against datasheet values)", "status": "not_checked", "mandatory": True}
               for x in other if not _APPLICATION_RE.search(str(x)) and not requested_package(str(x))]
        if pkg:
            label = f"package {str(pkg['pins']) + '-pin ' if pkg['pins'] else ''}{pkg['family']}"
            text = str(p.get("package") or "")
            if not text.strip():
                out.append({"key": label, "status": "not_found", "why": "package not in the catalogue record", "mandatory": True})
            else:
                fam_ok = bool(pkg["test"].search(text))
                pins_ok = not pkg["pins"] or _pkg_pins(p) == pkg["pins"]
                out.append({"key": label, "status": "verified" if fam_ok and pins_ok else "failed", "value": text, "evidence": text,
                            "mandatory": True})
        return out

    if pkg:  # the catalogue states the package exactly: a part in another package cannot be a match, whatever its datasheet says
        def pkg_ok(p):
            text = str(p.get("package") or "")
            return not text.strip() or (bool(pkg["test"].search(text)) and (not pkg["pins"] or not _pkg_pins(p) or _pkg_pins(p) == pkg["pins"]))
        pool = [p for p in pool if pkg_ok(p)]
    discovered = sorted((p for p in pool if p.get("_docHit")), key=lambda p: p["_docHit"])
    rest = [p for p in pool if not p.get("_docHit")]
    order = [p for pair in zip(rest, discovered) for p in pair]  # catalogue pool and datasheet discovery checked side by side
    order += rest[len(discovered):] + discovered[len(rest):]
    # batches of distinct DATASHEETS, not parts: the orderables of one datasheet are checked together, so each batch covers
    # 20 different families; the best-ranked batch first, the next two together only while fewer than 3 parts are fully verified
    groups: dict = {}
    for p in order:
        groups.setdefault(tuple(p.get("documentIds") or []) or ("part", p.get("mpn")), []).append(p)
    keys = list(groups)
    batches = [[p for k in keys[i:i + 20] for p in groups[k]] for i in range(0, min(len(keys), 60), 20)]
    checked = await verify_requirements(batches[0], spec_reqs, features, device=device_feat, extra=extra) if batches else []
    if len(batches) > 1 and sum(1 for p in checked if p["_verdict"] == "full") < 3:
        import asyncio as _aio
        for part in await _aio.gather(*(verify_requirements(b, spec_reqs, features, device=device_feat, extra=extra) for b in batches[1:])):
            checked += part
    return [p for p in checked if p["_verdict"] != "failed" and _enough_evidence(p)]


async def run_rochester_part_finder(intent=None, user_query: str = "", client_config=None, messages=None):
    messages = messages or []
    if not part_finder_applies(intent):
        return None
    r = extract_datasheet_features(normalize_finder_resolution(user_written_terms(apply_turn_overrides(intent["resolution"], user_query), user_query, messages),
                                                               user_query), user_query)
    features = r.get("datasheetFeatures") or []
    t0 = time.monotonic()
    shown = parts_shown_in_last_answer(messages) if r.get("excludeShownParts") or r.get("differentManufacturer") else []
    shown_profiles = [p for p in await asyncio.gather(*(_safe(get_part_profile(m, client_config=client_config)) for m in shown[:12])) if p]
    exclude_keys = shown
    exclude_mfrs = list(dict.fromkeys(p["manufacturer"] for p in shown_profiles if p.get("manufacturer"))) \
        if r.get("differentManufacturer") and not r.get("manufacturer") else []
    original = None
    pool: list = []
    spec_checked = None
    if r.get("task") == "replacement":
        target = r.get("replacementFor") or intent.get("part")
        r["replacementTarget"] = target
        orig_profile = await _safe(get_part_profile(target, client_config=client_config))
        if not orig_profile or part_key(orig_profile.get("mpn")) != part_key(target):
            live = await _safe(fetch_rochester_catalog_products(query=target, client_config=client_config), [])
            exact = pick_live_product(live, target)
            if exact:
                orig_profile = profile_from_catalog_product(exact)
        base = screening_base(target)
        if (not orig_profile or not close_spelling(orig_profile.get("mpn"), target)) and base and base != target:
            indexed = await _safe(get_part_profile(base, client_config=client_config))
            if indexed and same_or_suffix_part(indexed.get("mpn"), base):
                orig_profile = indexed
                r["screeningBase"] = base
            else:
                live = await _safe(fetch_rochester_catalog_products(query=base, client_config=client_config), [])
                hit = pick_live_product(live, base)
                if hit:
                    orig_profile = profile_from_catalog_product(hit)
                    r["screeningBase"] = base
        if not orig_profile and not r.get("_bySpecs"):
            try:
                by_specs = await _cross_reference_by_specs(target, r, user_query, client_config)
            except Exception as err:  # noqa: BLE001
                log.warning("[Rochester part finder] spec cross-reference failed: %s", err)
                by_specs = None
            if by_specs:
                return by_specs
        out = await replacement_candidates(target, {"limit": 14, "originalProfile": orig_profile, "excludeKeys": exclude_keys,
                                                    "excludeManufacturers": exclude_mfrs, "manufacturer": r.get("manufacturer")}, client_config=client_config)
        original = out["original"]
        pool = out["candidates"]
        if not original:
            return None
    else:
        spec_reqs = r.get("specRequirements") or []
        relevance_query = relevance_query_for(r, user_query)
        cat_cons_n = len(catalogue_constraints(user_query, r))
        device_feat = device_type_feature(r)
        pkg_req = requested_package(f"{user_query} {r.get('packageHint') or ''}")

        async def pool_for(must_terms, feats):
            q = {"relevanceQuery": relevance_query, "discoveryQuery": discovery_query_for(r, user_query), "strictGroups": r.get("strictGroups"),
                 "avoidTerms": avoid_terms_for(r, user_query), "groups": r.get("technologyGroups"),
                 "deviceTerms": list(dict.fromkeys([*([r["deviceType"]] if r.get("deviceType") else []), *device_group_phrases(r.get("technologyGroups") or []),
                                                    *device_head_noun(r.get("deviceType"), user_query)])),
                 "mustTerms": must_terms, "packageHint": r.get("packageHint"), "manufacturer": r.get("manufacturer"), "preferInStock": True,
                 "excludeKeys": exclude_keys, "excludeManufacturers": exclude_mfrs,
                 "queryText": " ".join(_query_words(user_query)),
                 "interfaceTerms": [m.group(0) for m in match_all(INTERFACE_RE, str(user_query or ""), "gi")],
                 "queryAll": " ".join(w for w in _text_tokens(str(user_query or "")) if len(w) >= 3 and w not in _PLAIN_STOP),
                 "limit": 120 if (feats or spec_reqs or cat_cons_n) else 24, "requireDocs": False,
                 **({"packageRegex": pkg_req["test"].pattern, "packagePins": pkg_req["pins"]} if pkg_req else {})}
            if feats:
                q["perFamily"] = 4
            return await requirement_candidates(q, client_config=client_config)

        pool = await pool_for(r.get("mustTerms"), features)
        relaxed_soft = [t for t in (getattr(pool, "_relaxedSoft", None) or []) if not any(f["text"].search(str(t)) for f in features)]
        if relaxed_soft:  # catalogue words no part carries become datasheet features to check
            features = [*features, *features_for(relaxed_soft)]
            r["datasheetFeatures"] = features
            r["mustTerms"] = [t for t in r.get("mustTerms") or [] if t not in relaxed_soft]
            pool = await pool_for(r["mustTerms"], features)
        if pool and (spec_reqs or features or device_feat):
            before = len(pool)
            try:
                pool = await _verify_pool(pool, spec_reqs, features, device_feat, r, user_query)
            except Exception as err:  # noqa: BLE001
                log.warning("[Rochester part finder] requirement verification failed: %s", err)
                pool = []
            spec_checked = {"requirements": [requirement_label(x) for x in spec_reqs] + [f["key"] for f in features], "before": before, "after": len(pool),
                            "full": sum(1 for p in pool if p.get("_verdict") == "full")}
    relaxed: list = []
    if r.get("task") != "replacement" and pool:
        constraints = catalogue_constraints(user_query, r)
        out = apply_catalogue_constraints(pool, constraints)
        named = {k for k in (part_key(x) for x in extract_part_candidates(user_query, max=8)) if k}
        kept = {part_key(x.get("mpn")) for x in out["pool"]}
        in_pool = {part_key(x.get("mpn")) for x in pool}
        fetched = [x for x in await asyncio.gather(*(_safe(get_part_profile(k, client_config=client_config)) for k in [k for k in named if k not in in_pool][:4]))
                   if x and part_key(x.get("mpn")) in named]
        failed_named = []
        for x in [*pool, *fetched]:
            if part_key(x.get("mpn")) not in named or part_key(x.get("mpn")) in kept:
                continue
            fl = [c["label"] for c in constraints if not c["test"](x)]
            failed_named.append({**x, "_spec": [*(x.get("_spec") or []), {"requirement": None, "evidence": "", "page": None,
                                                                         "found": f"fails: {', '.join(fl)} (catalogue record)" if fl else "named part; meets the catalogue constraints"}]})
        pool = [*out["pool"], *failed_named]
        relaxed = out["relaxed"]
        r["catalogueConstraints"] = out["applied"]
    r["relaxedConstraints"] = relaxed
    if not pool and not (r.get("task") == "replacement" and original):
        return {"mode": r.get("task"), "rows": [], "candidates": [], "original": original, "requirements": r, "addendum": _no_match_addendum(r, original)}
    if r.get("task") != "replacement" and any(p.get("_verdict") for p in pool):
        pool = sorted(pool, key=_verdict_key)
    ids = [*([original["productId"]] if original else []), *(p.get("productId") for p in pool[:16])]
    rows = (await fetch_rochester_catalog_rows_by_ids(product_ids=ids, client_config=client_config))["rows"]
    catalog_rows = [x for x in rows if x.get("sourceType") == "catalog"]
    by_key = {}
    for x in catalog_rows:
        by_key[part_key(live_facts(x)["mpn"])] = x
    orig_row = by_key.get(part_key(original.get("mpn"))) if original else None
    candidates, seen = [], set()
    for p in pool:
        row = by_key.get(part_key(p.get("mpn")))
        if not row:
            continue
        lf = live_facts(row)
        if part_key(lf["mpn"]) in seen:
            continue
        seen.add(part_key(lf["mpn"]))
        candidates.append({"profile": p, "row": row, "live": lf, "origMpn": (original or {}).get("mpn") or ""})
    if r.get("manufacturer"):
        candidates = [c for c in candidates if live_manufacturer_matches(c["live"]["manufacturer"], r["manufacturer"])]
    in_stock = [c for c in candidates if (c["live"]["stock"] or 0) > 0]
    stock_note = ""
    min_qty = num(r.get("quantity")) if num(r.get("quantity")) > 1 else 0
    enough = [c for c in in_stock if (c["live"]["stock"] or 0) >= min_qty] if min_qty else []
    none_note = "None of the matching parts has sellable stock right now — say so and list the closest matches with their availability."
    if r.get("inStockRequired") and min_qty:
        if enough:
            candidates = enough
        elif in_stock:
            candidates = in_stock
            stock_note = f"None of the matching parts has {int(min_qty):,} units in stock — say so, then list these with their actual stock."
        else:
            stock_note = none_note
    elif r.get("inStockRequired"):
        if in_stock:
            candidates = in_stock
        else:
            stock_note = none_note
    else:
        req_text = f"{user_query} {r.get('deviceType') or ''}"
        # a part with no indexed datasheet is judged on its catalogue record alone: a description naming another device class goes
        candidates = [c for c in candidates if (c["profile"] or {}).get("documentIds") or not other_device_class(c["live"].get("description"), req_text)]
        spec_reqs_all = r.get("specRequirements") or []
        candidates.sort(key=lambda c: (*_verdict_key(c["profile"] or {}),
                                       not (c["profile"] or {}).get("documentIds") and bool(description_value_conflicts(c["live"].get("description"), spec_reqs_all, c["live"].get("mpn"))),
                                       -(1 if (c["live"]["stock"] or 0) > 0 else 0)))
    rank_attr = rank_attribute_for_query(user_query)
    rank_note = ""
    if rank_attr and candidates:
        values = await _safe(read_attribute_from_datasheets([c["profile"] for c in candidates], rank_attr), {})
        newc = []
        for c in candidates:
            v = values.get(replace(str((c["profile"] or {}).get("mpn") or c["live"]["mpn"] or "").upper(), r"[^A-Z0-9]", "", "g"))
            found = f"{rank_attr['label']}: {v['text']}{f' (p. {_s(v[chr(112)+chr(97)+chr(103)+chr(101)])})' if v.get('page') else ''}" if v \
                else f"{rank_attr['label']}: not stated in indexed datasheet"
            entry = {"requirement": None, "found": found, "evidence": (v or {}).get("line") or "", "page": None}
            newc.append({**c, "_rank": v["value"] if v else None, "profile": {**(c["profile"] or {}), "_spec": [*((c["profile"] or {}).get("_spec") or []), entry]}})
        candidates = sorted(newc, key=lambda c: (c["_rank"] is None, c["_rank"] if c["_rank"] is not None else 0))
        got = sum(1 for c in candidates if c["_rank"] is not None)
        rank_note = (f"RANKED BY {rank_attr['label'].upper()} — the lowest value stated in each part's own datasheet ({got} of {len(candidates)} parts state it; "
                     "conditions such as load current differ between datasheets, so compare the cited lines). Use only these values; for parts marked 'not stated', "
                     "say the value must be checked in the datasheet. Never quote a typical value from memory.")
    if r.get("task") == "replacement" and orig_row:
        orig_live = live_facts(orig_row)
        is_exact = same_or_suffix_part(orig_live["mpn"], r.get("replacementTarget") or (original or {}).get("mpn"))
        screening = r.get("replacementTarget") if not is_exact and r.get("screeningBase") and same_or_suffix_part(orig_live["mpn"], r["screeningBase"]) else ""
        candidates = [{"profile": original, "row": orig_row, "live": orig_live, "exact": is_exact, "closest": not is_exact, "screening": screening},
                      *[c for c in candidates if part_key(c["live"]["mpn"]) != part_key(orig_live["mpn"])]]
    sourcing = None
    if r.get("task") == "replacement":
        orig_desc = live_facts(orig_row)["description"] if orig_row else (original or {}).get("description") or ""
        orig_pkg = live_facts(orig_row)["package"] if orig_row else (original or {}).get("package") or ""
        ob = description_bits(orig_desc)
        if ob:
            want = max(ob)
            candidates = [c for i, c in enumerate(candidates)
                          if (i == 0 and (c.get("exact") or c.get("closest"))) or not description_bits(c["live"]["description"]) or want in description_bits(c["live"]["description"])]
        for c in candidates:
            c["origMpn"] = c.get("origMpn") or (original or {}).get("mpn") or ""
            c["requestedMpn"] = r.get("replacementTarget") or (original or {}).get("mpn") or ""
            c["origPackage"] = orig_pkg
        if not test(r"separate table", user_query, "i"):
            sourcing = await _safe(_cross_reference_sourcing(r.get("replacementTarget") or (original or {}).get("mpn"), orig_row))
    if r.get("task") == "replacement" and not r.get("_triedSpecs"):
        credible = any(c.get("exact") or cross_ref_class(c)["cls"] in ("Drop-in", "Functional equivalent") for c in candidates)
        if not credible:
            r["_triedSpecs"] = True
            by_specs = await _safe(_cross_reference_by_specs(r.get("replacementTarget"), r, user_query, client_config))
            if by_specs and by_specs.get("candidates"):
                return by_specs
    candidates = candidates[:10]
    keep = {c["row"].get("url") for c in candidates}
    if orig_row:
        keep.add(orig_row.get("url"))
    keep_mpns = {*(part_key(c["live"]["mpn"]) for c in candidates), part_key(live_facts(orig_row)["mpn"]) if orig_row else ""}
    evidence = [x for x in rows if x.get("url") in keep or (x.get("sourceType") == "datasheet" and part_key(x.get("listProductMpn")) in keep_mpns)]
    log.info("[Rochester part finder] %s", json.dumps({
        "task": r.get("task"), "source": part_source_mode(), "groups": r.get("technologyGroups"), "device": r.get("deviceType"), "must": r.get("mustTerms"),
        "inStockRequired": r.get("inStockRequired"), "pool": len(pool), "live": len(catalog_rows), "shown": len(candidates),
        "original": (original or {}).get("mpn"), "excluded": len(exclude_keys),
        "spec": {"req": spec_requirement_text(r["specRequirements"]), **(spec_checked or {})} if r.get("specRequirements") else None,
        "excludedManufacturers": exclude_mfrs, "ms": int((time.monotonic() - t0) * 1000)}, default=str))
    return {"mode": r.get("task"), "rows": evidence, "candidates": candidates,
            "original": {"profile": original, "live": live_facts(orig_row) if orig_row else None} if original else None, "requirements": r,
            "addendum": _build_addendum(r, candidates, original, orig_row, NL.join(x for x in (stock_note, rank_note) if x)),
            "table": render_cross_reference(r, candidates, sourcing) if r.get("task") == "replacement" else render_candidate_table(r.get("task"), candidates, r),
            "recommendation": "" if r.get("task") == "replacement" else render_recommendation(candidates[:8])}


def _request_line(r) -> str:
    q = r.get("quantity")
    parts = [r.get("deviceType") and f"device type: {r['deviceType']}",
             r.get("technologyGroups") and f"catalogue groups: {', '.join(r['technologyGroups'])}",
             r.get("mustTerms") and f"required: {', '.join(r['mustTerms'])}",
             r.get("datasheetFeatures") and f"datasheet-confirmed feature: {', '.join(f['key'] for f in r['datasheetFeatures'])}",
             r.get("specRequirements") and f"datasheet-verified: {spec_requirement_text(r['specRequirements'])}",
             r.get("packageHint") and f"package: {r['packageHint']}", r.get("manufacturer") and f"manufacturer: {r['manufacturer']}",
             r.get("inStockRequired") and "in stock only", q and f"quantity: {_s(q)}",
             r.get("otherRequirements") and f"NOT checked by the finder: {', '.join(r['otherRequirements'])}"]
    return "; ".join(p for p in parts if p)


def _manufacturer_rule(r) -> list[str]:
    m = str((r or {}).get("manufacturer") or "").strip()
    if not m:
        return []
    return [f"- MANUFACTURER: the user asked for {m} parts ONLY. Every row above is {m} (acquired brands of the same company count, e.g. Maxim / Linear for "
            "Analog Devices, Fairchild for onsemi). Never name, list or recommend a part of another manufacturer, and do not suggest other manufacturers unless "
            "the user asks."]


def _no_match_addendum(r, original) -> str:
    if r.get("task") == "replacement":
        line = f"No catalogue part in the same technology group with a similar description was found for {(original or {}).get('mpn') or r.get('replacementFor')}."
    else:
        line = f"No catalogue part matched: {_request_line(r)}{' (numeric requirements were checked in each candidate' + chr(39) + 's datasheet)' if r.get('specRequirements') else ''}."
    rule = (f"Say plainly that no {r['manufacturer']} part matched; you may ask whether other manufacturers are acceptable, but do not name or list any other "
            "manufacturer's part, and do not list parts that are not in the evidence." if r.get("manufacturer") else
            "Say that plainly, suggest how to widen the search (other package, without a required word, other manufacturer), and do not list parts that are not in the evidence.")
    return "\n".join(["PART FINDER (Rochester catalogue part index):", line, rule])


PACKAGE_FAMILIES = [
    ("DIP", r"\b(?:\d+[-\s]?pin\s+)?(?:p|c|cer|s|sk|plastic\s+)?dip\b|\bdil\b|\bcerdip\b", r"\b(?:[pcs]?dip|cerdip|dil)\d*\b|\bdip[-\s]?\d+|\d+[-\s]?dip\b|\bdip\b"),
    ("PLCC", r"\bplcc\d*\b|\bj[-\s]?lead\b", r"\bplcc|\blcc\b.*j[-\s]?lead|j[-\s]?lead|\bldcc"),
    ("LCC", r"\b(?:c|ce)?lcc\d*\b(?!.*j[-\s]?lead)", r"\b(?:c)?lcc\d*\b|\bclcc"),
    ("SOIC", r"\bsoic\d*\b|\bso[-\s]?\d+\b|\b\d+[-\s]?(?:pin|lead)s?\s+so\b", r"\bsoic|\bsop\d|\bso\d+\b|\bso-\d"),
    ("TSSOP", r"\btssop\d*\b", r"\btssop"),
    ("SSOP", r"\b(?<!t)ssop\d*\b", r"(?<!t)ssop"),
    ("QFP", r"\b(?:l|t|m)?qfp\d*\b", r"\b[ltm]?qfp"),
    ("QFN", r"\b[vwu]?qfn\d*\b|\bdfn\d*\b", r"qfn|dfn|\bson\b"),
    ("BGA", r"\b(?:f|p|l|v)?bga\b", r"bga"),
    ("TO-92", r"\bto[-\s]?92\b", r"to[-\s]?92|to-226"),
    ("SOT-23", r"\bsot[-\s]?23\b", r"sot[-\s]?23|sc-74"),
    ("SOT-223", r"\bsot[-\s]?223\b", r"sot[-\s]?223|to[-\s]?261"),
    ("SOT-89", r"\bsot[-\s]?89\b", r"sot[-\s]?89|to[-\s]?243"),
    ("TO-220", r"\bto[-\s]?220\b", r"to[-\s]?220"),
    ("D2PAK", r"\bd2[-\s]?pak\b|\bto[-\s]?263\b", r"d2[-\s]?pak|to[-\s]?263"),
    ("DPAK", r"\bdpak\b|\bto[-\s]?252\b", r"\bdpak|to[-\s]?252"),
]


def requested_package(text=""):
    t = str(text or "")
    fam = next((f for f in PACKAGE_FAMILIES if test(f[1], t, "i")), None)
    if not fam:
        return None
    name = fam[0].replace("-", r"[-\s]?")
    pins = (search(r"\b(\d{1,3})[-\s]?(?:pin|lead|ld)s?\b", t, "i") or search(rf"\b(\d{{1,3}})[-\s]?(?:{name}|p?{fam[0].lower()})\b", t, "i")
            or search(rf"\b{name}[-\s]?(\d{{1,3}})\b", t, "i"))
    return {"family": fam[0], "test": rx(fam[2], "i"), "pins": int(pins.group(1)) if pins else None}


def _pkg_pins(p) -> float:
    n = num(p.get("pins"))
    if n and math.isfinite(n):
        return n
    m = search(r"(\d{1,3})(?!.*\d)", str(p.get("package") or ""))
    return int(m.group(1)) if m else 0


def catalogue_constraints(user_query="", r=None) -> list[dict]:
    r = r or {}
    out = []
    pkg = requested_package(f"{user_query} {r.get('packageHint') or ''}")
    if pkg:
        def pkg_test(p, pkg=pkg):
            if not pkg["test"].search(f"{p.get('package') or ''} {p.get('description') or ''}"):
                return False
            return True if not pkg["pins"] else _pkg_pins(p) == pkg["pins"]

        out.append({"label": f"package {str(pkg['pins']) + '-pin ' if pkg['pins'] else ''}{pkg['family']}", "test": pkg_test,
                    "unknown": lambda p, pkg=pkg: not str(p.get("package") or "").strip() and not pkg["test"].search(str(p.get("description") or ""))})
    bits = search(r"\b(8|16|32|64)[-\s]?bit\b", str(user_query or ""), "i")
    if bits and r.get("strictGroups"):
        def bit_test(p, b=bits.group(1)):
            d = search(r"\b(4|8|16|32|64)[-\s]?bit\b", str(p.get("description") or ""), "i")
            return not d or d.group(1) == b

        out.append({"label": f"{bits.group(1)}-bit", "test": bit_test})
    q = str(user_query or "")
    is_mcu = test(MCU_DEVICE_RE, q, "i") or test(MCU_DEVICE_RE, str(r.get("deviceType") or ""), "i")

    def unit_mult(u):
        return 2 ** 30 if test(r"^g", u, "i") else 2 ** 20 if test(r"^m", u, "i") else 2 ** 10

    if not is_mcu:
        org = search(r"\b(\d+)\s?(k|m)\s?[x×]\s?(\d+)\b", q, "i")
        cap = None if org else search(r"\b(\d+(?:\.\d+)?)\s?-?\s?(k|m|g)\s?-?\s?bits?\b", q, "i")
        if org or cap:
            total = int(org.group(1)) * unit_mult(org.group(2)) * int(org.group(3)) if org else float(cap.group(1)) * unit_mult(cap.group(2))
            width = int(org.group(3)) if org else None
            hit = org or cap
            before = q[max(0, hit.start() - 16):hit.start()]
            after = q[hit.end():hit.end() + 16]
            at_least = test(r"(?:at\s+least|minimum|min\.?|≥)\s*$", before, "i") or test(r"^\s*(?:or\s+(?:more|larger|bigger)|minimum|min\b)", after, "i")

            def mem_test(p, total=total, width=width, at_least=at_least):
                d = str(p.get("description") or "")
                bl = description_bits(d)
                if not bl:
                    return False
                stated = search(r"\b\d+\s?[km]\s?x\s?(\d+)\b", d, "i")
                if width and stated and int(stated.group(1)) != width:
                    return False
                return max(bl) >= total if at_least else total in bl

            label = (f"organisation {org.group(1)}{org.group(2).upper()} x {org.group(3)}" if org
                     else f"density {'≥ ' if at_least else ''}{cap.group(1)} {cap.group(2).upper()}bit")
            out.append({"label": label, "test": mem_test, "unknown": lambda p: not description_bits(str(p.get("description") or ""))})
    else:
        mem = search(r"\b(\d+)\s?(?:KB|kB|K\s?bytes?|kilobytes?)\b(?:\s+(otp|eprom|flash|rom|program))?", q, "i")
        if mem:
            kb = int(mem.group(1))
            want_otp = test(r"\b(?:otp|eprom|uv[-\s]?prom)\b", q, "i")

            def prog_test(p, kb=kb, want_otp=want_otp):
                d = str(p.get("description") or "")
                if test(r"\brom\s?-?less\b", d, "i"):
                    return False
                if want_otp and not test(r"\b(?:otp|eprom|uv)\b", d, "i"):
                    return False
                sizes = [int(m.group(1)) for m in match_all(r"\b(\d+)\s?(?:kB|KB|K\s?bytes?)\b", d, "g")]
                return max(sizes) >= kb if sizes else False

            def prog_unknown(p, want_otp=want_otp):
                d = str(p.get("description") or "")
                return (not test(r"\brom\s?-?less\b", d, "i") and not test(r"\b\d+\s?(?:kB|KB|K\s?bytes?)\b", d)
                        and not (want_otp and test(r"\b(?:flash|rom|ram)\b", d, "i") and not test(r"\b(?:otp|eprom|uv)\b", d, "i")))

            out.append({"label": f"program memory ≥ {kb} KB{' OTP/EPROM' if want_otp else ''}", "test": prog_test, "unknown": prog_unknown})
    mhz = search(r"\b(\d{1,3})\s?MHz\b", q, "i") if is_mcu else None
    if mhz:
        want = int(mhz.group(1))

        def grade(p):
            m = search(r"-(\d{1,3})[A-Z]{0,3}(?:\/[A-Z0-9]+)?$", str(p.get("mpn") or ""), "i")
            return int(m.group(1)) if m else 0

        out.append({"label": f"clock ≥ {want} MHz (MPN speed grade)", "test": lambda p: grade(p) >= want, "unknown": lambda p: not grade(p)})
    ns = search(r"\b(\d{2,3})\s?ns\b", q, "i")
    if ns:
        mx = int(ns.group(1))

        def ns_test(p):
            d = search(r"\b(\d{2,3})\s?ns\b", str(p.get("description") or ""), "i")
            if d:
                return int(d.group(1)) <= mx
            m = search(r"-(\d{2,3})(?=[A-Z/]|$)", str(p.get("mpn") or ""), "i")
            return int(m.group(1)) <= mx if m else False

        out.append({"label": f"access time ≤ {mx} ns", "test": ns_test,
                    "unknown": lambda p: not test(r"\b\d{2,3}\s?ns\b", str(p.get("description") or ""), "i")
                    and not test(r"-(\d{2,3})(?=[A-Z/]|$)", str(p.get("mpn") or ""), "i")})
    return [*[c for c in out if not c["label"].startswith("package ")], *[c for c in out if c["label"].startswith("package ")]]


def apply_catalogue_constraints(pool=None, constraints=None) -> dict:
    pool, constraints = pool or [], constraints or []
    labels = [c["label"] for c in constraints]
    if len(constraints) > 1:
        all_ = [p for p in pool if all(c["test"](p) for c in constraints)]
        if all_:
            return {"pool": all_, "relaxed": [], "applied": labels}

        def met(p):
            return sum(1 for c in constraints if c["test"](p))

        open_ = [p for p in pool if met(p) and all(c["test"](p) or (c.get("unknown") and c["unknown"](p)) for c in constraints)]
        if open_:
            ranked = [p for _, _, p in sorted(((-met(p), i, p) for i, p in enumerate(open_)), key=lambda t: (t[0], t[1]))]
            return {"pool": [{**p, "_spec": [*(p.get("_spec") or []), *({"requirement": None, "found": f"{c['label']}: not stated in the catalogue record (not verified)",
                                                                          "evidence": "", "page": None} for c in constraints if not c["test"](p))]} for p in ranked],
                    "relaxed": [], "applied": labels}
    cur, relaxed, applied = pool, [], []
    for c in constraints:
        nxt = [p for p in cur if c["test"](p)]
        if nxt:
            cur = nxt
            applied.append(c["label"])
        else:
            relaxed.append(c["label"])
    return {"pool": cur, "relaxed": relaxed, "applied": applied}


def screening_base(mpn="") -> str:
    m = str(mpn or "").strip()
    b = replace(replace(m, r"(?:\/(?:883[A-Z]?|B|C|QML|MIL|R)|[-\s]?MIL)$", "", "i"), r"(?<=[A-Z])883[A-Z]?$", "", "i")
    return b if b != m and len(b) >= 5 else ""


def _before_speed(mpn="") -> str:
    return part_key(replace(str(mpn or ""), r"-\d{2,3}[A-Z/#,]*\d*$", "", "i"))


def _speed_grade(mpn=""):
    m = search(r"-(\d{2,3})(?=[A-Z/]|$)", str(mpn or ""), "i")
    return int(m.group(1)) if m else None


def _cmpn(c) -> str:
    return (c.get("live") or {}).get("mpn") or (c.get("profile") or {}).get("mpn") or ""


def match_class(c) -> str:
    m = (c.get("profile") or {}).get("_match") or {}
    if c.get("exact"):
        return "Exact (requested part)"
    if c.get("closest") and c.get("screening"):
        return f"Same base part, different screening suffix ({(c.get('live') or {}).get('mpn')} vs {c['screening']}) — verify qualification"
    if c.get("closest"):
        return "Closest catalogue spelling — NOT the requested MPN"
    a, o = part_key(_cmpn(c)), part_key(c.get("origMpn"))
    if a and o and a != o and (a.startswith(o) or o.startswith(a)) and abs(len(a) - len(o)) <= 4 and min(len(a), len(o)) >= 6:
        return "Same part — ordering / RoHS suffix variant"
    want, got = _speed_grade(c.get("origMpn")), _speed_grade(_cmpn(c))
    slower = want is not None and got is not None and got > want
    same_base = bool(_before_speed(c.get("origMpn"))) and _before_speed(c.get("origMpn")) == _before_speed(_cmpn(c))
    if (m.get("sameFamily") or m.get("sameCoreNumber") or same_base) and slower:
        return f"Functional equivalent — slower speed grade (-{got} vs -{want})"
    if (m.get("sameFamily") or m.get("sameCoreNumber")) and m.get("samePackageFamily") and m.get("samePinCount"):
        return "Drop-in candidate (verify datasheet)"
    if m.get("sameFamily") or m.get("sameCoreNumber"):
        return "Functional equivalent"
    return "Similar — not drop-in"


def _pkg_family_of(pkg="") -> str:
    return next((f[0] for f in PACKAGE_FAMILIES if test(f[2], str(pkg or ""), "i")), "")


def _pins_of(pkg=""):
    m = search(r"(\d{1,3})(?=\D*$)", str(pkg or ""))
    return int(m.group(1)) or None if m else None


def _common_prefix(a, b) -> int:
    n = 0
    while n < min(len(a), len(b)) and a[n] == b[n]:
        n += 1
    return n


def cross_ref_class(c=None) -> dict:
    c = c or {}
    want = c.get("requestedMpn") or c.get("origMpn") or ""
    mpn = _cmpn(c)
    live = c.get("live") or {}
    if exact_mpn_key(mpn) == exact_mpn_key(want):
        return {"cls": "Drop-in", "label": "Drop-in — exact MPN", "confidence": "High", "why": "Identical MPN listed by Rochester"}
    if c.get("confirmed"):
        return {"cls": "Functional equivalent", "label": "Functional equivalent — Rochester-confirmed replacement", "confidence": "High", "why": c["confirmed"]}
    if c.get("screening") or c.get("exact") or (not c.get("closest") and same_or_suffix_part(mpn, want)) or mpn_match(mpn, want):
        d = suffix_difference(want, mpn)
        return {"cls": "Similar", "label": "Similar / suffix-variant match — verification required", "confidence": "Medium",
                "why": f"{mpn} is a {d['kind']} variant of {want}, not the identical MPN", "suffix": d["text"]}
    diffs = []
    ws, gs = _speed_grade(want), _speed_grade(mpn)
    if ws is not None and gs is not None and ws != gs and _common_prefix(_before_speed(want), _before_speed(mpn)) >= 6:
        diffs.append(f"slower speed grade (-{gs} vs -{ws})" if gs > ws else f"faster speed grade (-{gs} vs -{ws})")
    pf, of = _pkg_family_of(live.get("package")), _pkg_family_of(c.get("origPackage"))
    pp, op = _pins_of(live.get("package")), _pins_of(c.get("origPackage"))
    if (pf and of and pf != of) or (pp and op and pp != op):
        diffs.append(f"different package ({live.get('package') or '?'} vs {c.get('origPackage') or '?'})")
    same_base = bool(_before_speed(want)) and _before_speed(want) == _before_speed(mpn)
    if same_base:
        return {"cls": "Similar", "label": "Similar — same base part", "confidence": "Medium",
                "why": f"Same base part {'— ' + '; '.join(diffs) if diffs else '— different ordering code'}; compatibility not confirmed"}
    match = (c.get("profile") or {}).get("_match") or {}
    if match.get("sameCoreNumber"):
        return {"cls": "Similar", "label": "Similar — possible second source", "confidence": "Medium",
                "why": f"Same core number (possible second source){' — ' + '; '.join(diffs) if diffs else ''}; compatibility not confirmed"}
    if c.get("closest"):
        return {"cls": "Similar", "label": "Similar — nearest spelling", "confidence": "Low",
                "why": f"Nearest catalogue spelling ({mpn}) — a different MPN, not the requested part"}
    bw, bm = _before_speed(want), _before_speed(mpn)
    n = _common_prefix(bw, bm)
    if n >= 6 and len(bw) - n <= 3 and len(bm) - n <= 3:
        variant = f"different variant of the same device ({bm[n:] or '—'} vs {bw[n:] or '—'}; e.g. boot-sector or option code)"
    else:
        variant = "same family, different variant" if match.get("sameFamily") else "same catalogue category"
    return {"cls": "Similar", "label": "Similar", "confidence": "Low", "why": f"{variant}{'; ' + '; '.join(diffs) if diffs else ''} — not a direct replacement"}


def _published_price(v) -> str:
    return "Not published" if not v or test(r"not\s*shown|^\s*[—-]?\s*$", str(v), "i") else v


_STOP_WORDS = r"^(?:ic|ics|bit|device|devices|chip|part|parts|type|single|dual|high|low|standard|general|purpose|with|and|for|family)$"
_SYNONYMS = {"microcontroller": ["microcontroller", "mcu"], "microprocessor": ["microprocessor", "mpu", "cpu"], "regulator": ["regulator", "reg"],
             "amplifier": ["amplifier", "amp"], "operational": ["operational", "op amp"],
             "optocoupler": ["optocoupler", "opto-coupler", "opto coupler", "photocoupler"], "eeprom": ["eeprom", "e2prom"]}


async def _cross_reference_by_specs(target, r, user_query="", client_config=None):
    specs = await lookup_source_part_specs(target, technology_group_names(5))
    if not specs:
        return None
    resolution = {"task": "find_parts", "deviceType": specs.get("deviceType"), "technologyGroups": specs.get("technologyGroups"), "mustTerms": [],
                  "specRequirements": [], "datasheetFeatures": [], "packageHint": "", "manufacturer": "", "inStockRequired": False, "quantity": None,
                  "replacementFor": "", "excludeShownParts": False, "differentManufacturer": False, "_bySpecs": True}
    inner = await _safe(run_rochester_part_finder({"intent": "parametric", "resolution": resolution}, specs.get("requirement"), client_config, []))
    words = [w for w in split(str(specs.get("deviceType") or "").lower(), r"[^a-z0-9]+", "") if len(w) >= 3 and not test(_STOP_WORDS, w, "i")]

    def same_kind(c):
        if not words:
            return True
        pr = c.get("profile") or {}
        text = f"{(c.get('live') or {}).get('description') or ''} {pr.get('description') or ''} {pr.get('group') or ''} {pr.get('subcategory') or ''}".lower()
        return all(any(test(rf"\b{escape(s)}", text, "i") for s in _SYNONYMS.get(w, [w])) for w in words)

    inner_c = (inner or {}).get("candidates") or []
    candidates = [{**c, "bySpecs": True} for c in inner_c if same_kind(c)]
    log.info('[Rochester part finder] by-specs %s: "%s" → %s found, %s same kind (%s): %s', target, specs.get("requirement"), len(inner_c), len(candidates),
             "+".join(words), ", ".join(c["live"]["mpn"] for c in inner_c[:6]))
    sourcing = None if test(r"separate table", user_query, "i") else await _safe(_cross_reference_sourcing(target, None))
    relaxed = ((inner or {}).get("requirements") or {}).get("relaxedConstraints") or []
    web_rows = [{"url": s.get("url"), "title": s.get("title"), "snippet": specs.get("summary"), "sourceType": "web"} for s in specs.get("sources") or []]
    return {"mode": "replacement", "rows": [*((inner or {}).get("rows") or []), *web_rows], "candidates": candidates, "original": None,
            "requirements": {**r, **((inner or {}).get("requirements") or {}), "task": "replacement", "replacementTarget": target, "bySpecs": True},
            "addendum": _by_specs_addendum(target, specs, candidates, relaxed), "table": _render_by_specs(target, specs, candidates, relaxed, sourcing)}


def _by_specs_addendum(target, specs, candidates, relaxed) -> str:
    sp = "; ".join(f"{s.get('name')} {s.get('value')}" for s in specs.get("specs") or []) or "not stated"
    lines = ["CROSS REFERENCE BY SPECIFICATION (the requested part is NOT in Rochester's catalogue).",
             f"REQUESTED PART: {target} — {specs.get('manufacturer') or 'manufacturer not stated'} — {specs.get('summary')}",
             f"Published specifications (web sources): {sp}.",
             f"Rochester was searched for: {specs.get('requirement')}.{' No Rochester part meets all of it; relaxed: ' + ', '.join(relaxed) + '.' if relaxed else ''}", ""]
    if candidates:
        lines += ["ROCHESTER PARTS SIMILAR BY SPECIFICATION (catalogue + live stock):",
                  *[f"- {c['live']['mpn']} — {c['live']['manufacturer']} — {c['live']['description']} — {c['live']['package']} — stock "
                    f"{_s(c['live']['stock']) if c['live']['stock'] is not None else 'not available'}" for c in candidates[:8]]]
    else:
        lines.append("No Rochester part matched these specifications.")
    tail = ("; by its published specifications these Rochester parts are similar — NOT drop-in or verified equivalents" if candidates
            else "; no Rochester part matched its published specifications (No match)")
    lines += ["", "ANSWER RULES FOR THIS TURN:",
              f"- First sentence: {target} — say \"Rochester does not carry {target}\" (that exact wording){tail}.",
              "- Then ONE markdown table with the two columns Field | Value (requested part, status, summary). It is replaced by the server result — write no other table.",
              "- Then ## Verification warnings — 2-4 bullets: pinout, package, timing / electrical limits and qualification must be checked against the original part's datasheet before any substitution.",
              "- Use only the specifications above for the requested part; never add specs, prices or stock that are not in the server rows."]
    return NL.join(lines)


def _checked(at) -> str:
    return str(at)[:16].replace("T", " ", 1)


def _render_by_specs(target, specs, candidates, relaxed, sourcing) -> str:
    src = ", ".join(f"[{cell(s.get('title') or s.get('url'))[:60]}]({s.get('url')})" for s in specs.get("sources") or [])
    out = ["| Field | Value |", "| --- | --- |", f"| Requested part number | {cell(target)} |",
           f"| Rochester match status | {'Not in Rochester' + chr(39) + 's catalogue — Similar (by specs), not drop-in' if candidates else 'No match'} |",
           f"| Requested part (web sources) | {cell(specs.get('summary'))} |", f"| Original manufacturer | {cell(specs.get('manufacturer') or 'Not available')} |",
           f"| Rochester searched for | {cell(specs.get('requirement'))} |", "", f"### Requested part specifications (from {src or 'web sources'})", "",
           "| Parameter | Value |", "| --- | --- |",
           *([f"| {cell(s.get('name'))} | {cell(s.get('value'))} |" for s in specs["specs"]] if specs.get("specs") else ["| — | Not available |"])]
    if sourcing and sourcing.get("rows"):
        out += ["", f"### Live sourcing of {cell(target)} — exact MPN only (checked {_checked(sourcing.get('checkedAt'))} UTC)", "",
                "| Supplier | Exact MPN matched | Stock | Unit price | Price breaks | Lead time | Match status |", "| --- | --- | --- | --- | --- | --- | --- |",
                *[f"| {'[' + s['supplier'] + '](' + s['url'] + ')' if s.get('url') else s.get('supplier')} | {cell(s.get('mpn') or 'No exact MPN match')} | "
                  f"{cell(s.get('stockText') or '—')} | {cell(s.get('unitPrice') or '—')} | {cell(s.get('priceBreaks') or '—')} | {cell(s.get('leadTime') or '—')} | "
                  f"{cell(s.get('matchStatus'))} |" for s in sourcing["rows"]]]
    if candidates:
        match = f"Partial — relaxed: {cell(', '.join(relaxed))}" if relaxed else "Matches the searched specs"
        out += ["", "### Rochester parts similar by specification", "",
                "| MPN | Manufacturer | Description | Package | Match class | Spec match | Stock | Unit price |", "| --- | --- | --- | --- | --- | --- | --- | --- |",
                *[f"| {cell(c['live']['mpn'])} | {cell(c['live']['manufacturer'])} | {cell(c['live']['description'])} | {cell(c['live']['package'])} | "
                  f"Similar (by specs) | {match} | {_fmt_stock(c['live']['stock'])} | {cell(_published_price(c['live']['unitPrice']))} |" for c in candidates[:8]]]
    return NL.join(out)


async def _cross_reference_sourcing(requested="", orig_row=None):
    if not requested:
        return None
    market = await get_market_availability(requested, os.environ)
    o = live_facts(orig_row) if orig_row else None
    status = mpn_match(o["mpn"], requested) if o else None
    na = "Not available"
    roch_row = {"supplier": "Rochester Electronics", "mpn": o["mpn"], "stockText": na if o["stock"] is None else f"{int(o['stock']):,} in stock",
                "unitPrice": _published_price(o["unitPrice"]), "priceBreaks": _published_price(o["priceTiers"]),
                "leadTime": "In stock" if (o["stock"] or 0) > 0 else na, "url": o.get("url") or ""} if o else None
    if roch_row and status == "exact":
        roch = {**roch_row, "matchStatus": "Exact", "variants": []}
    else:
        roch = {"supplier": "Rochester Electronics", "matchStatus": "No exact MPN match",
                "variants": [{**roch_row, "matchStatus": "Variant — not exact requested MPN", "difference": suffix_difference(requested, roch_row["mpn"])["text"]}]
                if roch_row and status else []}
    checked = market.get("checkedAt") or dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return {"checkedAt": checked, "rows": [roch, *(market.get("suppliers") or [])]}


def _full(v, dflt="Not available") -> str:
    s = replace(replace(_s(v), r"\|", "/", "g"), r"\s+", " ", "g").strip()
    return s if s and s != "—" else dflt


def _link(s) -> str:
    return f"[Link]({s['url']})" if s.get("url") else "Not available"


def render_sourcing_tables(sourcing, requested="") -> list[str]:
    if not sourcing or not sourcing.get("rows"):
        return []
    out = ["", f"### Live sourcing — exact MPN only (checked {_checked(sourcing.get('checkedAt'))} UTC)", "",
           "| Supplier | Exact MPN matched | Stock | Unit price | Price breaks | Lead time | Source link | Match status |",
           "| --- | --- | --- | --- | --- | --- | --- | --- |"]
    for s in sourcing["rows"]:
        if s.get("matchStatus") == "Exact":
            out.append(f"| {s['supplier']} | {_full(s.get('mpn'))} | {_full(s.get('stockText'))} | {_full(s.get('unitPrice'))} | {_full(s.get('priceBreaks'))} | "
                       f"{_full(s.get('leadTime'))} | {_link(s)} | Exact |")
        else:
            out.append(f"| {s.get('supplier')} | No exact MPN match | — | — | — | — | — | {_full(s.get('matchStatus'), 'No exact MPN match')} |")
    variants = [v for s in sourcing["rows"] for v in s.get("variants") or []]
    if variants:
        out += ["", f"### Closest variant pricing — not exact requested MPN ({_full(requested)})", "",
                "| Supplier | Variant MPN | Stock | Unit price | Price breaks | Version / suffix difference | Source link | Match status |",
                "| --- | --- | --- | --- | --- | --- | --- | --- |",
                *[f"| {v['supplier']} | {_full(v.get('mpn'))} | {_full(v.get('stockText'))} | {_full(v.get('unitPrice'))} | {_full(v.get('priceBreaks'))} | "
                  f"{_full(v.get('difference'))} | {_link(v)} | Variant — not exact requested MPN |" for v in variants]]
    return out


def render_cross_reference(r=None, candidates=None, sourcing=None) -> str:
    r, candidates = r or {}, candidates or []
    requested = r.get("replacementTarget") or (candidates[0].get("requestedMpn") if candidates else "") or (candidates[0].get("origMpn") if candidates else "") or ""
    classes = [{"c": c, **cross_ref_class(c)} for c in candidates]
    rank = {"Drop-in": 0, "Functional equivalent": 1, "Similar": 2}
    conf = {"High": 0, "Medium": 1, "Low": 2}
    first = classes[0] if classes else None
    if first and (first["c"].get("exact") or first["c"].get("closest")):
        lead = first
    else:
        lead = sorted(classes, key=lambda x: (rank[x["cls"]], conf[x["confidence"]]))[0] if classes else None
    o = (lead["c"].get("live") or {}) if lead else {}
    lc = o.get("lifecycle")
    lifecycle = "Not available" if test(r"^(?:\d+|max|min)", str(lc or ""), "i") or not lc else lc
    out = ["| Field | Value |", "| --- | --- |", f"| Requested part number | {_full(requested)} |", f"| Rochester match status | {lead['label'] if lead else 'No match'} |",
           f"| Confidence | {lead['confidence'] if lead else 'None'} |", f"| Closest Rochester part | {_full(o.get('mpn')) if lead else 'Not available'} |",
           f"| Reason for classification | {_full(lead['why']) if lead else 'No credible Rochester exact or equivalent part found'} |"]
    if lead and lead.get("suffix"):
        out.append(f"| Suffix / version difference | {_full(lead['suffix'])} |")
    if lead:
        out += [f"| Device (catalogue description) | {_full(o.get('description'))} |", f"| Manufacturer | {_full(o.get('manufacturer'))} |",
                f"| Package | {_full(o.get('package'))} |", f"| Lifecycle | {_full(lifecycle)} |",
                f"| Live Rochester stock | {'Not available' if o.get('stock') is None else f'{int(o[chr(115)+chr(116)+chr(111)+chr(99)+chr(107)]):,}'} |",
                f"| Live Rochester unit price | {_full(_published_price(o.get('unitPrice')))} |"]
    out += render_sourcing_tables(sourcing, requested)
    alts = [x for x in classes if x is not lead][:6]
    if alts:
        out += ["", "### Other Rochester candidates", "", "| MPN | Manufacturer | Package | Match class | Confidence | Reason | Stock | Unit price |",
                "| --- | --- | --- | --- | --- | --- | --- | --- |",
                *[f"| {_full(x['c']['live']['mpn'])} | {_full(x['c']['live']['manufacturer'])} | {_full(x['c']['live']['package'])} | {x['label']} | {x['confidence']} | "
                  f"{_full(x['why'])} | {_fmt_stock(x['c']['live']['stock'])} | {_full(_published_price(x['c']['live']['unitPrice']))} |" for x in alts]]
    return NL.join(out)


def _match_text(c) -> str:
    if c.get("exact"):
        return "the part you asked for"
    if c.get("closest"):
        return f"{(c.get('live') or {}).get('mpn')} is the nearest spelling in the catalogue; the typed MPN is not listed"
    m = (c.get("profile") or {}).get("_match") or {}
    parts = [m.get("sameFamily") and "same family", m.get("sameCoreNumber") and "same core part number (likely second source)",
             m.get("samePackageFamily") and "same package family", m.get("samePinCount") and "same pin count",
             m.get("sharedSpecs") and f"{m['sharedSpecs']} shared spec value(s)"]
    return ", ".join(p for p in parts if p) or "same catalogue group"


def _fmt_stock(n) -> str:
    return "not shown" if n is None else f"{int(n):,}"


_STATUS_MARK = {"verified": "✓", "failed": "✗", "not_found": "?", "not_checked": "–"}


def _spec_cell(c) -> str:
    """Every requirement checked for the row, compact: "✓ data rate 5 Mbps (p. 19); ✗ reinforced isolation: Basic (p. 1); ? AEC-Q100 [optional]"."""
    prof = c.get("profile") or {}
    if prof.get("_checks") is not None:
        out = []
        for x in prof["_checks"]:
            name = str((x.get("requirement") or {}).get("parameter") or x["key"])
            val = x.get("value") if x.get("value") not in (None, "", "stated") else ""
            page = f" (p. {_s(x['page'])})" if x.get("page") else ""
            out.append(f"{_STATUS_MARK.get(x['status'], '')} {name}{(': ' + _s(val)) if val else ''}{page}{'' if x.get('mandatory', True) else ' [optional]'}")
        return "; ".join(out) or "—"
    return "; ".join(f"{_STATUS_MARK.get(s.get('status'), '')}{' ' if s.get('status') else ''}{s.get('found')}"
                     f"{f' (p. {_s(s[chr(112)+chr(97)+chr(103)+chr(101)])})' if s.get('page') else ''}"
                     f"{'' if s.get('mandatory', True) else ' [optional]'}"
                     for s in prof.get("_spec") or []) or "—"


DESC_VALUE_PARAM_RE = r"threshold|trip|reset|detect|reference|vref|zener|clamp|breakdown|output\s+voltage|vout"


OTHER_CLASS_RE = (r"\b(?:repeater|re-?driver|buffer|step-?down|step-?up|buck|boost|dc-?dc|dc/dc|regulator|ldo|led\s+driver|charger|oscillator|"
                  r"crystal|evm|evaluation\s+(?:modules?|boards?|kits?)|development\s+kits?|transceiver|multiplexer|mux|mosfet|ccfl|backlight|"
                  r"power\s+module|gate\s+driver)\b")


def other_device_class(description="", request="") -> str:
    """The device class a catalogue description names when the request never mentions it (a DC-DC module or an I2C repeater
    offered for a motor driver / current monitor request); empty when the classes agree."""
    d = str(description or "")
    words = [m.group(0).lower() for m in match_all(OTHER_CLASS_RE, d, "gi")
             if not test(r"^[\s/-]*(?:gate\s+)?(?:drivers?|controllers?|ics?\b)", d[m.end():], "i")]  # "MOSFET Driver" is a driver, not a MOSFET
    return next((w for w in words if not test(rf"\b{escape(w)}(?:s|es)?\b", str(request or ""), "i")), "")


def description_value_conflicts(description="", reqs=None, mpn="") -> list[str]:
    """An 'about X V' threshold / reference / output requirement against the voltage printed in the catalogue description
    (a supervisor's 4.55V, a reference's 2.5V): a fixed-value part whose stated voltage is >10 % away does not meet it.
    An 'at least X V' supply / bus requirement fails when every voltage the description prints is below it."""
    d = str(description or "")
    if test(r"\badj(?:ustable)?\b|programmable", d, "i"):
        return []
    suffix = search(r"-(\d\.\d{1,2})(?:/|$|[A-Z])", str(mpn or ""))  # LM810M3-4.63: fixed parts often carry the voltage in the MPN
    if suffix and not test(r"\d\s?-?V\b", d, "i"):
        d = f"{d} {suffix.group(1)}V"
    volts = [float(m.group(1)) for m in match_all(r"(?:^|(?<=[\s,(/+]))(\d+(?:\.\d+)?)\s?-?V(?:olts?)?(?![a-z])", d, "gi")]
    out = []
    for x in reqs or []:
        par = str(x.get("parameter") or "")
        if (x.get("comparison") in ("at_least", "about") and test(r"^[kmµu]?v$", str(x.get("unit") or ""), "i") and volts
                and test(r"supply|bus|input|common|rating|rated|working|operating", par, "i") and not test(DESC_VALUE_PARAM_RE, par, "i")):
            want = _to_base(x.get("value"), x.get("unit"))
            # "INA220 26V …" cannot sit on a 60 V bus; 'about' only when clearly lower (a 2.93 V supervisor still serves a 3.3 V rail)
            if want > 0 and max(volts) < want * (0.95 if x.get("comparison") == "at_least" else 0.5):
                out.append(f"{par} {'>=' if x.get('comparison') == 'at_least' else '≈'} {_s(x.get('value'))} {x.get('unit')} (catalogue: {_s(max(volts))} V)")
            continue
        if x.get("comparison") != "about" or not test(r"^[kmµu]?v$", str(x.get("unit") or ""), "i") or not test(DESC_VALUE_PARAM_RE, str(x.get("parameter") or ""), "i"):
            continue
        want = _to_base(x.get("value"), x.get("unit"))
        if volts and want > 0 and not any(abs(v - want) <= want * 0.1 for v in volts):
            out.append(f"{x.get('parameter')} ≈ {_s(x.get('value'))} {x.get('unit')} (catalogue: {_s(volts[0])} V)")
    return out


def render_candidate_table(task, candidates=None, r=None) -> str:
    rows = (candidates or [])[:8]
    if not rows:
        return ""
    if task == "replacement":
        return NL.join(["| MPN | Manufacturer | Description | Package | Match class | Why it is close | Stock | Unit price |",
                        "| --- | --- | --- | --- | --- | --- | --- | --- |",
                        *[f"| {cell(c['live']['mpn'])} | {cell(c['live']['manufacturer'])} | {cell(c['live']['description'])} | {cell(c['live']['package'])} | "
                          f"{match_class(c)} | {cell(_match_text(c))} | {_fmt_stock(c['live']['stock'])} | {cell(c['live']['unitPrice'])} |" for c in rows]])
    relaxed = (r or {}).get("relaxedConstraints") or []
    other = (r or {}).get("otherRequirements") or []

    def match_cell(c):
        prof = c.get("profile") or {}
        checks = prof.get("_checks")
        notes = [*(f"relaxed: {x}" for x in relaxed)]
        if checks is not None:  # every requested parameter checked in the part's own datasheet
            open_ = [x for x in checks if x.get("mandatory") and x["status"] in ("not_found", "not_checked")]
            soft = [x for x in checks if not x.get("mandatory") and x["status"] == "failed"]
            if [x for x in open_ if x["status"] == "not_found"]:
                notes.append("not verified: " + ", ".join(x["key"] for x in open_ if x["status"] == "not_found"))
            if [x for x in open_ if x["status"] == "not_checked"]:
                notes.append("not checked: " + ", ".join(x["key"] for x in open_ if x["status"] == "not_checked"))
            if soft:
                notes.append("optional not met: " + ", ".join(x["key"] for x in soft))
            return "Full match" if prof.get("_verdict") == "full" and not relaxed else f"Partial — {'; '.join(notes) or 'not fully verified'}"
        fails = description_value_conflicts(c["live"].get("description") or prof.get("description"), (r or {}).get("specRequirements"), c["live"].get("mpn"))
        if fails:
            return f"Does not meet — {'; '.join(fails)}"
        unverified = [s for s in prof.get("_spec") or [] if test(r"not verified", str(s.get("found") or ""), "i")]
        if unverified:
            notes.append("not verified in datasheet: " + ", ".join(str(s.get("found")).split(":")[0] for s in unverified))
        if other:
            notes.append("not checked: " + ", ".join(other))
        return f"Partial — {'; '.join(notes)}" if notes else "Full match"

    with_specs = any((c.get("profile") or {}).get("_spec") is not None for c in rows)

    def table(group):
        return [f"| MPN | Manufacturer | Description | Package | {'Verified specs | ' if with_specs else ''}Requirement match | Stock | Unit price |",
                f"| --- | --- | --- | --- | {'--- | ' if with_specs else ''}--- | --- | --- |",
                *[f"| {cell(c['live']['mpn'])} | {cell(c['live']['manufacturer'])} | {cell(description_cell(c['live']))} | {cell(c['live']['package'])} | "
                  f"{cell(_spec_cell(c), 600) + ' | ' if with_specs else ''}{cell(match_cell(c), 300)} | {_fmt_stock(c['live']['stock'])} | "
                  f"{cell(c['live']['unitPrice'] or 'Not published')} |" for c in group]]

    if not any((c.get("profile") or {}).get("_checks") is not None for c in rows):
        return NL.join(table(rows))
    full = [c for c in rows if match_cell(c) == "Full match"]
    close = [c for c in rows if c not in full]
    out = []
    if full:
        out += ["**Fully verified** — every required parameter confirmed in the part's own datasheet", "", *table(full)]
    if close:
        out += [*([""] if out else []), "**Close matches — not fully verified** (see the Requirement match column)", "", *table(close)]
    return NL.join(out)


def description_cell(live=None) -> str:
    """Catalogue description, flagged when the pin count it prints contradicts the part's own package (a source-data error,
    e.g. a SOT-23-6 supervisor described as a 135-BGA redriver)."""
    lv = live or {}
    d, pkg = str(lv.get("description") or ""), str(lv.get("package") or "")
    m = search(r"\b(\d{1,3})-(?:BGA|SOIC|SOP|QFN|TSSOP|DIP|PDIP|SSOP|LQFP|QFP|SON|DFN|PLCC|TQFP|VQFN|WSON|SMD)\b", d, "i")
    pins = [int(x.group(1)) for x in match_all(r"(\d{1,3})(?!.*\d)", pkg, "g")]
    if m and pins and int(m.group(1)) != pins[-1]:
        return f"{d} [catalogue description conflicts with the package {pkg} - likely a catalogue data error; check the datasheet]"
    return d


def soften_full_match_claims(text="", table="") -> str:
    """When no table row is a Full match, prose may not say a part fully meets / matches the request: rewrite those claims."""
    if "Full match" in str(table or "") or "Requirement match" not in str(table or ""):
        return text
    t = replace(str(text or ""), r"\b(?:fully|completely|exactly)\s+(meets?|match(?:es)?|satisf(?:y|ies)|fits?)\b", "partly $1", "gi")
    t = replace(t, r"\b(meets?|match(?:es)?|satisf(?:y|ies))\s+all\s+(?:of\s+)?(?:your|the)\s+(?:stated\s+)?(requirements|criteria|specifications|specs)\b",
                "$1 some of the $2 (see the Requirement match column)", "gi")
    return replace(t, r"\b(?:a|the)\s+full\s+match\b", "a partial match", "gi")


def _stock_text(c) -> str:
    n = c["live"].get("stock")
    if n is None:
        return "Rochester stock not shown"
    return f"Rochester shows {_fmt_stock(n)} in stock" if (n or 0) > 0 else "not currently in Rochester stock"


def _checks_text(checks, status="verified", optional=False) -> str:
    out = []
    for x in checks:
        if x["status"] != status or bool(x.get("mandatory", True)) == optional:
            continue
        name = str((x.get("requirement") or {}).get("parameter") or x["key"])
        val = x.get("value") if x.get("value") not in (None, "", "stated") else ""
        out.append(f"{name}{(' ' + _s(val)) if val else ''}{f' (p. {_s(x[chr(112)+chr(97)+chr(103)+chr(101)])})' if x.get('page') else ''}")
    return ", ".join(out)


def render_recommendation(candidates=None) -> str:
    """The Recommendation section built from the verification result, not by the writer: the first fully verified row
    (rows are ranked by verification) is the first choice, with its datasheet evidence; then up to two runner-ups and the
    closest unverified row. Empty when the rows carry no datasheet checks."""
    rows = [c for c in candidates or [] if (c.get("profile") or {}).get("_checks") is not None]
    if not rows:
        return ""
    full = [c for c in rows if c["profile"].get("_verdict") == "full"]
    close = [c for c in rows if c not in full]
    price = lambda c: f", unit price {c['live']['unitPrice']}" if c["live"].get("unitPrice") else ""  # noqa: E731
    lines = ["## Recommendation"]
    if full:
        c = full[0]
        ch = c["profile"]["_checks"]
        opt = _checks_text(ch, optional=True)
        missing_opt = [x["key"] for x in ch if not x.get("mandatory", True) and x["status"] != "verified"]
        lines.append(f"**{c['live']['mpn']}** is the first choice: every required parameter is confirmed in its own datasheet — "
                     f"{_checks_text(ch)}{'; optional: ' + opt if opt else ''}{'; optional not confirmed: ' + ', '.join(missing_opt) if missing_opt else ''}. "
                     f"{_stock_text(c)[:1].upper()}{_stock_text(c)[1:]}{price(c)}.")
        for o in full[1:3]:
            lines.append(f"- Runner-up: **{o['live']['mpn']}** — also fully verified ({o['live'].get('package') or 'package not shown'}); "
                         f"{_stock_text(o)}{price(o)}.")
    else:
        lines.append("No part is fully verified against every requirement in its own datasheet.")
    for o in close[:1 if full else 2]:
        ch = o["profile"]["_checks"]
        todo = [x["key"] for x in ch if x.get("mandatory", True) and x["status"] != "verified"]
        lines.append(f"- {'Closest' if not full else 'Close match'}: **{o['live']['mpn']}** — verified: {_checks_text(ch) or 'none'}; "
                     f"still to check: {', '.join(todo) or 'none'}; {_stock_text(o)}.")
    return NL.join(lines)


def replace_recommendation_section(text="", rec="") -> str:
    """Swap the writer's Recommendation section for the server-built one (inserted after the last table when absent)."""
    if not rec:
        return text
    lines = str(text or "").split(NL)
    start = next((i for i, l in enumerate(lines) if test(r"^\s*#{1,4}\s*(?:\*\*)?recommendations?\b", l, "i")), -1)
    if start >= 0:
        end = next((i for i in range(start + 1, len(lines)) if test(r"^\s*#{1,4}\s+\S", lines[i])), len(lines))
        keep_tail = [l for l in lines[start + 1:end] if test(r"\?\s*$", l.strip())]  # the writer's closing question stays
        return NL.join([*lines[:start], *rec.split(NL), "", *keep_tail, *([""] if keep_tail and end < len(lines) else []), *lines[end:]])
    last = max((i for i, l in enumerate(lines) if test(r"^\s*\|.*\|\s*$", l)), default=len(lines) - 1)
    return NL.join([*lines[:last + 1], "", *rec.split(NL), *lines[last + 1:]])


def replace_first_markdown_table(text="", table="") -> str:
    if not table:
        return text
    lines = str(text or "").split(NL)

    def is_row(l):
        return test(r"^\s*\|.*\|\s*$", l)

    start = next((i for i, l in enumerate(lines) if is_row(l)), -1)
    if start < 0:
        t = str(text)
        para = t.find(NL + NL)
        return f"{t[:para]}{NL}{NL}{table}{t[para:]}" if para > 0 else f"{t}{NL}{NL}{table}"
    end = start
    while end + 1 < len(lines) and is_row(lines[end + 1]):
        end += 1
    return NL.join([*lines[:start], *table.split(NL), *lines[end + 1:]])


def _now_checked() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M") + " UTC"


def _build_addendum(r, candidates, original, orig_row, stock_note) -> str:
    lines = []
    checked = _now_checked()
    if r.get("task") == "replacement":
        o = live_facts(orig_row) if orig_row else None
        lines += [f"PART FINDER — REPLACEMENT CANDIDATES (Rochester catalogue part index; live stock / price checked {checked}).",
                  f"ORIGINAL PART: {original.get('mpn')} — {original.get('manufacturer')} — {(o or {}).get('description') or original.get('description')} — package "
                  f"{(o or {}).get('package') or original.get('package')} — catalogue group {original.get('group') or '?'} — live stock "
                  f"{_s(o['stock']) if o and o['stock'] is not None else 'unknown'}{' — unit price ' + o['unitPrice'] if o and o.get('unitPrice') else ''}.",
                  "Candidates are parts of the same catalogue technology group with the most similar catalogue description (same spec values / package family ranked first). They are NOT verified drop-in replacements: electrical limits, thresholds, pinout and package must be checked against both datasheets.",
                  "", "| MPN | Manufacturer | Description | Package | Match | Live stock | Unit price |", "|---|---|---|---|---|---|---|"]
        for c in candidates:
            k = cross_ref_class(c)
            st = _s(c["live"]["stock"]) if c["live"]["stock"] is not None else "not shown"
            lines.append(f"| {cell(c['live']['mpn'])} | {cell(c['live']['manufacturer'])} | {cell(c['live']['description'])} | {cell(c['live']['package'])} | "
                         f"{k['label']} (confidence {k['confidence']}) — {cell(k['why'])} | {st} | {cell(_published_price(c['live']['unitPrice']))} |")
        lines += ["", "ANSWER RULES FOR THIS TURN (they override any general rule about omitting stock or price — availability is part of choosing a replacement):",
                  "- CROSS-REFERENCE FORMAT (the server inserts the full result: summary, live exact-MPN sourcing for Rochester / Mouser / DigiKey, and the classified alternatives).",
                  f"- First line: one sentence verdict for {r.get('replacementTarget') or original.get('mpn')} that uses the server match status label verbatim (one of: \"Drop-in — exact MPN\", \"Similar / suffix-variant match — verification required\", \"Similar — …\", \"No match\"; \"Functional equivalent\" only when the label says Rochester-confirmed). Never call a suffix / version variant a drop-in. Use only the catalogue description for what the part is.",
                  "- Then ONE markdown table with the two columns Field | Value (requested part, match status, Rochester part, reason). It is replaced by the server result — write no other table, no sourcing table and no alternatives list.",
                  "- Then ## Verification required — 3-5 bullets for the status shown: for a suffix / version variant: marking, package, firmware / version behaviour, ordering compatibility, RoHS and temperature grade; for other classes: pinout, timing / speed grade, package, electrical limits, qualification. Never upgrade a class.",
                  "- Never quote a price, stock or distributor figure that is not in the server rows; a missing value is \"Not published\" / \"Not available\".",
                  *_manufacturer_rule(r), "- Stock and prices are live catalogue values; never invent other parts, specs or prices."]
    else:
        rc = r.get("relaxedConstraints") or []
        lines += [f"PART FINDER — CATALOGUE MATCHES (Rochester catalogue part index; live stock / price checked {checked}).", f"REQUEST: {_request_line(r)}."]
        if rc:
            lines.append(f"NO PART MEETS ALL REQUIREMENTS: no candidate has {' and '.join(rc)}. The rows below RELAX {' and '.join(rc)} — say so in the first sentence, and in the recommendation name the relaxed requirement for the part you suggest; never call a row an exact fit or best fit without that caveat.")
        if r.get("catalogueConstraints"):
            lines.append(f"Hard requirements met by every row (catalogue description / package): {', '.join(r['catalogueConstraints'])}.")
        lines += ["", "| MPN | Manufacturer | Description | Package | Verdict | Datasheet checks (✓ verified, ✗ fails, ? not found, – not checked) | Manufacturer lifecycle | Live stock | Unit price |",
                  "|---|---|---|---|---|---|---|---|---|"]
        for c in candidates[:8]:  # the same rows the server table shows: the writer never recommends a part the user cannot see
            prof = c.get("profile") or {}
            if prof.get("_checks") is not None:
                ev = _spec_cell(c)
                verdict = {"full": "Fully verified", "partial": "Close match — not fully verified"}.get(prof.get("_verdict"), "—")
            else:
                ev = "; ".join(f"{s.get('found')}{f' p.{_s(s[chr(112)+chr(97)+chr(103)+chr(101)])}' if s.get('page') else ''}: \"{_s(s.get('evidence'))}\""
                               for s in prof.get("_spec") or [])[:160]
                verdict = "—"
            st = _s(c["live"]["stock"]) if c["live"]["stock"] is not None else "not shown"
            lines.append(f"| {cell(c['live']['mpn'])} | {cell(c['live']['manufacturer'])} | {cell(description_cell(c['live']))} | {cell(c['live']['package'])} | "
                         f"{verdict} | {(ev or '—').replace('|', '/')[:700]} | {cell(c['live']['lifecycle'] or 'not shown')} | {st} | {cell(c['live']['unitPrice'])} |")
        if stock_note:
            lines += ["", stock_note]
        lines += ["", "ANSWER RULES FOR THIS TURN (they override any general rule about omitting stock or price):",
                  "- Open with 1-2 sentences restating the request (device type and requirements from THIS message).",
                  "- Then ONE table: MPN | Manufacturer | Description | Package | Requirement match | Stock | Unit price — only the rows above, in that order (up to 8); the server fills the Requirement match column (Full match / Partial — which requirement is relaxed or unverified). Bold nothing inside the table. Call a row the best fit only if it is a Full match; otherwise name the relaxed requirement.",
                  *_manufacturer_rule(r),
                  "- The user asked for available stock: every listed part must show its stock number; do not add out-of-stock parts." if r.get("inStockRequired") else "- Mention which parts are in stock.",
                  "- After the table: ## Recommendation — name ONE first choice and say in one sentence why it fits THIS request best (the requirement it meets, stock, lifecycle); then one line each for 1-2 runner-ups and what makes them different (package, speed, manufacturer). Only facts from the rows above.",
                  "- Mention the manufacturer lifecycle when the rows show it (e.g. \"obsolete at the manufacturer — Rochester stock / licensed supply\" vs \"active\"); never guess a lifecycle that is not shown.",
                  "- Add 1-3 short selection notes only from the descriptions (driver count, high/low side, package). Never invent specs or prices.",
                  "- If the request leaves an important constraint open (package, supply voltage, interface, quantity), ask for it in the closing question.",
                  "- A requirement marked 'not verified' or 'not checked' for a row is UNKNOWN for that part — say it must be checked in its datasheet; never present it as met, and never write that all rows have it. A row marked 'Does not meet' fails that requirement: never recommend it as a fit.",
                  "- The server table has two groups: 'Fully verified' (every required parameter confirmed in the part's own datasheet) and 'Close matches — not fully verified'. Recommend a part as meeting the request only from the first group; call a close match a candidate to check, naming its unverified requirement. When there is no fully verified row, say so in the first sentence.",
                  "- The table rows are already ranked by datasheet verification (hard requirements first, optional ones next; price and stock never decide): recommend the FIRST 'Fully verified' row as the best fit unless the user asked to optimise price or stock. Never call a requirement missing for a row whose Verified specs cell marks it ✓, and never claim a requirement for a row that does not mark it ✓.",
                  "- A part-number suffix means only what its datasheet says (e.g. a variant letter can be a lower isolation grade); never infer qualification or grade from the suffix.",
                  "- Stock: say \"Rochester shows N in stock\" from the Stock column (0 → \"not currently in Rochester stock\"); never mention distributor stock or other sellers.",
                  "- Datasheet values marked ✓ come from the Recommended Operating Conditions / Electrical Characteristics rows quoted in the evidence; never quote an absolute-maximum rating as an operating capability.",
                  "- Do not quote typical values (dropout, quiescent current, noise …) that are not in the evidence column above.",
                  "- End with one next-step question (e.g. voltage / current / package to narrow the list, or quantity for pricing)."]
    return "\n".join(lines)


SHOWN_REF_RE = (r"\b(?:these|those|them|each\s+(?:of|one|part|option|recommendation|candidate|device)|(?:the\s+)?(?:top|first)\s+(?:two|three|four|five|\d)|"
                r"which\s+(?:ones?|options?|candidates?|parts?|recommendations?|devices?|of)|any\s+of\s+(?:these|those|them)|the\s+(?:listed|recommended)\s+(?:parts?|options?|devices?))\b")
NEW_SEARCH_CUE_RE = (r"\b(?:other|more|another|different|next[-\s]best|alternatives?|instead|remove|without|include|exclude|cheaper|lower[-\s]cost|replacement|"
                     r"substitute|equivalent|cross[-\s]?ref\w*|second[-\s]source|search|find\s+(?:me\s+)?(?:a|an|some)|show\s+(?:me\s+)?(?:more|other))\b")


def is_shown_parts_follow_up(user_query="", messages=None) -> bool:
    if os.environ.get("ROCHESTER_SHOWN_PARTS_FOLLOWUP") == "0":
        return False
    q = str(user_query or "")
    if not test(SHOWN_REF_RE, q, "i") or test(NEW_SEARCH_CUE_RE, q, "i"):
        return False
    return len(parts_shown_in_last_answer(messages)) >= 2


async def run_shown_parts_follow_up(user_query="", messages=None, client_config=None):
    shown = parts_shown_in_last_answer(messages)[:10]
    if len(shown) < 2:
        return None
    t0 = time.monotonic()
    profiles = [p for p in await asyncio.gather(*(_safe(get_part_profile(m, client_config=client_config)) for m in shown)) if p]
    by_key: dict = {}
    for p in profiles:
        by_key.setdefault(part_key(p.get("mpn")), p)
    ordered = list(by_key.values())
    if len(ordered) < 2:
        return None
    rows = (await fetch_rochester_catalog_rows_by_ids(product_ids=[p["productId"] for p in ordered if p.get("productId")], client_config=client_config))["rows"]
    live_by_key = {part_key(live_facts(x)["mpn"]): x for x in rows if x.get("sourceType") == "catalog"}
    candidates = [{"profile": p, "row": live_by_key[part_key(p.get("mpn"))], "live": live_facts(live_by_key[part_key(p.get("mpn"))])}
                  for p in ordered if part_key(p.get("mpn")) in live_by_key]
    if len(candidates) < 2:
        return None
    m = search(r"\b(?:top|first)\s+(two|three|four|five|\d)\b", str(user_query), "i")
    top_n = ({"two": 2, "three": 3, "four": 4, "five": 5}.get(m.group(1).lower()) or int(num(m.group(1)) or 0)) if m else 0
    if top_n:
        candidates = candidates[:top_n]
    keep_mpns = {part_key(c["live"]["mpn"]) for c in candidates}
    keep_urls = {c["row"].get("url") for c in candidates}
    evidence = [x for x in rows if x.get("url") in keep_urls or (x.get("sourceType") == "datasheet" and part_key(x.get("listProductMpn")) in keep_mpns)]
    feature_lines = []
    asked = search(r"\b(?:which|does|do|any)\b[^?]{0,30}?\b(?:has|have|supports?|includes?|offers?|integrates?|with)\s+(?:an?\s+|the\s+|built[-\s]in\s+|integrated\s+|internal\s+)*"
                   r"([a-z][a-z0-9 /+-]{3,40}?)(?:\s+(?:built[-\s]?in|integrated|included|on[-\s]chip))?\s*\??$", str(user_query or "").strip(), "i")
    if asked:
        # "Which one has desaturation protection built in?": every listed part's own indexed datasheet is searched for it, so the
        # answer never rests on the short catalogue description alone.
        phrase = asked.group(1).strip()
        longest = max(split(phrase, r"[^A-Za-z0-9]+"), key=len)
        feat = datasheet_feature(phrase, [longest] if len(longest) >= 6 else [])
        if feat:
            found = await _safe(verify_requirements([c["profile"] for c in candidates], [], [feat]), [])
            hit = {part_key(p.get("mpn")): next((x for x in p.get("_spec") or [] if x.get("status") == "verified"), None) for p in found}
            for c in candidates:
                h = hit.get(part_key(c["live"]["mpn"]))
                feature_lines.append(f"- {c['live']['mpn']}: " + (f"'{feat['key']}' FOUND - {h.get('found')}{f' p. {h[chr(112)+chr(97)+chr(103)+chr(101)]}' if h.get('page') else ''}: \"{str(h.get('evidence') or '')[:160]}\""
                                                                  if h else ("not found in its indexed datasheet" if c["profile"].get("documentIds") else "no datasheet in the index - unknown")))
    table = [f"| {cell(c['live']['mpn'])} | {cell(c['live']['manufacturer'])} | {cell(c['live']['description'] or c['profile'].get('description'))} | "
             f"{cell(' / '.join(x for x in [c['profile'].get('group'), c['profile'].get('subcategory')] if x))} | {cell(c['live']['package'] or c['profile'].get('package'))} | "
             f"{_s(c['profile'].get('pins')) if c['profile'].get('pins') else '—'} | {cell(c['live']['lifecycle'] or 'not shown')} | "
             f"{'yes' if c['profile'].get('documentIds') else 'no'} | {_fmt_stock(c['live']['stock'])} | {cell(c['live']['unitPrice'])} |" for c in candidates]
    addendum = NL.join([
        f"FOLLOW-UP ABOUT THE PARTS ALREADY LISTED (Rochester catalogue; live stock / price checked {_now_checked()}).", "",
        "| MPN | Manufacturer | Description | Catalogue group / subcategory | Package | Pins | Manufacturer lifecycle | Datasheet text in index | Live stock | Unit price |",
        "|---|---|---|---|---|---|---|---|---|---|", *table, "",
        *([f"DATASHEET CHECK of the asked feature (binding: a part marked FOUND has it - never say none of them has it):", *feature_lines, ""] if feature_lines else []),
        "ANSWER RULES FOR THIS TURN:",
        f"- The user's question is about EVERY part in the table above ({len(candidates)} parts). Answer it for each part — never ask the user which parts they mean, never answer for one part only.",
        "- Classify / compare each part from its catalogue description, catalogue group and the datasheet evidence (e.g. TVS vs Zener vs rectifier, LDO vs switching regulator, phototransistor vs logic-output optocoupler, parallel vs serial flash, EEPROM vs flash vs NVRAM, digital isolator vs optocoupler, op amp vs current-sense amplifier). Use the device's own words; if the evidence does not settle a property, write \"not stated in the catalogue record\".",
        "- If NONE of the listed parts is of the asked kind, say so plainly in the first sentence (e.g. \"None of these is a digital isolator — all are optocouplers\").",
        "- Use a table when comparing several attributes (one row per part). Stock and prices: only the live values above.",
        "- A numeric spec (supply-voltage range, current, speed, temperature) may be given for a part ONLY if that value is written in its catalogue description above or in a datasheet excerpt in the evidence. Family naming conventions, \"typical Intel/Micron flash\" or memory are NOT evidence: write \"not stated in the catalogue record — check the datasheet\" instead (seen: 3 V TE28F800C3 / DE28F800F3 flash were called 4.5–5.5 V).",
        "- These parts were listed as candidates, not as verified matches: never write that they \"are designed for\" or \"meet\" the user's earlier requirement (e.g. 5 V operation) unless the evidence above states it for that part.",
        "- Never invent specs, part numbers or prices. Heat-sink or thermal advice: only from datasheet values in the evidence; otherwise say it depends on the power dissipation and must be checked in the datasheet."])
    log.info("[Rochester shown-parts follow-up] %s", json.dumps({"shown": len(shown), "used": len(candidates), "topN": top_n, "ms": int((time.monotonic() - t0) * 1000)}))
    return {"mode": "shown_parts", "rows": evidence, "candidates": candidates, "original": None, "requirements": {"task": "shown_parts"}, "addendum": addendum, "table": ""}

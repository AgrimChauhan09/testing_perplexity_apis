"""Engineering-selection queries → verifiable constraints (port of pipeline/src/rag/retrieval/requirementExtraction.js)."""
from __future__ import annotations

import os

from ..util.js import js_round, num, num_str
from ..util.jsre import match_all, replace, search, test


def detect_product_category(query: str = "") -> str:
    q = str(query or "").strip()
    if test(r"\b(mosfets?|nfets?|pfets?|n[- ]?channel|p[- ]?channel|igbts?)\b", q, "i"):
        return "discrete_mosfet"
    if test(r"\b(op[- ]?amps?|operational amplifiers?|instrumentation amplifiers?)\b", q, "i"):
        return "op_amp"
    if test(r"\b(microcontrollers?|mcus?)\b", q, "i"):
        return "microcontroller"
    if test(r"\b(ldos?|low[- ]?dropout|linear regulators?)\b", q, "i"):
        return "linear_ldo"
    if test(r"\b(switching regulators?|dc[- ]?dc|buck converters?|boost converters?)\b", q, "i"):
        return "switching_regulator"
    if test(r"\bregulators?\b", q, "i") and not test(r"\b(mosfets?|fets?)\b", q, "i"):
        return "linear_ldo"
    return "general"


def _n(s):
    f = float(s)
    return int(f) if f.is_integer() else f


def _m(q, *pats):
    for p in pats:
        m = search(p, q, "i")
        if m:
            return m
    return None


def extract_structured_requirements(query: str = "") -> dict:
    q = str(query or "").strip()
    cat = detect_product_category(q)
    out = {"product_category": cat, "product_type": None, "output_voltage_v": None, "minimum_output_current_ma": None, "input_voltage_v": None,
           "load_voltage_v": None, "gate_drive_v": None, "minimum_load_current_ma": None, "require_ldo": False, "require_logic_level": False,
           "manufacturer_hint": None, "raw": q}
    if test(r"\b(?:texas instruments|\bti\b)\b", q, "i"):
        out["manufacturer_hint"] = "ti"
    elif test(r"\b(?:onsemi|on semi)\b", q, "i"):
        out["manufacturer_hint"] = "onsemi"
    elif test(r"\b(?:nexperia)\b", q, "i"):
        out["manufacturer_hint"] = "nexperia"
    elif test(r"\b(?:stmicro|stm)\b", q, "i"):
        out["manufacturer_hint"] = "st"
    elif test(r"\brochester\b|\brei\b", q, "i"):
        out["manufacturer_hint"] = "rei"

    if cat == "discrete_mosfet":
        out["product_type"] = "power MOSFET"
        lv = _m(q, r"\b(\d+(?:\.\d+)?)\s*v\s+load\b", r"\bswitching\s+a\s+(\d+(?:\.\d+)?)\s*v\b", r"\b(\d+(?:\.\d+)?)\s*v\s+(?:load|supply rail)\b")
        if lv:
            out["load_voltage_v"] = _n(lv.group(1))
        gv = _m(q, r"\bfrom\s+a\s+(\d+(?:\.\d+)?)\s*v\s+microcontroller\b", r"\b(\d+(?:\.\d+)?)\s*v\s+(?:microcontroller|mcu|gate\s+drive)\b",
                r"\b(\d+(?:\.\d+)?)\s*v\s+logic\b")
        if gv:
            out["gate_drive_v"] = _n(gv.group(1))
        la = _m(q, r"\b(?:load\s+)?draws?\s+(\d+(?:\.\d+)?)\s*a\b", r"\b(\d+(?:\.\d+)?)\s*a\s+load\b")
        if la:
            out["minimum_load_current_ma"] = int(js_round(float(la.group(1)) * 1000))
        if test(r"\blogic[- ]?level\b", q, "i") or (out["gate_drive_v"] is not None and out["gate_drive_v"] <= 3.6):
            out["require_logic_level"] = True
        return out
    if cat == "op_amp":
        out["product_type"] = "operational amplifier"
        s = search(r"\b(?:single|dual)\s+(\d+(?:\.\d+)?)\s*v\s+supply\b", q, "i")
        if s:
            out["input_voltage_v"] = _n(s.group(1))
        return out
    if cat == "microcontroller":
        out["product_type"] = "microcontroller"
        f = _m(q, r"\b(?:at least|minimum|≥|>=)?\s*(\d+(?:\.\d+)?)\s*(kb|mb)\s+of\s+flash\b", r"\b(?:at least|minimum|≥|>=)\s*(\d+(?:\.\d+)?)\s*(kb|mb)\b")
        if f:
            out["flash_kb"] = int(js_round(float(f.group(1)) * (1024 if f.group(2).lower() == "mb" else 1)))
        if test(r"\bindustrial\s+temperature\b", q, "i"):
            out["temperature_min_c"] = -40
        return out
    if cat in ("linear_ldo", "switching_regulator"):
        out["product_type"] = "switching regulator" if cat == "switching_regulator" else "linear regulator / LDO"
        out["require_ldo"] = cat == "linear_ldo"
    vs = [_n(m.group(1)) for m in match_all(r"\b(\d+(?:\.\d+)?)\s*v\b", q, "gi")]
    ov = _m(q, r"\b(\d+(?:\.\d+)?)\s*v\s*(?:output|out|regulated|fixed)\b", r"\b(?:output|out)\s*(?:of|at|:)?\s*(\d+(?:\.\d+)?)\s*v\b",
            r"\b(\d+(?:\.\d+)?)\s*v\s+ldo\b")
    if ov:
        out["output_voltage_v"] = _n(ov.group(1))
    elif len(vs) == 1 and out["require_ldo"]:
        out["output_voltage_v"] = vs[0]
    elif len(vs) >= 2 and out["require_ldo"]:
        ic = search(r"\b(?:from|input|vin|supply|operate from|operating from)\s*(?:a|of|at|:)?\s*(\d+(?:\.\d+)?)\s*v\b", q, "i")
        if ic:
            out["input_voltage_v"] = _n(ic.group(1))
            out["output_voltage_v"] = next((v for v in vs if abs(v - out["input_voltage_v"]) > 0.05), vs[0])
        else:
            out["output_voltage_v"] = vs[0]
    im = search(r"\b(?:from|input|vin|supply|operate from|operating from|can operate from)\s*(?:a|of|at|:)?\s*(\d+(?:\.\d+)?)\s*v\b", q, "i")
    if im:
        out["input_voltage_v"] = _n(im.group(1))
    ma = _m(q, r"\b(?:at least|minimum|≥|>=|rated for)\s*(\d+(?:\.\d+)?)\s*ma\b", r"\b(\d+(?:\.\d+)?)\s*ma\b")
    if ma:
        out["minimum_output_current_ma"] = _n(ma.group(1))
    am = search(r"\b(?:at least|minimum|≥|>=|rated for|supply)\s*(\d+(?:\.\d+)?)\s*a\b", q, "i")
    if am and out["minimum_output_current_ma"] is None:
        out["minimum_output_current_ma"] = int(js_round(float(am.group(1)) * 1000))
    return out


def requirements_to_validation_payload(req=None) -> dict:
    r = req or {}
    t = r.get("temperature_min_c") if r.get("temperature_min_c") is not None else r.get("tempMinC")
    return {"output_voltage": r.get("output_voltage_v"), "outputVoltageV": r.get("output_voltage_v"),
            "minimum_output_current_ma": r.get("minimum_output_current_ma"), "minOutputCurrentMa": r.get("minimum_output_current_ma"),
            "input_voltage_v": r.get("input_voltage_v"), "inputVoltageV": r.get("input_voltage_v"), "load_voltage_v": r.get("load_voltage_v"),
            "loadVoltageV": r.get("load_voltage_v"), "gate_drive_v": r.get("gate_drive_v"), "gateDriveV": r.get("gate_drive_v"),
            "minimum_load_current_ma": r.get("minimum_load_current_ma"), "minLoadCurrentMa": r.get("minimum_load_current_ma"),
            "require_ldo": r.get("require_ldo"), "require_logic_level": r.get("require_logic_level"), "product_type": r.get("product_type"),
            "product_category": r.get("product_category"), "flash_kb": r.get("flash_kb"), "minFlashKb": r.get("flash_kb"),
            "temperature_min_c": t, "tempMinC": t}


def _discovery_limit() -> int:
    n = num(os.environ.get("RAG_PARAMETRIC_DISCOVERY_QUERIES") or "x")
    return int(min(n, 4)) if n == n and n > 0 else 2


def _v(x):
    return "" if x is None else num_str(x)


def build_parametric_search_queries(query: str = "", requirements=None) -> list[str]:
    r = requirements or {}
    q = str(query or "").strip()
    cat = r.get("product_category") or detect_product_category(q)
    base = [q]
    if cat == "discrete_mosfet":
        base.append(f"power MOSFET {_v(r.get('load_voltage_v'))} V load logic level gate {_v(r.get('gate_drive_v'))} V RDSon N-channel")
        if r.get("require_logic_level"):
            base.append(f"logic level MOSFET {_v(r.get('gate_drive_v')) if r.get('gate_drive_v') is not None else '3.3'} V gate drive")
    elif cat == "op_amp":
        base.append(f"precision operational amplifier low offset {_v(r.get('input_voltage_v'))} V supply rail-to-rail")
    elif cat == "microcontroller":
        base.append(f"low power microcontroller flash {_v(r.get('flash_kb'))} KB industrial temperature")
    elif r.get("require_ldo") or cat == "linear_ldo":
        base.append(f"linear LDO {_v(r.get('output_voltage_v'))} V {_v(r.get('minimum_output_current_ma'))} mA output current")
        if r.get("input_voltage_v") is not None:
            base.append(f"LDO recommended operating conditions input {_v(r['input_voltage_v'])} V output {_v(r.get('output_voltage_v'))} V")
    else:
        base.append(f"{r.get('product_type') or 'component'} electrical characteristics datasheet")
    return list(dict.fromkeys(x for x in (replace(s, r"\s+", " ", "g").strip() for s in base) if x))[:_discovery_limit()]


def build_targeted_evidence_queries(part, requirements=None, missing_fields=None) -> list[str]:
    r = requirements or {}
    p = str(part or "").strip()
    cat = r.get("product_category")
    out = []
    for f in missing_fields or []:
        if cat == "discrete_mosfet":
            if f in ("load_voltage_v", "gate_drive_v"):
                out.append(f"{p} MOSFET Vds {_v(r.get('load_voltage_v'))} V gate drive RDSon logic level")
            continue
        if f == "output_voltage":
            out.append(f"{p} {_v(r.get('output_voltage_v'))} V fixed output voltage electrical characteristics")
        elif f == "minimum_output_current_ma":
            out.append(f"{p} output current {_v(r.get('minimum_output_current_ma'))} mA maximum continuous")
        elif f == "input_voltage_v":
            out.append(f"{p} input voltage range recommended operating conditions {_v(r.get('input_voltage_v'))} V")
        elif f == "require_ldo":
            out.append(f"{p} linear regulator low dropout LDO")
        elif f == "flash_kb":
            out.append(f"{p} flash memory {_v(r.get('flash_kb'))} KB program memory")
        elif f == "temperature_min_c":
            out.append(f"{p} operating temperature industrial -40°C")
    return out[:2]


def evidence_base_query(part, requirements=None) -> str:
    r = requirements or {}
    p = str(part or "").strip()
    cat = r.get("product_category")
    if cat == "discrete_mosfet":
        return f"{p} MOSFET {_v(r.get('load_voltage_v'))} V drain logic level gate {_v(r.get('gate_drive_v'))} V on-resistance threshold voltage"
    if cat == "op_amp":
        return f"{p} operational amplifier offset voltage supply {_v(r.get('input_voltage_v'))} V electrical characteristics"
    if cat == "microcontroller":
        return f"{p} microcontroller flash {_v(r.get('flash_kb'))} KB industrial temperature low power electrical characteristics"
    if r.get("require_ldo") or cat == "linear_ldo":
        return f"{p} output voltage {_v(r.get('output_voltage_v'))} V output current mA linear LDO recommended operating input voltage"
    return f"{p} {r.get('product_type') or 'component'} electrical characteristics recommended operating conditions"

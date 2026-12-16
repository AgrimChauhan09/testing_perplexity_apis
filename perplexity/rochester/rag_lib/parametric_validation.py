"""Parametric requirement checks — PASS / FAIL / UNKNOWN (port of pipeline/src/rag/retrieval/parametricValidation.js)."""
from __future__ import annotations

import math

from ..util.js import js_round, num_str
from ..util.jsre import escape, find_all, match_all, replace, rx, search, test
from .category_evidence import CATEGORY_LABEL, category_evidence, evidence_is_other_category, requested_category
from .part_rating import (infer_rated_output_current_ma, is_ambiguous_family_token, normalize_part_key,
                          part_number_fails_min_output_current)


def _f(s):
    v = float(s)
    return int(v) if v.is_integer() else v


def _js_max(vals):
    vals = list(vals)
    return max(vals) if vals else -math.inf


def _parse_output_current_ma(blob="", part="", need_ma=None):
    text = str(blob or "")
    pk = normalize_part_key(part)
    mpn_rated = infer_rated_output_current_ma(part)
    m = search(r"\b(?:output\s*)?current[\s\S]{0,50}?\b0\s*[-–to]+\s*(\d+(?:\.\d+)?)\s*ma\b", text, "i")
    if m:
        hi = _f(m.group(1))
        if hi > 0:
            return {"ratedMa": hi, "source": "output_current_range"}
    pri = []
    for line in text.split("\n"):
        if not test(r"\b(output|io|iout|current|rated)\b", line, "i"):
            continue
        if len(pk) >= 6:
            stem = pk[:5]
            sib = [replace(t, r"[^A-Z0-9]", "", "g") for t in find_all(r"\b[A-Z]{2,}\d{2,}[A-Z0-9]*\b", line.upper(), "g")]
            if any(t.startswith(stem) and not pk.startswith(t) and not t.startswith(pk) for t in sib):
                continue
        pri += [_f(x.group(1)) for x in match_all(r"\b(\d+(?:\.\d+)?)\s*ma\b", line, "gi")]
        pri += [n * 1000 for n in (_f(x.group(1)) for x in match_all(r"\b(\d+(?:\.\d+)?)\s*a\b", line, "gi")) if 0 < n < 50]
    if pri:
        return {"ratedMa": max(pri), "source": "spec_line"}
    nums = [n for n in (_f(x.group(1)) for x in match_all(r"\b(\d+(?:\.\d+)?)\s*ma\b", text, "gi")) if n > 0]
    if nums:
        return {"ratedMa": max(nums), "source": "text_max"}
    if mpn_rated is not None:
        return {"ratedMa": mpn_rated, "source": "mpn_inference"}
    return {"ratedMa": None, "source": None}


def _input_voltage_allows(blob="", target=None):
    if target is None:
        return None
    text = str(blob or "")
    ranges = [*match_all(r"(?:input|vin|supply|v\s*in)[\s\S]{0,40}?(\d+(?:\.\d+)?)\s*(?:v\s*)?[-–to]+\s*(\d+(?:\.\d+)?)\s*v", text, "gi"),
              *match_all(r"(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*v[\s\S]{0,30}(?:input|vin|supply)", text, "gi")]
    for m in ranges:
        lo, hi = _f(m.group(1)), _f(m.group(2))
        if lo <= target <= hi:
            return {"status": "PASS", "lo": lo, "hi": hi}
    if test(f"\\b{num_str(target).replace('.', chr(92) + '.', 1)}\\s*v\\b", text, "i"):
        return {"status": "PASS", "note": "literal_vin"}
    return {"status": "UNKNOWN"}


def _g(r, a, b):
    return r.get(a) if r.get(a) is not None else r.get(b)


def validate_requirements_against_evidence(requirements=None, evidence_text: str = "", part: str = "") -> dict:
    req = requirements or {}
    rows, passes, failures, unknowns = [], [], [], []
    blob = str(evidence_text or "")
    need_ma = _g(req, "minimum_output_current_ma", "minOutputCurrentMa")
    cat = req.get("product_category")

    def result():
        return {"part": part, "match": not failures and not unknowns and bool(passes), "passes": passes, "failures": failures,
                "unknowns": unknowns, "rows": rows}

    ck = requested_category(req)
    if ck:
        ev = category_evidence(blob, req)
        if evidence_is_other_category(blob, req):
            failures.append(f"Evidence for {part} describes a different device class ({ev['otherCategory']}), not {ck}")
            rows.append({"requirement": "product_category", "expected": ck, "status": "FAIL"})
            return {"part": part, "match": False, "passes": passes, "failures": failures, "unknowns": unknowns, "rows": rows}
        if ev["own"] > 0:
            rows.append({"requirement": "product_category", "expected": ck, "status": "PASS"})
            passes.append(f"{CATEGORY_LABEL.get(ck) or ck} evidence")
        elif len(blob) > 300:
            rows.append({"requirement": "product_category", "expected": ck, "status": "UNKNOWN"})
            unknowns.append(f"device class ({ck.replace('_', ' ')}) not stated in the excerpt")
    if cat == "microcontroller" and test(r"\b(ultra.?low.?power|stop mode|standby|µa\/mhz|ua\/mhz)\b", blob, "i"):
        passes.append("low-power MCU characteristics")
    if cat == "op_amp" and test(r"\b(?:precision|zero[- ]?drift|auto[- ]?zero|low[- ]?offset)\b", blob, "i"):
        rows.append({"requirement": "precision_interface", "expected": True, "status": "PASS"})
        passes.append("precision / low-offset evidence")
    if is_ambiguous_family_token(part) and need_ma is not None and need_ma >= 400:
        failures.append(f'part token "{part}" is an ambiguous family placeholder — need an orderable MPN (e.g. 500 mA vs 250 mA class)')
        rows.append({"requirement": "orderable_mpn", "expected": "specific_sku", "status": "FAIL"})
    if part_number_fails_min_output_current(part, need_ma):
        rated = infer_rated_output_current_ma(part)
        failures.append(f"MPN {part} is in the {rated} mA class, below required ≥{num_str(need_ma)} mA")
        rows.append({"requirement": "minimum_output_current_ma", "expected": need_ma, "candidate": rated, "status": "FAIL", "source": "mpn_class"})

    load_v = _g(req, "load_voltage_v", "loadVoltageV")
    gate_v = _g(req, "gate_drive_v", "gateDriveV")
    min_load = _g(req, "minimum_load_current_ma", "minLoadCurrentMa")
    logic = _g(req, "require_logic_level", "requireLogicLevel")
    if cat == "discrete_mosfet" or load_v is not None or gate_v is not None or min_load is not None:
        if load_v is not None:
            vds = [_f(m.group(1)) for m in match_all(r"\bv\s*\(\s*ds\s*\)\s*[=:]\s*(\d+(?:\.\d+)?)\s*v", blob, "gi")]
            any_v = [_f(m.group(1)) for m in match_all(r"\b(\d+(?:\.\d+)?)\s*v\b", blob, "gi")]
            max_v = _js_max([*vds, *(n for n in any_v if load_v <= n <= 200)])
            status = "UNKNOWN"
            if math.isfinite(max_v) and max_v >= load_v:
                status = "PASS"
            elif test(r"\bv\s*\(\s*ds\s*\)", blob, "i") and max_v > 0 and max_v < load_v:
                status = "FAIL"
            rows.append({"requirement": "load_voltage_v", "expected": load_v, "candidate": max_v if math.isfinite(max_v) else None, "status": status})
            if status == "PASS":
                passes.append(f"Vds supports {num_str(load_v)} V load rail")
            elif status == "FAIL":
                failures.append(f"Vds rating below {num_str(load_v)} V load requirement")
            else:
                unknowns.append(f"{num_str(load_v)} V load / Vds not verified in excerpt")
        if min_load is not None:
            id_ma = [n for n in (int(js_round(float(m.group(1)) * 1000)) for m in match_all(r"\b(\d+(?:\.\d+)?)\s*a\b", blob, "gi")) if 0 < n < 500_000]
            id_ma2 = [_f(m.group(1)) for m in match_all(r"\b(\d+(?:\.\d+)?)\s*ma\b", blob, "gi")]
            max_id = _js_max([*id_ma, *id_ma2])
            status = "UNKNOWN"
            if math.isfinite(max_id) and max_id >= min_load:
                status = "PASS"
            elif math.isfinite(max_id) and max_id < min_load:
                status = "FAIL"
            rows.append({"requirement": "minimum_load_current_ma", "expected": min_load, "candidate": max_id if math.isfinite(max_id) else None,
                         "status": status})
            if status == "PASS":
                passes.append(f"Id ≥ {num_str(min_load)} mA")
            elif status == "FAIL":
                failures.append(f"drain current ~{num_str(max_id)} mA < {num_str(min_load)} mA")
            else:
                unknowns.append(f"load current ≥ {num_str(min_load)} mA not verified")
        if logic or gate_v is not None:
            ok = test(r"\blogic[- ]?level\b", blob, "i") or test(r"\bv\s*\(\s*gs\s*\(\s*th\s*\)\s*\)[\s\S]{0,20}(\d+(?:\.\d+)?)\s*v", blob, "i")
            status = "PASS" if ok else "UNKNOWN"
            rows.append({"requirement": "gate_drive_v", "expected": gate_v if gate_v is not None else "logic_level", "status": status})
            if status == "PASS":
                passes.append(f"{num_str(gate_v)} V gate / logic-level" if gate_v is not None else "logic-level gate")
            else:
                unknowns.append("logic-level / gate drive not verified in excerpt")
    if cat == "discrete_mosfet":
        return result()
    if req.get("require_ldo"):
        is_ldo = test(r"\b(ldo|low[- ]?dropout|linear regulator)\b", blob, "i") or test(r"\blinear\b", blob, "i")
        status = "PASS" if is_ldo else "UNKNOWN"
        rows.append({"requirement": "require_ldo", "expected": True, "status": status})
        (passes.append("linear/LDO") if status == "PASS" else unknowns.append("LDO/linear topology not verified in excerpt"))
    out_v = _g(req, "output_voltage", "outputVoltageV")
    if out_v is not None:
        s = num_str(out_v)
        fixed = f"\\b{s.replace('.', chr(92) + '.', 1)}\\s*v\\b"
        alt = f"\\b{replace(s, r'\.0$', '', '')}\\s*v\\b"
        status = "PASS" if test(fixed, blob, "i") or test(alt, blob, "i") else "UNKNOWN"
        rows.append({"requirement": "output_voltage", "expected": out_v, "status": status})
        (passes.append(f"Vout {s} V") if status == "PASS" else unknowns.append(f"output voltage {s} V not verified in excerpt"))
    if need_ma is not None and not any(r["requirement"] == "minimum_output_current_ma" and r["status"] == "FAIL" for r in rows):
        parsed = _parse_output_current_ma(blob, part, need_ma)
        mx = parsed["ratedMa"]
        status = "UNKNOWN"
        if mx is not None and mx >= need_ma:
            status = "FAIL" if parsed["source"] == "text_max" and infer_rated_output_current_ma(part) == 250 else "PASS"
        elif mx is not None and mx < need_ma:
            status = "FAIL"
        elif part_number_fails_min_output_current(part, need_ma):
            status = "FAIL"
        rows.append({"requirement": "minimum_output_current_ma", "expected": need_ma, "candidate": mx, "status": status, "source": parsed["source"]})
        if status == "PASS":
            passes.append(f"Iout ≥ {num_str(need_ma)} mA (rated to {num_str(mx)} mA)")
        elif status == "FAIL":
            r = mx if mx is not None else infer_rated_output_current_ma(part)
            failures.append(f"output current rating ~{'null' if r is None else num_str(r)} mA < {num_str(need_ma)} mA")
        else:
            unknowns.append(f"output current ≥ {num_str(need_ma)} mA not verified")
    vin = _g(req, "input_voltage_v", "inputVoltageV")
    if vin is not None:
        chk = _input_voltage_allows(blob, vin)
        status = (chk or {}).get("status") or "UNKNOWN"
        rows.append({"requirement": "input_voltage_v", "expected": vin,
                     "range": f"{num_str(chk['lo'])}-{num_str(chk['hi'])} V" if (chk or {}).get("lo") is not None else None, "status": status})
        (passes.append(f"Vin supports {num_str(vin)} V input") if status == "PASS"
         else unknowns.append(f"input operating range for {num_str(vin)} V supply not verified"))
    if req.get("temperature_min_c") is not None or req.get("tempMinC") is not None:
        t = _g(req, "temperature_min_c", "tempMinC")
        status = "PASS" if test(f"[−-]?\\s*{num_str(abs(t))}\\s*°?\\s*c", blob, "i") else "UNKNOWN"
        rows.append({"requirement": "temperature_min_c", "expected": t, "status": status})
        (passes.append(f"Tmin {num_str(t)}°C") if status == "PASS" else unknowns.append(f"operating temperature min {num_str(t)}°C not verified"))
    min_flash = _g(req, "flash_kb", "minFlashKb")
    if cat == "microcontroller" and min_flash is not None:
        fl = [int(m.group(1)) for m in [*match_all(r"\b(\d+)\s*k(?:bytes?|b)\s*(?:of\s+)?flash\b", blob, "gi"),
                                         *match_all(r"\bflash[\s\S]{0,40}?(\d+)\s*k(?:bytes?|b)\b", blob, "gi")]]
        fl = [n for n in fl if n > 0]
        mf = max(fl) if fl else None
        status = "UNKNOWN"
        if mf is not None and mf >= min_flash:
            status = "PASS"
        elif mf is not None and mf < min_flash:
            status = "FAIL"
        rows.append({"requirement": "flash_kb", "expected": min_flash, "candidate": mf, "status": status})
        if status == "PASS":
            passes.append(f"Flash ≥ {num_str(min_flash)} KB (rated {mf} KB in excerpt)")
        elif status == "FAIL":
            failures.append(f"Flash ~{mf} KB below required ≥{num_str(min_flash)} KB")
        else:
            unknowns.append(f"program flash ≥ {num_str(min_flash)} KB not verified in excerpt")
    return result()


def qualification_tier(v=None) -> str:
    v = v or {}
    fails = v.get("failures") or []
    if fails:
        return "rejected"
    if v.get("match"):
        return "verified"
    passes, unknowns = v.get("passes") or [], v.get("unknowns") or []

    def has(p, flags="i"):
        return any(test(p, x, flags) for x in passes)

    if has(r"^Vout") and has(r"^Iout") and (has(r"linear|LDO") or len(unknowns) <= 1):
        return "verified"
    if has(r"Vds") and has(r"gate|logic-level") and len(unknowns) <= 1:
        return "verified"
    flash, temp = has(r"^Flash"), has(r"^Tmin")
    if flash and temp:
        return "verified"
    if flash and len(unknowns) <= 1:
        return "verified"
    mcu, lowp = has(r"microcontroller MPN"), has(r"low-power MCU")
    if mcu and (lowp or flash) and len(unknowns) <= 2:
        return "verified"
    if mcu and lowp and len(unknowns) <= 1:
        return "verified"
    if passes:
        return "partial"
    return "unknown"


def _cand(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return num_str(v)
    return str(v)


def format_validation_for_snippet(v=None) -> str:
    v = v or {}
    tier = qualification_tier(v)
    parts = []
    for r in v.get("rows") or []:
        cand = f" (~{_cand(r['candidate'])})" if r.get("candidate") is not None else ""
        parts.append(f"{r['requirement']}: {r['status']}{cand}")
    return f"[Parametric validation: {tier.upper()} — {'; '.join(parts)}]"

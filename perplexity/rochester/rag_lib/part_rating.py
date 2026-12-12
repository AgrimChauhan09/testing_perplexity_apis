"""Generic part-number helpers for parametric discovery (port of pipeline/src/rag/retrieval/partRatingInference.js)."""
from __future__ import annotations

import math

from ..util.js import num, num_str
from ..util.jsre import replace, test


def normalize_part_key(part: str = "") -> str:
    return replace(str(part or "").strip(), r"[^a-z0-9]", "", "gi").upper()


def infer_rated_output_current_ma(_part: str = ""):
    return None


def part_number_fails_min_output_current(part_number: str = "", need_ma=None) -> bool:
    if need_ma is None or not math.isfinite(num(need_ma)):
        return False
    rated = infer_rated_output_current_ma(part_number)
    return False if rated is None else rated < num(need_ma)


def _voltage_codes(v) -> list[str]:
    s = num_str(v)
    digits = s.replace(".", "", 1)
    codes = list(dict.fromkeys([digits, s.replace(".", "V", 1)]))
    if test(r"^\d\.\d$", s):
        codes.append(f"{digits}0")
    if test(r"^\d+$", s):
        codes += [f"{s}0", f"{s}V"]
    return [c.upper() for c in dict.fromkeys(codes)]


def resolve_fixed_voltage_sku(base_part: str = "", output_voltage_v=None, documented_parts=None) -> str:
    p = str(base_part or "").strip()
    if output_voltage_v is None or not isinstance(output_voltage_v, (int, float)) or not math.isfinite(output_voltage_v) or not documented_parts:
        return p
    base = replace(normalize_part_key(p), r"X+$", "", "")
    if not base:
        return p
    codes = _voltage_codes(output_voltage_v)
    for dp in documented_parts:
        k = normalize_part_key(dp)
        if not k.startswith(base) or k == base:
            continue
        suffix = k[len(base):]
        if any(suffix.startswith(c) or c in suffix for c in codes):
            return dp
    return p


def is_ambiguous_family_token(part_number: str = "") -> bool:
    raw = str(part_number or "").strip()
    p = normalize_part_key(raw)
    return test(r"\dX{2,}", p) or test(r"X{2,}$", p) or test(r"\dx+\b", raw)

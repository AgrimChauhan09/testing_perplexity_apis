"""Small helpers that reproduce JavaScript value semantics the ported code relies on."""
from __future__ import annotations

import math
import re
from typing import Any, Iterable

_NUM_RE = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$")
_JS_WS = "\t\n\v\f\r                  　﻿"
NaN = float("nan")


def js_trim(s: Any) -> str:
    """JS String.prototype.trim (Unicode whitespace set)."""
    return str(s).strip(_JS_WS)


def num(v: Any) -> float:
    """JS Number(v): '' → 0, None → 0 (null) , bad text → NaN, bool → 0/1."""
    if v is None:
        return 0.0
    if isinstance(v, bool):
        return 1.0 if v else 0.0
    if isinstance(v, (int, float)):
        return float(v)
    s = js_trim(v)
    if s == "":
        return 0.0
    if _NUM_RE.match(s):
        return float(s)
    low = s.lower()
    if low.startswith(("0x", "-0x", "+0x")):
        try:
            return float(int(s, 16))
        except ValueError:
            return NaN
    if s in ("Infinity", "+Infinity"):
        return math.inf
    if s == "-Infinity":
        return -math.inf
    return NaN


def num_or(v: Any, default: float = 0.0) -> float:
    """JS `Number(v) || default` (NaN and 0 both fall back)."""
    n = num(v)
    return default if (n != n or n == 0) else n


_PF_RE = re.compile(r"^[+-]?(?:Infinity|\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)")


def parse_float(v: Any) -> float:
    """JS parseFloat: longest numeric prefix after leading whitespace, else NaN."""
    s = js_trim("" if v is None else v)
    m = _PF_RE.match(s)
    if not m:
        return NaN
    t = m.group(0)
    if "Infinity" in t:
        return -math.inf if t.startswith("-") else math.inf
    return float(t)


def parse_int(v: Any, base: int = 10) -> float:
    s = js_trim("" if v is None else v)
    m = re.match(r"^[+-]?\d+", s) if base == 10 else re.match(r"^[+-]?[0-9a-fA-F]+", s)
    return float(int(m.group(0), base)) if m else NaN


def is_finite(v: Any) -> bool:
    """Number.isFinite (no coercion)."""
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def is_nan(v: float) -> bool:
    return v != v


def is_safe_integer(v: Any) -> bool:
    return is_finite(v) and float(v).is_integer() and abs(v) <= 2 ** 53 - 1


def num_str(v: Any) -> str:
    """JS String(number): 3.0 → '3', 0.1+0.2 → '0.30000000000000004', NaN → 'NaN'."""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if v != v:
            return "NaN"
        if math.isinf(v):
            return "Infinity" if v > 0 else "-Infinity"
        if v.is_integer() and abs(v) < 1e21:
            return str(int(v))
        r = repr(v)
        if "e" in r:
            mant, exp = r.split("e")
            e = int(exp)
            if -7 < e < 21:
                return format(v, "f").rstrip("0").rstrip(".")
            return f"{mant}e{'+' if e > 0 else '-'}{abs(e)}"
        return r
    return str(v)


def js_str(v: Any) -> str:
    """JS String(v) for the values the ported code stringifies."""
    if v is None:
        return "null"
    if isinstance(v, (bool, int, float)):
        return num_str(v)
    if isinstance(v, (list, tuple)):
        return ",".join("" if x is None else js_str(x) for x in v)
    return str(v)


def s(v: Any) -> str:
    """JS String(v ?? "") / `${v || ""}` idiom: None → ''."""
    if v is None:
        return ""
    return js_str(v)


def to_fixed(v: float, digits: int = 0) -> str:
    """Number.prototype.toFixed (round-half-away-from-zero on the decimal value)."""
    from decimal import ROUND_HALF_UP, Decimal

    if v != v:
        return "NaN"
    q = Decimal(1).scaleb(-digits)
    return str(Decimal(repr(float(v))).quantize(q, rounding=ROUND_HALF_UP))


def to_precision(v: float, p: int) -> str:
    """Number.prototype.toPrecision for normal magnitudes."""
    if v == 0:
        return "0" + ("." + "0" * (p - 1) if p > 1 else "")
    e = math.floor(math.log10(abs(v)))
    if e < -6 or e >= p:
        m = f"{v:.{p - 1}e}"
        mant, ex = m.split("e")
        return f"{mant}e{'+' if int(ex) >= 0 else '-'}{abs(int(ex))}"
    return to_fixed(v, max(0, p - 1 - e))


def truthy(v: Any) -> bool:
    """JS truthiness (NaN, 0, '', None, False falsy; [] and {} truthy)."""
    if v is None or v is False:
        return False
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return not (v == 0 or v != v)
    if isinstance(v, str):
        return v != ""
    return True


def uniq(items: Iterable) -> list:
    """[...new Set(items)] keeping first-seen order."""
    seen: set = set()
    out: list = []
    for x in items:
        k = x if isinstance(x, (str, int, float, bool, type(None), tuple)) else id(x)
        if k in seen:
            continue
        seen.add(k)
        out.append(x)
    return out


def i32(v: Any) -> int:
    """JS `v | 0`."""
    n = num(v)
    if n != n or math.isinf(n):
        return 0
    n = int(n)
    n &= 0xFFFFFFFF
    return n - (1 << 32) if n >= (1 << 31) else n


def js_round(v: float) -> float:
    """Math.round: halves round toward +Infinity."""
    return float(math.floor(v + 0.5))


def slice_(seq, start: int, end: int | None = None):
    """Array/String slice with JS negative-index semantics (same as Python slicing)."""
    return seq[start:end]


def max_or(values: Iterable[float], default: float = -math.inf) -> float:
    """Math.max(...values) (−Infinity for empty)."""
    vals = list(values)
    if any(v != v for v in vals):
        return NaN
    return max(vals) if vals else default


def min_or(values: Iterable[float], default: float = math.inf) -> float:
    vals = list(values)
    if any(v != v for v in vals):
        return NaN
    return min(vals) if vals else default


_URI_UNRESERVED = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()"


def encode_uri_component(v: Any) -> str:
    """JS encodeURIComponent."""
    from urllib.parse import quote
    return quote(str(v), safe=_URI_UNRESERVED[62:])


def decode_uri_component(v: Any) -> str:
    """JS decodeURIComponent: raises ValueError on a malformed escape (JS throws URIError)."""
    import re as _re
    s_ = str(v)
    if _re.search(r"%(?![0-9A-Fa-f]{2})", s_):
        raise ValueError("URIError: malformed URI sequence")
    from urllib.parse import unquote_to_bytes
    try:
        return unquote_to_bytes(s_).decode("utf-8")
    except UnicodeDecodeError as err:
        raise ValueError("URIError: malformed URI sequence") from err


def try_decode_uri_component(v: Any) -> str:
    """try { decodeURIComponent(v) } catch { v }."""
    try:
        return decode_uri_component(v)
    except ValueError:
        return str(v)


def to_locale_en(v: float, min_frac: int = 0, max_frac: int = 3) -> str:
    """Number.prototype.toLocaleString("en-US", {minimumFractionDigits, maximumFractionDigits})
    (Intl rounds half away from zero)."""
    from decimal import ROUND_HALF_UP, Decimal

    if v != v:
        return "NaN"
    if math.isinf(v):
        return "∞" if v > 0 else "-∞"
    d = Decimal(repr(float(v))).quantize(Decimal(1).scaleb(-max_frac), rounding=ROUND_HALF_UP)
    neg = d < 0
    d = abs(d)
    int_part, _, frac = f"{d:f}".partition(".")
    frac = frac.rstrip("0")
    if len(frac) < min_frac:
        frac = frac + "0" * (min_frac - len(frac))
    grouped = f"{int(int_part):,}"
    out = grouped + (f".{frac}" if frac else "")
    return ("-" if neg and out.strip("0.,") else "") + out


def js_json(v: Any) -> str:
    """JSON.stringify for log lines (None-valued keys are dropped like undefined)."""
    import json as _json

    def clean(x):
        if isinstance(x, dict):
            return {k: clean(val) for k, val in x.items() if val is not None}
        if isinstance(x, (list, tuple)):
            return [clean(i) for i in x]
        if isinstance(x, set):
            return {}
        return x

    return _json.dumps(clean(v), ensure_ascii=False, separators=(",", ":"), default=str)

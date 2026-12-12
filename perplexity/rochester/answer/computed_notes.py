"""Deterministic helpers that compute what the writer (gpt-4.1-mini) tends to get wrong, from the evidence only.

register_code_note(question, results)
    Temperature-register encode / decode. The scale (codes per °C) and the two's-complement width come from the
    datasheet's own data-format table ("0 0011 0010 0000 | 320 | +50°C", "1E70 | −25°C", "0x1900 = 25 °C"), so
    the result is right for any sensor whose table is in the excerpts (TMP102, LM75, CAT34TS02, ADT7410 …).
    - "write … for 85 °C" → hex code (rounded to the limit registers' resolution when the excerpts state it)
    - "reads 0xC320" → temperature from the data bits + which bits above the data field are set
verify_arithmetic(text)
    Recomputes "a × b = c", "a / b = c", "a + b = c", "a − b = c" lines and fixes c when it is wrong by > 1 %.
"""
from __future__ import annotations

import re

HEX_TEMP_PAIRS = [
    # hex then temperature in the same table row / line:  "1C90 | −55°C", "0x320 = +50 °C"
    re.compile(r"(?<![0-9A-Fa-fx])(?:0x)?([0-9A-F]{3,4})h?\s*(?:\||=|→|:)\s*([+−\-–]?\s*\d+(?:\.\d+)?)\s*°\s*C", re.I),
    # temperature then hex:  "+125°C | 0x7D0", "−25 °C … 0xE70"
    re.compile(r"([+−\-–]?\s*\d+(?:\.\d+)?)\s*°\s*C\s*(?:\||=|→|:)\s*(?:[01 ]{8,}\s*\|\s*)?(?:0x)?([0-9A-F]{3,4})h?(?![0-9A-Za-z])", re.I),
    # table row without units: "| 128 | 0111 1111 1111 | 7FF |" (temperature column, binary, hex)
    re.compile(r"^\s*\|?\s*([+−\-–]?\d+(?:\.\d+)?)\s*(?:°\s*C)?\s*\|\s*[01 ]{8,}\s*\|\s*(?:0x)?([0-9A-F]{2,4})h?\s*(?:\||$)", re.I),
]


def _num(s: str) -> float:
    return float(re.sub(r"[\s+]", "", s).replace("−", "-").replace("–", "-"))


def _pairs(text: str) -> list[tuple[int, float]]:
    out = []
    for line in text.split("\n"):
        m = HEX_TEMP_PAIRS[0].search(line)
        if m:
            out.append((int(m.group(1), 16), _num(m.group(2))))
            continue
        for pat in HEX_TEMP_PAIRS[1:]:
            m = pat.search(line)
            if m:
                out.append((int(m.group(2), 16), _num(m.group(1))))
                break
    return out


def _fit(pairs: list[tuple[int, float]]):
    """codes-per-°C and two's-complement width that explain every pair of the table."""
    pos = [(h, t) for h, t in pairs if t > 0]
    if not pos:
        return None
    ratios = sorted(h / t for h, t in pos)
    scale = ratios[len(ratios) // 2]
    if abs(scale - round(scale)) < 0.02:  # tables round the end of the range (128 °C → 7FF): snap to the exact code step
        scale = float(round(scale))
    if any(abs(h - t * scale) > 1.01 for h, t in pos):
        return None
    neg = [(h, t) for h, t in pairs if t < 0]
    width = None
    for w in range(9, 17):
        if neg and all(abs((h - (1 << w)) - t * scale) < 1.01 for h, t in neg):
            width = w
            break
    if neg and width is None:
        return None
    if width is None:
        width = max(max(h for h, _ in pos).bit_length() + 1, 12)
    support = len(pos) + len(neg)
    return (scale, width) if support >= 2 else None


def _limit_resolution(text: str) -> float | None:
    m = re.search(r"(?:limit|trip|alarm|threshold|T\s?HIGH|T\s?LOW|T\s?CRIT)[^.\n]{0,160}?(\d+(?:\.\d+)?)\s*°\s*C\b(?:\s*(?:LSB|resolution|per LSB))?", text, re.I)
    m2 = re.search(r"(\d+(?:\.\d+)?)\s*°\s*C\s+for\s+the\s+(?:\d\s+)?limit", text, re.I)
    for mm in (m2, m):
        if mm:
            v = float(mm.group(1))
            if 0 < v <= 1:
                return v
    return None


def register_code_note(question: str, results: list[dict]) -> str:
    q = str(question or "")
    text = "\n".join(str(r.get("snippet") or r.get("text") or "") for r in results or [])
    fit = _fit(_pairs(text))
    if not fit:
        return ""
    scale, width = fit
    lsb = 1 / scale
    lines = []
    wants_code = re.search(r"\b(?:write|value|code|hex|register|bytes?|set)\b", q, re.I)
    temps = [(_num(m.group(1))) for m in re.finditer(r"([+−\-–]?\d+(?:\.\d+)?)\s*°\s*C", q)]
    if wants_code and temps:
        limit = re.search(r"\b(?:limit|alarm|trip|threshold|T\s?HIGH|T\s?LOW|T\s?CRIT|high[\s-]limit|low[\s-]limit|critical)\b", q, re.I)
        res = _limit_resolution(text) if limit else None
        for t in temps[:3]:
            step = (res or lsb)
            tt = round(t / step) * step
            code = round(tt * scale)
            if code < 0:
                code = (1 << width) + code
            left = f"; left-justified in a 16-bit register: 0x{code << (16 - width):04X}" if width < 16 else ""
            lines.append(f"{t:g} °C → {tt / lsb:.0f} × {lsb:g} °C LSB → code 0x{code:0{(width + 3) // 4}X}{left}"
                         + (f" (limit registers resolve {res:g} °C, so the low bits below that are 0)" if res else ""))
    for m in re.finditer(r"\b0x([0-9A-F]{3,4})\b", q, re.I):
        raw = int(m.group(1), 16)
        data = raw & ((1 << width) - 1)
        val = data - (1 << width) if data >> (width - 1) else data
        extra = raw >> width
        bits = [f"B{width + i}" for i in range(16 - width) if (extra >> i) & 1] if extra else []
        lines.append(f"0x{m.group(1).upper()}: data bits B{width - 1}..B0 = 0x{data:X} → {val * lsb:g} °C"
                     + (f"; bits above the data field that are set: {', '.join(reversed(bits))}" if bits else ""))
    if not lines:
        return ""
    return ("SERVER-COMPUTED REGISTER VALUES (from the datasheet's own data-format table: "
            f"{lsb:g} °C per code, {width}-bit two's complement) - use these exact values and explain them:\n- " + "\n- ".join(lines))


_OPS = {"×": lambda a, b: a * b, "x": lambda a, b: a * b, "*": lambda a, b: a * b, "/": lambda a, b: a / b if b else None,
        "÷": lambda a, b: a / b if b else None, "+": lambda a, b: a + b, "−": lambda a, b: a - b, "-": lambda a, b: a - b}
_CALC = re.compile(r"(?<![\w.])(\d+(?:\.\d+)?)\s*([×x*/÷+−-])\s*(\d+(?:\.\d+)?)\s*=\s*(\d+(?:\.\d+)?)(?![\d.])")


def verify_arithmetic(text: str) -> tuple[str, list[str]]:
    """Fix plain two-operand results that are off by more than 1 %. Units and prefixes are not touched."""
    fixes = []

    def sub(m: re.Match) -> str:
        a, op, b, c = float(m.group(1)), m.group(2), float(m.group(3)), float(m.group(4))
        r = _OPS[op](a, b)
        if r is None or r == 0 or abs(r - c) / abs(r) <= 0.01:
            return m.group(0)
        dec = len(m.group(4).split(".")[1]) if "." in m.group(4) else 0
        new = f"{r:.{max(dec, 2 if abs(r) < 10 else 1 if abs(r) < 100 else 0)}f}".rstrip("0").rstrip(".")
        fixes.append(f"{m.group(0)} → {new}")
        return m.group(0)[: m.start(4) - m.start(0)] + new

    return _CALC.sub(sub, str(text or "")), fixes


_VARIANT_TOKEN = re.compile(r"\b([A-Z]{2,}[A-Z0-9]*\d[A-Z0-9]*)\b")


def _key(s: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(s or "").upper())


def variant_row_note(part: str, results: list[dict], max_rows: int = 8) -> str:
    """Table sub-rows whose condition cell names device variants ("BQ24072T" | "BQ24075T, BQ24079T"): list the rows of
    the variant the asked ordering code belongs to, and name the other variants' rows as not applicable."""
    pk = _key(part)
    if len(pk) < 5:
        return ""
    mine, others = [], set()
    for r in results or []:
        param = ""
        for line in str(r.get("snippet") or r.get("text") or "").split("\n"):
            if "|" not in line or line.lstrip().startswith("["):
                param = "" if "|" not in line else param
                continue
            cells = [c.strip() for c in line.split("|")]
            lead = " ".join(c for c in cells[:2] if c and not re.match(r"^[-–−+]?\d", c))
            if re.fullmatch(r"(?:symbol|parameter|PARAMETER|Symbol)(?:\s+(?:parameter|Parameter|PARAMETER))?", lead or ""):
                lead, param = "", ""
            own_param = bool(lead)
            if lead:
                param = lead
            values = [c for c in cells[2:] if re.match(r"^[-–−+±]?\d", c)]
            if len(values) < 1 or "[" not in line and len(values) < 2:
                continue
            if any(_VARIANT_TOKEN.search(x.upper()) and _key(x)[:5] == pk[:5] for x in cells[:2]):
                continue  # ordering / package table row (the part is the row key), not a parameter sub-row
            for k, c in enumerate(cells[2:], start=2):
                toks = [t for t in _VARIANT_TOKEN.findall(c.upper()) if len(t) >= 5 and t[:5] == pk[:5]]
                if not toks:
                    continue
                after = [x for x in cells[k + 1:] if re.match(r"^[-–−+±]?\d", x)]
                if len(after) < 2 and "[Min" not in line:
                    break
                if any(pk.startswith(_key(t)) for t in toks):
                    label = param if own_param else (f"(sub-row under: {param})" if param else "(row)")
                    row = f"{label} [{c}]: " + re.sub(r"\s*\|\s*", " | ", line.split(c, 1)[1]).strip(" |")
                    if row not in mine:
                        mine.append(row)
                else:
                    others |= set(toks)
                break
    if not mine or not others:
        return ""
    return (f"ASKED VARIANT ROWS for {part} (the table splits these parameters by device variant - use these rows, "
            f"never the rows for {', '.join(sorted(others))}):\n- " + "\n- ".join(mine[:max_rows]))


def grade_coverage_note(part: str, results: list[dict]) -> str:
    """The asked ordering code's grade letter (UA723**M**J) is not in the excerpts while sibling grades (µA723C, µA723Y)
    are: their limits are not the asked grade's - say so instead of presenting them as guaranteed for it."""
    pk = _key(part)
    if len(pk) < 5:
        return ""
    text = "\n".join(str(r.get("snippet") or r.get("text") or "") for r in results or [])
    norm = re.sub(r"[µμΜ]", "U", text).upper()
    norm = re.sub(r"\S*(?:/|\.PDF)\S*", " ", norm)            # URLs / file names carry the asked code itself
    norm = re.sub(rf"\b{re.escape(pk)}\w*", " ", norm)          # and so do titles: the grade must be stated by the sheet
    toks = {t for t in _VARIANT_TOKEN.findall(norm) if 5 <= len(t) <= len(pk) + 1}
    m = re.match(r"^[A-Z]{1,4}\d+", pk)            # grade letter = first letter after the family's numeric core
    if not m or m.end() >= len(pk) or not pk[m.end()].isalpha():
        return ""
    cut = m.end()
    base = pk[:cut]
    sibs = {t[cut] for t in toks if t.startswith(base) and len(t) > cut and t[cut].isalpha() and t[cut] != pk[cut]}
    if sibs and not re.search(rf"\b{re.escape(base + pk[cut])}", norm):
        names = ", ".join(sorted(f"{base}{g}" for g in sibs))
        return (f"GRADE COVERAGE: the asked part {part} is the {base}{pk[cut]} grade, but the excerpts only give limits for {names}. "
                f"Say so plainly; quote those limits only as the {names} values (not guaranteed for the {pk[cut]} grade).")
    return ""

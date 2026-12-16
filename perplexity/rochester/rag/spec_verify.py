"""Numeric requirements verified against each candidate's own datasheet chunks
(port of server/rag/rochesterSpecVerify.js)."""
from __future__ import annotations

from ..util.js import num, num_str, to_precision
from ..util.jsre import escape, match_all, replace, rx, search, split, test

SCALE = {"k": 1e3, "m": 1e-3, "µ": 1e-6, "u": 1e-6, "M": 1e6, "n": 1e-9, "p": 1e-12, "G": 1e9}
UNIT_QUALIFIER_RE = r"(?<=[a-zA-ZΩ])\s*(?:rms|pk|peak|p-?p|dc|ac)$"


def base_unit(unit: str = "") -> dict:
    """Base unit and scale factor: "kVrms" → v ×1e3, "ns" → s ×1e-9, "Mbps" → bps ×1e6, "mA" → a ×1e-3."""
    u = replace(replace(str(unit).strip(), r"μ", "µ", "g"), UNIT_QUALIFIER_RE, "", "i")
    m = search(r"^(k|m|µ|u|M|n|p|G)?(v|a|w|hz|Ω|ohm|°c|f|h|s|bps|b\/s)$", u, "i")
    if not m:
        return {"base": u.lower(), "factor": 1}
    prefix = m.group(1) or ""
    unit_ = m.group(2).lower().replace("ohm", "ω", 1).replace("b/s", "bps", 1)
    if prefix == "M" and unit_ in ("v", "a", "w", "s"):
        prefix = "m"
    if prefix == "m" and unit_ in ("hz", "bps") and (u.startswith("M") or unit_ == "bps"):
        prefix = "M"
    if prefix == "K":
        prefix = "k"
    return {"base": unit_, "factor": SCALE.get(prefix, SCALE.get(prefix.lower(), 1) if prefix else 1)}


CONTEXT_BY_UNIT = {
    "v": rx(r"\b(offset|floating|v\s?(?:s|b|offset|bs|ds|ce|ces|rrm|drm|in|cc|dd)\b|bootstrap|high[\s-]?side|blocking|breakdown|rated|voltage|class|isolation|withstand|max(?:imum)?|operat\w*)", "i"),
    "a": rx(r"\b(current|output|source|sink|peak|i\s?o\s?[+-]?|i\s?(?:d|c|out|pk)\b|drive|continuous|pulsed)", "i"),
    "w": rx(r"\b(power|dissipation|output|rated|p\s?d\b)", "i"),
    "hz": rx(r"\b(frequency|switching|clock|bandwidth|f\s?(?:sw|clk|max|osc)\b|speed)", "i"),
    "°c": rx(r"\b(temperature|operating|junction|ambient|t\s?(?:j|a|op|stg)\b)", "i"),
}
NUM_UNIT_RE = rx(r"(?:^|[^\w.])([+±\-−–]?)(\d+(?:\.\d+)?)\s*(k|m|µ|μ|u|M|n|p|G)?\s*(V|A|W|Hz|Ω|°C|s|bps|b\/s)(?:\s*(?:rms|RMS|pk|PK|peak))?(?![a-zA-Z])", "g")
TABLE_UNIT_RE = rx(r"\|\s*([+\-−–]?)(\d+(?:\.\d+)?)\s*\|(?:\s*\|)*\s*(k|m|µ|μ|u|M|n|p|G)?(V|A|W|Hz|Ω|°C|s|bps)(?:rms|RMS|pk|PK)?\s*\|?\s*$")
TEMP_RANGE_RE = rx(r"([+\-−–]?\d+(?:\.\d+)?)\s*°?\s*C?\s*(?:to|…|\.\.\.|~|–|—)\s*([+\-−–]?\d+(?:\.\d+)?)\s*°\s*C", "gi")
NOT_A_RATING_RE = rx(r"\b(esd|electrostatic|human[\s-]body|charged[\s-]device|machine[\s-]model|hbm|cdm|slew|dv\/dt|di\/dt|surge immunity)\b|\d\s*[kmµu]?(?:v|a)\s*\/\s*(?:µs|us|μs|ns|ms|s)\b", "i")
_CELL_NUM = rx(r"^([+\-−–]?)(\d+(?:\.\d+)?)$")


def _signed(sign, n) -> float:
    return -num(n) if test(r"[-−–]", sign or "") else num(n)


def values_in_line(line: str, base: str, context_re, param_re) -> list[float]:
    if NOT_A_RATING_RE.search(line):
        return []
    if not context_re.search(line) and not (param_re and param_re.search(line)):
        return []
    if base == "°c" and test(r"\b(?:storage|t\s?stg|solder\w*|lead\s+temp\w*|reflow)\b", line, "i"):
        return []
    out = []
    for m in NUM_UNIT_RE.finditer(line):
        u = base_unit(f"{m.group(3) or ''}{m.group(4)}")
        if u["base"] == base:
            out.append(_signed(m.group(1), m.group(2)) * u["factor"])
    t = TABLE_UNIT_RE.search(line)
    if t:
        u = base_unit(f"{t.group(3) or ''}{t.group(4)}")
        if u["base"] == base:
            nums = [c for c in (_CELL_NUM.search(x.strip()) for x in line.split("|")) if c]
            if nums:
                out += [_signed(c.group(1), c.group(2)) * u["factor"] for c in nums]
            else:
                out.append(_signed(t.group(1), t.group(2)) * u["factor"])
    if base == "°c":
        for r in TEMP_RANGE_RE.finditer(line):
            out += [_signed("", replace(r.group(1), r"[−–]", "-")), _signed("", replace(r.group(2), r"[−–]", "-"))]
        if test(r"\|\s*°\s*C\s*\|?\s*$", line, "i"):
            for cell in line.split("|"):
                c = _CELL_NUM.search(cell.strip())
                if c:
                    out.append(_signed(c.group(1), c.group(2)))
    return out


def _satisfies(values: list[float], req: dict, wanted: float):
    if not values:
        return None
    if wanted:
        # 42 V never proves an offset of 25 µV: a value 10^4 away from the asked one is another quantity on the same line
        values = [v for v in values if v == 0 or abs(wanted) / 1e4 <= abs(v) <= abs(wanted) * 1e4]
        if not values:
            return None
    tol = abs(wanted) * 0.0001
    if wanted > 0 and req.get("comparison") in ("at_most", "about"):
        values = [v for v in values if v >= 0]  # a negative (sink / reverse) value never proves "under X" or "about X"
        if not values:
            return None
    if req.get("comparison") == "at_most":
        return min(values) if min(values) <= wanted + tol else None
    if req.get("comparison") == "about":
        return next((v for v in values if abs(v - wanted) <= abs(wanted) * 0.1), None)
    return max(values) if max(values) >= wanted - tol else None


def _fmt_val(v: float, unit: str) -> str:
    n = v / base_unit(unit)["factor"]
    return f"{num_str(n) if float(n).is_integer() else num_str(num(to_precision(n, 4)))} {unit}"


RANK_ATTRIBUTES = [
    {"re": rx(r"\bdrop[-\s]?out\b", "i"), "label": "dropout voltage", "line": rx(r"\bdrop[-\s]?out\b", "i"), "base": "v", "better": "low", "max": 2},
    {"re": rx(r"\bquiescent\b|\bground\s+current\b|\bi\s?q\b", "i"), "label": "quiescent current", "max": 0.1, "line": rx(r"\bquiescent|ground\s+(?:pin\s+)?current|\bi\s?q\b|\bi\s?gnd\b", "i"), "base": "a", "better": "low"},
    {"re": rx(r"\bon[-\s]?resistance\b|\brds\s*\(?on\)?", "i"), "label": "on-resistance", "line": rx(r"on[-\s]?(?:state\s+)?resistance|r\s?ds\s*\(?on\)?", "i"), "base": "ω", "better": "low", "max": None},
    {"re": rx(r"\boffset\b", "i"), "label": "input offset voltage", "line": rx(r"\boffset\s+voltage|\bv\s?os\b|\bv\s?io\b", "i"), "base": "v", "better": "low", "max": 0.1},
    {"re": rx(r"\bsupply\s+current\b|\bpower\s+consumption\b|\bcurrent\s+consumption\b", "i"), "label": "supply current", "line": rx(r"supply\s+current|\bi\s?(?:cc|dd|s|q)\b|current\s+consumption", "i"), "base": "a", "better": "low", "max": None},
]
RANK_ASK_RE = rx(r"\b(?:lowest|smallest|least|minimum|lower|best|highest|largest|maximum|compare|rank|sort)\b", "i")


def rank_attribute_for_query(query: str = ""):
    q = str(query or "")
    if not RANK_ASK_RE.search(q):
        return None
    return next((a for a in RANK_ATTRIBUTES if a["re"].search(q)), None)


_FOCUS_SECTIONS = ["Feature", "FEATURE", "Description", "DESCRIPTION", "Overview", "Specification", "SPECIFICATION", "Characteristic",
                   "CHARACTERISTIC", "Rating", "RATING", "Operating", "OPERATING", "Timing", "TIMING", "Insulation", "Safety", "Comparison",
                   "Option", "Ordering", "ORDERING"]


async def _rows_by_doc(doc_ids: list[str], focus: bool = False) -> dict[str, list]:
    from ..rag_lib.search_milvus import load_document_rows_milvus
    by_doc: dict[str, list] = {}
    where = ("page <= 2 or " + " or ".join(f'section like "%{w}%"' for w in _FOCUS_SECTIONS)) if focus else ""
    for r in await load_document_rows_milvus(doc_ids, target="rochester", where=where):
        id_ = (r.get("metadata") or {}).get("documentId")
        if id_:
            by_doc.setdefault(id_, []).append(r)
    return by_doc


def _ws(line: str) -> str:
    return replace(line, r"\s+", " ", "g").strip()[:140]


async def read_attribute_from_datasheets(candidates=None, attr=None, max_docs: int = 60) -> dict:
    out: dict = {}
    if not attr:
        return out
    doc_ids = list(dict.fromkeys(d for c in (candidates or []) for d in (c.get("documentIds") or [])))[:max_docs]
    if not doc_ids:
        return out
    by_doc = await _rows_by_doc(doc_ids)
    unit_of = {"v": "V", "a": "A", "ω": "Ω"}
    for c in candidates:
        found = []
        for ch in (x for d in (c.get("documentIds") or []) for x in by_doc.get(d, [])):
            for line in str(ch.get("text") or "").split("\n"):
                if not attr["line"].search(line):
                    continue
                for v in values_in_line(line, attr["base"], attr["line"], None):
                    if v > 0 and (attr.get("max") is None or v <= attr["max"]):
                        found.append({"v": v, "line": _ws(line), "page": (ch.get("metadata") or {}).get("page")})
        if not found:
            continue
        best = min(found, key=lambda f: f["v"])
        if best["v"] < 1 and attr["base"] != "ω":
            unit = f"m{unit_of[attr['base']]}"
        elif best["v"] < 1e-3 and attr["base"] == "a":
            unit = "µA"
        else:
            unit = unit_of[attr["base"]]
        out[replace(str(c.get("mpn") or "").upper(), r"[^A-Z0-9]", "", "g")] = {"value": best["v"], "text": _fmt_val(best["v"], unit), "page": best["page"], "line": best["line"]}
    return out


# ---------------------------------------------------------------------------------------------------------------
# Requirement verification engine: every requested parameter checked independently against each candidate's own
# datasheet (parameter-wise hybrid retrieval scoped to the candidates' documents, then a scan of the whole document
# before "not found"). Status per requirement: verified | failed | not_found | not_checked.
ABS_MAX_RE = rx(r"absolute\s+maximum|maximum\s+ratings|stress\s+ratings", "i")
ROLE_CELL_RE = rx(r"^(min|minimum|typ|typical|nom|nominal|max|maximum)\.?(?:\s*\(\d+\))?$", "i")
_NUM_CELL_RE = rx(r"^[<>≤≥]?\s*([+\-−–]?\d+(?:\.\d+)?)(?:\s*\(\d+\))?$")
_UNIT_CELL_RE = rx(r"^(k|m|µ|μ|u|M|n|p|G)?(V|A|W|Hz|Ω|°C|s|bps)(?:rms|RMS|pk|PK|peak)?$")
_COND_EQ_RE = rx(r"=\s*([+\-−–]?\d+(?:\.\d+)?)\s*(k|m|µ|μ|u|M|n)?\s*(V|A|Hz|°C)(?:\s*(?:to|–|-)\s*([+\-−–]?\d+(?:\.\d+)?)\s*(k|m|µ|μ|u|M|n)?\s*(V|A|Hz|°C))?"
                  r"(?:\s*±\s*(\d+(?:\.\d+)?)\s*(k|m|µ|μ|u|M|n)?\s*(V|A|Hz|°C))?")
_COND_LE_RE = rx(r"([+\-−–]?\d+(?:\.\d+)?)\s*(k|m|µ|μ|u|M|n)?\s*(V|A|Hz|°C)\s*(?:≤|<=|<)\s*[A-Za-z][\w()]*\s*(?:≤|<=|<)\s*([+\-−–]?\d+(?:\.\d+)?)\s*(k|m|µ|μ|u|M|n)?\s*(V|A|Hz|°C)")
_TEXT_RANGE_RE = rx(r"([+\-−–]?\d+(?:\.\d+)?)\s*(k|m|µ|μ|u|M|n|p|G)?\s*(V|A|W|Hz|Ω|°C|s|bps)?\s*(?:to|~|…|\.\.\.)\s*([+\-−–+]?\d+(?:\.\d+)?)\s*"
                    r"(k|m|µ|μ|u|M|n|p|G)?\s*(V|A|W|Hz|Ω|°C|s|bps)(?![a-zA-Z])", "g")
_PM_RE = rx(r"±\s*(\d+(?:\.\d+)?)\s*(k|m|µ|μ|u|M|n|p|G)?\s*(V|A|W|Hz|Ω|°C|s|bps)(?![a-zA-Z])", "g")
_GENERIC_PARAM_WORDS = {"voltage", "current", "rating", "maximum", "minimum", "operating", "range", "value", "level", "device", "output", "input",
                        "supply", "time", "rate"}
_CHUNK_HEAD_RE = rx(r"^\[[^\]]*datasheet\s*\|[^\]]*\]$", "i")
_TOKEN_RE = rx(r"[A-Za-z0-9][A-Za-z0-9\-]{2,}")


def _f(sign_num: str) -> float:
    return num(replace(str(sign_num), r"[−–]", "-", "g").replace("+", ""))


def _role(word: str) -> str:
    w = str(word or "").lower()
    return "min" if w.startswith("min") else "typ" if w.startswith("typ") or w.startswith("nom") else "max" if w.startswith("max") else ""


def _scaled(n: str, prefix: str, unit: str):
    u = base_unit(f"{prefix or ''}{unit}")
    return u["base"], _f(n) * u["factor"]


def _inline_role(before: str, after: str = "") -> str:
    a = str(after or "")[:10].lower()
    if search(r"^\s*\(?\s*typ(?:ical(?:ly)?)?\b", a):  # "136 mA typ."
        return "typ"
    if search(r"^\s*\(?\s*max(?:imum)?\b", a):  # "20 ns max"
        return "max"
    if search(r"^\s*\(?\s*min(?:imum)?\b", a):
        return "min"
    b = str(before or "")[-24:].lower()
    if search(r"(?:\bmax(?:imum)?\.?|\bup\s+to|\bno\s+more\s+than|≤|<)\s*(?:of\s+)?[a-z()\s]{0,12}$", b):
        return "max"
    if search(r"(?:\bmin(?:imum)?\.?|\bat\s+least|≥|>)\s*(?:of\s+)?[a-z()\s]{0,12}$", b):
        return "min"
    if search(r"\btyp(?:ical(?:ly)?)?\.?\s*[a-z()\s]{0,12}$", b):
        return "typ"
    return ""


def _cond_groups(cells: list[str]) -> list[str]:
    """Header cells that each name a test condition ("VCC = 3.3 V"): column groups of a switching table."""
    return [c for c in cells if _COND_EQ_RE.search(c)] if sum(1 for c in cells if _COND_EQ_RE.search(c)) >= 2 else []


def parse_chunk_rows(chunk: dict) -> list[dict]:
    """Every line of one chunk that carries numbers with a unit: values (base unit), their role (min / typ / max) from the
    table header or the words before them, ranges, the row label and test-condition text, page and whether the row sits
    under Absolute Maximum Ratings (never proof that a part meets a requirement)."""
    md = chunk.get("metadata") or {}
    sec = f"{md.get('sectionPath') or ''} {md.get('section') or ''}"
    abs_max = bool(ABS_MAX_RE.search(sec))
    rows, roles, groups, unit_carry, label_carry = [], [], [], None, ""
    for line in str(chunk.get("text") or "").split("\n"):
        line = line.strip()
        if not line or _CHUNK_HEAD_RE.search(line):
            continue
        if ABS_MAX_RE.search(line) and len(line) < 80:
            abs_max = True
        elif test(r"^(?:\d+(?:\.\d+)*\s+)?(?:recommended\s+operating|electrical\s+characteristics|switching\s+characteristics|timing\s+requirements)", line, "i"):
            abs_max = False
        vals, ranges = [], []
        if "|" in line:
            cells = [c.strip() for c in line.split("|")]
            role_cells = [_role(c) for c in cells if ROLE_CELL_RE.search(c)]
            if len(role_cells) >= 2:
                roles, unit_carry = role_cells, None
                continue
            g = _cond_groups(cells)
            if g and not any(_NUM_CELL_RE.search(c) for c in cells):
                groups = g
                continue
            unit = next((c for c in reversed(cells) if _UNIT_CELL_RE.search(c)), None)
            nums = [_NUM_CELL_RE.search(c) for c in cells]
            nums = [m.group(1) for m in nums if m]
            texts = [c for c in cells if c and not _NUM_CELL_RE.search(c) and not _UNIT_CELL_RE.search(c)]
            label = " ".join(t for t in texts[:2] if not _COND_EQ_RE.search(t) and not _COND_LE_RE.search(t))
            if label and not unit:
                unit_carry = None  # a new parameter row with no unit cell does not borrow the previous parameter's unit
            if label:
                label_carry = label
            if unit:
                unit_carry = unit
            u = unit or unit_carry
            if nums and u:
                um = _UNIT_CELL_RE.search(u)
                if len(groups) >= 2 and roles and len(nums) == len(roles) and len(roles) % len(groups) == 0:
                    per = len(roles) // len(groups)
                    rl = [(r_, groups[i // per]) for i, r_ in enumerate(roles)]
                elif roles and len(nums) == len(roles):
                    rl = [(r_, None) for r_ in roles]
                elif roles and len(nums) == 2 and "min" in roles and "max" in roles:
                    rl = [("min", None), ("max", None)]
                else:
                    rl = [("", None)] * len(nums)
                for n, (r_, cond) in zip(nums, rl):
                    b, v = _scaled(n, um.group(1), um.group(2))
                    vals.append({"base": b, "v": v, "role": r_, "cond": cond})
                byrole = {x["role"]: x["v"] for x in vals if x["role"] in ("min", "max") and not x["cond"]}
                if "min" in byrole and "max" in byrole:
                    ranges.append({"base": vals[0]["base"], "lo": byrole["min"], "hi": byrole["max"]})
                elif len(vals) == 2 and not any(x["role"] for x in vals) and vals[0]["v"] <= vals[1]["v"]:
                    ranges.append({"base": vals[0]["base"], "lo": vals[0]["v"], "hi": vals[1]["v"]})
            if not vals:
                label = label or label_carry
            # inline values of a table row come only from its non-condition cells ("VIO = 500 V" is a test condition, not the value)
            src = " | ".join(c for c in cells if c and not _COND_EQ_RE.search(c) and not _COND_LE_RE.search(c) and "=" not in c)
        else:
            label, src = "", line
            if test(r"^\W*\d{1,2}[A-Z]{1,2}\d?\W*$", line):  # a pin name ("1A", "2Y") from a pinout drawing, not a current
                continue
        if not vals and not NOT_A_RATING_RE.search(src):
            for m in _TEXT_RANGE_RE.finditer(src):
                b2, hi = _scaled(m.group(4), m.group(5), m.group(6))
                b1, lo = _scaled(m.group(1), m.group(2) if m.group(3) else m.group(5), m.group(3) or m.group(6))
                if b1 == b2 and lo <= hi:
                    ranges.append({"base": b1, "lo": lo, "hi": hi})
            for m in _PM_RE.finditer(src):
                b, v = _scaled(m.group(1), m.group(2), m.group(3))
                ranges.append({"base": b, "lo": -v, "hi": v})
            for m in NUM_UNIT_RE.finditer(src):
                b, v = _scaled(f"{m.group(1)}{m.group(2)}".replace("±", ""), m.group(3), m.group(4))
                vals.append({"base": b, "v": v, "role": _inline_role(src[:m.start()], src[m.end():]), "cond": None})
        if vals or ranges:
            rows.append({"spec": bool(search(r"characteristic|specification|recommended|operating|rating", sec, "i")) and not abs_max,
                         "line": _ws(line), "match": f"{label if '|' in line else ''} {line}", "vals": vals, "ranges": ranges,
                         "name": f"{label if '|' in line else ''} {' | '.join(line.split('|')[:2]) if '|' in line else line}",
                         "abs": abs_max, "page": md.get("page"), "cid": chunk.get("chunk_id"),
                         "notOperating": bool(search(r"\b(?:storage|t\s?stg|solder\w*|lead\s+temp\w*|reflow|peak\s+package\s+body)\b", line, "i"))})
    return rows


def _param_regex(req: dict, tier: str = "words"):
    """Rows that name the parameter, by tier: 'phrase' = the full parameter name ("propagation delay"), 'symbol' = a datasheet
    symbol / synonym ("tpd", "VCC"), 'words' = also its distinctive single words ("temperature")."""
    words = [w for w in split(str(req.get("parameter") or "").lower(), r"[^a-z0-9]+") if len(w) >= 4 and w not in _GENERIC_PARAM_WORDS]
    phrases = {"phrase": [req.get("parameter") or ""], "symbol": [*(req.get("synonyms") or []), req.get("parameter") or ""],
               "words": [*(req.get("synonyms") or []), req.get("parameter") or "", *words]}[tier]
    alts = []
    for ph in dict.fromkeys(str(p).strip() for p in phrases if str(p or "").strip()):
        toks = [escape(t) for t in split(ph.lower(), r"[^a-z0-9µ]+") if t]
        if toks:
            sym = len(toks) == 1 and len(ph) <= 5 and test(r"^[A-Za-z]{1,2}[A-Za-z0-9]{0,3}$", ph)
            alts.append(r"[\s_\-()]{0,3}".join(toks) + (r"\d?" if sym else ""))  # a symbol covers its numbered rails (VCC → VCC1, VCC2)
            if len(toks) > 1 and toks[0] in ("input", "output"):
                # datasheets name the pin instead: "IN operating voltage range", "OUT pin voltage" (upper-case pin name only)
                pin = "(?-i:IN)" if toks[0] == "input" else "(?-i:OUT)"
                alts.append(pin + r"(?:\s+(?:pin|operating|supply|dc))*\s+" + r"[\s_\-()]{0,3}".join(toks[1:]))
    return rx(rf"(?<![a-z0-9])(?:{'|'.join(alts)})(?![a-z0-9])", "i") if alts else None


def _cond_value(req: dict):
    m = NUM_UNIT_RE.search(f" {req.get('condition') or ''}")
    return _scaled(f"{m.group(1)}{m.group(2)}".replace("±", ""), m.group(3), m.group(4)) if m else None


def _cond_state(text: str, cond) -> str:
    """'match' when the row's test condition covers the asked one (VCC = 3.3 V in "3 V to 3.6 V" or "2.25V ≤ VCC1 ≤ 5.5V"),
    'other' when it states a different condition of the same kind, 'none' when it states none."""
    if not cond or not text:
        return "none"
    base, want = cond
    seen = False
    for m in _COND_EQ_RE.finditer(text):
        b, v = _scaled(m.group(1), m.group(2), m.group(3))
        if b != base:
            continue
        seen = True
        if m.group(4):
            _, hi = _scaled(m.group(4), m.group(5), m.group(6))
            if v <= want <= hi:
                return "match"
        tol = _scaled(m.group(7), m.group(8), m.group(9))[1] if m.group(7) else abs(v) * 0.1
        if abs(v - want) <= tol + 1e-12:
            return "match"
    for m in _COND_LE_RE.finditer(text):
        b, lo = _scaled(m.group(1), m.group(2), m.group(3))
        _, hi = _scaled(m.group(4), m.group(5), m.group(6))
        if b == base:
            seen = True
            if lo <= want <= hi:
                return "match"
    return "other" if seen else "none"


def requirement_label(req: dict) -> str:
    sym = {"at_least": "≥", "at_most": "≤", "about": "≈", "within": "within"}
    unit = req.get("unit") or ""
    val = f"{num_str(req.get('value'))} to {num_str(req.get('valueMax'))} {unit}" if req.get("valueMax") is not None else f"{num_str(req.get('value'))} {unit}"
    cond = f" at {req['condition']}" if req.get("condition") else ""
    return f"{req.get('parameter') or 'value'} {sym.get(req.get('comparison'), '≥')} {val}{cond}".strip()


def _fmt_any(v: float, base: str) -> str:
    units = {"v": "V", "a": "A", "w": "W", "hz": "Hz", "ω": "Ω", "°c": "°C", "s": "s", "bps": "bps", "f": "F", "h": "H"}
    u = units.get(base, base)
    if base == "°c" or v == 0:
        return f"{num_str(num(to_precision(v, 4)))} {u}"
    for p, f in (("G", 1e9), ("M", 1e6), ("k", 1e3), ("", 1), ("m", 1e-3), ("µ", 1e-6), ("n", 1e-9), ("p", 1e-12)):
        if abs(v) >= f * 0.9999:
            return f"{num_str(num(to_precision(v / f, 4)))} {p}{u}"
    return f"{num_str(num(to_precision(v, 4)))} {u}"


def _judge(req: dict, rows: list[dict]) -> dict:
    """Status of one numeric requirement from the candidate rows of one part (already filtered to the parameter)."""
    bu = base_unit(req.get("unit") or "")
    base, f = bu["base"], bu["factor"]
    want = num(req.get("value")) * f
    want_hi = num(req.get("valueMax")) * f if req.get("valueMax") is not None else None
    cmp_ = req.get("comparison") or "at_least"
    cond = _cond_value(req)
    tol = abs(want) * 1e-4

    def plausible(v):
        return want == 0 or v == 0 or abs(want) / 1e4 <= abs(v) <= abs(want) * 1e4

    def qual(text):  # rms and peak are different quantities: "7071 VPK" never proves "≥ 5 kVrms"
        t = str(text or "")
        return {q for q, pat in (("rms", r"rms\b"), ("pk", r"(?:\d|[kmµu]?v|[kmµu]?a)\s?(?:pk|peak)\b|\bpeak\b")) if test(pat, t, "i")}

    want_q = qual(req.get("unit"))
    usable, only_abs, other_cond = [], False, False
    for r in rows:
        if r["abs"]:
            only_abs = True
            continue
        if want_q and qual(r["line"]) and not (want_q & qual(r["line"])):
            continue
        row_state = _cond_state(r["line"], cond)
        for x in r["vals"]:
            if x["base"] != base or not plausible(x["v"]):
                continue
            st = _cond_state(x["cond"], cond) if x.get("cond") else row_state
            if st == "other":
                other_cond = True
                continue
            usable.append({**x, "row": r, "state": st})
        for g in r["ranges"]:
            if base == "v" and want > 0 and g["lo"] < 0 and cmp_ in ("within", "about"):
                continue  # "-0.3 V to 6 V" is an absolute-maximum range, never the supply range a part works at
            if g["base"] == base and (plausible(g["lo"]) or plausible(g["hi"])) and row_state != "other":
                usable.append({"base": base, "range": (g["lo"], g["hi"]), "row": r, "state": row_state, "role": "range"})
            elif g["base"] == base and row_state == "other":
                other_cond = True
    if cond and any(u["state"] == "match" for u in usable):
        usable = [u for u in usable if u["state"] == "match"]
    # specification / operating-condition tables first, then text such as a typical application; then page order
    usable.sort(key=lambda u: (not u["row"].get("spec"), test(r"typical\s+application|example|application\s+information", u["row"]["line"], "i"),
                               num_or_zero(u["row"].get("page"))))

    def ok(u):
        if "range" in u:
            lo, hi = u["range"]
            if cmp_ == "within" or (cmp_ == "about" and want_hi is None):
                return lo - tol <= want and (want_hi if want_hi is not None else want) <= hi + tol
            if cmp_ == "at_least":
                return hi >= want - tol
            if cmp_ == "at_most":  # the guaranteed upper end must meet the limit
                return hi <= want + tol
            return lo <= want <= hi
        v = abs(u["v"]) if base == "a" and cmp_ == "at_least" else u["v"]
        if cmp_ == "at_most":
            return 0 <= v <= want + tol if want > 0 else v <= want + tol
        if cmp_ == "about":
            return abs(v - want) <= abs(want) * 0.1
        if cmp_ == "within":
            return False
        return v >= want - tol

    def decisive(u):  # a value that can fail the requirement: a guaranteed limit / range, not a typical value
        if "range" in u:
            return True
        if cmp_ == "within":
            return False
        if u["role"] == "typ":
            return (cmp_ == "at_most" and u["v"] > want + tol)
        if cmp_ == "at_most":
            return u["role"] in ("max", "")
        if cmp_ == "at_least":
            return u["role"] in ("min", "max", "")
        return True

    def worst_ok(u):  # "≤ 20 ns" against a row "12 | 25 ns" with no MIN/TYP/MAX header: the larger value is the guarantee
        if cmp_ != "at_most" or "range" in u or u["role"] not in ("", "typ"):
            return True
        peers = [x for x in u["row"]["vals"] if x["base"] == base and x.get("cond") == u.get("cond") and x["role"] in ("", "max")]
        return all(ok({**x, "row": u["row"]}) for x in peers)

    passing = [u for u in usable if ok(u) and (u["role"] != "typ" or cmp_ == "about") and worst_ok(u)
               and not (cmp_ == "at_most" and u["role"] == "min")]  # a minimum never proves an upper limit
    if passing:
        u = passing[0]
        val = f"{_fmt_any(u['range'][0], base)} to {_fmt_any(u['range'][1], base)}" if "range" in u else _fmt_any(u["v"], base)
        return {"status": "verified", "value": val, "evidence": u["row"]["line"], "page": u["row"]["page"]}
    fails = [u for u in usable if decisive(u)]
    if fails:
        u = fails[0]
        val = f"{_fmt_any(u['range'][0], base)} to {_fmt_any(u['range'][1], base)}" if "range" in u else \
            f"{_fmt_any(u['v'], base)}{' typ' if u['role'] == 'typ' else ' max' if u['role'] == 'max' else ' min' if u['role'] == 'min' else ''}"
        return {"status": "failed", "value": val, "evidence": u["row"]["line"], "page": u["row"]["page"]}
    typ = [u for u in usable if u["role"] == "typ"]
    why = ("only a typical value is stated" if typ else "stated only at other test conditions" if other_cond
           else "only an absolute maximum rating is stated" if only_abs else "not found in the datasheet")
    u = (typ or [None])[0]
    return {"status": "not_found", "value": "", "why": why, "evidence": u["row"]["line"] if u else "", "page": u["row"]["page"] if u else None}


def num_or_zero(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


# qualifier groups: within a group a row naming only OTHER members never proves the requirement
_KIND_GROUPS = (
    {"peak": r"\bpeak\b|\bpk\b|\bpulsed?\b|\bsurge\b|\btransient\b", "continuous": r"\bcontinuous\b|\bdc\b|\bsteady|\brms\b|\baverage\b"},
    {"input": r"\binput\b|\bvin\b|\bin\s+pin\b|\bvbus\b", "battery": r"\bbattery\b|\bbat\b|\bvbat",
     "output": r"\boutput\b|\bvout\b|\biout\b|\bout\s+pin\b|\bsystem\b|\bsys\b|\bload\b"},
)
_LOGIC_LEVEL_RE = r"\blogic\b|\bvi[hl]\b|\bv[_(]?i[hl]\)?|\b(?:high|low)[-\s]level\s+input"


_NOT_RANGE_RE = (r"dropout|threshold|hysteresis|\bdpm\b|\bv\s?do\b|differential|[–-]\s*v\s?out\b|offset|accuracy|ripple|regulation"
                 r"|droop|\bstep\b|transient|\bovp\b|\buvlo\b|lockout|protection|leakage")


def _name_part(r: dict) -> str:
    """What a row is ABOUT: its label and first two cells (symbol, parameter name), not its test conditions
    ("IO(BAT) | Battery charge current range | … IOUT(BAT) = …" is a battery row)."""
    return str(r.get("name") or r.get("match") or "")


def _kinds(text) -> set:
    return {(i, k) for i, grp in enumerate(_KIND_GROUPS) for k, pat in grp.items() if test(pat, str(text or ""), "i")} | (
        {"logic"} if test(_LOGIC_LEVEL_RE, str(text or ""), "i") else set())


def _kind_ok(want: set, row_text: str) -> bool:
    """'continuous output current' is never proved by a peak / pulsed row (nor the reverse); 'input overvoltage protection' never
    by a battery or output row, 'system load current' never by a battery-charge row; a plain 'input voltage' never by a logic-level
    (VIH / VIL) row."""
    got = _kinds(row_text)
    if "logic" in got and "logic" not in want:
        return False
    for i in range(len(_KIND_GROUPS)):
        w, g = {k for k in want if k != "logic" and k[0] == i}, {k for k in got if k != "logic" and k[0] == i}
        if w and g and not (g & w):
            return False
    return True


def _common_prefix_len(a: str, b: str) -> int:
    n = 0
    while n < min(len(a), len(b)) and a[n] == b[n]:
        n += 1
    return n


def _applies_to_part(line: str, mpn: str, generic: str) -> bool:
    """A line that names only sibling variants of the family ("ISO1042B … 6000 VPK", "ISO3086 … 20 Mbps") does not speak
    for this part; a line that names this part (or its family stem) or no part at all applies to every part of the datasheet."""
    m_key, g_key = part_key_sv(mpn), part_key_sv(generic or mpn)
    toks = {part_key_sv(t) for t in _TOKEN_RE.findall(line)}
    toks = {t for t in toks if len(t) >= 4 and test(r"\d", t) and test(r"[A-Z]", t)}
    # a family wildcard ("BQ2407x", "ISO1042x", "TPS6x*") covers every part that starts with its stem
    stems = {t[:-1] if t[-1] in "X*" and len(t) >= 5 and t[-2].isdigit() else t for t in toks}
    if not toks or any(m_key.startswith(t) for t in stems):
        return True
    fam = max(4, len(g_key) - 2)
    return not any(_common_prefix_len(t, g_key) >= fam for t in toks)


_VARIANT_CELL_RE = rx(r"^[A-Z]{2,}[A-Z0-9-]*\d[A-Z0-9-]*[xX*]?$")


def _variant_tables(text: str) -> list[dict]:
    """Rows of datasheet tables whose columns are the family's variants ("FEATURE | ISO1042x | ISO1042Bx" then
    "Protection Level | Reinforced | Basic"): label + {variant stem: cell}. A family datasheet states per-variant grades,
    ratings and options this way; each part must be read from its own column."""
    out, hdr = [], None
    for line in str(text or "").split("\n"):
        if "|" not in line:
            hdr = None
            continue
        cells = [c.strip() for c in line.split("|")]
        stems = [replace(c, r"[xX*]+$", "", "") if _VARIANT_CELL_RE.search(c) else None for c in cells]
        named = [part_key_sv(t) for t in stems if t]
        if len(named) >= 2 and len(set(named)) == len(named) and min(_common_prefix_len(named[0], t) for t in named[1:]) >= 4:
            hdr = stems
            continue
        if hdr and len(cells) == len(hdr):
            label = " ".join(c for c, st in zip(cells, hdr) if st is None and c)
            out.append({"label": label, "line": _ws(line), "cells": {part_key_sv(st): c for c, st in zip(cells, hdr) if st}})
    return out


def _own_cell(vrow: dict, mpn: str):
    """This part's column of a variant table row: the longest variant stem the MPN starts with."""
    m = part_key_sv(mpn)
    own = max((k for k in vrow["cells"] if m.startswith(k)), key=len, default=None)
    return vrow["cells"].get(own) if own else None


def part_key_sv(s) -> str:
    return replace(str(s or "").upper(), r"[^A-Z0-9]", "", "g")


async def _rows_by_doc_batched(doc_ids: list[str], batch: int = 30, focus: bool = False) -> dict[str, list]:
    import asyncio as _aio
    out: dict[str, list] = {}
    for part in await _aio.gather(*(_rows_by_doc(doc_ids[i:i + batch], focus) for i in range(0, len(doc_ids), batch))):  # batches in parallel
        out.update(part)
    return out


async def verify_requirements(candidates=None, reqs=None, features=None, *, device=None, extra=None, max_docs: int = 120) -> list:
    """Two passes over the candidates' own datasheets: first the sections where requirements are stated (opening pages,
    features, specifications, ratings, operating conditions, characteristics); then the WHOLE datasheet, only for the
    candidates that still have a requirement not found (or a range check that failed) - the same result as a full scan."""
    candidates, reqs, features = candidates or [], [x for x in (reqs or []) if x], [x for x in (features or []) if x]
    doc_ids = list(dict.fromkeys(d for c in candidates for d in (c.get("documentIds") or [])))[:max_docs]
    if not doc_ids:
        return _verify_on(candidates, reqs, features, device, extra, {})
    focus = await _rows_by_doc_batched(doc_ids, focus=True)
    memo: dict = {}
    out = _verify_on(candidates, reqs, features, device, extra, focus, memo)

    def unsure(p):
        return bool(p.get("documentIds")) and any(x["status"] == "not_found" or
                   (x["status"] == "failed" and (x.get("requirement") or {}).get("comparison") in ("within", "about"))
                   for x in p["_checks"] if x.get("mandatory", True) or x["status"] == "not_found")
    redo = [i for i, p in enumerate(out) if unsure({**p, "documentIds": candidates[i].get("documentIds")})]
    need = list(dict.fromkeys(d for i in redo for d in (candidates[i].get("documentIds") or []) if d in doc_ids))
    if need:
        whole = {**focus, **(await _rows_by_doc_batched(need))}
        again = _verify_on([candidates[i] for i in redo], reqs, features, device, extra, whole, memo)
        for i, p in zip(redo, again):
            out[i] = p
    return out


def _verify_on(candidates, reqs, features, device, extra, by_doc, memo=None) -> list:
    """Each candidate gets _checks (one per requirement: key, status verified | failed | not_found | not_checked, found value,
    evidence line, page, mandatory) and _verdict: 'full' (every mandatory requirement verified in its own datasheet),
    'partial' (none failed, some not verified) or 'failed' (a mandatory requirement fails). Numeric requirements: parameter-wise
    the whole document of each candidate is scanned (every row, every page) before a value is declared not found. Absolute-maximum rows never prove a requirement; typical values never pass a limit."""
    scores = [{} for _ in reqs]  # evidence order = page order (Recommended Operating Conditions / Electrical Characteristics come first)
    memo = memo if memo is not None else {}  # chunk_id → (rows, variant tables): each chunk is parsed once per request

    def of(ch):
        k = ch.get("chunk_id") or id(ch)
        if k not in memo:
            memo[k] = (parse_chunk_rows(ch), _variant_tables(ch.get("text")))
        return memo[k]
    parsed = {d: [row for ch in chs for row in of(ch)[0]] for d, chs in by_doc.items()}
    vlines = {d: {vr["line"]: (vr, ch) for ch in chs for vr in of(ch)[1]} for d, chs in by_doc.items()}

    def own_rows(d, mpn):  # a variant-table row keeps only this part's column
        out_rows = []
        for r in parsed.get(d, []):
            hit_v = vlines.get(d, {}).get(r["line"])
            if not hit_v:
                out_rows.append(r)
                continue
            own = _own_cell(hit_v[0], mpn)
            if own is None:
                continue
            ch = hit_v[1]
            out_rows += [{**x, "cid": r["cid"]} for x in parse_chunk_rows({**ch, "text": f"{hit_v[0]['label']} | {own}"})]
        return out_rows
    param_res = [(_param_regex(r, "phrase"), _param_regex(r, "symbol"), _param_regex(r, "words")) for r in reqs]
    out = []
    for c in candidates:
        docs = [d for d in (c.get("documentIds") or []) if d in by_doc]
        checks = []
        for i, req in enumerate(reqs):
            key, mand = requirement_label(req), req.get("mandatory", True) is not False
            if not docs:
                checks.append({"key": key, "status": "not_found", "why": "no datasheet in index", "mandatory": mand, "requirement": req})
                continue
            phrase_re, symbol_re, words_re = param_res[i]
            celsius = base_unit(req.get("unit") or "")["base"] == "°c"
            want_kind = _kinds(req.get("parameter"))
            rows = [{**r, "score": scores[i].get(r["cid"], 0)} for d in docs for r in own_rows(d, c.get("mpn"))
                    if words_re and words_re.search(r["match"]) and not (celsius and r.get("notOperating")) and _kind_ok(want_kind, _name_part(r))
                    and _applies_to_part(r["line"], c.get("mpn"), c.get("generic"))]
            res = None
            point = req.get("comparison") in ("within", "about")  # "works at 3.3 V": any row of the parameter that covers it proves it
            if point and not test(_NOT_RANGE_RE, str(req.get("parameter") or ""), "i"):
                # "works at 5 V" is decided by an operating range, never by a threshold, dropout or accuracy row of the same pin
                rows = [r for r in rows if not test(_NOT_RANGE_RE, _name_part(r), "i")]
            for tier_re in (phrase_re, symbol_re, None):  # the most specific naming decides; looser naming only when it found nothing
                tier = [r for r in rows if tier_re is None or tier_re.search(r["match"])]
                if tier:
                    got = _judge(req, tier)
                    if not res or res["status"] == "not_found" or (point and got["status"] == "verified"):
                        res = got
                    if res["status"] == "verified" or (res["status"] == "failed" and not point):
                        break
            if not res or (res["status"] == "not_found" and res.get("why") == "not found in the datasheet"):
                # second pass: the unit's usual context words instead of the parameter name (datasheets name parameters differently)
                # a protection / threshold / limit has its own name: a supply range found by unit words never proves it
                ctx = None if test(r"protection|threshold|lockout|limit|trip|\bovp\b|\buvlo\b|\bocp\b", str(req.get("parameter") or ""), "i") \
                    else CONTEXT_BY_UNIT.get(base_unit(req.get("unit") or "")["base"])
                loose = [{**r, "score": scores[i].get(r["cid"], 0)} for d in docs for r in own_rows(d, c.get("mpn"))
                         if ctx and ctx.search(r["match"]) and not (celsius and r.get("notOperating")) and _kind_ok(want_kind, _name_part(r))
                         and _applies_to_part(r["line"], c.get("mpn"), c.get("generic"))]
                res2 = _judge(req, loose) if loose else None
                if res2 and res2["status"] == "verified":
                    res = {**res2, "loose": True}
                elif not res:
                    res = res2 if res2 and res2["status"] != "failed" else {"status": "not_found", "why": "not found in the datasheet"}
            checks.append({"key": key, **res, "mandatory": mand, "requirement": req})
        for feat in ([device] if device else []) + features:
            key, mand = feat["key"], feat.get("mandatory", True) is not False
            if test(r"^\s*(?:no|without|not|non|never|avoid)\b", key, "i"):
                # "no external FETs": an absence cannot be proven by finding a phrase; shown as not checked, it does not block the verdict
                checks.append({"key": key, "status": "not_checked", "mandatory": False,
                               "why": "a requirement that something is absent cannot be confirmed by a datasheet text search"})
                continue
            if not docs:
                said = feat["text"].search(str(c.get("description") or ""))
                checks.append({"key": key, "status": "not_found", "mandatory": mand,
                               "why": "no datasheet in index" + ("; the catalogue description states it" if said else ""),
                               "evidence": c.get("description") if said else ""})
                continue
            hit, weak, negated, own_no, offer = None, None, None, None, None
            fwords = {w for w in split(f"{key} {' '.join(feat.get('variants') or [])}".lower(), r"[^a-z0-9]+", "")
                      if len(w) >= 4 and w not in _GENERIC_PARAM_WORDS and w not in ("device", "type")}
            for d in docs:  # a variant table (one column per variant) decides for this part
                for ch in by_doc.get(d, []):
                    for vr in of(ch)[1]:
                        own = _own_cell(vr, c.get("mpn"))
                        if own is None:
                            continue
                        # the feature word that tells the columns apart ("Reinforced" vs "Basic")
                        cells = {k: v.lower() for k, v in vr["cells"].items()}
                        disc = [w for w in fwords if any(w in v for v in cells.values()) and not all(w in v for v in cells.values())]
                        yes_col = bool(feat["text"].search(vr["label"])) and any(test(r"^(?:yes|y|✓|✔|supported|included)$", v.strip(), "i") for v in vr["cells"].values())
                        if not disc and not yes_col:
                            continue
                        page = (ch.get("metadata") or {}).get("page")
                        own_ok = any(w in own.lower() for w in disc) or (yes_col and test(r"^(?:yes|y|✓|✔|supported|included)$", own.strip(), "i"))
                        if own_ok:
                            hit = hit or {"evidence": f"{vr['label']}: {own} (this variant's column)", "page": page}
                        else:
                            own_no = own_no or {"evidence": f"{vr['label']}: {own} for this variant ({vr['line']})", "page": page}
            if own_no and not hit:
                checks.append({"key": key, "status": "failed", "value": own_no["evidence"].split(" for this variant")[0], "mandatory": mand, **own_no})
                continue
            for d in docs if not hit else []:
                for ch in by_doc.get(d, []):
                    page = (ch.get("metadata") or {}).get("page")
                    if feat.get("headOnly") and page is not None and page > 2:
                        continue
                    for line in str(ch.get("text") or "").split("\n"):
                        if _CHUNK_HEAD_RE.search(line.strip()) or not feat["text"].search(line):
                            continue
                        if not _applies_to_part(line, c.get("mpn"), c.get("generic")):
                            continue
                        if test(r"\b(?:requires?|definitions?|defined\s+as|is\s+defined|glossary)\b|^\W*(?:changed|added|deleted|removed|updated)\b|\bchanged\s+(?:text|from)\b|revision\s+history", line, "i"):
                            continue  # a definition / standard text ("For reinforced insulation, VDE requires …") is not a claim about the part
                        if NEGATION_RE.search(line):
                            negated = negated or {"evidence": _ws(line), "page": page}
                        elif test(r"\b(?:available|includes?|offers?|comes)\b.*\b(?:and|or)\b|\boptions\b|\bboth\b|\beither\b|\bvariants?\b", line, "i"):
                            offer = offer or {"evidence": _ws(line), "page": page}  # a family offering ("basic and reinforced options"): not this part's grade
                        elif page is None or page <= 2:
                            hit = {"evidence": _ws(line), "page": page}
                            break
                        else:
                            weak = weak or {"evidence": _ws(line), "page": page}
                    if hit:
                        break
                if hit:
                    break
            got = hit or weak
            if got:
                checks.append({"key": key, "status": "verified", "value": "stated", "mandatory": mand, **got})
            else:
                checks.append({"key": key, "status": "not_found", "mandatory": mand,
                               "why": "datasheet states it only in a negated / conditional sentence" if negated else
                               "the datasheet offers it as an option of the family; this part's own grade is not stated" if offer else "not found in the datasheet",
                               **(negated or offer or {})})
        checks += list(extra(c) if extra else [])
        mandatory = [x for x in checks if x["mandatory"]]
        verdict = "failed" if any(x["status"] == "failed" for x in mandatory) else \
            "full" if docs and all(x["status"] == "verified" for x in mandatory) else "partial"
        out.append({**c, "_checks": checks, "_verdict": verdict, "_spec": [check_entry(x) for x in checks],
                    "_unverified": verdict != "full"})
    return out


def check_entry(x: dict) -> dict:
    """A check in the evidence format the table / writer already read (found, evidence, page)."""
    st = x["status"]
    found = (f"{x['key']}: {x.get('value') or 'stated'}" if st == "verified" else
             f"{x['key']}: fails — datasheet {x.get('value')}" if st == "failed" else
             f"{x['key']}: not checked" if st == "not_checked" else f"{x['key']}: not verified ({x.get('why') or 'not found'})")
    return {"requirement": x.get("requirement"), "found": found, "evidence": x.get("evidence") or "", "page": x.get("page"), "status": st,
            "key": x["key"], "mandatory": x.get("mandatory", True)}


NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight"]


_QUAL_WORDS_RE = rx(r"\s+(?:qualification|qualified|compliance|compliant|certified|certification|rated|grade|support(?:ed)?|capability)$", "i")


def datasheet_feature(term: str = "", variants=None):
    raw = [str(x or "").strip() for x in [term, *(variants if isinstance(variants, list) else [])]]
    # "AEC-Q100 qualification" is written "AEC-Q100" or "Q100" in datasheets: also the bare code and its last code segment
    extra = [replace(p, _QUAL_WORDS_RE, "", "") for p in raw]
    extra += [m.group(1) for p in raw for m in [search(r"\b[A-Z]{2,}-([A-Z]+\d{2,}[A-Z0-9]*)\b", p)] if m]
    phrases = list(dict.fromkeys(p for p in [*raw, *extra] if len(p) >= 2))
    alts = []
    for p in phrases:
        words = [w for w in split(p.lower(), r"[^a-z0-9µ+]+") if w]
        if not words:
            continue
        parts = []
        for w in words:
            n = int(w) if test(r"^\d$", w) else (NUMBER_WORDS.index(w) if w in NUMBER_WORDS else -1)
            parts.append(f"(?:{n}|{NUMBER_WORDS[n]})" if 0 <= n < len(NUMBER_WORDS) else escape(w))
        alts.append("[^a-z0-9]{0,3}".join(parts))
    if not alts:
        return None
    count = search(r"^(\d|one|two|three|four|five|six|seven|eight)[^a-z0-9]{0,3}(?:terminals?|pins?|leads?)\b", str(term).lower())
    pins = (int(count.group(1)) if test(r"^\d$", count.group(1)) else NUMBER_WORDS.index(count.group(1))) if count else None
    out = {"key": str(term).strip()[:40], "text": rx(rf"(?<![a-z0-9])(?:{'|'.join(alts)})(?![a-z0-9])", "i")}
    if pins:
        out["pins"] = pins
    return out


NEGATION_RE = rx(r"\b(?:not|no|never|avoid|unlike|instead\s+of|rather\s+than)\b|n['’]t\b"
                 r"|\bmust\s+be\s+(?:done|handled|implemented|provided)\s+(?:by|externally)", "i")  # "NTC monitoring must be done by the host"


def spec_requirement_text(reqs=None) -> str:
    sym = {"at_least": "≥", "at_most": "≤", "about": "≈"}
    return "; ".join(f"{(r.get('parameter') + ' ') if r.get('parameter') else ''}{sym.get(r.get('comparison'), '≥')} {num_str(r.get('value'))} {r.get('unit')}" for r in (reqs or []))


__all__ = ["base_unit", "values_in_line", "rank_attribute_for_query", "read_attribute_from_datasheets", "verify_requirements",
           "datasheet_feature", "requirement_label", "spec_requirement_text", "match_all"]

"""Numeric requirements verified against each candidate's own datasheet chunks
(port of server/rag/rochesterSpecVerify.js)."""
from __future__ import annotations

from ..util.js import num, num_str, to_precision
from ..util.jsre import escape, match_all, replace, rx, search, split, test

SCALE = {"k": 1e3, "m": 1e-3, "µ": 1e-6, "u": 1e-6, "M": 1e6}


def base_unit(unit: str = "") -> dict:
    u = str(unit).strip()
    m = search(r"^(k|m|µ|u|M)?(v|a|w|hz|Ω|ohm|°c|f|h)$", u, "i")
    if not m:
        return {"base": u.lower(), "factor": 1}
    prefix = m.group(1) or ""
    if prefix == "M" and not test(r"hz|ω|ohm", m.group(2), "i"):
        prefix = "m"
    if prefix == "m" and test(r"hz", m.group(2), "i") and u.startswith("M"):
        prefix = "M"
    return {"base": m.group(2).lower().replace("ohm", "ω", 1), "factor": SCALE.get(prefix, 1)}


CONTEXT_BY_UNIT = {
    "v": rx(r"\b(offset|floating|v\s?(?:s|b|offset|bs|ds|ce|ces|rrm|drm|in|cc|dd)\b|bootstrap|high[\s-]?side|blocking|breakdown|rated|voltage|class|isolation|withstand|max(?:imum)?|operat\w*)", "i"),
    "a": rx(r"\b(current|output|source|sink|peak|i\s?o\s?[+-]?|i\s?(?:d|c|out|pk)\b|drive|continuous|pulsed)", "i"),
    "w": rx(r"\b(power|dissipation|output|rated|p\s?d\b)", "i"),
    "hz": rx(r"\b(frequency|switching|clock|bandwidth|f\s?(?:sw|clk|max|osc)\b|speed)", "i"),
    "°c": rx(r"\b(temperature|operating|junction|ambient|t\s?(?:j|a|op|stg)\b)", "i"),
}
NUM_UNIT_RE = rx(r"(?:^|[^\w.])([+±\-−–]?)(\d+(?:\.\d+)?)\s*(k|m|µ|u|M)?\s*(V|A|W|Hz|Ω|°C)(?![a-zA-Z])", "g")
TABLE_UNIT_RE = rx(r"\|\s*([+\-−–]?)(\d+(?:\.\d+)?)\s*\|(?:\s*\|)*\s*(k|m|µ|u|M)?(V|A|W|Hz|Ω|°C)\s*\|?\s*$")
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
    tol = abs(wanted) * 0.0001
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


async def _rows_by_doc(doc_ids: list[str]) -> dict[str, list]:
    from ..rag_lib.search_milvus import load_document_rows_milvus
    by_doc: dict[str, list] = {}
    for r in await load_document_rows_milvus(doc_ids, target="rochester"):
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


async def verify_spec_requirements(candidates=None, requirements=None, max_docs: int = 80) -> list:
    candidates = candidates or []
    reqs = [r for r in (requirements or []) if isinstance((r or {}).get("value"), (int, float)) and r.get("unit")]
    if not reqs or not candidates:
        return candidates
    doc_ids = list(dict.fromkeys(d for c in candidates for d in (c.get("documentIds") or [])))[:max_docs]
    if not doc_ids:
        return []
    by_doc = await _rows_by_doc(doc_ids)
    out = []
    for c in candidates:
        chunks = [x for d in (c.get("documentIds") or []) for x in by_doc.get(d, [])]
        if not chunks:
            continue
        checks = []
        for req in reqs:
            bu = base_unit(req["unit"])
            wanted = req["value"] * bu["factor"]
            context_re = CONTEXT_BY_UNIT.get(bu["base"]) or rx(".")
            words = [w for w in split(str(req.get("parameter") or "").lower(), r"[^a-z]+")
                     if len(w) >= 4 and w not in ("voltage", "current", "rating", "maximum", "minimum")]
            param_re = rx(rf"\b({'|'.join(words)})", "i") if words else None
            found = []
            for ch in chunks:
                for line in str(ch.get("text") or "").split("\n"):
                    for v in values_in_line(line, bu["base"], context_re, param_re):
                        found.append({"v": v, "line": _ws(line), "page": (ch.get("metadata") or {}).get("page")})
            best = _satisfies([f["v"] for f in found], req, wanted)
            if best is None:
                checks.append(None)
                break
            ev = next((f for f in found if f["v"] == best), found[0])
            checks.append({"requirement": req, "found": _fmt_val(best, req["unit"]), "evidence": ev["line"], "page": ev["page"]})
        if len(checks) == len(reqs) and all(checks):
            out.append({**c, "_spec": checks})
    return out


NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight"]


def datasheet_feature(term: str = "", variants=None):
    phrases = list(dict.fromkeys(p for p in (str(x or "").strip() for x in [term, *(variants if isinstance(variants, list) else [])]) if len(p) >= 2))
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


NEGATION_RE = rx(r"\b(?:not|no|never|avoid|unlike|instead\s+of|rather\s+than)\b|n['’]t\b", "i")


async def verify_datasheet_features(candidates=None, features=None, max_docs: int = 120) -> list:
    candidates, features = candidates or [], features or []
    if not features or not candidates:
        return candidates

    def quick(c, f):
        if f["text"].search(str(c.get("description") or "")):
            return {"requirement": None, "found": f"{f['key']} (catalogue description)", "evidence": c.get("description"), "page": None}
        if f.get("pins") and num(c.get("pins")) == f["pins"]:
            return {"requirement": None, "found": f"{f['key']} ({f['pins']}-pin package)", "evidence": c.get("package") or "", "page": None}
        return None

    need = [c for c in candidates if any(not quick(c, f) for f in features) and c.get("documentIds")]
    doc_ids = list(dict.fromkeys(d for c in need for d in (c.get("documentIds") or [])))[:max_docs]
    by_doc = await _rows_by_doc(doc_ids) if doc_ids else {}

    def fam_key(c):
        return replace(str(c.get("generic") or "").upper(), r"[^A-Z0-9]", "", "g")

    def check(c, f):
        q = quick(c, f)
        if q:
            return q
        weak = None
        for ch in (x for d in (c.get("documentIds") or []) for x in by_doc.get(d, [])):
            page = (ch.get("metadata") or {}).get("page")
            for l in str(ch.get("text") or "").split("\n"):
                if not f["text"].search(l):
                    continue
                hit = {"requirement": None, "found": f"{f['key']} (datasheet)", "evidence": _ws(l), "page": page}
                if (page is None or page <= 2) and not NEGATION_RE.search(l):
                    return hit
                if not weak:
                    weak = {**hit, "weak": True}
        return weak

    results = [[check(c, f) for f in features] for c in candidates]
    fam_proof: dict[str, dict] = {}
    for i, c in enumerate(candidates):
        k = fam_key(c)
        if not k:
            continue
        for j, chk in enumerate(results[i]):
            prev = fam_proof.get(f"{k}|{j}")
            if chk and (not prev or (prev.get("weak") and not chk.get("weak"))):
                fam_proof[f"{k}|{j}"] = {**chk, "found": f"{features[j]['key']} (same family as {c.get('mpn')})"}
    out = []
    for i, c in enumerate(candidates):
        checks = []
        for j, chk in enumerate(results[i]):
            fam = fam_proof.get(f"{fam_key(c)}|{j}")
            checks.append(chk if chk and not chk.get("weak") else fam if fam and not fam.get("weak") else chk or fam or None)
        if all(checks):
            out.append({**c, "_spec": [*(c.get("_spec") or []), *checks], "_weakFeature": any(x.get("weak") for x in checks)})
    strong = [c for c in out if not c["_weakFeature"]]
    return strong if len(strong) >= 3 else out


def spec_requirement_text(reqs=None) -> str:
    sym = {"at_least": "≥", "at_most": "≤", "about": "≈"}
    return "; ".join(f"{(r.get('parameter') + ' ') if r.get('parameter') else ''}{sym.get(r.get('comparison'), '≥')} {num_str(r.get('value'))} {r.get('unit')}" for r in (reqs or []))


__all__ = ["base_unit", "values_in_line", "rank_attribute_for_query", "read_attribute_from_datasheets", "verify_spec_requirements",
           "datasheet_feature", "verify_datasheet_features", "spec_requirement_text", "match_all"]

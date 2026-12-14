"""Datasheet table test conditions and table-row repairs (port of server/rag/rochesterTableConditions.js).

A datasheet prints the same parameter rows in several tables (OP492 at VS = 5 V and at ±15 V,
LTC2050 at 3 V / 5 V / ±5 V …) and the chunker keeps the condition sentence in one chunk only.
This module finds, for each spec-table chunk of a document, the condition its table was printed
under, and repairs table rows the PDF text layer mangled (stacked sub-rows, symbol-font units,
unlabelled Min / Typ / Max columns, merged cells, carried conditions).
"""
from __future__ import annotations

from typing import Any

from ..util.js import num, num_or
from ..util.jsre import escape, find_all, match_all, replace, rx, search, test

UNLESS_RE = rx(r"unless\s+otherwise\s+(?:noted|specified|stated|indicated)|unless\s+noted\s+otherwise", "gi")
CONDITION_SYMBOL_RE = rx(
    r"(?:\b[TV]\s?[A-Z]{1,6}\s*=|±\s*V\s?S\s*=|\bV\s?(?:CC|DD|S|IN|EE)\b\s*=|over\s+(?:the\s+)?(?:junction|operating|recommended|full))",
    "i")
HEADING_RE = rx(r"^.*(?:ELECTRICAL CHARACTERISTICS|SPECIFICATIONS|RECOMMENDED OPERATING CONDITIONS)(?:\s*\(continued\))?\s*")
CONDITION_START_RE = rx(
    r"over\s+(?:the\s+)?(?:junction|operating|recommended|full)|±\s*V\s?S\s*=|\b[TV]\s?[A-Z]{1,6}\s*=|\bV\s?(?:CC|DD|S|IN|EE)\b\s*=",
    "i")
GRAPH_HEADING_RE = rx(r"typical\s+(?:performance\s+|operating\s+)?characteristics(?:\s*\(continued\))?\W*$", "i")
GRAPH_ANYWHERE_RE = rx(r"\btypical\s+(?:performance\s+|operating\s+)?characteristics\b", "i")
MIN_TYP_MAX_RE = rx(r"\|\s*(?:min|typ|max)\b|\b(?:min|typ|max)\s*\|", "i")
UNIT_CELL_RE = rx(
    r"\|\s*(?:mV|µV|μV|V|kV|mA|µA|μA|nA|pA|A|mW|W|dB|dBm|GHz|MHz|kHz|Hz|ns|µs|μs|ms|s|°C|°C\/W|Ω|kΩ|MΩ|pF|nF|%|ppm|V\/µs|V\/μs|V\/mV|bits?|LSB)\s*(?=\||\s|$)")


def _search_index(pattern, s: str) -> int:
    m = pattern.search(s) if not isinstance(pattern, str) else rx(pattern).search(s)
    return m.start() if m else -1


def _chunk_body(text: str = "") -> str:
    """Chunk text without its "[Part datasheet | MFR | Section | p. 3]" header."""
    flat = replace(str(text or ""), r"\s+", " ", "g")
    return replace(flat, r"^\[[^\]]*\]\s*", "")


def _is_spec_table(body: str = "", is_table: bool = False) -> bool:
    return bool(MIN_TYP_MAX_RE.search(body)) or (is_table and bool(UNIT_CELL_RE.search(body)))


def table_condition_sentences(text: str = "") -> list[dict]:
    """Condition sentences in a chunk body, with their position."""
    flat = replace(str(text or ""), r"\s+", " ", "g")
    out = []
    for m in match_all(UNLESS_RE, flat):
        before = flat[max(0, m.start() - 360):m.start()]
        cuts = [i for i in (before.rfind(". "), before.rfind("] "), before.rfind(" | "), before.rfind("Table ")) if i >= 0]
        s = replace(before[max(cuts) if cuts else 0:], r"^(?:\.|\]|\||Table\s+\d+\.?)\s*", "")
        s = replace(s, HEADING_RE, "")
        start_at = _search_index(CONDITION_START_RE, s)
        if start_at < 0:
            continue
        if GRAPH_HEADING_RE.search(s[:start_at]) or GRAPH_ANYWHERE_RE.search(s):
            continue
        s = f"{s[start_at:]}{m.group(0)}".strip()
        if not CONDITION_SYMBOL_RE.search(s):
            continue
        out.append({"index": m.start(), "text": s[-260:]})
    return out


def _meta(r: dict) -> dict:
    return r.get("metadata") or {}


def _chunk_index(r: dict) -> float:
    v = _meta(r).get("chunkIndex")
    return 0 if v is None else v


def table_conditions_by_chunk(rows: list[dict]) -> dict[str, str]:
    """chunk_id → condition text, for the spec-table chunks of ONE document
    (load_document_rows_milvus shape). No condition is better than a wrong one."""
    sorted_rows = sorted(rows or [], key=_chunk_index)
    info = []
    for r in sorted_rows:
        body = _chunk_body(r.get("text"))
        conditions = table_condition_sentences(body)
        page = num_or(_meta(r).get("page"), 0)
        page_end = max(page, num_or(_meta(r).get("pageEnd"), page))
        table_at = _search_index(rx(r"\bTable\s+\d+[.:]"), body)
        start = table_at if table_at >= 0 else body.find("|")
        own = [c for c in conditions if start < 0 or c["index"] < start + 40]
        info.append({"r": r, "body": body, "conditions": conditions, "page": page, "pageEnd": page_end, "own": own,
                     "tableAt": table_at, "spec": _is_spec_table(body, bool(_meta(r).get("isTable")))})

    by_page: dict[float, list[str]] = {}

    def add(pg, text):
        lst = by_page.setdefault(pg, [])
        if text not in lst:
            lst.append(text)

    trailing = []
    for x in info:
        if not x["conditions"]:
            continue
        pages = x["pageEnd"] - x["page"] + 1
        last_row = x["body"].rfind("|")
        if pages > 1 and len(x["conditions"]) == pages:
            for k, c in enumerate(x["conditions"]):
                add(x["page"] + k, c["text"])
        elif pages > 1:
            for c in x["conditions"]:
                add(x["pageEnd"] if c["index"] > last_row else x["page"], c["text"])
        else:
            for c in x["conditions"]:
                if last_row >= 0 and c["index"] > last_row:
                    trailing.append({"page": x["page"], "text": c["text"]})
                else:
                    add(x["page"], c["text"])
    own_before = {pg: len(lst) for pg, lst in by_page.items()}
    for t in trailing:
        add(t["page"] if own_before.get(t["page"] + 1) and not own_before.get(t["page"]) else t["page"] + 1, t["text"])

    def page_condition(pg):
        lst = by_page.get(pg)
        return lst[0] if lst and len(lst) == 1 else None

    out: dict[str, str] = {}
    prev = None
    heading = None

    def headings_before_rows(x):
        first_row = x["body"].find("|")
        return [c for c in x["conditions"] if first_row < 0 or c["index"] < first_row]

    heading_chunks_by_page: dict[float, int] = {}
    for x in info:
        if not headings_before_rows(x):
            continue
        heading_chunks_by_page[x["pageEnd"]] = heading_chunks_by_page.get(x["pageEnd"], 0) + 1

    def note_heading(x):
        nonlocal heading
        before = headings_before_rows(x)
        if before:
            texts = []
            for c in before:
                if c["text"] not in texts:
                    texts.append(c["text"])
            heading = {"text": "; ".join(texts), "page": x["pageEnd"]}

    for x in info:
        if not x["spec"]:
            note_heading(x)
            if prev and x["page"] > prev["page"] + 1:
                prev = None
            continue
        note_heading(x)
        cond = x["own"][-1]["text"] if x["own"] else None
        if not cond and x["pageEnd"] > x["page"] and page_condition(x["page"]):
            lst = []
            pg = x["page"]
            while pg <= x["pageEnd"]:
                c = page_condition(pg)
                if c:
                    lst.append((pg, c))
                pg += 1
            cond = lst[0][1] if len({c for _, c in lst}) == 1 else "; ".join(f"p.{_n(pg)}: {c}" for pg, c in lst)
        if not cond:
            cond = page_condition(x["page"])
        if not cond and heading_chunks_by_page.get(x["page"], 0) > 1 and heading and heading["page"] == x["page"]:
            cond = heading["text"]
        if not cond and prev and x["tableAt"] < 0 and x["page"] - prev["page"] <= 1:
            cond = prev["text"]
        if cond:
            out[x["r"].get("chunk_id")] = cond
            prev = {"text": cond, "page": x["pageEnd"]}
        else:
            prev = None
    return out


def _n(v: float) -> str:
    return str(int(v)) if float(v).is_integer() else str(v)


def with_table_condition_text(text: str = "", condition: str = "") -> str:
    """Put the table condition right after the chunk header, unless the chunk already opens with it."""
    t = str(text or "")
    cond = str(condition or "").strip()
    if not cond:
        return t
    if cond[:40] in _chunk_body(t)[:400]:
        return t
    header = search(r"^\s*\[[^\]]*\]\s*", t)
    label = f"(Table conditions: {cond}.) "
    return f"{header.group(0)}{label}{t[len(header.group(0)):]}" if header else f"{label}{t}"


COLUMN_NAME_RE = rx(r"^(min|typ|max)(?:imum|ical)?\.?(?:\s*\((?:note|notes?)\s*[\d, ]+\))?\s*\*?$", "i")
GROUP_SKIP_RE = rx(r"^(?:parameter|symbol|conditions?|units?|test conditions?|description|\d.*)$", "i")


def _split_cells(line: str) -> list[str]:
    return [c.strip() for c in line.split("|")]


def _dual_limit(cell: str, name: str) -> str:
    """A Min / Max cell holding two limits ("150 200"): the first is the 25 °C limit, the second the limit over the
    full operating temperature range (datasheets print the latter in bold typeface). Typ cells are left alone."""
    if name not in ("Min", "Max"):
        return ""
    m = search(r"^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$", str(cell or "").strip())
    if not m:
        return ""
    a, b = float(m.group(1)), float(m.group(2))
    wider = b >= a if name == "Max" else b <= a
    if not wider or a == b:
        return ""
    return f"{m.group(1)} at 25 °C / {m.group(2)} over the full temperature range"


def label_table_columns(text: str = "") -> str:
    """Spell out which column each number of a pipe-table row sits in: "[Min —, Typ 10, Max 40 mA]"."""
    text = str(text or "")
    lines = text.split("\n")
    if len(lines) < 2 or not test(r"\b(?:min|typ|max)", text, "i"):
        return text
    header = None
    out = []
    for i, line in enumerate(lines):
        if "|" not in line:
            out.append(line)
            continue
        cells = _split_cells(line)
        named = []
        for k, c in enumerate(cells):
            grouped = search(r"^(.+?)\s+-\s+(min|typ|max)(?:imum|ical)?\.?$", c, "i")
            if grouped:
                bare = grouped.group(2)
            elif COLUMN_NAME_RE.search(c):
                bare = COLUMN_NAME_RE.search(c).group(1)
            else:
                bare = None
            if not bare:
                continue
            named.append({"k": k, "name": bare[0].upper() + bare[1:].lower(),
                          "group": grouped.group(1).strip() if grouped else ""})
        if any(len(c) <= 30 and test(r"(?:^|-\s*)(?:min|typ|max)\w*\.?\s+(?:min|typ|max)\w*\.?$", c, "i") for c in cells):
            header = None
            out.append(line)
            continue
        if len(named) >= 2:
            unit = next((k for k, c in enumerate(cells) if test(r"^units?$", c, "i")), -1)
            sets: list[list[dict]] = []
            for n in named:
                last = sets[-1] if sets else None
                if not last or any(s["name"] == n["name"] for s in last) or (n["group"] and last[0]["group"] and n["group"] != last[0]["group"]):
                    sets.append([])
                sets[-1].append(n)
            groups: list[str] = []
            if len(sets) > 1 and all(s[0]["group"] for s in sets):
                groups = [s[0]["group"] for s in sets]
            elif len(sets) > 1:
                prev = [c for c in _split_cells(lines[i - 1] if i - 1 >= 0 else "")
                        if c and not GROUP_SKIP_RE.search(c) and not COLUMN_NAME_RE.search(c)]
                groups = prev if len(prev) == len(sets) else [f"set {s + 1}" for s in range(len(sets))]
            header = {"count": len(cells), "sets": sets, "unit": unit, "groups": groups}
            out.append(line)
            continue
        if header and 3 <= len(cells) < header["count"] and header["unit"] == header["count"] - 1:
            if test(r"^[^\d\s|=;]{1,6}$", cells[-1]) and not test(r"^[-−–—]+$", cells[-1]):
                # continuation row ("resistance | VGS=4.5V… | - | - | 18 | mΩ") lost its leading Symbol / Parameter
                # cells: the values sit right-aligned under Min / Typ / Max / Unit
                cells = [""] * (header["count"] - len(cells)) + cells
            elif len(cells) == header["count"] - 1:
                cells = [*cells, ""]  # the row dropped its trailing (empty) unit cell
            elif (len(cells) >= header["count"] - 3 and test(r"^[-+±]?\d[\d.,]*$", cells[-1])
                  and not test(r"^[-+±]?\d", cells[0])):
                # "Total Gate Charge | QG(TOT) | | | | 8.4": its trailing empty Max / Unit cells were trimmed,
                # so the cells stay left-aligned under the header
                cells = [*cells, *[""] * (header["count"] - len(cells))]
        if not header or len(cells) != header["count"]:
            out.append(line)
            continue
        value_cells = [cells[n["k"]] for s in header["sets"] for n in s]
        spread = False
        for s in header["sets"]:
            vals = [cells[n["k"]] for n in s if cells[n["k"]]]
            if len(vals) >= 2 and len(set(vals)) == 1:
                spread = True
                break
        if spread or not any(test(r"\d", v) for v in value_cells):
            out.append(line)
            continue
        unit = cells[header["unit"]] if header["unit"] >= 0 else ""
        parts = []
        for si, s in enumerate(header["sets"]):
            body = ", ".join(f"{n['name']} {_dual_limit(cells[n['k']], n['name']) or cells[n['k']] or '—'}" for n in s)
            parts.append(f"{header['groups'][si]}: {body}" if header["groups"] else body)
        label = "; ".join(parts)
        # "ISET Source Current | 7.0 | 13 | 18 | A", "Quiescent Current | 0.5 | 0.9 | A": the PDF text lost the µ sign
        lost_mu = (unit == "A" and test(r"\b(?:quiescent|bias|leakage|standby|shutdown|ground|supply|pull[\s-]?(?:up|down)|set|source|sink|input|operating)\s+current\b|\bI\s?SET\b", line, "i")
                   and not test(r"\b(?:short|output|drain|forward|surge|peak|pulsed|continuous|load|limit|driver|collector)\b", line, "i"))
        out.append(f"{line} [{label}{' µA - the µ sign is lost in the PDF text, read A as µA' if lost_mu else (' ' + unit if unit else '')}]")
    return "\n".join(out)


SUPPLY_VALUE_RE = rx(r"(±\s*)?(\d+(?:\.\d+)?)\s*V\b", "g")


def _parse_supply_values(segment: str = "") -> list[dict]:
    s = str(segment or "")
    rng = search(r"(\d+(?:\.\d+)?)\s*V?\s*(?:to|–|-|…)\s*(\d+(?:\.\d+)?)\s*V\b", s, "i")
    if rng:
        return [{"pm": False, "lo": float(rng.group(1)), "hi": float(rng.group(2))}]
    return [{"pm": bool(m.group(1)), "value": float(m.group(2))} for m in match_all(SUPPLY_VALUE_RE, s)]


_SUPPLY_PATTERNS = [
    rx(r"\b(?:single|dual|split)\s+(±\s*)?(\d+(?:\.\d+)?)\s*V\b", "gi"),
    rx(r"(±\s*)?(\d+(?:\.\d+)?)\s*V\s+(?:single[-\s]|dual[-\s]|split[-\s])?(?:supply|supplies|rails?|operation)\b", "gi"),
    rx(r"\b(?:V\s?S|V\s?CC|V\s?DD|V\+|supply(?:\s+voltage)?)\s*(?:=|of|is)\s*(±\s*)?(\d+(?:\.\d+)?)\s*V\b", "gi"),
    rx(r"\b(?:on|from|at)\s+(?:a\s+|the\s+)?(±\s*)?(\d+(?:\.\d+)?)\s*V\b(?!\s*(?:logic|input|output|signal|pin|gate|drive|swing|step|across|on\s+the))", "gi"),
]


def question_supply_voltages(question: str = "") -> list[dict]:
    """Supply voltages a question asks about ("single 5 V supply", "±15 V", "VDD = 3.3 V")."""
    q = replace(str(question or ""), r"\s+", " ", "g")
    out: list[dict] = []
    for p in _SUPPLY_PATTERNS:
        for m in p.finditer(q):
            value = num(m.group(2))
            pm = bool(m.group(1))
            if value == value and 0 < value <= 100 and not any(o["pm"] == pm and o["value"] == value for o in out):
                out.append({"pm": pm, "value": value})
    return out


def condition_supply_values(condition: str = "") -> list[dict]:
    """Supply values a table condition names ("VS = ±15 V", "VDD = 2.7 V to 5.5 V")."""
    c = replace(str(condition or ""), r"\s+", " ", "g")
    out = []
    for m in match_all(r"(±\s*)?\bV\s?(?:S|CC|DD|\+)(?![A-Za-z])\s*=\s*([^,;]{1,40})", c, "g"):
        for v in _parse_supply_values(m.group(2)):
            out.append({**v, "pm": True} if m.group(1) and v.get("value") is not None else v)
    return out


def table_supply_match(condition: str = "", question_supplies: list | None = None, rows_text: str = "") -> str:
    """"match" / "mismatch" / "" for a table condition vs the supplies the question asks about."""
    qs = question_supplies or []
    if not qs:
        return ""
    table = condition_supply_values(condition)
    if not table:
        return ""
    if all(not t["pm"] for t in table) and single_supply_rows_contradict(rows_text):
        return "mismatch"

    def hit(q, t):
        if t.get("lo") is not None:
            return not q["pm"] and t["lo"] - 1e-6 <= q["value"] <= t["hi"] + 1e-6
        return t["pm"] == q["pm"] and abs(t["value"] - q["value"]) < 0.051

    return "match" if any(hit(q, t) for q in qs for t in table) else "mismatch"


def _fmt_v(v: float) -> str:
    return _n(v)


def with_supply_mismatch_note(text: str = "", condition: str = "", question_supplies: list | None = None) -> str:
    """Tell the writer, inside the chunk, that a table is for another supply than the one asked."""
    qs = question_supplies or []
    asked = " / ".join(f"{'±' if s['pm'] else ''}{_fmt_v(s['value'])} V" for s in qs)
    named = condition_supply_values(condition)
    same_as_asked = bool(named) and all(
        any(t.get("value") is not None and abs(t["value"] - q["value"]) < 0.051 for q in qs) for t in named)
    t = str(text or "")
    if same_as_asked:
        at0 = t.find("(Table conditions:")
        end0 = -1 if at0 < 0 else t.find(".) ", at0)
        warn = (f'(Despite its heading, this table is a split ± supply table - its rows have limits below ground, '
                f'so the PDF text lost a "±". It is NOT the single {asked} supply asked about - do not quote these '
                f"limits for it; use the single-supply table.) ")
        return t if end0 < 0 else f"{t[:end0 + 3]}{warn}{t[end0 + 3:]}"
    m = search(r"(±\s*)?\bV\s?(?:S|CC|DD|\+)(?![A-Za-z])\s*=\s*[^,;]{1,40}", str(condition))
    what = m.group(0).strip() if m and m.group(0).strip() else "another supply"
    note = f"(These limits are for {what}, NOT the {asked} supply asked about - do not quote them for it.) "
    at = t.find("(Table conditions:")
    if at < 0:
        return t
    end = t.find(".) ", at)
    return t if end < 0 else f"{t[:end + 3]}{note}{t[end + 3:]}"


# Symbol-font glyphs the PDF text layer left in the Private Use Area (U+F0xx).
SYMBOL_FONT_PUA = {
    "": "µ", "": "°", "": "±", "": "Ω", "": "≤", "": "≥",
    "": "−", "": "×", "": "÷", "": "Δ", "": "θ", "": "α",
    "": "β", "": "π", "": "σ", "": "τ", "": "η", "": "λ",
    "": "φ", "": "ρ", "": "ε", "": "→", "": "≈", "": "≠",
    "": " ",
}
_PUA_RE = rx(r"[-]", "g")


def fix_symbol_font_glyphs(text: str = "") -> str:
    t = str(text or "")
    return replace(t, _PUA_RE, lambda m: SYMBOL_FONT_PUA.get(m.group(0), ""), "g") if _PUA_RE.search(t) else t


def fix_table_units(text: str = "") -> str:
    """Units the PDF text layer got wrong ("∞C" → °C, "£" → ≤, "m" for µ under an nA parent row)."""
    t = fix_symbol_font_glyphs(text)
    if test(r"\d\s*∞\s*C|∞C\s*£|£\s*T[AJ]", t):
        t = replace(replace(t, r"∞\s*C", "°C", "g"), r"\s£\s", " ≤ ", "g")
    if "|" not in t:
        return t
    parent_prefix = None
    parent_base = None
    out = []
    for line in t.split("\n"):
        if "|" not in line:
            out.append(line)
            continue
        cells = _split_cells(line)
        idxs = [i for i, c in enumerate(cells) if c]
        if not idxs:
            out.append(line)
            continue
        last_idx = idxs[-1]
        unit = search(r"^([pnµμm]?)([AVWs])$", cells[last_idx])
        if cells[0]:
            parent_prefix = unit.group(1) if unit else None
            parent_base = unit.group(2) if unit else None
            out.append(line)
            continue
        if unit and unit.group(1) == "m" and unit.group(2) == parent_base and parent_prefix in ("n", "p"):
            at = line.rfind(cells[last_idx])
            out.append(f"{line[:at]}µ{unit.group(2)}{line[at + len(cells[last_idx]):]}")
            continue
        out.append(line)
    return "\n".join(out)


def single_supply_rows_contradict(rows_text: str = "") -> bool:
    """Table rows with a voltage limit of -1 V or lower ("Input Voltage Range | | –11 | | 11 | V")."""
    for line in str(rows_text or "").split("\n"):
        if "|" not in line:
            continue
        cells = [c for c in _split_cells(line) if c]
        if not cells or cells[-1] != "V":
            continue
        if test(r"abs|maximum\s+rating", line, "i"):
            continue
        for c in cells:
            if test(r"^[-–−]\s?\d+(?:\.\d+)?$", c) and num(replace(c, r"^[-–−]\s?", "")) >= 1:
                return True
    return False


def _part_key_of(s) -> str:
    return replace(str(s or "").upper(), r"[^A-Z0-9]", "", "g")


def _looks_like_part_cell(c) -> bool:
    s = replace(str(c or "").strip(), r"\s*\d\)$", "")
    return test(r"^[A-Z0-9][A-Z0-9-]{4,}$", s, "i") and test(r"\d", s) and test(r"[A-Z]", s, "i")


def annotate_merged_part_rows(text: str = "", part: str = "") -> str:
    """Name the values the asked part's blank (vertically merged) cells carry in adjacent rows."""
    key = _part_key_of(part)
    t = str(text or "")
    if len(key) < 5 or "|" not in t:
        return t
    lines = t.split("\n")
    changed = False
    for i in range(len(lines)):
        cells = _split_cells(lines[i])
        first = _part_key_of(replace(cells[0], r"\s*\d\)$", ""))
        if len(first) < 5 or not key.startswith(first) or not _looks_like_part_cell(cells[0]):
            continue
        header = None
        h = i - 1
        while h >= 0 and h >= i - 6:
            hc = _split_cells(lines[h])
            if "|" in lines[h] and not _looks_like_part_cell(hc[0]) and len(hc) >= 3:
                header = hc
                break
            h -= 1
        if not header:
            continue
        width = len(header)
        filled = []

        def nearest(j, step):
            k, n = i + step, 0
            while 0 <= k < len(lines) and n < 3:
                if "|" not in lines[k]:
                    return ""
                kc = _split_cells(lines[k])
                if not _looks_like_part_cell(kc[0]):
                    return ""
                v = kc[j] if j < len(kc) else ""
                if v.strip():
                    return v.strip()
                k += step
                n += 1
            return ""

        for j in range(1, width):
            if (cells[j] if j < len(cells) else "").strip():
                continue
            below = nearest(j, 1)
            above = nearest(j, -1)
            name = header[j] or f"column {j + 1}"
            if below and above and below != above:
                filled.append(f"{name}: {above} (row above) or {below} (row below)")
            elif below or above:
                filled.append(f"{name}: {below or above}")
        if filled:
            lines[i] += f"\n({cells[0]} row has merged cells; its group prints them in adjacent rows - {'; '.join(filled)})"
            changed = True
    return "\n".join(lines) if changed else t


STACK_NUM = rx(r"^(?:[-–−+±]?\(?[-–−+±]?\d[\d.,]*\)?%?|[-–—])$")
STACK_UNIT = rx(r"^[pnµμumkMG]?(?:V|A|W|Ω|Hz|s|F|H|dB|dBm|°C|%|V\/V|V\/µs|V\/mV|A\/µs|°C\/W)(?:ac|dc|rms|p-p)?$", "i")
STACK_PART = rx(r"^(?=[A-Z0-9-]*[A-Z])(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{2,}$")


def _token_class(t: str) -> str:
    if STACK_NUM.search(t):
        return "num"
    if STACK_UNIT.search(t):
        return "unit"
    if STACK_PART.search(t):
        return "part"
    return "mark" if t == "l" else ""


def _atomic_tokens(cell) -> list[str] | None:
    """Single values of a cell, one class per cell; a number keeps its unit ("4 W")."""
    raw = [x for x in rx(r"\s+").split(str(cell or "").strip()) if x]
    toks: list[dict] = []
    for t in raw:
        if toks and _token_class(t) == "unit" and _token_class(toks[-1]["v"]) == "num" and not test(r"^[-–—]$", toks[-1]["v"]):
            toks[-1]["v"] += f" {t}"
            toks[-1]["c"] = "num"
        else:
            toks.append({"v": t, "c": _token_class(t)})
    if not toks or any(not t["c"] for t in toks) or len({t["c"] for t in toks}) > 1:
        return None
    return [t["v"] for t in toks]


def _is_number_token(v: str) -> bool:
    return bool(STACK_NUM.search(str(v).split(" ")[0])) and test(r"\d", v)


def _split_text_cell(cell, n: int) -> list[str] | None:
    c = str(cell or "").strip()
    groups = [g for g in match_all(r"\([^()]*\)", c, "g") if not test(r"^\(\s*notes?\b", g.group(0), "i")]
    if len(groups) == n and all(i == 0 or not c[groups[i - 1].end():g.start()].strip() for i, g in enumerate(groups)):
        head = c[:groups[0].start()].strip()
        return [f"{head + ' ' if head else ''}{g.group(0)}" for g in groups]
    lead = search(r"^([A-Za-z][A-Za-z0-9()+,-]{0,12})\s*=", c)
    if lead:
        starts = [m.start() for m in match_all(rf"(?:^|\s){escape(lead.group(1))}\s*=", c, "g")]
        if len(starts) == n:
            return [replace(c[s:(starts[i + 1] if i + 1 < len(starts) else len(c))].strip(), r",$", "")
                    for i, s in enumerate(starts)]
    return None


def unstack_table_rows(text: str = "") -> str:
    """Split stacked sub-rows (several printed rows merged into one extracted row) back apart."""
    t = str(text or "")
    if "|" not in t:
        return t
    changed = False
    out = []
    for line in t.split("\n"):
        if "|" not in line:
            out.append(line)
            continue
        cells = _split_cells(line)
        toks = [_atomic_tokens(c) for c in cells]
        counts: dict[int, int] = {}
        for tk in toks:
            if tk and len(tk) >= 2:
                counts[len(tk)] = counts.get(len(tk), 0) + 1
        cands = sorted([(ln, k) for ln, k in counts.items() if k >= 2], key=lambda e: (-e[1], -e[0]))
        n = cands[0][0] if cands else None
        stacked = [tk for tk in toks if tk is not None and len(tk) == n]
        numeric_stack = bool(n) and any(any(_is_number_token(v) for v in tk) for tk in stacked)
        footnotes = bool(n) and any(all(test(r"^\d$", v) for v in tk[1:]) and not test(r"^\d$", tk[0]) for tk in stacked)
        first = next((c for c in cells if c), None)
        labelled = bool(first) and _atomic_tokens(first) is None and test(r"[A-Za-z]{3,}", first)
        if not n or n > 8 or not numeric_stack or footnotes or not labelled or any(
                tk is not None and len(tk) != n and len(tk) != 1 for tk in toks):
            out.append(line)
            continue
        rows: list[list[str]] = [[] for _ in range(n)]
        for k, c in enumerate(cells):
            tk = toks[k]
            if tk is not None and len(tk) == n:
                parts = tk
            elif tk is not None:
                parts = [tk[0]] + [""] * (n - 1) if _is_number_token(tk[0]) else [tk[0]] * n
            else:
                parts = (c and _split_text_cell(c, n)) or [c] * n
            for i, p in enumerate(parts):
                rows[i].append(p)
        for r in rows:
            out.append(replace(" | ".join(r), r"^ \| ", "| ").strip())
        changed = True
    return "\n".join(out) if changed else t


def _is_value_cell(c: str) -> bool:
    return test(r"^[-–−+±<>≤≥]?\s*\d", c) or test(r"^[-–—]{2,}$", c)


def _row_label(line: str = "") -> str:
    cells = _split_cells(line)
    at = next((i for i, c in enumerate(cells) if _is_value_cell(c)), -1)
    if at <= 0:
        return ""
    return replace(" ".join(c for c in cells[:at] if c), r"\s+", " ", "g").strip()


def continuation_labels(rows: list[dict]) -> dict[str, str]:
    """chunk_id → label of the row a chunk's first, unlabelled table row continues."""
    sorted_rows = sorted(rows or [], key=_chunk_index)
    out: dict[str, str] = {}
    for i in range(1, len(sorted_rows)):
        body = replace(str(sorted_rows[i].get("text") or ""), r"^\s*\[[^\]\n]*\]\s*", "")
        first = next((l for l in body.split("\n") if "|" in l and any(_is_value_cell(c) for c in _split_cells(l))), None)
        if not first or _row_label(first) or not test(r"^\s*\|", first):
            continue
        if not any(test(r"^[-–−+±<>≤≥]?\s*\d", c) for c in _split_cells(first)):
            continue
        prev = sorted_rows[i - 1]
        pm = _meta(prev)
        if num_or(_meta(sorted_rows[i]).get("page"), 0) - num_or(pm.get("pageEnd") or pm.get("page"), 0) > 1:
            continue
        last = (str(prev.get("text") or "").rstrip().split("\n") or [""])[-1]
        label = _row_label(last) if "|" in last else ""
        if not label or label.startswith("[") or not test(r"[A-Za-z]{2,}", label):
            continue
        if abs(len(_split_cells(last)) - len(_split_cells(first))) > 2:
            continue
        out[sorted_rows[i].get("chunk_id")] = label[:80]
    return out


def _min_typ_max_header(line: str) -> bool:
    return "|" in line and sum(1 for c in _split_cells(line) if COLUMN_NAME_RE.search(c)) >= 2


def continuation_headers(rows: list[dict]) -> dict[str, str]:
    """chunk_id → the Min/Typ/Max header line of the table a header-less chunk continues (from the chunk before)."""
    sorted_rows = sorted(rows or [], key=_chunk_index)
    out: dict[str, str] = {}
    for i in range(1, len(sorted_rows)):
        lines = str(sorted_rows[i].get("text") or "").split("\n")
        first = next((l for l in lines if test(r"^\s*\|", l) or ("|" in l and any(_is_value_cell(c) for c in _split_cells(l)))), None)
        if not first or any(_min_typ_max_header(l) for l in lines):
            continue
        for j in range(i - 1, max(-1, i - 4), -1):
            prev = sorted_rows[j]
            if num_or(_meta(sorted_rows[i]).get("page"), 0) - num_or(_meta(prev).get("pageEnd") or _meta(prev).get("page"), 0) > 1:
                break
            head = next((l for l in reversed(str(prev.get("text") or "").split("\n")) if _min_typ_max_header(l)), None)
            if head:
                if 0 <= len(_split_cells(head)) - len(_split_cells(first)) <= 1:
                    out[sorted_rows[i].get("chunk_id")] = head.strip()
                break
    return out


def with_continuation_header(text: str = "", header: str = "") -> str:
    """Re-insert the carried table header above the chunk's first table row so its columns get Min/Typ/Max labels."""
    if not header:
        return str(text or "")
    lines = str(text or "").split("\n")
    i = next((k for k, l in enumerate(lines) if "|" in l and any(_is_value_cell(c) for c in _split_cells(l))), -1)
    if i < 0:
        return "\n".join(lines)
    return "\n".join([*lines[:i], "(table header continued from the previous chunk)", header, *lines[i:]])


def with_continuation_label(text: str = "", label: str = "") -> str:
    """Put the carried-over parameter name into the chunk's first, unlabelled row."""
    if not label:
        return str(text or "")
    lines = str(text or "").split("\n")
    i = next((k for k, l in enumerate(lines) if test(r"^\s*\|", l) and any(_is_value_cell(c) for c in _split_cells(l))), -1)
    if i < 0:
        return "\n".join(lines)
    lines[i] = f"{label} (continued from the row before){replace(lines[i], r'^\s*', ' ')}"
    return "\n".join(lines)


CARRIED_KEY_RE = rx(r"^(?:V(?:CC|DD|S|IN|DRIVE|\+)|AVCC|DVDD|T[AJ])$", "i")
ASSIGN_RE = rx(r"\b([A-Z][A-Za-z0-9+]*(?:\([A-Za-z0-9]+\))?)\s*=\s*([-−+±]?\d[\d.,]*\s*[a-zA-Zµμ°]*)", "g")


def _assignments(cell: str = "") -> list[dict]:
    return [{"key": replace(m.group(1), r"[()]", "", "g"), "text": m.group(0).strip()} for m in ASSIGN_RE.finditer(str(cell))]


def carry_row_conditions(text: str = "") -> str:
    """A sub-row that drops a supply / temperature key the row above stated gets
    "[condition carried from row above: VCC = 15V]"."""
    lines = str(text or "").split("\n")
    prev = None
    out = []
    for line in lines:
        if "|" not in line:
            prev = None
            out.append(line)
            continue
        cells = _split_cells(line)
        col = next((i for i, c in enumerate(cells) if _assignments(c)), -1)
        if col < 0:
            # Blank-condition sub-row ("| | | 2.7 | 2.7 | 2.2 |") under a row that stated its condition: same condition.
            if (prev and prev.get("cond") and prev["col"] < len(cells) and not any(cells[: prev["col"] + 1])
                    and any(_is_value_cell(c) for c in cells[prev["col"] + 1:])):
                out.append(f"{line} [condition carried from row above: {prev['cond']}]")
                continue
            prev = None
            out.append(line)
            continue
        own = _assignments(cells[col])
        param = next((c for c in cells[:col] if c), "")
        result = line
        if prev and prev["col"] == col and (not param or param == prev["param"]):
            own_keys = {a["key"].upper() for a in own}
            missing = [a for a in prev["carried"] if a["key"].upper() not in own_keys]
            if missing:
                result = f"{line} [condition carried from row above: {', '.join(a['text'] for a in missing)}]"
            keep = [a for a in own + missing if CARRIED_KEY_RE.search(a["key"])]
            prev = {"col": col, "param": param or prev["param"], "carried": keep, "cond": cells[col]}
            out.append(result)
            continue
        prev = {"col": col, "param": param, "carried": [a for a in own if CARRIED_KEY_RE.search(a["key"])], "cond": cells[col]}
        out.append(result)
    return "\n".join(out)


NUMBER_CELL_RE = rx(r"^[-−+±]?\d[\d.,]*%?$")
DEFAULT_KEY_RE = rx(r"^(?:V(?:CC|DD|S|IN[+-]?|CM|DRIVE|IO|\+)|AVCC|DVDD|T[AJ])$", "i")
DEFAULT_ASSIGN_RE = rx(
    r"\b([A-Z][A-Za-z0-9+-]*?(?:\([A-Za-z0-9]+\))?)\s*=\s*([-−–+±]?\d[\d.,]*\s*[a-zA-Zµμ°]*(?:\s*to\s*[-−–+]?\d[\d.,]*\s*°?C)?)", "g")


def _has_number_cell(cells: list[str]) -> bool:
    return any(NUMBER_CELL_RE.search(replace(c, r"\s+", "", "g")) for c in cells)


def _carried_keys(cells: list[str]) -> list[dict]:
    out = []
    for c in cells:
        for m in DEFAULT_ASSIGN_RE.finditer(str(c)):
            a = {"key": replace(m.group(1), r"[()]", "", "g"), "text": m.group(0).strip()}
            if DEFAULT_KEY_RE.search(a["key"]):
                out.append(a)
    return out


def _row_param(cells: list[str]) -> str:
    return next((c for c in cells if c and not NUMBER_CELL_RE.search(replace(c, r"\s+", "", "g"))), "")


def mark_default_condition_rows(text: str = "", table_condition: str = "") -> str:
    """A row printed without a condition next to one with a condition is at the table default."""
    defaults = replace(str(table_condition or ""), r"\s+", " ", "g")
    defaults = replace(defaults, r"\s*\(?unless otherwise noted\)?\.?\s*$", "", "i").strip()[:200]
    lines = str(text or "").split("\n")
    info: list[dict | None] = []
    for line in lines:
        if "|" not in line:
            info.append(None)
            continue
        cells = _split_cells(line)
        keys = _carried_keys(cells)
        info.append({"cells": cells, "keys": keys, "any": bool(keys) or any(_assignments(c) for c in cells),
                     "num": _has_number_cell(cells)})
    out = []
    for i, line in enumerate(lines):
        me = info[i]
        if not me or me["any"] or not me["num"] or test(r"\[(?:condition carried|row states no condition)", line):
            out.append(line)
            continue
        param = _row_param(me["cells"])
        done = False
        for j in (i - 1, i + 1):
            nb = info[j] if 0 <= j < len(info) else None
            if not nb or not nb["keys"] or not nb["num"]:
                continue
            nb_param = _row_param(nb["cells"])
            same = not param or len(param) <= 4 or not nb_param or nb_param == param
            if not same:
                continue
            shown = ", ".join(a["text"] for a in nb["keys"])
            at = f"the table conditions apply ({defaults})" if defaults else "the table's default conditions apply"
            out.append(f"{line} [row states no condition of its own: {at}, not {shown} of the adjacent row]")
            done = True
            break
        if not done:
            out.append(line)
    return "\n".join(out)


_PKG_TYPE_RE = rx(
    r"^(?:[A-Z]*(?:SOIC|SOP|SSOP|TSSOP|HTSSOP|MSOP|QFN|VQFN|WQFN|DFN|SON|WSON|VSON|PDIP|DIP|SOT-?\d*|TO-?\d+\w*|BGA|LGA|LQFP|TQFP|QFP|PLCC|DPAK|D2PAK|SC-?\d+|CDIP|CFP|LCCC|CSP|WCSP|DSBGA))$",
    "i")


def orderable_package_note(part: str = "", evidence_text: str = "") -> str:
    """The asked ordering code's package, read from an orderable-device table row in the evidence."""
    mpn = str(part or "").strip()
    if not mpn or len(mpn) < 4:
        return ""
    lines = str(evidence_text or "").split("\n")
    row_re = rx(rf"^\s*{escape(mpn)}(?:\s*\(\d\))?\s*\|", "i")
    row = next((l for l in lines if row_re.search(l)), None)
    if not row:
        return ""

    def package_of(rc: list[str]):
        i = next((k for k, c in enumerate(rc) if k > 0 and _PKG_TYPE_RE.search(c)), -1)
        if i < 0:
            return None
        nxt = rc[i + 1] if i + 1 < len(rc) else ""
        nxt2 = rc[i + 2] if i + 2 < len(rc) else ""
        return {"type": rc[i], "code": nxt if test(r"^[A-Z]{1,4}$", nxt) else "",
                "pins": nxt2 if test(r"^\d{1,3}$", nxt2) else ""}

    own = package_of([c.strip() for c in row.split("|")])
    if not own:
        return ""
    pkg_type, drawing, pins = own["type"], own["code"], own["pins"]
    others: list[str] = []
    if drawing:
        stem = mpn[:4].upper()
        for l in lines:
            if l == row or "|" not in l:
                continue
            c = [x.strip() for x in l.split("|")]
            if c[0][:4].upper() != stem:
                continue
            p = package_of(c)
            if p and p["code"] and p["code"] != drawing and p["code"] not in others:
                others.append(p["code"])
    pkg = f"{pkg_type}{f' (package code {drawing})' if drawing else ''}{f', {pins} pins' if pins else ''}"
    if others:
        other_note = (f" Ratings, currents or thermal values the datasheet labels for the other package codes "
                      f"({', '.join(others)}) do NOT apply to {mpn}; use the figure stated for {drawing}"
                      f"{'' if drawing else ' this package'}.")
    else:
        other_note = f" When the datasheet states different ratings per package, use only the figure for {drawing or pkg_type}."
    return f"ASKED PART PACKAGE (from the datasheet's orderable-device table): {mpn} = {pkg}.{other_note}"


_FEATURE_TABLE_RE = rx(
    r"\b(?:functions?|features?|options?|comparison|variants?|device\s+family|power[\s-]good|enable|output\s+type)\b", "i")
_EMPTY_RE = rx(r"^(?:-|–|—|n\/?a|no|none|)$", "i")


def variant_feature_note(part: str = "", evidence_text: str = "") -> str:
    """Features the asked ordering variant lacks, from a device-comparison table in the evidence."""
    mpn = replace(str(part or "").strip().upper(), r"[^A-Z0-9-]", "", "g")
    sm = search(r"^[A-Z]{1,5}\d{2,6}", mpn)
    stem = sm.group(0) if sm else ""
    if not stem or len(stem) < 4:
        return ""
    missing: dict[str, list[str]] = {}
    mine = ""
    blocks = rx(r"\n(?![^\n]*\|)").split(str(evidence_text or ""))

    def label(c):
        return replace(replace(c[0].upper(), r"\(\d\)$", ""), r"[^A-Z0-9-]", "", "g")

    for b, block in enumerate(blocks):
        first_pipe = next((l for l in block.split("\n") if "|" in l), "")
        header = first_pipe + " " + str(blocks[b - 1] if b - 1 >= 0 else "")[-200:]
        if not _FEATURE_TABLE_RE.search(header):
            continue
        rows = [[c.strip() for c in l.split("|")] for l in block.split("\n") if "|" in l]
        rows = [c for c in rows if len(c) >= 2 and replace(c[0].upper(), r"[^A-Z0-9-]", "", "g").startswith(stem)]
        if len(rows) < 2:
            continue
        own_cands = sorted([c for c in rows if mpn.startswith(label(c)) and len(label(c)) > len(stem)],
                           key=lambda c: -len(label(c)))
        if not own_cands:
            continue
        own = own_cands[0]
        width = len(own)
        for k in range(1, width):
            if not _EMPTY_RE.search(own[k]):
                continue
            for c in rows:
                if c is own or len(c) != width:
                    continue
                v = c[k]
                if _EMPTY_RE.search(v) or not test(r"[a-z]{3,}", v) or test(r"\d", v):
                    continue
                lst = missing.setdefault(v, [])
                if c[0] not in lst:
                    lst.append(c[0])
        if missing:
            mine = own[0]
            break
    if not missing:
        return ""
    notes = [
        f'"{feature}" is listed only for {", ".join(owners)}; the {mine} row shows "-" → {part} does NOT have {feature}. '
        f"Do not describe that feature, its pin, thresholds or pull-up as available on {part}; say it lacks it, give what "
        f"that pin is on {part} if the pin table says, and name the variants that have it."
        for feature, owners in missing.items()
    ]
    return f"ASKED PART VARIANT (from the datasheet's device-comparison table): {part} = {mine}. {' '.join(notes)}"


def grade_sibling_note(part: str = "", evidence_text: str = "") -> str:
    """Grade / suffix siblings in the evidence (INA219A vs INA219B columns): which ones apply."""
    mpn = str(part or "").strip().upper()
    sm = search(r"^[A-Z]{1,5}\d{2,5}", mpn)
    stem = sm.group(0) if sm else ""
    if not stem or len(stem) < 4:
        return ""
    label_re = rx(rf"(?<![A-Z0-9]){stem}[A-Z]{{1,2}}\d?(?:-Q1)?(?![A-Z0-9])", "g")
    labels: list[str] = []
    for line in str(evidence_text or "").split("\n"):
        if "|" not in line:
            continue
        if test(r"\b(?:SOIC|SOP|SSOP|TSSOP|MSOP|PDIP|DIP|QFN|SON|SOT|TUBE|REEL|ACTIVE|OBSOLETE|NRND|NIPDAU)\b", line, "i"):
            continue
        found = list(dict.fromkeys(find_all(label_re, line.upper())))
        if len(found) < 2 and not test(r"\b(?:PARAMETER|TEST CONDITIONS?)\b|°\s?C|\d\s*(?:[pnuµμmk]?[VAW]|%|ppm)\b", line, "i"):
            continue
        cells = [x.strip() for c in line.upper().split("|") for x in c.replace(",", "/").split("/")]
        for f in found:
            if f in cells and f not in labels:
                labels.append(f)
    if not labels:
        return ""

    def is_mine(l):
        return mpn.startswith(l[:-3]) and test(r"Q1$", mpn) if l.endswith("-Q1") else mpn.startswith(l)

    mine_c = sorted([l for l in labels if is_mine(l)], key=lambda l: -len(l))
    mine = mine_c[0] if mine_c else ""
    others = [l for l in labels if l != mine and not (mine and mine.startswith(l))]
    if not others:
        return ""
    if mine:
        return (f"ASKED PART GRADE: {part} is the {mine} grade. In tables that give separate columns or rows for "
                f"{' / '.join([mine] + others)}, quote ONLY the {mine} values; the {' / '.join(others)} values belong "
                f"to a different grade and must not be given for {part}.")
    gm = search(rf"^{stem}([A-Z])", mpn)
    own = (f" Its ordering code makes it the {gm.group(1)} grade ({stem}{gm.group(1)}): rows marked "
           f"\"{gm.group(1)}-grade\" or \"{gm.group(1)} Grade\" are its own.") if gm else ""
    return (f"ASKED PART GRADE: {part} is none of {' / '.join(others)}: rows or columns labelled with those grade names "
            f"do NOT apply to {part}; use the unlabelled / base rows.{own}")


_REPEAT_WORD_RE = rx(r"(?<![A-Za-z])((?=[A-Za-z.()]{0,15}[a-z.])[A-Za-z][A-Za-z.()]{2,14}?)\1{1,3}(?![a-z])", "g")


def collapse_repeated_header_words(text: str = "") -> str:
    """"Min.Min.Min.Min." (overlaid text layers) → "Min." so the columns can be named."""
    return "\n".join(replace(line, _REPEAT_WORD_RE, "$1", "g") if "|" in line else line
                     for line in str(text or "").split("\n"))


def flag_min_above_typ(text: str = "") -> str:
    """Flag a labelled row whose Min is above its own Typ (a cell pulled from the row below)."""
    out = []
    for line in str(text or "").split("\n"):
        m = search(r"\[Min (-?\d+(?:\.\d+)?), Typ (-?\d+(?:\.\d+)?)(?:, Max [^\]]*?)?\s*([A-Za-zµΩ°%]{0,4})\]", line)
        if not m or float(m.group(2)) <= 0 or float(m.group(1)) <= float(m.group(2)):
            out.append(line)
            continue
        out.append(f"{line} [extraction check: Min {m.group(1)} is above the typical {m.group(2)} - a cell misplaced "
                   f"from another row; this row has no readable minimum]")
    return "\n".join(out)


_OP_ROW_RE = rx(
    r"\|\s*([A-Za-z][\w+\-/ ]{0,24}?)\s+(operating\s+)?(?:supply\s+|input\s+)?voltage(?:\s+range)?\s*\|[^[\n]{0,120}?\[Min\s+(-?[\d.]+),\s*(?:Typ\s+[^,\]]+,\s*)?Max\s+([\d.]+)\s*V\]",
    "gi")


def operating_range_note(part: str = "", evidence_text: str = "") -> str:
    """A wide "IN voltage range" row next to a narrower "IN operating voltage range" row."""
    rows = [{"name": replace(m.group(1).strip(), r"\s+", " ", "g"), "operating": bool(m.group(2)),
             "min": num(m.group(3)), "max": num(m.group(4))} for m in _OP_ROW_RE.finditer(str(evidence_text or ""))]
    notes = []
    seen: set[str] = set()
    for op in (r for r in rows if r["operating"]):
        wide = next((r for r in rows if not r["operating"] and r["name"].lower() == op["name"].lower() and r["max"] > op["max"]), None)
        key = f"{op['name']}|{op['max']}"
        if not wide or key in seen:
            continue
        seen.add(key)
        lo, hi, wlo, whi = _n(op["min"]), _n(op["max"]), _n(wide["min"]), _n(wide["max"])
        notes.append(
            f"OPERATING RANGE{f' ({part})' if part else ''}: {op['name']} operating voltage range {lo}–{hi} V. "
            f'The wider "{op["name"]} voltage range" row ({wlo}–{whi} V) is only what the pin tolerates: '
            f"the device works (charges, regulates, converts) only inside {lo}–{hi} V; between {hi} V and {whi} V "
            f'it does not operate normally (input protection acts) but is not damaged. Judge "can I run it at X V" against {lo}–{hi} V.'
        )
    return "\n".join(notes)

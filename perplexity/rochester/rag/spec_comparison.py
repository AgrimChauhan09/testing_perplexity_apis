"""Symbol-by-symbol spec comparison tables (port of server/rag/rochesterSpecComparison.js)."""
from __future__ import annotations

import functools
import json

from ..util.js import is_finite, num, num_str
from ..util.jsre import escape, find_all, replace, rx, search, split, test

COLUMN_NAMES = {
    "min": rx(r"^min(?:imum)?\.?$", "i"), "typ": rx(r"^typ(?:ical)?\.?$", "i"), "max": rx(r"^max(?:imum)?\.?$", "i"),
    "unit": rx(r"^units?$", "i"), "temp": rx(r"^(?:t\s*a|temp(?:erature)?)(?:\s*[†‡*])?$", "i"),
}


def _display_condition(condition: str, supply) -> str:
    clean = replace(condition, r"\bV(VDD)\s*=\s*(\d+(?:\.\d+)?\s*V),\s*DD\s*=\s*\2\b", "$1 = $2", "g")
    clean = replace(clean, r"\bRRS\s*=\s*(\d+(?:\.\d+)?)\s*=\s*\1(?=\s*Ω)", "RS = $1", "g")
    clean = replace(clean, r"(\bVO\s*=\s*\d+(?:\.\d+)?\s*V),O(?=\s+RS\b)", "$1,", "g")
    rep = search(r"^VDD\s*=\s*(\d+(?:\.\d+)?)\s*V,\s*", clean, "i")
    out = clean[len(rep.group(0)):] if rep and rep.group(1) == supply else clean
    return replace(out, r",\s*$", "")


def _matching_variant(row: dict, part: str) -> bool:
    v = search(r"\b([A-Z]+\d+)x([A-Z])\b", row["condition"], "i")
    return bool(v) and part.upper().startswith(v.group(1).upper()) and part.upper().endswith(v.group(2).upper())


def _table_row(cells) -> str:
    return "| " + " | ".join(str("" if c is None else c).replace("|", "&#124;") for c in cells) + " |"


def _render_supply_table(supply, records: list[dict]) -> str:
    pages = sorted({r["page"] for r in records if is_finite(r.get("page"))})
    source_pages = f" (PDF {'p.' if len(pages) == 1 else 'pp.'} {', '.join(num_str(p) for p in pages)})" if pages else ""
    heading = f"VDD = {supply} V" if supply else "Electrical characteristics"
    seen, rows, previous = set(), [], None
    for rec in records:
        condition = _display_condition(rec["condition"], supply)
        cells = [rec["symbol"], condition, rec.get("temp") or "—", *[v or "—" for v in rec["limits"]], rec.get("unit")]
        key = json.dumps(cells, ensure_ascii=False)
        if key in seen:
            continue
        seen.add(key)
        same = previous is not None and previous["symbol"] == rec["symbol"]
        cells[0] = "" if same else f"**{rec['symbol']}**"
        cells[1] = "" if same and previous["condition"] == condition else (condition or "—")
        rows.append(_table_row(cells))
        previous = {"symbol": rec["symbol"], "condition": condition}
    return "\n".join([f"### {heading}{source_pages}", "", "| Parameter | Test conditions | Temperature | MIN | TYP | MAX | Unit |",
                      "| --- | --- | --- | ---: | ---: | ---: | --- |", *rows])


def format_rochester_spec_comparison(query: str, part: str, evidence: list[dict]) -> str:
    if not test(r"\b(?:compare|comparison)\b", query, "i"):
        return ""
    symbols = [s_ for s_ in dict.fromkeys(find_all(r"\b[A-Z][A-Z_]{1,8}\b", query, "g")) if s_ not in ("MIN", "TYP", "MAX", "PDF")]
    if len(symbols) < 2:
        return ""
    matched: dict[str, list] = {s_: [] for s_ in symbols}
    sym_res = {s_: rx(rf"(?<![\p{{L}}\p{{N}}]){s_}(?![\p{{L}}\p{{N}}])", "u") for s_ in symbols}
    for hit in evidence:
        columns = None
        sm = search(r"\bV\s*DD\s*=\s*([\d.]+)\s*V\b", hit.get("section") or "", "i")
        supply = sm.group(1) if sm else None
        for line in hit["text"].split("\n"):
            hs = search(r"electrical characteristics.*?\bV\s*DD\s*=\s*([\d.]+)\s*V\b", line, "i")
            if hs:
                supply = hs.group(1)
            if " | " not in line:
                continue
            cells = split(line, r"\s*\|\s*")
            header = {k: next((i for i, c in enumerate(cells) if p.search(c)), -1) for k, p in COLUMN_NAMES.items()}
            if header["typ"] >= 0 and (header["min"] >= 0 or header["max"] >= 0) and header["unit"] >= 0:
                columns = {**header, "count": len(cells)}
                continue
            if not columns or len(cells) != columns["count"]:
                continue
            symbol = next((t for t in symbols if sym_res[t].search(cells[0])), None)
            if not symbol:
                continue

            def cell(i):
                return cells[i] if 0 <= i < len(cells) else None

            limits = [cell(columns[t]) or "" for t in ("min", "typ", "max")]
            if not any(test(r"\d", v) for v in limits):
                continue
            stops = [i for i in (columns["temp"], columns["min"], columns["typ"], columns["max"]) if i > 0]
            end = min(stops) if stops else len(cells)
            condition = " ".join(c for c in cells[1:end] if c)
            matched[symbol].append({"limits": limits, "condition": condition, "supply": supply, "page": hit.get("page"),
                                    "temp": cell(columns["temp"]), "unit": cell(columns["unit"])})
    if any(not rows for rows in matched.values()):
        return ""
    footnotes = list(dict.fromkeys(l for hit in evidence for l in hit["text"].split("\n") if test(r"^[†‡*]?\s*full range is\b", l, "i")))
    groups: dict = {}
    cls = {"both": [], "typical": [], "limits": []}
    for symbol, rows in matched.items():
        specific = [r for r in rows if _matching_variant(r, part)]
        effective = [r for r in rows if _matching_variant(r, part) or not any(v["supply"] == r["supply"] and v["temp"] == r["temp"] for v in specific)]
        typical = any(r["limits"][1] for r in effective)
        bounded = any(r["limits"][0] or r["limits"][2] for r in effective)
        cls["both" if typical and bounded else "typical" if typical else "limits"].append(symbol)
        by_cond: dict[str, list] = {}
        for r in effective:
            by_cond.setdefault(json.dumps([r["supply"], _display_condition(r["condition"], r["supply"])], ensure_ascii=False), []).append(r)
        for rs in by_cond.values():
            rs.sort(key=lambda r: int(test(r"^full range$", r["temp"] or "", "i")))
            for r in rs:
                groups.setdefault(r["supply"], []).append({**r, "symbol": symbol})
    summaries = [f"- **{label}** — {', '.join(names)}." for label, names in
                 (("Both typical and specified limits", cls["both"]), ("Typical only", cls["typical"]), ("Specified limits only", cls["limits"])) if names]

    def cmp(a, b):
        x = num(a[0]) if a[0] is not None else float("nan")
        y = num(b[0]) if b[0] is not None else float("nan")
        d = x - y
        return 0 if d != d else (d > 0) - (d < 0)

    tables = [_render_supply_table(supply, recs) for supply, recs in sorted(groups.items(), key=functools.cmp_to_key(cmp))]
    notes = [
        "1. **Limits and typical values.** Use MIN or MAX for worst-case calculations. TYP is the nominal value. A dash means the datasheet leaves that cell unspecified.",
        "2. **Test conditions.** Apply each row at its stated supply, load or current, and bias conditions. A blank condition carries down from the preceding row for the same parameter.",
        "3. **Temperature.** A 25°C entry applies at 25°C. " + (" ".join(replace(l, r"^[†‡*]\s*", "") for l in footnotes) if footnotes
                                                                else "A full-range limit applies across the specified temperature range for the applicable part grade."),
    ]
    return "\n\n".join([f"**{part} specification comparison**\n\n" + "\n".join(summaries), *tables, "### How to read the limits\n\n" + "\n".join(notes)])


__all__ = ["format_rochester_spec_comparison", "escape"]

"""Deterministic pin-number lookup over retrieved pin-function rows (port of server/rag/rochesterPinLookup.js)."""
from __future__ import annotations

from ..util.js import num, num_str
from ..util.jsre import replace, rx, search, split, test

PIN_LIST = rx(r"^\d{1,3}(?:\s*(?:,|and|\/)\s*\d{1,3})*$")
PIN_NAME = rx(r"^[A-Za-z][A-Za-z0-9_/#()+.\-]{0,23}$")
LEGACY_ROW = rx(r"^(\d{1,3}(?:\s*,\s*\d{1,3})*)\s+([A-Z][A-Z0-9_/#()+\-]{0,23})\s+(I\/O|I|O|P|PWR|GND|AI|AO|DI|DO|—|-)(?:\s+(.*))?$")
PIN_TABLE_TITLE = rx(r"\bpin\s*(?:functions?|descriptions?|assignments?|configuration|definitions?)\b", "i")


def _pins_of(cell="") -> list[int]:
    out = []
    for x in split(str(cell), r"\s*(?:,|and|\/)\s*"):
        n = num(x)
        if n == n and float(n).is_integer() and 0 < n < 1000:
            out.append(int(n))
    return out


def extract_pin_rows_from_text(text: str = "", max_: int = 80) -> list[dict]:
    rows, table = [], ""
    for raw in str(text or "").split("\n"):
        line = raw.strip()
        if not line:
            continue
        if PIN_TABLE_TITLE.search(line) and len(line) < 120 and not test(r" \| .* \| ", line):
            table = replace(line, r"\s*\|\s*", " ", "g").strip()
            continue
        row = None
        if " | " in line:
            cells = split(line, r"\s*\|\s*")
            if len(cells) >= 2:
                if PIN_LIST.search(cells[0]) and PIN_NAME.search(cells[1]):
                    row = {"pins": _pins_of(cells[0]), "name": cells[1], "rest": cells[2:]}
                elif PIN_NAME.search(cells[0]) and PIN_LIST.search(cells[1]) and test(r"[A-Za-z]", cells[0]):
                    row = {"pins": _pins_of(cells[1]), "name": cells[0], "rest": cells[2:]}
        else:
            m = LEGACY_ROW.search(line)
            if m:
                row = {"pins": _pins_of(m.group(1)), "name": m.group(2), "rest": [m.group(3), m.group(4) or ""]}
        if not row or not row["pins"] or not test(r"[A-Za-z]", row["name"]):
            continue
        rows.append({"pins": row["pins"], "name": row["name"], "description": " | ".join(x for x in row["rest"] if x)[:320], "table": table})
        if len(rows) >= max_:
            break
    return rows


def requested_pin_number(query: str = ""):
    q = str(query or "")
    m = search(r"\bpin\s*(?:number|no\.?|num|#)?\s*(\d{1,3})\b", q, "i") or search(r"\b(\d{1,3})(?:st|nd|rd|th)?\s+pin\b", q, "i")
    n = int(m.group(1)) if m else 0
    return n if n > 0 else None


def build_pin_lookup_note(user_query: str = "", search_results=None) -> str:
    pin = requested_pin_number(user_query)
    if pin is None:
        return ""
    matches, seen, saw_table = [], set(), False
    for row in search_results if isinstance(search_results, list) else []:
        if row.get("sourceType") and row.get("sourceType") != "datasheet":
            continue
        pin_rows = row["pinRows"] if isinstance(row.get("pinRows"), list) else extract_pin_rows_from_text(row.get("snippet") or "")
        if pin_rows:
            saw_table = True
        for r in pin_rows:
            if pin not in r["pins"]:
                continue
            key = f"{r['name']}|{r['table']}|{r['description'][:60]}"
            if key in seen:
                continue
            seen.add(key)
            where = ", ".join(x for x in [r["table"], f"page {num_str(row['pdfPage'])}" if row.get("pdfPage") is not None else ""] if x)
            matches.append(f"- Pin {pin} = **{r['name']}**{' — ' + r['description'] if r['description'] else ''}{f' ({where})' if where else ''}")
    if matches:
        return "\n".join(x for x in [
            f"PIN LOOKUP (exact pin-function table rows for pin {pin} in the retrieved excerpts):",
            *matches[:6],
            "- Answer from these rows only. A pin's name and function come from the SAME row as its number; never take a name or description from a neighbouring row (e.g. another pin's text that mentions RESET).",
            "- The rows differ by table (e.g. output mode); state each one with its table/mode." if len(matches) > 1 else "",
        ] if x)
    return "\n".join([
        f"PIN LOOKUP: no pin-function table row for pin {pin} is present in the retrieved excerpts{' (other pins' + chr(39) + ' rows are)' if saw_table else ''}.",
        f"- Do not infer pin {pin}'s name or function from neighbouring rows, pinout drawings or other pins' descriptions. Say the retrieved excerpts do not show pin {pin} and point to the datasheet's pin-function table.",
    ])

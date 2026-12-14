"""Datasheet-RAG evidence shaping (port of the evidence half of server/rag/rochesterDatasheetRag.js
and pipeline/src/rag/retrieval/specEnrichment.js).

Milvus hits → the numbered search-result rows the writer model reads, exactly as Node builds them.
"""
from __future__ import annotations

from ..answer.datasheet_url import pick_verified_datasheet_url, sanitize_citation_url
from ..shared.part_numbers import extract_part_candidates, normalize_part_key
from ..shared.testpack_registry import lookup_testpack_datasheet_url
from ..util.js import is_finite, num
from ..util.jsre import replace, rx, search, split, test
from .pin_lookup import extract_pin_rows_from_text
from .rag_synthesis import rag_snippet_chars

SPEC_SECTION_RE = rx(r"electrical|operating|rating|characteristic|timing|absolute maximum|recommended|switching|thermal|package information|ordering", "i")
NUMERIC_LINE = rx(r"[+-]?\d+(?:\.\d+)?\s*(?:\|\s*)*(?:v|mv|[µμu]v|nv|ma|ua|[µμ]a|na|pa|a|mhz|khz|ghz|hz|db|°c|c\b|ns|ms|us|[µμ]s|w|mw|pf|nf|[µμ]f|uf|uh|Ω|kΩ|kb|mb|bit)|\b\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*v", "i")


def line_has_spec_value(line: str = "") -> bool:
    return bool(NUMERIC_LINE.search(line) or SPEC_SECTION_RE.search(line))


def build_spec_rich_snippet(text: str = "", max_chars: int = 2800) -> str:
    """Put numeric / spec lines first so truncation keeps volts, °C, MHz, etc."""
    raw = str(text or "").strip()
    if not raw:
        return ""
    if len(raw) <= max_chars:
        return raw
    pri, rest = [], []
    for line in raw.split("\n"):
        (pri if line_has_spec_value(line) else rest).append(line)
    merged = "\n".join(pri + rest)
    if len(merged) <= max_chars:
        return merged
    out = ""
    for line in pri + rest:
        nxt = f"{out}\n{line}" if out else line
        if len(nxt) > max_chars:
            break
        out = nxt
    return out or merged[:max_chars]


def numeric_spec_score(text: str = "", section: str = "") -> float:
    score = sum(0.04 for line in f"{section}\n{text}".split("\n") if NUMERIC_LINE.search(line))
    if SPEC_SECTION_RE.search(section):
        score += 0.15
    return min(score, 0.6)


def _table_num(cell=""):
    t = replace(replace(str(cell), r"[–−]", "-", "g"), r"\s+", "", "g")
    m = search(r"^(±|\+\/-)?([+-]?\d+(?:\.\d+)?)", t)
    return {"v": float(m.group(2)), "pm": bool(m.group(1))} if m else None


def clean_carried_down_table_cells(text: str = "") -> str:
    """Blank a merged cell that PDF extraction copied down 3+ rows where the row's own min/typ/max disagree."""
    lines = str(text).split("\n")
    state = {"header": None, "block": []}

    def flush():
        header, block = state["header"], state["block"]
        if not header or len(block) < 3:
            state["block"] = []
            return
        mn_i, ty_i, mx_i = header["minI"], header["typI"], header["maxI"]

        def cell(c, i):
            return c[i] if 0 <= i < len(c) else None

        for col in [i for i in (mn_i, ty_i, mx_i) if i >= 0]:
            i = 0
            while i < len(block):
                v0 = cell(block[i]["cells"], col)
                val = v0.strip() if v0 is not None else None
                j = i
                while j + 1 < len(block) and val and (cell(block[j + 1]["cells"], col) or "").strip() == val and cell(block[j + 1]["cells"], col) is not None:
                    j += 1
                if val and j - i + 1 >= 3:
                    for k in range(i, j + 1):
                        c = block[k]["cells"]
                        mn = _table_num(cell(c, mn_i))
                        ty = _table_num(cell(c, ty_i)) if ty_i >= 0 else None
                        mx = _table_num(cell(c, mx_i))

                        def a(n):
                            return (abs(n["v"]) if n["pm"] else n["v"]) if n else None

                        seq = [x for x in (a(mn), a(ty), a(mx)) if x is not None]
                        ordered = all(n == 0 or x >= seq[n - 1] for n, x in enumerate(seq))
                        symmetric = bool(mn and mx and not ty and abs(mn["v"]) == abs(mx["v"])
                                         and (mn["v"] > 0) - (mn["v"] < 0) != (mx["v"] > 0) - (mx["v"] < 0))
                        keep = ((ty and ordered and len(seq) == 3) or symmetric
                                or (col != mn_i and ordered and len(seq) >= 2 and not (col == ty_i and not mn and not mx)))
                        if not keep:
                            c[col] = " "
                            lines[block[k]["idx"]] = "|".join(c)
                i = j + 1
        state["block"] = []

    for idx, line in enumerate(lines):
        cells = line.split("|")
        if len(cells) >= 4 and test(r"\bmin\b", line, "i") and test(r"\bmax\b", line, "i") and test(r"parameter|symbol|conditions", line, "i"):
            flush()

            def at(p):
                return next((n for n, c in enumerate(cells) if test(p, c.strip(), "i")), -1)

            h = {"n": len(cells), "minI": at(r"^min\.?$"), "typI": at(r"^typ\.?$"), "maxI": at(r"^max\.?$")}
            state["header"] = None if h["minI"] < 0 or h["maxI"] < 0 else h
            continue
        if state["header"] and len(cells) == state["header"]["n"]:
            state["block"].append({"idx": idx, "cells": cells})
        else:
            flush()
    flush()
    return "\n".join(lines)


def part_tokens_from_text(text: str = "", max_: int = 200) -> list[str]:
    """Alphanumeric part-like tokens (letter + digit, ≥5 chars) from text, unique, capped."""
    out, seen = [], set()
    for raw in split(str(text or ""), r"[^A-Za-z0-9-]+"):
        t = replace(raw, r"^-+|-+$", "", "g")
        if len(t) < 5 or not test(r"[A-Za-z]", t) or not test(r"\d", t):
            continue
        key = normalize_part_key(t)
        if key in seen:
            continue
        seen.add(key)
        out.append(t)
        if len(out) >= max_:
            break
    return out


def rag_hits_to_search_results(hits=None) -> list[dict]:
    """Map RAG hits into the same row shape catalogue / datasheet rows use for the writer prompt."""
    max_snip = int(rag_snippet_chars())
    out = []
    for idx, h in enumerate(hits or []):
        meta = h.get("metadata") or {}
        part = (h.get("product") or meta.get("productName") or (extract_part_candidates(h.get("text") or "", max=1) or [""])[0]
                or f"REI datasheet {idx + 1}")
        section = f" — {h['section']}" if h.get("section") else ""
        page = f" (p.{h['page']})" if h.get("page") is not None else ""
        verified = pick_verified_datasheet_url([h.get("datasheet"), meta.get("datasheetUrl"), h.get("url")], part) or lookup_testpack_datasheet_url(part)
        verified_for = str(meta.get("verifiedFor") or "").strip()
        shown = f"{verified_for} datasheet (document filed as {part})" if verified_for and normalize_part_key(verified_for) != normalize_part_key(part) else part
        text = h.get("text") or ""
        if test(r"^(?:v2\.0\.[012])?$", meta.get("pipelineVersion") or ""):
            text = clean_carried_down_table_cells(text)
        pg = h.get("page")
        out.append({
            "title": f"{shown}{section}{page}".strip(),
            "url": sanitize_citation_url(verified or ""),
            "snippet": build_spec_rich_snippet(text, max_snip),
            "sourceType": "datasheet",
            "officialTechnicalPdf": bool(verified),
            "listProductMpn": part,
            "pdfPage": num(pg) if pg is not None and is_finite(num(pg)) else None,
            "pdfSection": h.get("section") or None,
            "listProductGeneric": meta.get("productGeneric") or h.get("series") or None,
            "documentParts": meta.get("documentParts") or None,
            "documentId": h.get("documentId") or meta.get("documentId") or None,
            "partTokens": part_tokens_from_text(h.get("text") or ""),
            "pinRows": extract_pin_rows_from_text(h.get("text") or ""),
        })
    return out


def dedupe_search_results_by_url(rows=None) -> list[dict]:
    seen, out = set(), []
    for r in rows or []:
        key = str(r.get("url") or r.get("link") or "").strip().lower()
        if key and key in seen:
            continue
        if key:
            seen.add(key)
        out.append(r)
    return out

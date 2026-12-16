"""Spec values in a datasheet answer must come from the evidence
(port of server/answer/rochesterSpecGrounding.js)."""
from __future__ import annotations

import os

from ..util.js import is_finite, num, num_str
from ..util.jsre import replace, rx, test

UNIT = r"(?:V\/[µu]s|mS|[µu]mhos?|mhos?|[kMG]?Hz|[npµu]s|ms|[pnµu]?A|mA|[mµu]?V|kV|[pnµu]F|°C|[mk]?W|[kM]?Ω|ohms?|dB|ppm|K?words?|bits?|bytes?)"
VALUE_RE = rx(rf"(?<![A-Za-z0-9.\-/])([-−+]?\d+(?:[.,]\d+)?)\s*{UNIT}(?![A-Za-z0-9])", "g")


def _number_key(raw="") -> str:
    t = replace(replace(replace(str(raw), r"[−]", "-", "g"), r",(?=\d{3}\b)", "", "g"), ",", ".")
    n = num(t)
    return num_str(abs(n)) if is_finite(n) else ""


def _numbers_in(text="") -> set[str]:
    out = set()
    for m in rx(r"\d+(?:[.,]\d+)*", "g").finditer(str(text or "")):
        k = _number_key(m.group(0))
        if k:
            out.add(k)
    return out


def _is_arithmetic_result(value: float, operands: list[float]) -> bool:
    if not value > 0:
        return False

    def close(x):
        return x > 0 and abs(x - value) <= value * 0.01 + 1e-12

    for a in operands:
        for sc in (1e-6, 1e-3, 1e3, 1e6):
            if close(a * sc):
                return True
        for b in operands:
            for x in (a * b, a / b if b else float("inf"), a + b, abs(a - b)):
                for sc in (1, 1e-3, 1e3):
                    if close(x * sc):
                        return True
    return False


def ungrounded_spec_values(answer: str = "", evidence_texts=None) -> dict:
    known = _numbers_in("\n".join(evidence_texts or []))
    text = str(answer or "")
    derived: set[str] = set()
    values = []
    for m in VALUE_RE.finditer(text):
        k = _number_key(m.group(1))
        if not k:
            continue
        before = text[max(0, m.start() - 48):m.start()]
        if test(r"(?:=|≈|→|~)[^.;:\n]*$", before) or test(r"\b(?:about|approximately|roughly|around|so)\s*\(?$", before, "i"):
            derived.add(k)
            continue
        values.append({"text": m.group(0).strip(), "key": k})
    by_key: dict[str, dict] = {}
    for v in values:
        by_key[v["key"]] = v
    unique = [v for v in by_key.values() if v["key"] not in derived]
    # Set iteration order in JS is insertion order; keep it so the growth passes match.
    answer_numbers = list(dict.fromkeys(_number_key(m.group(0)) for m in rx(r"\d+(?:[.,]\d+)*", "g").finditer(text) if _number_key(m.group(0))))
    operands: list[float] = []
    for k in answer_numbers:
        n = float(k)
        if k in known and n > 0 and n not in operands:
            operands.append(n)
    for _ in range(3):
        grew = False
        for k in answer_numbers:
            n = float(k)
            if n > 0 and n not in operands and _is_arithmetic_result(n, list(operands)):
                operands.append(n)
                grew = True
        if not grew:
            break
    return {"total": len(unique),
            "ungrounded": [v for v in unique if v["key"] not in known and float(v["key"]) not in operands]}


def _datasheet_link(search_results=None) -> str:
    row = next((r for r in (search_results or []) if r and r.get("url") and (
        r.get("officialTechnicalPdf") or r.get("sourceType") == "datasheet" or test(r"\.pdf(?:[?#]|$)", r["url"], "i"))), None)
    if not row:
        return ""
    page = num(row.get("pdfPage") or row.get("page") or 0)
    page = page if is_finite(page) else 0
    return f"{row['url']}{'#page=' + num_str(page) if page > 0 and '#' not in row['url'] else ''}"


def guard_ungrounded_spec_values(text: str = "", ctx: dict | None = None) -> dict:
    ctx = ctx or {}
    if os.environ.get("ROCHESTER_SPEC_GROUNDING") == "0":
        return {"text": text, "replaced": False, "ungrounded": []}
    evidence = [f"{(r or {}).get('title') or ''}\n{(r or {}).get('snippet') or (r or {}).get('text') or ''}" for r in (ctx.get("searchResults") or [])]
    evidence += [m.get("content") if isinstance((m or {}).get("content"), str) else "" for m in (ctx.get("messages") or [])]
    evidence.append(str(ctx.get("userQuery") or ""))
    res = ungrounded_spec_values(text, evidence)
    total, ungrounded = res["total"], res["ungrounded"]
    if total < 4 or len(ungrounded) < 3 or len(ungrounded) / total < 0.5:
        return {"text": text, "replaced": False, "ungrounded": [v["text"] for v in ungrounded]}
    link = _datasheet_link(ctx.get("searchResults"))
    part = str(ctx.get("part") or "").strip()
    safe = " ".join([
        f"I couldn't read the requested values{f' for **{part}**' if part else ''} in the indexed datasheet text, so I won't quote numbers for them.",
        "The table rows were found, but their values are not legible in the indexed copy (this usually means a scanned datasheet page).",
        f"Please check the table directly in the [datasheet PDF]({link})." if link else "Please check the table directly in the official datasheet PDF.",
    ])
    return {"text": safe, "replaced": True, "ungrounded": [v["text"] for v in ungrounded]}

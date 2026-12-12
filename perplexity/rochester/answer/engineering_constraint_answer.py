"""Deterministic answers for engineering constraint follow-ups (e.g. "must operate at −40°C") on the active
recommended part — merged conversation constraints + RAG/catalogue text
(port of server/answer/rochesterEngineeringConstraintAnswer.js)."""
from __future__ import annotations

import math

from ..intent.engineering_signals import is_engineering_spec_numeric_turn
from ..intent.query_constraints import merge_conversation_constraints, parse_operating_temp_min_c_from_query
from ..rag_lib.parametric_validation import validate_requirements_against_evidence
from ..shared.conversation_context import slice_messages_for_active_topic_window, strip_related_questions_section
from ..shared.part_numbers import sanitize_display_mpn, text_mentions_part
from ..util.js import num_str
from ..util.jsre import search, test

_C = r"(?:°?\s*C|C)"
_PATTERNS = [
    rf"operating(?:\s+free-air|\s+junction)?\s+temperature[^.\n]{{0,120}}?(-?\d+)\s*{_C}\s*(?:to|–|-)\s*(\+?\d+)\s*{_C}",
    rf"(-?\d+)\s*{_C}\s*(?:to|–|-)\s*(\+?\d+)\s*{_C}[^.\n]{{0,80}}operating",
    rf"T\s*[A_J]\s[=:]\s*(-?\d+)\s*{_C}\s*(?:to|–|-)\s*(\+?\d+)\s*{_C}",
    rf"(?:minimum|min\.?)\s+operating[^.\n]{{0,60}}?(-?\d+)\s*{_C}",
]


def extract_operating_temperature_range_c(blob="") -> dict | None:
    text = str(blob or "").replace("−", "-")
    for p in _PATTERNS:
        m = search(p, text, "i")
        if not m:
            continue
        groups = m.groups()
        if len(groups) >= 2:
            lo, hi = float(groups[0]), float(groups[1].lstrip("+"))
            return {"minC": min(lo, hi), "maxC": max(lo, hi)}
        if len(groups) == 1:
            return {"minC": float(groups[0]), "maxC": None}
    return None


def _fmt(n) -> str:
    if n is None or not math.isfinite(float(n)):
        return ""
    return f"+{num_str(n)}" if n > 0 else num_str(n)


def _collect_evidence_blob(part="", messages=None, search_results=None) -> str:
    chunks = ["\n".join(str(x) for x in (r.get("title"), r.get("snippet"), r.get("content"), r.get("text")) if x) for r in (search_results or [])]
    for msg in slice_messages_for_active_topic_window(messages or []):
        if (msg or {}).get("role") != "assistant":
            continue
        body = strip_related_questions_section(str(msg.get("content") or ""))
        if text_mentions_part(body, part) or test(r"\boperating temperature\b", body, "i"):
            chunks.append(body)
    return "\n\n".join(c for c in chunks if c)


def try_answer_engineering_constraint_follow_up(user_query: str = "", part: str = "", messages=None, search_results=None):
    """Answer narrow thermal constraint follow-ups on the active part when evidence supports it."""
    mpn = sanitize_display_mpn(part)
    if not mpn or not is_engineering_spec_numeric_turn(user_query):
        return None
    merged = merge_conversation_constraints(messages or [], user_query)
    t = merged.get("tempMinC") if merged.get("tempMinC") is not None else parse_operating_temp_min_c_from_query(user_query)
    if t is None:
        return None
    blob = _collect_evidence_blob(mpn, messages, search_results)
    if not blob.strip():
        return None
    rng = extract_operating_temperature_range_c(blob)
    check = validate_requirements_against_evidence({"tempMinC": t, "temperature_min_c": t}, blob, mpn)
    temp_pass = any(test(r"Tmin", p, "i") for p in (check.get("passes") or []))
    temp_fail = any(test(r"temperature", f, "i") for f in (check.get("failures") or []))
    if rng and rng["minC"] <= t and (rng["maxC"] is None or rng["maxC"] >= t):
        phrase = f"**{_fmt(rng['minC'])}°C to {_fmt(rng['maxC'])}°C**" if rng["maxC"] is not None else f"down to **{_fmt(rng['minC'])}°C**"
        return (f"Yes — **{mpn}** meets your **{_fmt(t)}°C** operating requirement. Its documented operating temperature range is **{phrase}**, "
                f"so ambient down to **{_fmt(t)}°C** is within spec.\n\n"
                "For board-level margin, still review the full manufacturer datasheet for grade (commercial vs industrial), test conditions, "
                "and any derating above the rated maximum junction temperature.")
    if temp_pass:
        return (f"Yes — **{mpn}** supports operation down to **{_fmt(t)}°C**, matching the **{_fmt(t)}°C** limit you added on this part.\n\n"
                f"That rating comes from the datasheet excerpts retrieved for **{mpn}**. Use the official PDF for guaranteed limits and any "
                "conditions tied to that temperature range.")
    if temp_fail:
        return (f"No — the evidence we have for **{mpn}** does not show an operating range that reaches **{_fmt(t)}°C**.\n\n"
                f"If **{_fmt(t)}°C** is a hard requirement, consider an industrial-grade alternative or name another MPN to compare.")
    return None

"""Post-process Rochester writer answers: datasheet links and section structure (no template intros).

Port of server/answer/rochesterPartPresentation.js.
"""
from __future__ import annotations

from ..shared.conversation_context import is_manufacturer_brand_confirm_follow_up, is_typo_clarification_follow_up
from ..shared.conversation_entities import is_comparison_or_plural_reference_query
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part
from ..shared.testpack_registry import lookup_testpack_datasheet_url
from ..util.jsre import replace, search, test
from .datasheet_link_inject import (apply_verified_datasheets_markdown, datasheet_parts_for_turn, should_attach_rochester_datasheet,
                                    strip_datasheet_sections)
from .deterministic_answers import is_rochester_catalog_lookup_query
from .evidence_match import pick_best_datasheet_url

_ASK_AVAIL_CLOSING = r"(?:^|\n)(?:Would you like me to check (?:current )?availability and pricing[^?\n]*\??)\s*$"


def _resolve_part(user_query: str = "", topic_hint: str = "", conversation_state=None) -> str:
    q = str(user_query or "").strip()
    st = conversation_state or {}
    from_state = (st.get("partNumbers") or [None])[0] or (st.get("priorRecommendedMpns") or [None])[0] or ""
    cands = [c for c in [str(topic_hint or "").strip(), from_state, extract_requested_catalog_part(q),
                         (extract_part_candidates(q, max=1) or [None])[0]] if c]
    return sorted(cands, key=lambda c: -len(str(c)))[0] if cands else ""


def _ensure_technical_overview_heading(text: str = "", part: str = "") -> str:
    out = str(text or "").strip()
    if not out or test(r"##\s*Technical overview", out, "i"):
        return out
    heading = f"## Technical overview — {part}" if part else "## Technical overview"
    m = search(r"\n(?:-\s+\*\*[^*]+:\*\*)", out)
    if not m:
        m = search(r"\n(?:\*\*[^*]{2,40}:\*\*\s|\*\*[A-Za-z][^*]{2,40}:\*\*)", out)
        if not m:
            return out
    head, tail = out[:m.start()].strip(), out[m.start():].strip()
    return f"{head}\n\n{heading}\n\n{tail}".strip()


def repair_rochester_part_answer_prose(text: str = "", search_results=None, user_query: str = "", topic_hint: str = "",
                                       conversation_state=None, messages=None) -> str:
    from ..prompts.rochester_prompt import rochester_query_requests_commerce
    out = str(text or "").strip()
    if not out:
        return out
    if test(r"\b(not listed exactly|closest (?:catalogue )?match|nearest Rochester catalogue line)\b", out, "i"):
        return replace(out, r"\n{3,}", "\n\n", "g").strip()
    part = _resolve_part(user_query, topic_hint, conversation_state)
    results = search_results or []
    uq = str(user_query or "")
    out = replace(out, r"^You're asking whether Rochester can supply[\s\S]*?\n\n(?:\*\*Availability:\*\*[\s\S]*?\n\n)?", "", "i")
    out = replace(out, r"^(?:Below is a structured summary for|Here's a concise technical read on)[^\n]+\n\n", "", "i")
    out = replace(out, r"^\*\*Verdict:\*\*[^\n]*\n+", "", "im")
    out = replace(out, r"\n\*\*Verdict:\*\*[^\n]*", "", "gi")
    out = replace(out, r"^\s*(?:\*\*)?Datasheet\s*\(PDF\)(?:\*\*)?\s*$", "", "gim")

    if is_manufacturer_brand_confirm_follow_up(uq):
        out = replace(out, r"\n##\s*Datasheet[\s\S]*$", "", "i").strip()
        out = replace(out, r"\s+\*\*[A-Za-z0-9].*\*\*\s+is\s*$", lambda m: m.group(0).strip(), "i")
        return replace(out, r"\n{3,}", "\n\n", "g").strip()

    hint = topic_hint or part
    if not should_attach_rochester_datasheet(uq, messages=messages or [], topic_hint=hint, conversation_state=conversation_state, search_results=results):
        out = strip_datasheet_sections(out)
    elif not (test(r"^#{1,3}\s*Datasheet\b", out, "im") and test(r"\[[^\]]*(?:datasheet|PDF)[^\]]*\]\(https?:\/\/[^)]+\)", out, "i")):
        parts = datasheet_parts_for_turn(uq, topic_hint=hint, conversation_state=conversation_state, search_results=results, messages=messages or [])
        entries = [{"part": p, "url": (pick_best_datasheet_url(results, p) or {}).get("url") or lookup_testpack_datasheet_url(p) or ""} for p in parts]
        if any(e["url"] for e in entries):
            out = apply_verified_datasheets_markdown(out, entries)

    if not is_typo_clarification_follow_up(uq) and not is_comparison_or_plural_reference_query(uq):
        out = _ensure_technical_overview_heading(out, part)
    if is_rochester_catalog_lookup_query(uq) or rochester_query_requests_commerce(uq):
        out = replace(out, _ASK_AVAIL_CLOSING, "", "i").strip()
    return replace(out, r"\n{3,}", "\n\n", "g").strip()

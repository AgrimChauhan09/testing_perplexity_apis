"""Mandatory per-turn evidence notes (port of server/answer/rochesterEvidenceNotes.js)."""
from __future__ import annotations

from ..rag.pin_lookup import build_pin_lookup_note
from ..util.jsre import match_all, rx, search


def build_mpn_relationship_note(family_match=None) -> str:
    fm = family_match or {}
    if fm.get("kind") == "family" and fm.get("requestedPart"):
        listed = (fm.get("catalogMatches") or [])[:8]
        return "\n".join(x for x in [
            "MPN RELATIONSHIP (family designation):",
            f"- **{fm['requestedPart']}** is a manufacturer family designation (\"x\" = variant placeholder such as package or pin count), not a single orderable part. It is NOT a typo.",
            "- The retrieved datasheet documents this family — answer the user's question (features, specs) directly from it." if fm.get("documentedInDatasheet") else "",
            f"- Rochester catalogue lines in this family: {', '.join(f'**{p}**' for p in listed)}. Name them after answering; do not pick one as \"the\" match." if listed else "",
            "- Where specs differ by variant (package, pins, memory, temperature grade), say which variants the value applies to.",
        ] if x)
    if not fm.get("requestedPart") or not fm.get("listedPart"):
        return ""
    req, listed, kind = fm["requestedPart"], fm["listedPart"], fm.get("kind")
    variants = [p for p in (fm.get("documentParts") or []) if p != req][:8]
    if kind == "base":
        relation = f"- **{req}** is the base part number of the datasheet retrieved for Rochester catalogue line **{listed}**."
    elif kind == "documented":
        relation = f"- **{req}** is printed in the datasheet retrieved for Rochester catalogue line **{listed}**, so that datasheet documents it. Rochester's catalogue does not list **{req}** under that exact part number."
    else:
        relation = f"- **{req}** is an orderable variant printed in the datasheet retrieved for Rochester catalogue line **{listed}**."
    return "\n".join(x for x in [
        "MPN RELATIONSHIP (verified from the retrieved datasheet text):" if kind == "documented" else "MPN RELATIONSHIP (verified from the datasheet's part list / ordering information):",
        relation,
        f"- Part numbers covered by this datasheet: {', '.join(variants)}." if variants else "",
        f"- Answer the user's technical question directly from this datasheet — it documents **{req}**. Do NOT say the part is unavailable or that it is a typo.",
        f"- Where a table gives separate columns or rows per device, quote only the values for **{req}**." if kind == "documented" else "",
        f"- In one sentence, state that Rochester lists **{listed}**. Do not present **{listed}** as a confirmed substitute for **{req}**; mention package/suffix differences only when the ordering information shows them.",
    ] if x)


def build_evidence_coverage_note(coverage=None, user_query: str = "") -> str:
    if not coverage or not isinstance(coverage.get("needTerms"), list) or not coverage["needTerms"]:
        return ""
    base = ["EVIDENCE CHECK (datasheet excerpts):",
            "- State numeric specifications only as they appear in the excerpts, with unit and conditions (min/typ/max).",
            "- When excerpts give both an operating/recommended range and an absolute-maximum rating for the same quantity, report them separately and label which is which."]
    asked = str(user_query or "").lower()
    src = coverage["absent"] if isinstance(coverage.get("absent"), list) else (coverage.get("missing") or [])
    gaps = [t for t in src if not asked or str(t).lower() in asked]
    if not coverage.get("covered") and gaps:
        base.append(f"- The retrieved excerpts do not mention: {', '.join(str(g) for g in gaps)}. For these, say the available datasheet excerpts do not show it — do not infer from general knowledge or similar parts.")
    return "\n".join(base)


def build_other_grade_note(part: str = "", user_query: str = "") -> str:
    own = search(r"-(\d{1,3})(?=[A-Z/]*$)", str(part or "").strip(), "i")
    if not own:
        return ""
    asked = [m.group(1) for m in match_all(r"(?:^|[\s(,])-(\d{1,3})\b", str(user_query or ""), "g")]
    other = list(dict.fromkeys(g for g in asked if g != own.group(1)))
    if not other:
        return ""
    grades = ", ".join(f"-{g}" for g in other)
    return "\n".join([
        "SPEED-GRADE CHECK:",
        f"- **{part}** is the -{own.group(1)} grade. The user asked for the {grades} column(s): quote them as the {grades} grade's values.",
        f"- Say plainly that these values do NOT apply to **{part}**. Never write that {part} corresponds to, matches or has the {grades} values, and do not use them as its design limits.",
    ])


CALC_RE = rx(r"\b(?:calculat\w*|compute|work\s+out|how\s+(?:long|much|many|fast)|minimum\s+time|maximum\s+time|worst[-\s]?case|what(?:'s|\s+is)\s+the\s+(?:total|time)|percentage|as\s+a\s+%|total|whole\s+(?:[\w#-]+\s+)?package|per\s+(?:side|channel|amplifier|amp|gate)|dissipat\w*|junction\s+temperature|cascad\w*|guaranteed|reliabl\w*|at\s+[-−]?\d+\s*°\s*C)\b|\bat\s+[-−]?\d+\s*°\s*C", "i")


def build_calculation_note(user_query: str = "") -> str:
    if not CALC_RE.search(str(user_query or "")):
        return ""
    return "\n".join([
        "CALCULATION CHECK:",
        "- First name the datasheet parameter that physically limits the asked quantity, then compute. Show the formula and the table row / condition each input comes from.",
        "- Repeated clocked operations (shifting N bits, N bus cycles, N conversions): time = N x clock period = N / fmax (or N x the minimum cycle time). A propagation delay is a one-time latency added once at the end, never multiplied per bit or cycle.",
        "- Use the limit at the user's stated conditions (supply voltage, temperature column, speed grade); worst case uses MIN for frequencies and MAX for delays / offsets / currents.",
        "- Worst case also applies every stated tolerance: a rate / frequency with a ±x % variation is evaluated at its slow end (time grows by 1/(1 - x)); give the nominal and the worst-case result.",
        "- A per-channel / per-amplifier / per-gate limit times the number of channels in the package gives the package total; total power includes the current of every supply pin (control, bias, logic) times its own voltage drop.",
        "- Cascaded stages: gains in dB add; the input that drives the last stage to its output P1dB is P1dB(out) - total gain + 1 dB.",
        "- A value asked \"at 125 °C\" (or any temperature / supply) comes from the row or column with that condition; when only the other condition is printed, say so instead of quoting it as the asked one.",
        "- If a needed value is not in the excerpts, say so instead of substituting a different parameter.",
    ])


def compose_evidence_notes(family_match=None, coverage=None, user_query: str = "", search_results=None, part: str = "") -> str:
    return "\n\n".join(x for x in [
        build_mpn_relationship_note(family_match), build_other_grade_note(part, user_query),
        build_pin_lookup_note(user_query, search_results or []), build_evidence_coverage_note(coverage, user_query),
        build_calculation_note(user_query)] if x)

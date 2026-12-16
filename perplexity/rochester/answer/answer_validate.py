"""Rochester customer-facing answer validation and safe fallbacks.

Port of server/answer/rochesterAnswerValidate.js. `validate_rochester_answer(text, **options)` takes the JS
options object as snake_case keywords (user_query, search_results, topic_hint, conversation_state, …).
"""
from __future__ import annotations

from ..catalog.catalog_filters import (extract_output_voltage_hint, product_output_voltage_volts, query_wants_discrete_mosfet,
                                       query_wants_fixed_output_voltage_filter, search_hit_looks_like_mosfet,
                                       search_hit_to_catalog_shape, voltage_matches)
from ..intent.claim_context import sourcing_documentation_contract
from ..intent.product_memory import is_procurement_quantity_follow_up, is_stock_or_price_follow_up
from ..prompts._rochester_prompt_consts import ROCHESTER_REFUSAL_LINE
from ..rag.policy_evidence import is_rochester_policy_only_turn
from ..shared.assistant_voice import naturalize_assistant_voice
from ..shared.part_numbers import extract_part_candidates
from ..util.jsre import replace, rx, search, split, test
from .evidence_match import (answer_denies_catalog_listing, build_rochester_near_miss_evidence_answer, has_official_datasheet_evidence,
                             is_near_miss_part_evidence_turn, resolve_evidence_part_match, should_replace_with_near_miss_evidence_answer)
from .evidence_validation import apply_rochester_evidence_safeguards
from .part_presentation import repair_rochester_part_answer_prose

ROCHESTER_SYNTHESIS_FAILURE_FALLBACK = (
    "I found some potentially relevant results but could not generate a verified recommendation. Please share the exact MPN "
    "or key requirements, or contact Rochester Electronics for assistance via https://www.rocelec.com/contact-us.")

RAW_EVIDENCE_MARKERS = [rx(r"verified search evidence is shown directly", "i"), rx(r"answer model did not return usable text", "i"),
                        rx(r"Verified documentation for", "i")]

UNSUPPORTED_ABSOLUTE_REPLACEMENTS = [
    {"re": rx(r"\bRochester guarantees?\s+100\s*%\s*traceable\b", "gi"),
     "rep": "Rochester describes authorized, traceable sourcing; order-specific traceability should be confirmed with Rochester sales",
     "sentence": "Rochester describes authorized, traceable sourcing; order-specific traceability should be confirmed with Rochester sales."},
    {"re": rx(r"\bevery shipment includes a (?:certificate of conformance|coc)\b", "gi"),
     "rep": "A Certificate of Conformance may be available for authorized orders — confirm with Rochester for your specific line items"},
    {"re": rx(r"\b100\s*%\s*software compatibility\b", "gi"),
     "rep": "software compatibility must be verified against the original MPN and firmware requirements",
     "sentence": "Software and firmware compatibility must be verified against the original MPN and your firmware before it can be relied on."},
    {"re": rx(r"\bguaranteed for (?:the next )?\d+\s*years?\b", "gi"),
     "rep": "long-term supply must be confirmed through a commercial agreement with Rochester",
     "sentence": "Long-term supply must be confirmed through a commercial agreement with Rochester."},
    {"re": rx(r"\b(drop[- ]in replacement|pin[- ]compatible replacement)\b", "gi"),
     "rep": "potential replacement (compatibility must be verified for MPN, package, pinout, and firmware)",
     "sentence": "Whether it works as a drop-in on your board is not confirmed — compatibility (package, pinout, electrical behaviour and firmware) must be verified against the original device first."},
    {"re": rx(r"\b(?:without|with\s+no|no)\s+(?:requiring\s+|requirement\s+for\s+|any\s+|the\s+need\s+for\s+)?(?:board\s+)?(?:re-?designs?|software\s+changes?|firmware\s+changes?|requalification)\b", "gi"),
     "rep": "whether the board and firmware can stay unchanged is only known after Rochester's feasibility assessment",
     "sentence": "Whether your board and firmware can stay unchanged is only known after Rochester's feasibility assessment of the specific device."},
    {"re": rx(r"\bRochester will arrange shipment\b", "gi"), "rep": "shipping and delivery timing must be confirmed with Rochester sales"},
    {"re": rx(r"\bcan be fulfilled\b", "gi"), "rep": "may be feasible based on listed stock — confirm with Rochester sales"},
    {"re": rx(r"\bUpload button\b", "gi"), "rep": "portal workflow (confirm supported formats with Rochester support)"},
]

NEGATED_CLAIM_RE = rx(r"\b(?:not|never|no|cannot|can't|can not|isn't|is not|won't|without\s+(?:verif|confirm)\w*|before\s+anyone|unless|until)\b", "i")


def replace_unsupported_claim_sentences(text: str = "") -> str:
    def sentence_of(rep):
        s = rep.strip()
        return f"{s[:1].upper()}{s[1:]}{'' if test(r'[.!?]$', s) else '.'}"

    lines = []
    for line in str(text or "").split("\n"):
        if test(r"^\s*\|", line):
            lines.append(line)
            continue
        used, out_parts = set(), []
        for sentence in split(line, r"(?<=[.!?])\s+(?=[A-Z*\"(])"):
            rule, at = None, -1
            for r in UNSUPPORTED_ABSOLUTE_REPLACEMENTS:
                m = r["re"].search(sentence)
                if m:
                    rule, at = r, m.start()
                    break
            before = sentence[max(0, at - 25):at] if rule else ""
            if not rule or NEGATED_CLAIM_RE.search(before):
                out_parts.append(sentence)
                continue
            if rule["rep"] in used:
                continue
            used.add(rule["rep"])
            bm = search(r"^\s*(?:[-*•]|\d+\.)\s+", sentence)
            out_parts.append(f"{bm.group(0) if bm else ''}{rule.get('sentence') or sentence_of(rule['rep'])}")
        lines.append(" ".join(out_parts))
    return "\n".join(lines)


INVENTED_BOM_WORKFLOW = rx(r"\b(CSV|Excel)\b.*\b(upload|Upload)\b|\bautomatic(?:ally)? validates?\b|\badd the items to your cart\b", "i")
INVENTED_TRANSACTION_RE = rx(r"\b(we have|i have|i'?ve)\s+(submitted|placed|reserved|scheduled)\s+(your|an?)\s+(order|rfq|shipment|reservation)\b", "i")
INTERNAL_LEAK_RE = rx(r"\b(CONFIRM_ABSENCE|Classified intent \(internal\)|ACTIVE CONVERSATION CONSTRAINTS)", "i")
NEXT_STEP_RE = rx(r"\b(would you like|contact|share|provide|confirm|let me know|next step|verify|quote|datasheet|clarif|possible match|no exact match)\b", "i")
HOLLOW_DATASHEET_APOLOGY_RE = rx(r"\b(?:I|we) (?:couldn't|could not|can't|cannot) find[^\n]*(?:datasheet|data sheet|Certificate of Conformance|CoC)\b[^\n]*\.?", "gi")
COMMERCIAL_GUARANTEE_RE = rx(r"\b(stock|inventory|availab|deliver|ship|lead[- ]time|price|pricing|cost|quote|allocation|supply|order|in time|on time|warrant)", "i")
ELECTRICAL_VALUE_RE = rx(r"[-−+±]?\d+(?:[.,]\d+)?\s*(?:[pnuµμmkKMG]?(?:V|A|W|Ω|ohms?|Hz|F|s)\b|°\s?C|ppm|dB)")


def _ds_section_has_verified_pdf_link(block: str = "") -> bool:
    return test(r"\[[^\]]+]\(https?:\/\/[^)\s]+\)", block, "i") and (
        test(r"\.pdf", block, "i") or test(r"widen\.net", block, "i") or test(r"datasheet\s*\(PDF\)", block, "i"))


def prune_hollow_datasheet_sections(text: str = "") -> str:
    out = HOLLOW_DATASHEET_APOLOGY_RE.sub("", str(text or ""))
    keep = lambda m: m.group(0) if _ds_section_has_verified_pdf_link(m.group(0)) else "\n"  # noqa: E731
    out = replace(out, r"(\n#{1,3}\s*Datasheet\b[^\n]*\n)([\s\S]*?)(?=\n#{1,3}\s+\S|$)", keep, "gi")
    out = replace(out, r"^\s*#{1,3}\s*Datasheet\b[^\n]*\n([\s\S]*?)(?=\n#{1,3}\s+\S|$)",
                  lambda m: m.group(0) if _ds_section_has_verified_pdf_link(m.group(0)) else "", "i")
    out = replace(out, r"\n#{1,3}\s*Datasheet\s*(?=\n#{1,3}\s|\n*$)", "\n", "gi")
    return replace(out, r"\n{3,}", "\n\n", "g").strip()


def _mentions_unsupported_guarantee(text: str = "") -> bool:
    return (test(r"\bguarantee(?:d|s)?\b", text, "i") and not test(r"\b(do not guarantee|cannot guarantee|not guarantee|no guarantee)\b", text, "i")
            and not test(r"\bproduct page (currently )?shows\b", text, "i"))


def is_raw_evidence_fallback(text: str = "") -> bool:
    t = str(text or "")
    return any(r.search(t) for r in RAW_EVIDENCE_MARKERS)


def build_rochester_safe_synthesis_fallback(citations=None) -> str:
    links = [u for u in (citations if isinstance(citations, list) else []) if isinstance(u, str) and test(r"^https?:\/\/", u, "i")][:3]
    out = ROCHESTER_SYNTHESIS_FAILURE_FALLBACK
    if links:
        out += "\n\n## Sources\n" + "\n".join(f"- [Rochester documentation]({u})" for u in links)
    return out


def strip_requirement_match_presentation(text: str = "") -> str:
    out = replace(str(text or ""), r"\n##\s*Requirement-match table[\s\S]*?(?=\n##\s+[A-Za-z]|\n*$)", "\n", "gi")
    out = replace(out, r"\n#{0,3}\s*Requirement-match table[\s\S]*?(?=\n#{1,3}\s+[A-Za-z]|\n*$)", "\n", "gi")
    out = replace(out, r"\n\|[^\n]*\bMatch\s*\/\s*Partial\b[^\n]*\|\s*\n\|[-|\s:]+\|\s*\n(?:\|[^\n]+\|\s*\n)+", "\n", "gi")
    out = replace(out, r"\n\|[^\n]*\bRequirement\b[^\n]*\bPart value\b[^\n]*\|\s*\n\|[-|\s:]+\|\s*\n(?:\|[^\n]+\|\s*\n)+", "\n", "gi")
    out = replace(out, r"\n##\s*Assessment\s*\n(?:[-*]\s*[^\n]*\b(Unknown|Not listed)[^\n]*\n)+", "\n", "gi")
    out = replace(out, r"\bNot listed in snippet\b", "", "gi")
    out = replace(out, r"([^\n])\s*(##\s*Related questions\b)", "$1\n\n$2", "gi")
    return replace(out, r"\n{3,}", "\n\n", "g").strip()


def _part_label_from_hit(item=None) -> str:
    item = item or {}
    return replace(str(item.get("title") or item.get("name") or ""), r"^product:\s*", "", "i").strip() or "Rochester part"


def _fmt_v(v) -> str:
    return str(int(v)) if float(v).is_integer() else str(v)


def _build_matching_parts_fallback(results=None, query: str = "", required_v=None) -> str:
    rows = (results if isinstance(results, list) else [])[:5]
    volt = f"{_fmt_v(required_v)} V" if required_v is not None else "the required voltage"
    lines = [f"These Rochester-listed parts match the **{volt}** requirement from your question. I am not recommending fixed-output parts at a different voltage.",
             "", "| # | Part | Link |", "|---|---|---|"]
    for idx, item in enumerate(rows):
        url = str(item.get("url") or item.get("link") or "").strip()
        label = "Rochester page" if test(r"rocelec\.com", url, "i") else "Datasheet (PDF)" if test(r"\.pdf(?:$|[?#])", url, "i") else "View"
        lines.append(f"| {idx + 1} | {_part_label_from_hit(item)} | {f'[{label}]({url})' if url else '—'} |")
    if test(r"\bmosfet\b", query, "i") and test(r"\b3\.3\s*v\b", query, "i"):
        lines += ["", "Load current was not specified. Confirm 3.3 V gate-drive compatibility from the datasheet before switching a 24 V load."]
    return "\n".join(lines).strip()


def _parametric():
    try:
        from ..shared import parametric_presentation as pp
        return pp
    except ImportError:  # parametric presentation is ported with the part-finder phase
        return None


def enforce_parametric_answer_constraints(text: str = "", user_query: str = "", search_results=None, parametric_requirements=None, **_):
    issues: list[str] = []
    out = str(text or "")
    q = str(user_query or "")
    results = search_results if isinstance(search_results, list) else []
    if test(r"can be set to (?:a )?(\d+(?:\.\d+)?)\s*v", out, "i"):
        out = replace(out, r"can be set to (?:a )?(\d+(?:\.\d+)?)\s*v(?:\s+output)?",
                      "is a fixed-output regulator unless the record marks it adjustable — confirm the marked voltage before treating it as a $1 V part", "gi")
        issues.append("fixed_output_set_claim")
    required_v = extract_output_voltage_hint(q) if query_wants_fixed_output_voltage_filter(q) else None
    if required_v is not None:
        pp = _parametric()
        verified = pp.presentable_parametric_hits(results, parametric_requirements or {}) if pp else []
        recommended = extract_part_candidates(out, max=8)
        bad = []
        for pn in recommended:
            got = product_output_voltage_volts({"fields": {"ProductCode": pn, "Description": pn}})
            if got is not None and abs(got - required_v) >= 0.26:
                bad.append(pn)
        if verified and test(r"couldn't verify|does not appear|no .+ LDO|No matching part found|there is no linear regulator", out, "i"):
            lead = next((i for i in verified if i.get("title") and i.get("title") != "Parametric datasheet match (verified)"), None)
            if lead:
                issues.append("parametric_verified_overrides_empty_catalog_claim")
                tail = r"(?=\n\n(?:Would you like|## |For order|$))"
                out = replace(out, r"\bNo matching part found[\s\S]*?" + tail, "", "i")
                out = replace(out, r"\bthere is no linear regulator[\s\S]*?" + tail, "", "i")
                out = replace(out, r"\bNo[\s\S]*?" + tail, "", "i")
                out = replace(out, r"^Based on the Rochester catalogue[^\n]+\n+", "", "im").strip()
        if recommended and len(bad) == len(recommended):
            issues.append("voltage_mismatch_recommendations")
            matching = verified or [i for i in results if voltage_matches(required_v, search_hit_to_catalog_shape(i))]
            v = _fmt_v(required_v)
            out = (_build_matching_parts_fallback(matching, q, required_v) if matching else
                   f"I couldn't verify a Rochester-listed linear regulator at **{v} V** from the retrieved records. The parts that came back are a different fixed output voltage and should not be used as {v} V substitutes.\n\nFor order-specific confirmation, contact Rochester Electronics via https://www.rocelec.com/contact-us.")
    if query_wants_discrete_mosfet(q):
        denies = test(r"no MOSFET[s]?\b[\s\S]{0,160}\b(meet|meets|match|found|available|catalogue|catalog)", out, "i") or test(r"none of the[\s\S]{0,60}MOSFET", out, "i")
        fets = [i for i in results if search_hit_looks_like_mosfet(i)]
        if denies and fets:
            issues.append("false_mosfet_empty")
            out = _build_matching_parts_fallback(fets, q)
    return {"text": out, "issues": issues}


def soften_unsupported_claims(text: str = "") -> str:
    out = replace_unsupported_claim_sentences(str(text or ""))
    if INVENTED_BOM_WORKFLOW.search(out):
        out = replace(out, r"How to upload[\s\S]*?(?=\n\n##|\n\nOfficial|\n\n## Related|$)",
                      lambda m: "Rochester may offer product-list or BOM workflows on its portal; exact file formats, validation, and shortfall handling are not fully documented here — contact Rochester support or sales to confirm what is supported.\n", "i")
    return out.strip()


_GUARANTEE_SENTENCE = r"(?:[^.!?\n]|\.(?=\d))*\bguarantee(?:d|s)?\b(?:[^.!?\n]|\.(?=\d))*[.!?]?"
_TECH_GUARANTEE = r"\bguaranteed\s+(?:to\s+(?:operate|work|function|meet|start)|over|across|by\s+design|down\s+to|up\s+to|from\s+-?\d|for\s+operation|at\s+-?\d)"

ALLOWED_ISSUES = {"added_next_step", "stripped_internal_leak", "invented_transaction", "unsupported_guarantee", "voltage_mismatch_recommendations",
                  "false_mosfet_empty", "fixed_output_set_claim", "parametric_verified_overrides_empty_catalog_claim",
                  "quantity_follow_up_catalog_override", "near_miss_evidence_override", "documentation_follow_up_shape_override"}


def _try_procurement(q, part, results):
    try:
        from ..intent.product_memory import try_answer_procurement_from_catalog_results
    except ImportError:
        return ""
    return try_answer_procurement_from_catalog_results(q, part, results) or ""


def validate_rochester_answer(text: str = "", **o) -> dict:
    """Light validation before display: {ok, text, issues}."""
    issues: list[str] = []
    out = str(text or "").strip()
    if not out:
        return {"ok": False, "text": ROCHESTER_SYNTHESIS_FAILURE_FALLBACK, "issues": ["empty"]}
    if is_raw_evidence_fallback(out):
        return {"ok": False, "text": build_rochester_safe_synthesis_fallback(o.get("citation_urls")), "issues": ["raw_evidence_fallback"]}

    uq = str(o.get("user_query") or "")
    results = o.get("search_results") or []
    state = o.get("conversation_state") or {}
    topic_hint = o.get("topic_hint")

    out = soften_unsupported_claims(out)
    if state.get("intentPrimary") == "SOURCING_DOCUMENTATION_FOLLOWUP":
        if test(r"\b(stock|inventory|price|pricing|moq|eccn|hts|technical overview|voltage|package|datasheet)\b", out, "i"):
            out = sourcing_documentation_contract()
            issues.append("documentation_follow_up_shape_override")
    before = out
    out = strip_requirement_match_presentation(out)
    if not out.strip() and before.strip():
        out = before.strip()

    if INTERNAL_LEAK_RE.search(out):
        out = replace(out, r"\bCONFIRM_ABSENCE\b[^.\n]*[.\n]?", "", "gi")
        out = replace(out, r"\bClassified intent \(internal\):[^\n]*\n?", "", "gi")
        out = replace(out, r"ACTIVE CONVERSATION CONSTRAINTS[\s\S]*?(?=\n\n|$)", "", "i").strip()
        issues.append("stripped_internal_leak")

    if INVENTED_TRANSACTION_RE.search(out):
        out = INVENTED_TRANSACTION_RE.sub(lambda m: "order-specific actions must be confirmed with Rochester sales or support", out, count=1)
        issues.append("invented_transaction")

    if _mentions_unsupported_guarantee(out):
        rewrote = [False]

        def fix(m):
            sentence = m.group(0)
            if test(_TECH_GUARANTEE, sentence, "i"):
                return sentence
            if not COMMERCIAL_GUARANTEE_RE.search(sentence) or test(r"\b(do not|cannot|can't|not|no) guarantee", sentence, "i"):
                return sentence
            if ELECTRICAL_VALUE_RE.search(sentence):
                return sentence
            rewrote[0] = True
            lead = search(r"^\s*", sentence).group(0)
            return f"{lead}Availability, pricing, and delivery must be confirmed with Rochester for your specific order."

        out = replace(out, _GUARANTEE_SENTENCE, fix, "gi")
        if rewrote[0]:
            issues.append("unsupported_guarantee")

    if test(r"\bI couldn't find this information\b", out, "i") and test(r"\bCONFIRM_ABSENCE\b", o.get("turn_hint") or "", "i"):
        issues.append("repeated_refusal_on_confirm")

    par = enforce_parametric_answer_constraints(out, user_query=uq, search_results=results, parametric_requirements=o.get("parametric_requirements"))
    out = par["text"]
    issues += par["issues"]

    policy_turn = bool(o.get("policy_informational_turn")) or bool(o.get("part_finder_turn")) or \
        is_rochester_policy_only_turn(uq, topic_hint, [], o.get("conversation_state"))

    keep_technical = False
    if o.get("parametric_research"):
        pp = _parametric()
        if pp:
            out = pp.repair_parametric_answer_prose(out, search_results=results, requirements=o.get("parametric_requirements") or {},
                                                    required_output_v=extract_output_voltage_hint(uq) if query_wants_fixed_output_voltage_filter(uq) else None)
    elif o.get("repair_part_presentation", True) is not False and not policy_turn:
        keep_technical = (not is_procurement_quantity_follow_up(uq) and not is_stock_or_price_follow_up(uq) and len(out.strip()) >= 160
                          and test(r"\d", out) and has_official_datasheet_evidence(results))
        req_nm = (extract_part_candidates(uq, max=1) or [None])[0] or str(topic_hint or "").strip()
        if is_near_miss_part_evidence_turn(results, req_nm) and not keep_technical:
            substantial = (test(r"##\s*Technical overview", out, "i") and len(out) >= 400
                           and (req_nm in out or test(r"##\s*Technical overview\s+[—-]", out, "i")))
            if not substantial:
                nm = build_rochester_near_miss_evidence_answer(results, req_nm, uq)
                if nm:
                    out = nm
                    issues.append("near_miss_evidence_override")
        else:
            out = repair_rochester_part_answer_prose(out, search_results=results, user_query=uq, topic_hint=topic_hint,
                                                     conversation_state=o.get("conversation_state"))

    requested = (extract_part_candidates(uq, max=1) or [None])[0] or str(topic_hint or "").strip()
    em = resolve_evidence_part_match(results, requested)
    commerce_turn = is_procurement_quantity_follow_up(uq) or is_stock_or_price_follow_up(uq)

    if not policy_turn:
        if commerce_turn and em["listedPart"] and not em["exact"]:
            nm = build_rochester_near_miss_evidence_answer(results, requested, uq)
            if nm:
                out = nm
                issues.append("near_miss_evidence_override")
        elif commerce_turn and (answer_denies_catalog_listing(out, uq, results) or test(r"not verified in retrieved sources", out, "i")):
            hint = (str(em["listedPart"] or topic_hint or "").strip() or (state.get("partNumbers") or [None])[0] or requested or "")
            fixed = _try_procurement(uq, hint, results)
            if fixed:
                out = fixed
                issues.append("quantity_follow_up_catalog_override")
            elif should_replace_with_near_miss_evidence_answer(out, results, requested, uq):
                nm = build_rochester_near_miss_evidence_answer(results, requested, uq)
                if nm:
                    out = nm
                    issues.append("near_miss_evidence_override")
        elif requested and not keep_technical and should_replace_with_near_miss_evidence_answer(out, results, requested, uq):
            nm = build_rochester_near_miss_evidence_answer(results, requested, uq)
            if nm:
                out = nm
                issues.append("near_miss_evidence_override")

    if keep_technical and requested and em["listedPart"] and not em["exact"] and em["listedPart"] not in out:
        out = f"{out.strip()}\n\nRochester's closest catalogue line is **{em['listedPart']}**; confirm the full OPN before ordering."
    out = naturalize_assistant_voice(prune_hollow_datasheet_sections(out))
    out = apply_rochester_evidence_safeguards(out, search_results=results, user_query=uq)

    if o.get("require_next_step") and not NEXT_STEP_RE.search(out):
        if "contact-us" not in out and "Contact Us" not in out:
            out += "\n\nFor order-specific confirmation, contact Rochester Electronics via https://www.rocelec.com/contact-us."
            issues.append("added_next_step")

    return {"ok": not issues or all(i in ALLOWED_ISSUES for i in issues), "text": out, "issues": issues}


def rochester_no_match_guidance(part_hint: str = "") -> str:
    p = str(part_hint or "").strip()
    head = f"We do not list **{p}** exactly." if p else ROCHESTER_REFUSAL_LINE
    return (f"{head}\n\n"
            "Next steps: verify spelling and manufacturer suffix, share a datasheet or application requirements, or ask Rochester to check authorized inventory. "
            "If you have a near-match suffix, I can list it as a **possible match** for your confirmation — not as a confirmed substitute.")

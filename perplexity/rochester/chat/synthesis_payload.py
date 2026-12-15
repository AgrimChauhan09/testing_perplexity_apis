"""Grounded synthesis payload for the Rochester writer model.

Port of formatSearchResultsBlock, datasheetQuestionShapeRules and buildProSynthesisPayload from
server/chat/rochesterProTier.js. Instruction text comes verbatim from _synthesis_consts.py
(generated from the JS) so Python and Node send the model the same prompt.
"""
from __future__ import annotations

import os

from ..core.pipeline_debug import is_rochester_pipeline_debug, log_rochester_pipeline
from ..node_platform.client_config import ROCHESTER_CLIENT_CONFIG, resolve_system_prompt
from ..prompts.prompt_rules import build_follow_up_instruction, build_grounded_synthesis_rules
from ..prompts.rochester_prompt import build_rochester_turn_instructions
from ..shared.context_budget import trim_history_for_groq, truncate_text
from ..shared.conversation_context import format_topic_label
from ..util.js import num
from ..util.jsre import test
from ._synthesis_consts import (DATASHEET_ANSWER_CHECKLIST, DATASHEET_COMPUTE_TAIL, NUMBERS_AND_CLAIMS_RULE,
                                SHAPE_RULE_TEXTS)

ROCHESTER_ID = "rochester-electronics"


def _client_name(cfg) -> str:
    return (cfg or {}).get("defaultSource", {}).get("title") or (cfg or {}).get("clientId") or "the company"


def grounded_prompt_for_client(cfg=None, agent: bool = False) -> str:
    cfg = cfg or ROCHESTER_CLIENT_CONFIG
    company = _client_name(cfg)
    domain = (cfg.get("domains") or ["the official website"])[0]
    if agent:
        from ..prompts.max_prompt import build_rochester_max_prompt
        return build_rochester_max_prompt(company_name=company, domain=domain)
    if cfg.get("clientId") == ROCHESTER_ID and os.environ.get("ROCHESTER_COMPACT_PROMPT") != "0":
        from ..prompts.compact_prompt import ROCHESTER_COMPACT_SYSTEM_PROMPT
        return ROCHESTER_COMPACT_SYSTEM_PROMPT
    rules = build_grounded_synthesis_rules(company, domain, catalog=cfg.get("clientId") == ROCHESTER_ID, client_id=cfg.get("clientId") or "")
    return resolve_system_prompt(cfg) + rules


def format_search_results_block(results=None, client_config=None, max_snippet_chars=None, product_list_count=None) -> str:
    cfg = client_config or ROCHESTER_CLIENT_CONFIG
    results = results or []
    if not results:
        return f"No official {_client_name(cfg)} pages were returned for this query."
    max_snip = 320 if max_snippet_chars is None else max_snippet_chars
    list_n = num(product_list_count) if product_list_count is not None else float("nan")
    head = (f"PRODUCT LIST: {int(list_n)} distinct parts below — your answer must include all {int(list_n)} MPNs (one ## section each).\n\n"
            if list_n == list_n and list_n > 0 else "")
    rag_chars = num(os.environ.get("RAG_SNIPPET_CHARS") or 2800)
    blocks = []
    shown = [r for r in results if r.get("sourceType") != "catalog-meta"]
    for idx, item in enumerate(shown):
        title = item.get("title") or item.get("name") or f"{_client_name(cfg)} page"
        url = item.get("url") or item.get("link") or ""
        cap = max(max_snip, rag_chars, 900) if (item.get("sourceType") == "catalog" or item.get("officialTechnicalPdf")) else max_snip
        snippet = truncate_text(item.get("snippet") or item.get("content") or item.get("text") or item.get("description") or "", int(cap))
        pv = item.get("parametricValidation") or {}
        if pv.get("tier") == "verified" or pv.get("match"):
            label = f"[{idx + 1}] (OFFICIAL DATASHEET PDF — PARAMETRIC VERIFIED) {title}"
        elif item.get("officialTechnicalPdf") or item.get("sourceType") == "datasheet":
            label = f"[{idx + 1}] (OFFICIAL DATASHEET PDF) {title}"
        elif item.get("sourceType") == "catalog":
            label = f"[{idx + 1}] (ROCHESTER CATALOGUE) {title}"
        else:
            label = f"[{idx + 1}] {title}"
        blocks.append(f"{label}\nURL: {url}\n{str(snippet).strip()}")
    return head + "\n\n".join(blocks)


_SHAPE_TESTS = [
    lambda q: test(r"\b(?:grades?|suffix(?:es)?|versions?|variants?)\b", q, "i") and test(r"\b(?:compare|comparison|vs\.?|versus|differ|between|each)\b|\b[A-Z]\s*,\s*[A-Z]\s*(?:,|and)\s*[A-Z]\b", q, "i"),
    lambda q: test(r"\b(?:thresholds|currents|limits|ratings|voltages|resistances|times)\b", q, "i"),
    lambda q: test(r"\bcascad\w*|\btwo of them\b|\bsecond stage\b|\blast stage\b|\bstages\b", q, "i") and test(r"\bP1\s?dB|compression|input power\b", q, "i"),
    lambda q: test(r"\b\d+(?:\.\d+)?\s*m?A\s*(?:to|-|–)\s*\d+(?:\.\d+)?\s*m?A\b|\bload range\b|\bover (?:a|the) load\b", q, "i"),
    lambda q: test(r"\bwhich (?:value|one|number)\b.*\b(?:design|use)\b|\bfront page\b|\btable says\b|\bdesign with\b", q, "i"),
    lambda q: test(r"\bat\s*[-−]?\d+\s*°\s*C\b", q, "i"),
    lambda q: test(r"\befficien\w*|\bη\b", q, "i") and test(r"\b(?:hot|die|junction|dissipat\w*|loss(?:es)?|heat|temperature)\b", q, "i"),
    lambda q: test(r"\btoleran\w*|\baccuracy\b|\bbudget\b|\bwindow\b|±\s?\d", q, "i"),
    lambda q: test(r"\bguarantee\w*\b[^.?]{0,60}\b(?:start|turn[\s-]?on|trip|switch|reach|latch|wake)\w*|\b(?:start|turn[\s-]?on)\w*\b[^.?]{0,40}\bguarantee\w*", q, "i"),
    lambda q: test(r"\b(?:h[\s-]?bridge|bridge|motor|half[\s-]?bridge)\b", q, "i") and test(r"\b(?:power|dissipat\w*|burn|hot|die|junction|temperature|loss)\b", q, "i"),
    lambda q: test(r"\b(?:ok(?:ay)?|fine|acceptable|safe|allowed|within|alright|good enough)\b", q, "i") and test(r"\d(?:\.\d+)?\s*(?:k?V|m?A|°\s?C|kHz|MHz)\b", q, "i"),
    lambda q: test(r"\bbi-?directional\b|\bmid[\s-]?(?:supply|scale|rail)\b|\breference\b[^.?]{0,40}\b(?:mid|half)\b|[+]/-\s?\d|±\s?\d+(?:\.\d+)?\s*m?A\b", q, "i") and test(r"\bgain\b|\bversion\b|\bvariant\b|\bADC\b", q, "i"),
    lambda q: test(r"\b(?:set|program|adjust|configure)\w*\b[^.?]{0,40}\b(?:current\s+limit|limit|trip|threshold|ilim|itrip)\b|\b(?:current\s+limit|ilim|itrip)\b[^.?]{0,30}\bto\s+\d", q, "i"),
    lambda q: test(r"\breset\b[^.?]{0,40}\b(?:release|time-?out|delay|deassert|stays?)\b|\b(?:delay|time)\b[^.?]{0,50}\breset\s+release\b", q, "i"),
]
assert len(_SHAPE_TESTS) == len(SHAPE_RULE_TEXTS)


def datasheet_question_shape_rules(question: str = "") -> str:
    q = str(question or "")
    rules = [text for check, text in zip(_SHAPE_TESTS, SHAPE_RULE_TEXTS) if check(q)]
    return ("\n\nAlso for this question:\n- " + "\n- ".join(rules)) if rules else ""


def build_pro_synthesis_payload(request_payload=None, search_block: str = "", model: str = "gpt-4.1-mini", *, budget=None,
                                synthesizer: str = "groq", client_config=None, topic_hint: str = "", product_list_count=None,
                                is_follow_up: bool = False, is_narrow_follow_up: bool = False, conversation_state=None,
                                datasheet_rag_mode: bool = False, rag_theory_only_turn: bool = False, rag_mixed_turn: bool = False,
                                conversation_constraints_text: str = "", parametric_context=None, part_finder_context=None,
                                rag_policy_turn: bool = False, rag_perplexity_fallback_turn: bool = False,
                                turn_interpretation=None) -> dict:
    request_payload = request_payload or {}
    cfg = client_config or ROCHESTER_CLIENT_CONFIG
    incoming = request_payload.get("messages") if isinstance(request_payload.get("messages"), list) else []
    non_system = [m for m in incoming if m and m.get("role") != "system"]
    system = grounded_prompt_for_client(cfg)
    last_user = non_system[-1] if non_system else None
    history = trim_history_for_groq(non_system[:-1], budget or {})
    question = str(last_user.get("content") or "").strip() if last_user else ""
    st = conversation_state or {}
    follow = bool(is_follow_up and (topic_hint or product_list_count or (
        cfg.get("clientId") == ROCHESTER_ID and (st.get("priorRecommendedMpns") or st.get("partNumbers")))))
    topic_label = format_topic_label(topic_hint or "")
    if cfg.get("clientId") == ROCHESTER_ID:
        meta = {} if is_rochester_pipeline_debug() else None
        body = build_rochester_turn_instructions(
            messages=incoming, question=question, topic_hint=topic_label, is_follow_up=follow, is_narrow_follow_up=bool(is_narrow_follow_up),
            conversation_state=conversation_state, datasheet_rag_mode=bool(datasheet_rag_mode), theory_only_turn=bool(rag_theory_only_turn),
            mixed_theory_rag_turn=bool(rag_mixed_turn), product_list_count=product_list_count,
            conversation_constraints_text=str(conversation_constraints_text or "").strip(), parametric_context=parametric_context,
            part_finder_context=part_finder_context, policy_informational_turn=bool(rag_policy_turn),
            rag_perplexity_fallback_turn=bool(rag_perplexity_fallback_turn), compose_meta=meta)
        interp = turn_interpretation or {}
        if interp.get("reason") and " " in str(interp["reason"]).strip():  # a resolved sentence, never a route label
            body += (f'\n\nLATEST MESSAGE, RESOLVED AGAINST THE CONVERSATION: "{interp["reason"]}"'
                     + (f" (part: {interp['part']})" if interp.get("part") else "") + ". Answer exactly that.")
        if meta:
            log_rochester_pipeline("TURN_INSTRUCTIONS", {
                "turnId": meta.get("turnId"), "routing": meta.get("routing"), "instructionBlocks": meta.get("instructionBlocks"),
                "includesConversationConstraints": meta.get("includesConversationConstraints"),
                "includesPromptBlock": meta.get("includesPromptBlock"),
                "activeMpn": topic_label or ((st.get("partNumbers") or [None])[-1]), "questionPreview": question[:160],
                "bodyInstructionChars": len(body), "historyMessageCount": len(history) + 1,
                "datasheetRagMode": bool(datasheet_rag_mode), "ragPerplexityFallbackTurn": bool(rag_perplexity_fallback_turn),
            })
    elif is_narrow_follow_up:
        body = ((f"Follow-up about {topic_label}. " if topic_label else "Follow-up question. ")
                + "Answer ONLY what was asked — 2 to 4 short sentences, plain prose (no ## headings, no tables, no bullet lists, no design/safety/mechanical sections, no related questions, no source lists).\n"
                + "Give exact numbers from the snippets. For output power include forced-air vs convection ratings when relevant.\n")
    else:
        body = ((build_follow_up_instruction(topic_label) if is_follow_up else
                 (f"Follow-up about {topic_label}. Stay on topic.\n" if follow and topic_label else ""))
                + (f"The subject of this question is {topic_label}. Only report facts the results attribute to {topic_label}.\n"
                   if topic_label and not is_follow_up else "")
                + f"Use ONLY the numbered live search results from {cfg['domains'][0]} below.\n"
                + "Before writing, check spelling, grammar, symbol rendering, and consistency between every name and its quoted facts. Never output raw LaTeX. If a requested fact is not in the sources, say what is verified and what remains unverified.\n"
                + "Write a long, professional answer in the same style as a grounded product answer: exact facts from the snippets, with ## sections only where they apply.\n"
                + "Use a markdown table when the answer compares multiple products, manufacturers, programs, specifications, or options.\n"
                + 'Do NOT write "Not specified in snippets". Do not invent model names, stock, prices, or lifecycle claims.\n'
                + "Do NOT add ## Official sources or any link/source bullet list — the server adds verified source links separately.\n"
                + "End with ## Related questions (4–6 bullets). No --- horizontal rules. No bare URLs in the body.\n")
    body += NUMBERS_AND_CLAIMS_RULE
    if datasheet_rag_mode:
        body += DATASHEET_ANSWER_CHECKLIST
    compute_tail = DATASHEET_COMPUTE_TAIL if datasheet_rag_mode else ""
    shape_tail = datasheet_question_shape_rules(question) if datasheet_rag_mode else ""
    enriched = {"role": "user", "content": f"{body}\n{search_block}\n\nQuestion: {question}{compute_tail}{shape_tail}"}
    t = request_payload.get("temperature")
    payload = {"model": model, "messages": [{"role": "system", "content": system}, *history, enriched],
               "temperature": 0.2 if t is None else t, "stream": True, "max_tokens": request_payload.get("max_tokens") or 4096}
    if synthesizer == "perplexity":
        payload["return_citations"] = True
        payload["return_related_questions"] = True
    return payload

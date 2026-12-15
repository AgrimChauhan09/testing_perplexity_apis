"""Rochester chat flow as a LangGraph StateGraph.

    conversational ─► (greeting / ack / topic switch → canned reply) ─► END
          │
          ▼
       classify (LLM intent + query resolution) ─► route
          ├─ part_technical / general_theory ─► retrieve_datasheet ─► generate ─► finalize ─► END
          ├─ commerce ─► commerce (orchestrator tool loop on live catalogue │ catalogue search ─► generate ─► finalize) ─► END
          ├─ resolver task find_parts / replacement, or "which of these…" follow-up ─► find_parts ─► generate ─► finalize
          ├─ policy (site / service question) ─► retrieve_policy (site index + product-origin row) ─► generate ─► finalize
          ├─ parametric ─► retrieve_parametric (discover → validate → live stock) ─► generate ─► finalize
          └─ other ─► generate ─► finalize ─► END

Routing follows Node's interpretRochesterQueryRoute (LLM intent first; a device-behaviour question
misread as policy goes to the datasheet path). finalize mirrors the Pro tier post-processing:
validate → spec grounding → min/typ/max relabel + correction → review pass → product origin →
site sources → parametric fallback → part-finder table → finalizeGroundedSearchAnswer.

The datasheet path mirrors Node's Pro tier / answerDatasheetRagWithGroq:
  Milvus hits (already scoped to verified datasheets) → ragHitsToSearchResults → rank
  → buildProSynthesisPayload (Rochester system prompt, turn instructions, datasheet checklist,
    grade-sibling / variant / package notes, evidence notes) → fitGroqSynthesisPayload → writer
  → validateRochesterAnswer → sanitize → near-miss guard → finalizeGroundedSearchAnswer.
"""
from __future__ import annotations

import logging
import os
from typing import Any, Literal, TypedDict

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langgraph.graph import END, START, StateGraph

from ..answer.answer_review import ANSWER_REVIEW_PROMPT, MIN_TYP_MAX_CORRECTION_SYSTEM
from ..answer.answer_presentation import present_rochester_answer
from ..answer.answer_validate import validate_rochester_answer
from ..answer.engineering_constraint_answer import try_answer_engineering_constraint_follow_up
from ..catalog.catalog_continuation import resolve_catalog_list_continuation
from ..answer.deterministic_answers import is_bare_part_number_turn, is_part_identification_query, is_rochester_prior_answer_recall_turn
from ..shared.conversation_context import is_part_identity_confirmation_follow_up, is_typo_clarification_follow_up
from ..chat.pro_turn import (CONVERSATION_RECALL_RE, answer_from_conversation, needs_rochester_part_number, resolve_memory_first,
                             rochester_deterministic_answer)
from ..util.jsre import search as _re_search, test as _re_test
from ..commerce.commerce_intent import product_list_count_from_query
from ..answer.deterministic_answers import is_rochester_datasheet_turn, rochester_user_requested_official_sources
from ..answer.min_typ_max_repair import find_min_typ_max_contradictions, repair_min_typ_max_labels
from ..answer.spec_grounding import guard_ungrounded_spec_values
from ..chat.informational import (ROCHESTER_ITEM_ORIGIN_QUESTION_RE, append_rochester_site_sources, build_rochester_product_origin_row,
                                  enforce_rochester_product_origin, fetch_rochester_informational_evidence, mark_rochester_site_evidence)
from ..answer.evidence_match import (build_rochester_near_miss_evidence_answer, is_near_miss_part_evidence_turn,
                                     resolve_documented_family_match, resolve_evidence_part_match,
                                     should_replace_with_near_miss_evidence_answer)
from ..answer.evidence_notes import compose_evidence_notes
from ..catalog.catalog import fetch_rochester_catalog_evidence, fetch_rochester_commerce_search_results, lookup_rochester_catalog
from ..catalog.catalog_extract import dedupe_catalog_search_results
from ..core.orchestrator import run_rochester_orchestrator, should_delegate_to_rochester_orchestrator
from ..node_platform.client_config import ROCHESTER_CLIENT_CONFIG
from ..chat.synthesis_payload import build_pro_synthesis_payload, format_search_results_block
from ..intent.conversation_state import build_rochester_conversation_state
from ..intent.conversational_intent import classify_rochester_user_turn
from ..intent.engineering_signals import is_engineering_spec_numeric_turn
from ..intent.information_need import build_part_scoped_rag_query
from ..intent.intent_classifier import classify_rochester_turn_with_llm
from ..intent.query_constraints import format_constraints_for_synthesis, merge_conversation_constraints
from ..intent.query_interpretation import (COMMERCE_LIVE, DATASHEET_RAG, PARAMETRIC_RAG, PERPLEXITY_GROUNDED,
                                           interpret_rochester_query_route)
from ..prompts.rochester_prompt import is_rochester_parametric_engineering_query
from ..rag.parametric_rag import search_parametric_datasheet_rag
from ..rag.part_finder import (NEW_SEARCH_CUE_RE, is_shown_parts_follow_up, part_finder_applies, replace_first_markdown_table, replace_recommendation_section,
                               run_rochester_part_finder, run_shown_parts_follow_up, soften_full_match_claims)
from ..shared.conversation_entities import resolve_ordinal_product_index
from ..shared.parametric_presentation import build_parametric_turn_addendum, try_build_deterministic_parametric_answer
from ..rag.datasheet_rag import rag_hits_to_search_results
from ..rag.document_scoped import with_part_document_evidence
from ..rag.milvus_rag import search_datasheet_rag_milvus
from ..rag.rag_synthesis import append_rag_numeric_hint, rag_groq_budget, rag_snippet_chars, rag_top_k
from ..shared.answer_sanitizer import sanitize_grounded_answer_text
from ..shared.context_budget import fit_groq_synthesis_payload, parse_budget_from_env
from ..shared.conversation_context import slice_messages_for_active_topic_window
from ..shared.grounded_answer_finalize import finalize_grounded_search_answer, rank_search_results_for_query
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part, normalize_part_key
from .llm import call_chat_adapter, synthesis_llm

log = logging.getLogger("rochester.graph")


class ChatState(TypedDict, total=False):
    question: str
    messages: list[dict]          # prior thread [{role, content}], latest user turn last
    route: str
    intent: dict | None
    part: str
    rag: dict                     # raw Milvus retrieval output (route, numericClock, requestedPart, …)
    search_results: list[dict]    # evidence rows the writer reads (Node's searchResults)
    topic_hint: str
    conversation_state: dict
    answer: str
    pending: str
    evidence_kind: str            # "datasheet" | "catalog" | "site" | "parametric" | "part_finder" | ""
    query_route: dict | None      # interpretRochesterQueryRoute result
    fallback_route: str           # where find_parts goes when the finder has no answer
    part_finder_context: dict | None
    parametric_context: dict | None
    rag_policy_turn: bool
    site_rows: list[dict]         # Rochester-site rows for the Sources block
    synth_messages: list[dict]    # final writer payload (for the review pass)
    memory: dict | None           # per-MPN product memory of the thread (intent/product_memory.py)
    tier: str                     # "pro" (datasheet RAG) | "standard" (Serper rocelec.com web + catalogue, no RAG)


def _thread(state: ChatState) -> list[dict]:
    msgs = [m for m in (state.get("messages") or []) if isinstance(m, dict)]
    if not msgs or msgs[-1].get("role") != "user":
        msgs = [*msgs, {"role": "user", "content": state["question"]}]
    return slice_messages_for_active_topic_window(msgs) or [{"role": "user", "content": state["question"]}]


async def conversational(state: ChatState) -> ChatState:
    turn = classify_rochester_user_turn(state["question"], state.get("messages") or [])
    if turn["skipRetrieval"] and turn.get("reply"):
        return {"route": "reply", "answer": turn["reply"]}
    q = state["question"]
    msgs = state.get("messages") or []
    clarify = needs_rochester_part_number(q, msgs, turn.get("confirmedMpn") or "")
    if clarify:
        return {"route": "reply", "answer": clarify}
    if _re_test(CONVERSATION_RECALL_RE, q, "i") and msgs:
        # Memory recall ("remind me my project name"): the answer is in the conversation, not in the documents.
        try:
            recall = await answer_from_conversation([*msgs, {"role": "user", "content": q}], q, lambda m: _one_shot(m, 15))
        except Exception as err:  # noqa: BLE001
            log.warning("[recall] conversation answer failed: %s", err)
            recall = ""
        if recall:
            return {"route": "reply", "answer": recall}
    return {"route": "classify", "part": turn.get("confirmedMpn") or ""}


_ROUTE_NODE = {PERPLEXITY_GROUNDED: "retrieve_policy", PARAMETRIC_RAG: "retrieve_parametric", COMMERCE_LIVE: "commerce",
               DATASHEET_RAG: "retrieve_datasheet"}


async def classify(state: ChatState) -> ChatState:
    q = state["question"]
    msgs = state.get("messages") or []
    thread = [*msgs, {"role": "user", "content": q}]
    delegate = should_delegate_to_rochester_orchestrator(q, thread, state.get("part") or "", True, ROCHESTER_CLIENT_CONFIG)
    mem = resolve_memory_first(q, thread, state.get("part") or "", delegate)
    if mem["answer"]:
        # The thread already holds the answer (facet, list filter, comparison, quantity × quoted price).
        return {"route": "memory_answer", "answer": mem["answer"], "memory": mem["memory"], "topic_hint": mem["topic"]}
    if mem["topic"] and not state.get("part"):
        state = {**state, "part": mem["topic"]}
    if msgs and not state.get("part"):
        # Ambiguous follow-up ("give me its datasheet"): resolve the part it refers to from the thread.
        from ..chat.pro_turn import contextualize_follow_up_topic
        ctx_part = await contextualize_follow_up_topic(q, thread, "", lambda m: _one_shot(m, 5))
        if ctx_part:
            state = {**state, "part": ctx_part}
    intent = await classify_rochester_turn_with_llm(q, msgs, call_chat_adapter())
    name = (intent or {}).get("intent") or "part_technical"
    part = state.get("part") or (intent or {}).get("part") or (extract_part_candidates(q, max=1) or [""])[0]
    query_route = interpret_rochester_query_route(q, msgs, topic_hint=state.get("part") or "", llm_intent=intent)
    node = _ROUTE_NODE.get((query_route or {}).get("route")) or ("retrieve_datasheet" if name in ("part_technical", "general_theory") else "generate")
    # Node runs the part finder before every other strategy: resolver task find_parts / replacement,
    # or a question about the parts listed in the previous answer.
    shown = name not in ("policy", "other") and is_shown_parts_follow_up(q, msgs)
    if state.get("tier") == "standard" and node in ("retrieve_datasheet", "retrieve_parametric", "retrieve_policy"):
        # Standard = Serper + LLM: no datasheet RAG and no part finder (Node enterRochesterWebOnlyTier).
        return {"intent": intent, "route": "retrieve_web", "part": part, "query_route": query_route, "memory": mem["memory"]}
    if (not shown and msgs and resolve_ordinal_product_index(q) >= 0 and state.get("part")
            and not _re_test(NEW_SEARCH_CUE_RE, q, "i") and node in ("retrieve_datasheet", "generate")):
        # "the first part" / "the second one" / "top pick": one part of the previous list (memory-first already resolved it) - its datasheet, not a new search.
        return {"intent": intent, "route": "retrieve_datasheet", "part": state["part"], "query_route": query_route, "memory": mem["memory"]}
    task = str(((intent or {}).get("resolution") or {}).get("task") or "none")
    if (not shown and msgs and state.get("part") and task == "none" and not _re_test(NEW_SEARCH_CUE_RE, q, "i")
            and node in ("retrieve_datasheet", "generate", "retrieve_parametric")):
        # A follow-up about the part being discussed ("cold-junction compensation with that one?", "output range at gain 2?")
        # is answered from that part's datasheet; the finder re-runs only when the resolver asks for parts again.
        return {"intent": intent, "route": node, "part": state["part"], "query_route": query_route, "memory": mem["memory"]}
    if shown or part_finder_applies(intent):
        return {"intent": intent, "route": "find_parts", "fallback_route": node, "part": part, "query_route": query_route, "memory": mem["memory"]}
    return {"intent": intent, "route": node, "part": part, "query_route": query_route, "memory": mem["memory"]}


async def find_parts(state: ChatState) -> ChatState:
    q = state["question"]
    msgs = state.get("messages") or []
    out = None
    try:
        if (state.get("intent") or {}).get("intent") not in ("policy", "other") and is_shown_parts_follow_up(q, msgs):
            out = await run_shown_parts_follow_up(q, msgs, ROCHESTER_CLIENT_CONFIG)
        if not out and part_finder_applies(state.get("intent")):
            out = await run_rochester_part_finder(state.get("intent"), q, ROCHESTER_CLIENT_CONFIG, msgs)
    except Exception as err:  # noqa: BLE001
        log.warning("[Rochester part finder] failed: %s", err)
        out = None
    if not out:
        return {"route": state.get("fallback_route") or "retrieve_datasheet"}
    ctx = {"addendum": out["addendum"], "mode": out["mode"], "requirements": out["requirements"], "table": out.get("table") or "",
           "recommendation": out.get("recommendation") or ""}
    return {"route": "part_finder", "search_results": out["rows"], "part_finder_context": ctx, "evidence_kind": "part_finder", "topic_hint": ""}


def _site_key() -> str:
    return str(os.environ.get("PERPLEXITY_API_KEY") or "").strip()


async def retrieve_policy(state: ChatState) -> ChatState:
    """Rochester site / service question: site-index evidence (+ the part's PRODUCT ORIGIN row when the
    question is about where one item comes from)."""
    q = state["question"]
    route = state.get("query_route") or {}
    topic = state.get("part") or ""
    rows = [mark_rochester_site_evidence(r) for r in await fetch_rochester_informational_evidence(
        q, topic_hint=topic, query_route=route, perplexity_api_key=_site_key(), client_config=ROCHESTER_CLIENT_CONFIG,
        max_search_results=6, messages=state.get("messages") or [])]
    site_rows = rows
    origin_part = (extract_part_candidates(q, max=1) or [""])[0] or topic
    from ..util.jsre import test as _test
    if origin_part and _test(ROCHESTER_ITEM_ORIGIN_QUESTION_RE, q, "i"):
        try:
            origin_rows = await fetch_rochester_catalog_evidence(origin_part, ROCHESTER_CLIENT_CONFIG)
        except Exception:  # noqa: BLE001
            origin_rows = []
        origin = build_rochester_product_origin_row(origin_rows[0] if origin_rows else None, origin_part)
        if origin:
            rows = [origin, *rows]
    return {"search_results": rows, "site_rows": site_rows, "evidence_kind": "site", "rag_policy_turn": route.get("kind") == "service_policy",
            "rag": {"route": "theory"} if route.get("kind") == "general_theory" else {}, "topic_hint": topic}


async def retrieve_parametric(state: ChatState) -> ChatState:
    q = state["question"]
    msgs = state.get("messages") or []
    out = await search_parametric_datasheet_rag(q, ROCHESTER_CLIENT_CONFIG, messages=msgs)
    follow = any((m or {}).get("role") == "assistant" for m in msgs) and not is_rochester_parametric_engineering_query(q)
    ctx = {"requirements": out["requirements"], "validationSummary": out["validationSummary"],
           "addendum": build_parametric_turn_addendum(out["searchResults"], out["requirements"], user_query=q, is_follow_up=follow)}
    return {"search_results": out["searchResults"], "parametric_context": ctx, "evidence_kind": "parametric", "topic_hint": ""}


async def retrieve_datasheet(state: ChatState) -> ChatState:
    q = state["question"]
    thread = _thread(state)
    named = extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0] or state.get("part") or ""
    requested = named
    top_k = int(rag_top_k())
    # Pro tier's RAG query: a part-scoped keyword bag for THIS question; spec / numeric asks also
    # pull the recommended-operating-conditions and absolute-maximum tables (where supply ranges live).
    if named and is_engineering_spec_numeric_turn(q):
        rag_query = f"{build_part_scoped_rag_query(named, q, part_hints=[state.get('part') or ''])} recommended operating conditions absolute maximum ratings"
    elif named:
        rag_query = build_part_scoped_rag_query(named, q, part_hints=[state.get("part") or ""])
    else:
        rag_query = q
    opts = {"messages": thread, "conversationState": build_rochester_conversation_state(thread, q), "userQuestion": q,
            "threadMessages": state.get("messages") or [], "requestedPart": requested or None}
    list_plan = product_list_count_from_query(q) if not named else None
    if list_plan and list_plan.get("count"):
        # "List N parts with specs": N catalogue products, each with its own datasheet snippet.
        from ..rag.datasheet_ask import search_datasheet_rag_for_product_list
        rows = await search_datasheet_rag_for_product_list(q, list_plan["count"], ROCHESTER_CLIENT_CONFIG, **opts)
        if rows:
            return {"search_results": rows, "evidence_kind": "catalog", "topic_hint": "", "route": "retrieve_datasheet"}
    rag = await search_datasheet_rag_milvus(rag_query, top_k, opts)
    required_mfr = str(((state.get("intent") or {}).get("resolution") or {}).get("manufacturer") or "")
    if not required_mfr and not _re_test(r"\b(?:any|other|different|another)\s+(?:manufacturer|vendor|brand|maker)s?\b", q, "i"):
        # The resolver does not carry the maker into a follow-up such as "driver dissipation with those MOSFETs?": the user's own
        # earlier words in this thread still set it ("Recommend a TI dual low-side gate driver").
        for m in reversed([str(x.get("content") or "") for x in (state.get("messages") or []) if (x or {}).get("role") == "user"]):
            hit = _re_search(r"\b(?:TI|Texas Instruments|Analog Devices|ADI|Infineon|NXP|STMicro\w*|Microchip|onsemi|ON Semi\w*|Renesas|Maxim|Vishay|Nexperia|ROHM|Toshiba)\b", m)
            if hit:
                required_mfr = "Texas Instruments" if hit.group(0) == "TI" else hit.group(0)
                break
    if not named and required_mfr and rag.get("results"):
        from ..rag.part_source import keep_manufacturer_hits
        rag = {**rag, "results": await keep_manufacturer_hits(rag["results"], required_mfr)}
    # Named part: if the hits miss what was asked, search inside that part's own datasheet too.
    rag = await with_part_document_evidence(rag, rag_query, top_k, opts)
    results = rag_hits_to_search_results(rag.get("results") or [])
    requested = rag.get("requestedPart") or requested or (extract_part_candidates(q, max=1) or [""])[0]
    # Pro tier (the live widget): Milvus already scoped the chunks to datasheets verified for the
    # part, so they are NOT re-filtered by exact MPN or deduped by URL (every chunk of one PDF shares
    # a URL; a "filed as LM158DT" datasheet verified for LM358DR would be dropped). Rank for the
    # writer, then keep every datasheet row the ranker dropped.
    ranked = rank_search_results_for_query(results, q)
    kept = {id(r) for r in ranked}
    results = [*ranked, *[r for r in results if r.get("sourceType") == "datasheet" and id(r) not in kept]]
    match = resolve_evidence_part_match(results, requested)
    first = (rag.get("results") or [{}])[0] if rag.get("results") else {}
    # Pro tier: the topic is the part the user named (LM358DR), not the name the datasheet is filed
    # under (LM158DT) — the grade-sibling / variant notes key on it.
    topic = requested or match.get("listedPart") or first.get("product") or ""
    # Pro tier: a named part's live catalogue record goes in front of the datasheet rows, so the
    # writer sees the orderable line (stock, package, life cycle) under the part's own name.
    if named and str(rag.get("route") or "").lower() != "theory":
        try:
            # Node calls fetchRochesterCatalogEvidence here, whose OPN gate needs 8 characters: a 7-char
            # MPN (LM358DR) never got its catalogue row. Look the named part up directly (6+ chars).
            catalog = await lookup_rochester_catalog(named, ROCHESTER_CLIENT_CONFIG)
        except Exception:  # noqa: BLE001
            catalog = []
        # The OPN search also returns sibling lines (LM358DR2G next to LM358DR); their datasheet rows
        # (an onsemi PDF) then became the answer's datasheet link. Keep the exact line when listed.
        key = normalize_part_key(named)

        def _row_part(r):
            return normalize_part_key(r.get("listProductMpn") or str(r.get("title") or "").split("|")[0].replace("datasheet (PDF)", ""))

        exact = [r for r in catalog if _row_part(r) == key]
        catalog = exact or catalog
        if catalog:
            sheet_rows = [r for r in results if r.get("sourceType") != "catalog" and not r.get("officialCatalogRecord")]
            results = [*dedupe_catalog_search_results([*catalog, *results]), *sheet_rows]
    return {"rag": {k: v for k, v in rag.items() if k != "results"}, "search_results": results, "part": requested, "topic_hint": topic,
            "evidence_kind": "datasheet", "conversation_state": build_rochester_conversation_state(_thread(state), q)}


async def retrieve_web(state: ChatState) -> ChatState:
    """Standard tier: Serper search on rocelec.com + the named part's live catalogue line."""
    from ..shared.llm_provider_config import resolve_serper_api_key, resolve_serper_search_url
    from ..shared.web_search import fetch_serper_search_results
    q = state["question"]
    thread = _thread(state)
    cs = build_rochester_conversation_state(thread, q)
    search_q = f"{q} {cs.get('searchAugment') or ''}".strip() if len(thread) > 1 else q
    key = resolve_serper_api_key()
    try:
        web = await fetch_serper_search_results(search_q, key, resolve_serper_search_url(), ROCHESTER_CLIENT_CONFIG["domains"],
                                                min(20, max(1, int(os.environ.get("LLM_STANDARD_SEARCH_MAX_RESULTS") or 8)))) if key else []
    except Exception as err:  # noqa: BLE001
        log.warning("[Rochester standard] Serper failed: %s", err)
        web = []
    named = extract_requested_catalog_part(q) or state.get("part") or ""
    catalog = []
    if named:
        try:
            catalog = await lookup_rochester_catalog(named, ROCHESTER_CLIENT_CONFIG)
        except Exception:  # noqa: BLE001
            catalog = []
    results = [*dedupe_catalog_search_results(catalog), *rank_search_results_for_query(web, q)]
    return {"search_results": results, "part": named, "topic_hint": named, "evidence_kind": "site", "conversation_state": cs}


async def commerce(state: ChatState) -> ChatState:
    """Stock / price / availability turn: the orchestrator answers from live commerce tools; otherwise
    the live catalogue search feeds the writer (Node's COMMERCE_LIVE route)."""
    q = state["question"]
    msgs = _thread(state)
    part = extract_requested_catalog_part(q) or state.get("part") or ""
    if should_delegate_to_rochester_orchestrator(q, msgs, part, True, ROCHESTER_CLIENT_CONFIG):
        try:
            orch = await run_rochester_orchestrator(q, msgs, part, ROCHESTER_CLIENT_CONFIG)
        except Exception as err:  # noqa: BLE001
            orch = {"ok": False, "error": str(err)}
        if orch.get("ok") and orch.get("text"):
            return {"answer": sanitize_grounded_answer_text(orch["text"], messages=state.get("messages") or []), "route": "commerce_tools",
                    "topic_hint": part}
    # "5 more": page the same catalogue list, skipping the parts already shown.
    cont = resolve_catalog_list_continuation(state.get("messages") or [], q)
    rows = await fetch_rochester_commerce_search_results(part or (cont or {}).get("baseUserQuery") or q, ROCHESTER_CLIENT_CONFIG, max_results=10,
                                                         catalog_continuation=cont)
    rows = [r for r in rows if r.get("sourceType") == "catalog" or r.get("officialCatalogRecord")] or rows
    site_rows: list[dict] = []
    route = state.get("query_route") or {}
    if ((route.get("llmIntent") or {}).get("needsSiteInfo")):
        # Delivery / lead time / order process: the catalogue has the stock, the answer is on Rochester's site.
        try:
            site = await fetch_rochester_informational_evidence(q, topic_hint=part, query_route={**route, "kind": "service_policy"},
                                                                perplexity_api_key=_site_key(), client_config=ROCHESTER_CLIENT_CONFIG,
                                                                max_search_results=6, messages=state.get("messages") or [])
        except Exception:  # noqa: BLE001
            site = []
        site_rows = [mark_rochester_site_evidence(r) for r in site]
        rows = [*rows, *site_rows]
    return {"search_results": rows, "evidence_kind": "catalog", "topic_hint": part, "part": part, "site_rows": site_rows}


def _variant_notes(topic: str, results: list[dict]) -> str:
    """Pro tier's ordering-code package / grade-sibling / variant / operating-range / publisher notes."""
    if not topic:
        return ""
    from ..answer.datasheet_publisher import datasheet_publisher_note
    from ..rag.table_conditions import grade_sibling_note, operating_range_note, orderable_package_note, variant_feature_note
    text = "\n".join(r.get("snippet") or r.get("content") or r.get("text") or "" for r in results)
    note = "\n".join(x for x in (orderable_package_note(topic, text), grade_sibling_note(topic, text),
                                 variant_feature_note(topic, text), operating_range_note(topic, text)) if x)
    key = normalize_part_key(topic)
    row = next((r for r in results if (r.get("sourceType") == "catalog" or r.get("officialCatalogRecord"))
                and normalize_part_key(str(r.get("title") or "").split("|")[0]) == key), None) or {}
    maker = str(row.get("manufacturer") or (str(row.get("title") or "").split("|")[1:2] or [""])[0]).strip()
    sheet = "\n".join(f"{r.get('url') or r.get('link') or ''}\n{r.get('snippet') or r.get('content') or r.get('text') or ''}"
                      for r in results if r.get("officialTechnicalPdf") or r.get("sourceType") == "datasheet")
    identity = datasheet_publisher_note(topic, maker, sheet)
    return "\n".join(x for x in (identity, note) if x)


def _to_lc(messages: list[dict]):
    out = []
    for m in messages:
        role, content = m.get("role"), str(m.get("content") or "")
        out.append(SystemMessage(content) if role == "system" else AIMessage(content) if role == "assistant" else HumanMessage(content))
    return out


async def generate(state: ChatState) -> ChatState:
    q = state["question"]
    results = state.get("search_results") or []
    kind = state.get("evidence_kind") or ""
    datasheet_mode = kind == "datasheet"
    pf = state.get("part_finder_context")
    param = state.get("parametric_context")
    policy_turn = bool(state.get("rag_policy_turn"))
    # Node: topicHint is "" in the payload for policy / parametric turns (and part-finder turns carry no single part).
    topic = "" if (policy_turn or param or pf) else (state.get("topic_hint") or "")
    rag = state.get("rag") or {}
    conv_state = state.get("conversation_state") or build_rochester_conversation_state(_thread(state), q)
    budget = rag_groq_budget(parse_budget_from_env())
    block = format_search_results_block(results, max_snippet_chars=rag_snippet_chars())
    if datasheet_mode:
        block = append_rag_numeric_hint(block, rag.get("numericClock"))
    notes = _variant_notes(topic, results) if datasheet_mode else ""
    if datasheet_mode and os.environ.get("ROCHESTER_COMPUTED_NOTES") != "0":
        from ..answer.computed_notes import grade_coverage_note, register_code_note, variant_row_note
        notes = "\n\n".join(x for x in (notes, grade_coverage_note(topic, results), variant_row_note(topic, results),
                                         register_code_note(q, results)) if x)
    search_block = "\n\n".join(x for x in (notes, "", block) if x)
    part = extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0] or topic
    evidence_notes = compose_evidence_notes(family_match=resolve_documented_family_match(results, part), coverage=rag.get("evidenceCoverage"),
                                            user_query=q, search_results=results, part=part) if datasheet_mode else ""
    if kind in ("site", "parametric", "part_finder") and not (pf and pf.get("mode") == "shown_parts"):
        # Accumulated conversation requirements (temperature, flash, …) for the writer.
        constraints = format_constraints_for_synthesis(merge_conversation_constraints(_thread(state), q))
        evidence_notes = "\n\n".join(x for x in (constraints, evidence_notes) if x)
    if is_engineering_spec_numeric_turn(q) and topic and (state.get("query_route") or {}).get("route") != PARAMETRIC_RAG:
        # The temperature check is computed from the evidence; the model writes the answer (Node engineeringCheckNote).
        check = try_answer_engineering_constraint_follow_up(q, topic, _thread(state), results)
        if check:
            note = (f"VERIFIED OPERATING-RANGE CHECK for **{topic}** (computed from the retrieved datasheet evidence — state this result accurately "
                    f"in your own words, then answer the rest of the user's message):\n{check}")
            evidence_notes = "\n\n".join(x for x in (note, evidence_notes) if x)
    payload = build_pro_synthesis_payload(
        {"messages": _thread(state), "max_tokens": budget["maxOutputTokens"]}, search_block, budget=budget, synthesizer="groq",
        topic_hint=topic, is_follow_up=len([m for m in _thread(state) if m.get("role") == "user"]) > 1, is_narrow_follow_up=False,
        conversation_state=conv_state, datasheet_rag_mode=state.get("tier") != "standard" and (datasheet_mode or kind in ("site", "parametric", "part_finder")),
        rag_theory_only_turn=str(rag.get("route") or "").lower() == "theory", conversation_constraints_text=evidence_notes,
        parametric_context=param, part_finder_context=pf, rag_policy_turn=policy_turn,
        turn_interpretation=state.get("intent"))
    payload = fit_groq_synthesis_payload(payload, budget)
    res = await synthesis_llm(max_tokens=budget["maxOutputTokens"], streaming=False).ainvoke(_to_lc(payload["messages"]))
    return {"answer": str(res.content or "").strip(), "conversation_state": conv_state, "synth_messages": payload["messages"]}


async def deterministic(state: ChatState) -> ChatState:
    """Node's server-built answers after retrieval (rochesterDeterministicAnswer): no writer call when one applies."""
    q = state["question"]
    kind = state.get("evidence_kind") or ""
    route = (state.get("query_route") or {}).get("route")
    try:
        ans, results = await rochester_deterministic_answer(
            q, [*(state.get("messages") or []), {"role": "user", "content": q}], state.get("search_results") or [],
            state.get("topic_hint") or state.get("part") or "", part_finder_turn=bool(state.get("part_finder_context")),
            datasheet_rag_mode=state.get("tier") != "standard", policy_route=route == PERPLEXITY_GROUNDED or bool(state.get("rag_policy_turn")),
            query_intent_kind=(state.get("query_route") or {}).get("kind") or "", memory=state.get("memory"), client_config=ROCHESTER_CLIENT_CONFIG)
    except Exception as err:  # noqa: BLE001 — the writer still answers
        log.warning("[Rochester deterministic] failed: %s", err)
        return {}
    if not ans:
        return {"search_results": results} if results is not state.get("search_results") else {}
    return {"route": "deterministic", "answer": ans, "search_results": results, "evidence_kind": kind}


async def present(state: ChatState) -> ChatState:
    """Server-built answer (memory / deterministic): sanitized, then the presentation pass — no writer, no review."""
    text = sanitize_grounded_answer_text(state.get("answer") or "", messages=state.get("messages") or [])
    if text.strip():
        text = present_rochester_answer(text, state.get("search_results") or [], topic_hint=state.get("topic_hint") or "",
                                        attach_datasheet_evidence=False)
    return {"answer": text}


async def _one_shot(messages: list[dict], timeout: float) -> str:
    import asyncio
    res = await asyncio.wait_for(synthesis_llm(temperature=0, max_tokens=4096, streaming=False).ainvoke(_to_lc(messages)), timeout)
    return str(res.content or "").strip()


async def _datasheet_post_checks(text: str, state: ChatState, issues: list[str]) -> str:
    """Pro tier (datasheet mode, not part finder): spec grounding, min/typ/max relabel + correction, review pass."""
    from ..util.jsre import test as _test
    q = state["question"]
    results = state.get("search_results") or []
    grounded = guard_ungrounded_spec_values(text, {"searchResults": results, "messages": state.get("messages") or [], "userQuery": q,
                                                   "part": state.get("topic_hint") or ""})
    if grounded["replaced"]:
        text = grounded["text"]
        issues.append("ungrounded_spec_values")
    if grounded["ungrounded"]:
        log.info("[Rochester spec grounding] replaced=%s ungrounded=%s", grounded["replaced"], grounded["ungrounded"][:12])
    evidence = [f"{r.get('snippet') or ''}\n{r.get('text') or ''}" for r in results]
    if not grounded["replaced"]:
        relabelled = repair_min_typ_max_labels(text, evidence)
        if relabelled["repaired"]:
            text = relabelled["text"]
            issues.append("min_typ_max_relabelled")
    contradictions = find_min_typ_max_contradictions(text, evidence)
    locked: list[str] = []
    if contradictions and os.environ.get("ROCHESTER_MINTYPMAX_CORRECT") != "0":
        name = {"min": "minimum", "typ": "typical", "max": "maximum"}
        lines = []
        for c in contradictions:
            row = ", ".join(f"{name[l]} {(c.get('row') or {}).get(l) or '—'}" for l in ("min", "typ", "max"))
            lines.append(f'- "{c["line"]}": the answer gives {c["value"]} as the {name[c["label"]]} value, but the datasheet row is [{row}], '
                         f'so the {name[c["label"]]} value is {c["correct"]}.')
        try:
            fixed = await _one_shot([{"role": "system", "content": MIN_TYP_MAX_CORRECTION_SYSTEM},
                                     {"role": "user", "content": f"Corrections:\n{chr(10).join(lines)}\n\nAnswer:\n{text}"}], 30)
            if len(text) * 0.6 <= len(fixed) <= len(text) * 1.5:
                text = fixed
                locked = lines
                issues.append("min_typ_max_corrected")
        except Exception as err:  # noqa: BLE001
            log.warning("[Rochester min/typ/max correction] failed: %s", err)
    if os.environ.get("ROCHESTER_COMPUTED_NOTES") != "0":
        from ..answer.computed_notes import verify_arithmetic
        text, arith = verify_arithmetic(text)
        if arith:
            issues.append("arithmetic_fixed")
            log.info("[Rochester arithmetic] %s", arith[:6])
    synth = state.get("synth_messages") or []
    if os.environ.get("ROCHESTER_ANSWER_REVIEW") != "0" and synth and text.strip():
        try:
            review = ANSWER_REVIEW_PROMPT + ("\n\nVERIFIED (from the labelled datasheet rows - keep exactly, do not revert):\n" + "\n".join(locked) if locked else "")
            out = await _one_shot([*synth, {"role": "assistant", "content": text}, {"role": "user", "content": review}], 45)
            ok = _test(r"^ok\b[.!]?$", out, "i") or (_test(r"^ok\s*$", out.split("\n")[0], "i") and len(out) < 40)
            if not ok and len(text) * 0.7 <= len(out) <= len(text) * 2:
                text = out
                issues.append("answer_reviewed")
        except Exception as err:  # noqa: BLE001
            log.warning("[Rochester answer review] failed: %s", err)
    return text


async def finalize(state: ChatState) -> ChatState:
    q = state["question"]
    results = state.get("search_results") or []
    pf = state.get("part_finder_context")
    param = state.get("parametric_context")
    policy_turn = bool(state.get("rag_policy_turn"))
    requested = state.get("part") or (extract_part_candidates(q, max=1) or [""])[0]
    topic = state.get("topic_hint") or ("" if (pf or param or policy_turn) else resolve_evidence_part_match(results, requested).get("listedPart") or "")
    validated = validate_rochester_answer(state.get("answer") or "", user_query=q, search_results=results, topic_hint=topic,
                                          citation_urls=[r.get("url") for r in results if r.get("url")],
                                          conversation_state=state.get("conversation_state"), part_finder_turn=bool(pf),
                                          parametric_research=is_rochester_parametric_engineering_query(q),
                                          parametric_requirements=(param or {}).get("requirements"),
                                          repair_part_presentation=not policy_turn, policy_informational_turn=policy_turn)
    issues = list(validated.get("issues") or [])
    text = validated["text"]
    if not pf and "empty" not in issues:
        text = await _datasheet_post_checks(text, state, issues)
    text = enforce_rochester_product_origin(text, results)
    text = append_rochester_site_sources(text, state.get("site_rows") or [], q)
    if "empty" in issues and param and param.get("requirements"):
        text = try_build_deterministic_parametric_answer(results, param["requirements"]) or text
    text = sanitize_grounded_answer_text(text, messages=state.get("messages") or [])
    near_miss = False
    if not pf and not param and not policy_turn:
        if should_replace_with_near_miss_evidence_answer(text, results, requested, q):
            text = build_rochester_near_miss_evidence_answer(results, requested, q) or text
        near_miss = is_near_miss_part_evidence_turn(results, requested)
    if pf and pf.get("table") and text.strip():
        text = replace_first_markdown_table(text, pf["table"])
        text = soften_full_match_claims(text, pf["table"])
        text = replace_recommendation_section(text, pf.get("recommendation") or "")
    text = finalize_grounded_search_answer(text, results, query=q, topic_hint="" if (policy_turn or pf) else topic, company_name="Rochester Electronics",
                                           prune_hollow_datasheet=True, near_miss_turn=near_miss, enforce_verified_pdf_links=True,
                                           messages=state.get("messages") or [], conversation_state=state.get("conversation_state"),
                                           policy_informational_turn=policy_turn, parametric_research=is_rochester_parametric_engineering_query(q),
                                           omit_official_sources=not rochester_user_requested_official_sources(q, topic),
                                           datasheet_only=is_rochester_datasheet_turn(q, state.get("topic_hint") or ""),
                                           # Node passed these too: a "Tell me about X" narrative / typo / identity answer is the
                                           # writer's own markdown, never re-parsed as a catalogue key-value snippet.
                                           bare_part_narrative_turn=is_bare_part_number_turn(q) or is_part_identification_query(q),
                                           typo_suffix_turn=is_typo_clarification_follow_up(q),
                                           part_identity_confirm_turn=is_part_identity_confirmation_follow_up(q, state.get("messages") or []),
                                           prior_answer_recall=is_rochester_prior_answer_recall_turn(q))
    if text.strip():
        # Last step on every answer: no "not verified" rows, datasheet evidence on technical turns, light emphasis.
        plan = product_list_count_from_query(q) if state.get("tier") != "standard" else None
        text = present_rochester_answer(text, results, topic_hint="" if (policy_turn or pf) else topic,
                                        attach_datasheet_evidence=not policy_turn and state.get("evidence_kind") != "catalog" and not (plan or {}).get("count"))
    return {"answer": text}


def _after_deterministic(state: ChatState) -> str:
    return "present" if state.get("route") == "deterministic" else "generate"


def _after_conversational(state: ChatState) -> Literal["classify", "__end__"]:
    return END if state.get("route") == "reply" else "classify"


_RETRIEVE_NODES = ["find_parts", "retrieve_web", "retrieve_datasheet", "retrieve_policy", "retrieve_parametric", "commerce", "generate"]


def _after_classify(state: ChatState) -> str:
    r = state.get("route")
    if r == "memory_answer":
        return "present"
    return r if r in _RETRIEVE_NODES else "generate"


def _after_find_parts(state: ChatState) -> str:
    r = state.get("route")
    if r == "part_finder":
        return "deterministic"
    return r if r in _RETRIEVE_NODES and r != "find_parts" else "retrieve_datasheet"


def _after_commerce(state: ChatState) -> str:
    return END if state.get("route") == "commerce_tools" else "deterministic"


def build_chat_graph():
    g = StateGraph(ChatState)
    for name, fn in (("conversational", conversational), ("classify", classify), ("find_parts", find_parts),
                     ("retrieve_datasheet", retrieve_datasheet), ("retrieve_web", retrieve_web), ("retrieve_policy", retrieve_policy),
                     ("retrieve_parametric", retrieve_parametric), ("commerce", commerce),
                     ("deterministic", deterministic), ("present", present), ("generate", generate), ("finalize", finalize)):
        g.add_node(name, fn)
    g.add_edge(START, "conversational")
    g.add_conditional_edges("conversational", _after_conversational, ["classify", END])
    g.add_conditional_edges("classify", _after_classify, [*_RETRIEVE_NODES, "present"])
    g.add_conditional_edges("find_parts", _after_find_parts, ["deterministic", "retrieve_datasheet", "retrieve_web", "retrieve_policy", "retrieve_parametric",
                                                              "commerce", "generate"])
    g.add_conditional_edges("commerce", _after_commerce, ["deterministic", END])
    for n in ("retrieve_datasheet", "retrieve_web", "retrieve_policy", "retrieve_parametric"):
        g.add_edge(n, "deterministic")
    g.add_conditional_edges("deterministic", _after_deterministic, ["generate", "present"])
    g.add_edge("present", END)
    g.add_edge("generate", "finalize")
    g.add_edge("finalize", END)
    return g.compile()


_GRAPH = None


def get_chat_graph():
    """Compiled once per process."""
    global _GRAPH
    if _GRAPH is None:
        _GRAPH = build_chat_graph()
    return _GRAPH

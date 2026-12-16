"""Pro / Standard turn shortcuts from server/chat/rochesterProTier.js that run around retrieval:

  before retrieval: part-pointer restatement, part-number clarification, conversation recall, memory-first answer
  after retrieval:  the deterministic answer chain (compliance, fulfillment, list page, recall, identity, typo,
                    datasheet link, availability, near-miss / not-found, quantity & price)
"""
from __future__ import annotations

import logging

from ..answer.deterministic_answers import (build_part_identity_confirmation_answer, build_rochester_datasheet_answer,
                                            build_rochester_fulfillment_answer, build_rochester_no_verified_products_message,
                                            build_rochester_part_availability_answer, build_rochester_prior_answer_recall_answer,
                                            build_rochester_product_list_answer, build_rochester_spec_and_datasheet_answer,
                                            build_rochester_typo_suffix_follow_up_answer, ensure_datasheet_evidence,
                                            is_rochester_availability_or_price_ask, is_rochester_catalog_lookup_query, is_rochester_datasheet_turn,
                                            is_rochester_fulfillment_guarantee_query, is_rochester_prior_answer_recall_turn,
                                            is_rochester_product_list_turn, is_rochester_spec_and_datasheet_query, is_rochester_spec_lookup_query,
                                            is_rochester_technical_and_commerce_query)
from ..answer.evidence_match import build_rochester_near_miss_evidence_answer, has_official_datasheet_evidence, resolve_evidence_part_match
from ..catalog.catalog_continuation import resolve_catalog_list_continuation
from ..commerce.compliance import build_rochester_compliance_policy_answer, is_rochester_compliance_policy_query
from ..intent.engineering_signals import is_engineering_spec_numeric_turn
from ..intent.product_memory import (build_rochester_product_memory, is_commerce_confirmation_follow_up, is_commerce_pricing_table_follow_up,
                                     is_complete_pricing_break_request, is_datasheet_for_prior_list_cheapest_follow_up,
                                     is_prior_product_list_follow_up, is_procurement_quantity_follow_up, is_quantity_comparison_request,
                                     is_stock_or_price_follow_up, is_stock_price_table_request, merge_catalog_into_memory,
                                     requires_fresh_catalog_search, resolve_cheapest_part_from_memory, try_answer_commerce_from_prior_assistant,
                                     try_answer_procurement_from_catalog_results, try_answer_procurement_from_memory,
                                     try_memory_deterministic_answer)
from ..prompts.rochester_prompt import rochester_query_requests_commerce
from ..shared.conversation_context import (is_part_identity_confirmation_follow_up, is_standalone_topic_anchor, is_typo_clarification_follow_up,
                                           resolve_active_topic_part, resolve_authoritative_listed_mpn_from_thread,
                                           slice_messages_for_active_topic_window)
from ..shared.conversation_entities import (is_compare_closest_matches_query, is_memory_clarify_only_answer, pending_commerce_quantity_awaiting_mpn,
                                            resolve_ordinal_product_index)
from ..shared.conversation_entity_resolve import resolve_active_part_for_follow_up
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part, normalize_part_key, sanitize_display_mpn
from ..util.jsre import search, test

log = logging.getLogger("rochester.pro_turn")

# ── Before retrieval ────────────────────────────────────────────────────────

_PART_POINTER_RE = (r"^\s*(?:no[,.]?\s*)?(?:i(?:'|’)?m\s+talking\s+about|i\s+am\s+talking\s+about|i\s+(?:mean|meant)|i\s+was\s+asking\s+about|"
                    r"i\s+asked\s+about|talking\s+about|asking\s+about)\s+(?:the\s+|this\s+|that\s+)?(?:part|device|component|chip|ic)?\s*"
                    r"(?:number\s*)?[:\-]?\s*([A-Za-z0-9][A-Za-z0-9\-\/.#+]{3,})\s*[.!?]*\s*$")


def restate_part_pointer_turn(request_payload: dict) -> dict:
    """"I'm talking about part X": re-ask the previous question for that part (else it became a bare part lookup)."""
    messages = request_payload.get("messages") if isinstance(request_payload.get("messages"), list) else []
    last = next((i for i in range(len(messages) - 1, -1, -1) if (messages[i] or {}).get("role") == "user"), -1)
    if last < 0:
        return request_payload
    m = search(_PART_POINTER_RE, str(messages[last].get("content") or ""), "i")
    if not m or not test(r"\d", m.group(1)):
        return request_payload
    prev = next((str(messages[i].get("content") or "").strip() for i in range(last - 1, -1, -1) if (messages[i] or {}).get("role") == "user"), "")
    if not prev or test(_PART_POINTER_RE, prev, "i"):
        return request_payload
    part = m.group(1).upper()
    question = prev if part in prev.upper() else f"{prev} (part {part})"
    nxt = list(messages)
    nxt[last] = {**messages[last], "content": question}
    log.info("[Rochester pipeline] PART_POINTER_RESTATED %s → %s", messages[last].get("content"), question)
    return {**request_payload, "messages": nxt}


_PIN_OR_RATING_RE = (r"\b(?:v(?:cc|dd|ee|ss|in|out|ref|bat|bus|io)\d*|pin\s*\d+|pins?|pinout|pin[- ]?count|package|absolute\s+maximum|"
                     r"operating\s+(?:voltage|current|temperature)|supply\s+voltage)\b")
_PART_DISCOVERY_RE = (r"\b(?:need|looking\s+for|recommend|suggest|find|search|options?|alternatives?|equivalents?|replacements?|list|show\s+me|"
                      r"which\s+(?:parts?|devices?|ics?|regulators?|components?))\b")


def needs_rochester_part_number(user_query: str = "", messages=None, topic_hint: str = "") -> str:
    """Pin / rating questions only make sense for one device: with no part anywhere, ask for it."""
    if topic_hint:
        return ""
    q = str(user_query or "")
    if not test(_PIN_OR_RATING_RE, q, "i") or test(_PART_DISCOVERY_RE, q, "i"):
        return ""
    if extract_requested_catalog_part(q):
        return ""
    if any(extract_requested_catalog_part(str((m or {}).get("content") or "")) for m in (messages or [])):
        return ""
    return ("Which part is this about? Please share the full part number (MPN) as printed on your BOM or the datasheet, and I'll look up that "
            "device's datasheet values.")


CONVERSATION_RECALL_RE = (r"\b(?:remind\s+me|what(?:'s|\s+is|\s+was)\s+my\s+(?:project|name|application|use\s*case|requirements?|design|target|budget)\b|"
                          r"what\s+did\s+i\s+(?:say|ask|mention|tell|call)|which\s+(?:two\s+|three\s+)?(?:parts?|products?|series|models?|devices?)\s+"
                          r"(?:did|have)\s+(?:we|i)\s+(?:discuss|talk|ask|look|cover|mention)|what\s+(?:have|did)\s+we\s+(?:discuss|talk|cover)|"
                          r"summari[sz]e\s+(?:our|this|the)\s+(?:conversation|chat|discussion))")


async def answer_from_conversation(messages, user_query: str, call) -> str:
    """Memory recall ("remind me my project name"): the answer is in the conversation, not in the documents."""
    from ..util.jsre import replace
    rows = [m for m in (messages or [])[:-1] if m and m.get("role") in ("user", "assistant")][-16:]
    transcript = "\n".join(("User: " if m["role"] == "user" else "Assistant: ") + replace(str(m.get("content") or ""), r"\s+", " ", "g")[:700]
                           for m in rows)
    if not transcript:
        return ""
    text = await call([{"role": "system", "content": "You answer questions about THIS conversation only, using only the transcript. Recall exactly what "
                        "the user told you (names, project, requirements) and every part / product / series number that was discussed, in the order "
                        "they came up. If something was never said, say so plainly. Add no specifications or new information. Answer in 1-4 sentences "
                        "or a short list."},
                       {"role": "user", "content": f"Transcript:\n{transcript}\n\nQuestion: {user_query}"}])
    return str(text or "").strip()


def memory_answer_cannot_cover_question(user_query: str = "") -> bool:
    """Several asks, a calculation/design question or an engineering quantity: never a canned memory reply."""
    q = str(user_query or "").strip()
    if not q:
        return False
    if q.count("?") >= 2 or is_engineering_spec_numeric_turn(q):
        return True
    if test(r"\b(?:how\s+(?:many|much|long|fast|close|is|are|does|do|can|should|would)|why|what\s+(?:happens|would|should|if)|if\s+i\b|calculate|"
            r"compute|estimate|worst[-\s]?case|total|cascade|share|addressed|address(?:ing)?|guarantee[sd]?|derat\w*|budget|enough|suitable|within)\b", q, "i"):
        return True
    return test(r"\b(?:and|also)\s+(?:what|which|how|the|its|does|is|are|can)\b", q, "i") and len(q) > 60


PLURAL_REF_RE = r"\b(?:those|these|them|they|both|each|all\s+of|which\s+(?:of|one)|compare|side\s+by\s+side|any\s+of|among)\b"
SINGULAR_REF_RE = r"\b(?:it|its|this\s+(?:one|part|device|chip)|that\s+(?:one|part|device|chip))\b"


def resolve_memory_first(user_query: str, messages: list, topic_hint: str = "", delegate_to_orchestrator: bool = False) -> dict:
    """Product-memory pass before retrieval: the active part for the turn and, when the thread already holds the
    answer (facet, list filter, comparison, quantity from a quoted price), the memory answer itself."""
    pending_qty = pending_commerce_quantity_awaiting_mpn(messages, user_query)
    memory = build_rochester_product_memory(messages if pending_qty else slice_messages_for_active_topic_window(messages))
    new_topic = is_standalone_topic_anchor(user_query, messages)
    last_answer = next((str(m.get("content") or "") for m in reversed(messages) if (m or {}).get("role") == "assistant"), "")
    explicit_part = (extract_part_candidates(user_query, max=1) or [""])[0]
    back_ref = resolve_ordinal_product_index(user_query) >= 0 or test(SINGULAR_REF_RE, user_query, "i")
    if new_topic and not explicit_part and back_ref and "|" in last_answer:
        new_topic = False  # "for the top pick, what inductor…" / "…for it with a 20 nC MOSFET" points back at the list just shown
    topic = topic_hint
    if new_topic:
        topic = (extract_part_candidates(user_query, max=1) or [""])[0]
    ordinal_part = ""
    if not new_topic:
        idx = resolve_ordinal_product_index(user_query)
        order = memory.get("assistantProductOrder") or []
        if 0 <= idx < len(order) and order[idx]:
            topic = ordinal_part = order[idx]
        elif (len(order) >= 2 and not explicit_part and not test(PLURAL_REF_RE, user_query, "i")
              and (back_ref or not test(r"\b(?:rochester|policy|warranty|returns?|shipping|certificat\w*|lead\s+time)\b", user_query, "i"))):
            # "set the current limit on it" / "what's the max propagation delay?" right after a list of parts: the answer's first choice
            # (else the first row), not a part named in the search sources.
            last = last_answer
            pick = search(r"(?:first\s+choice|best\s+(?:fit|choice|option)(?:\s+is)?|recommend(?:ed)?)\W{0,12}([A-Z0-9][A-Z0-9\-/.,+#]{3,})", last, "i")
            keyed = {normalize_part_key(p): p for p in order}
            chosen = keyed.get(normalize_part_key(pick.group(1))) if pick else None
            if "|" in last:
                topic = ordinal_part = chosen or order[0]
    requested = "" if is_rochester_prior_answer_recall_turn(user_query) else extract_requested_catalog_part(user_query)
    active = requested or topic
    commerce_fu = (is_procurement_quantity_follow_up(user_query) or is_stock_or_price_follow_up(user_query) or is_commerce_pricing_table_follow_up(user_query)
                   or is_commerce_confirmation_follow_up(user_query) or is_quantity_comparison_request(user_query))
    if not new_topic:
        authoritative = resolve_authoritative_listed_mpn_from_thread(messages, user_query)
        topic_part = resolve_active_topic_part(messages, user_query)
        if commerce_fu and topic_part and not requested and not ordinal_part:
            active = topic = sanitize_display_mpn(topic_part) or topic_part
        elif authoritative and not requested and not ordinal_part:  # "the first part" already names its row of the list
            active = topic = authoritative
        elif not active:
            active = resolve_active_part_for_follow_up(messages, user_query) or topic
    if is_prior_product_list_follow_up(user_query):
        cheapest = resolve_cheapest_part_from_memory(memory) if is_datasheet_for_prior_list_cheapest_follow_up(user_query) else ""
        active = topic = cheapest
    if active:
        topic = sanitize_display_mpn(active) or active
    requires_fresh = (bool(requested) and is_rochester_spec_lookup_query(user_query)) or is_commerce_confirmation_follow_up(user_query) \
        or is_stock_price_table_request(user_query) or is_complete_pricing_break_request(user_query) or is_quantity_comparison_request(user_query) \
        or requires_fresh_catalog_search(user_query) or delegate_to_orchestrator
    answer = None
    if not new_topic and not delegate_to_orchestrator and not is_part_identity_confirmation_follow_up(user_query, messages):
        answer = try_memory_deterministic_answer(user_query, topic, memory, messages)
    if answer and not (is_procurement_quantity_follow_up(user_query) or is_stock_or_price_follow_up(user_query)
                       or rochester_query_requests_commerce(user_query)) and memory_answer_cannot_cover_question(user_query):
        answer = None
    no_search = test(r"\bwithout\s+(performing\s+)?(another\s+)?search\b", user_query, "i")
    use = bool(answer) and (not requires_fresh or no_search) and not is_memory_clarify_only_answer(answer) and not is_compare_closest_matches_query(user_query)
    return {"memory": memory, "topic": topic, "answer": answer if use else None}


# ── After retrieval ─────────────────────────────────────────────────────────

def is_rochester_unmatched_part_lookup(results=None, part: str = "") -> bool:
    """No catalogue row with that MPN (or a house SKU of it) and no datasheet row naming it."""
    from ..util.jsre import replace
    key = replace(str(part or "").upper(), r"[^A-Z0-9]", "", "g")
    if len(key) < 4:
        return False
    for r in results if isinstance(results, list) else []:
        blob = f"{r.get('title') or ''} {str(r.get('snippet') or '')[:600]} {r.get('listProductMpn') or ''} {((r.get('metadata') or {}).get('productName')) or ''}"
        if key in replace(blob.upper(), r"[^A-Z0-9]", "", "g"):
            return False
    return True


def build_rochester_part_not_found_answer(part: str = "", user_query: str = "", messages=None) -> str:
    again = test(r"\b(?:sure|again|really|double[-\s]?check|recheck)\b", str(user_query or ""), "i")
    replacement_ask = test(r"\b(?:closest|replacement|alternative|substitute|equivalent|similar)\b", str(user_query or ""), "i")
    lead = (f"Yes — I checked again: **{part}** is not in Rochester's catalogue, and there is no listing with a close spelling (for example a missing "
            "suffix) either." if again else
            f"I could not find **{part}** in Rochester's catalogue — there is no exact listing and no listing with a close spelling (for example a "
            "missing or extra suffix).")
    replacement = ("\n\nI can't name a closest replacement without knowing what the part is: an unrelated catalogue line would only be a guess. If "
                   "you tell me the device type and key specs (or the manufacturer and datasheet), I can search for parts that match those "
                   "requirements." if replacement_ask else "\n\nI won't guess a substitute for a part number I can't identify.")
    ask = ("If you can share the number exactly as it is printed on the device or BOM, who makes it, or its datasheet / marking, I'll run the "
           "search again with that." if (again or replacement_ask) else
           "To search again, please send:\n- the part number exactly as printed on the label or BOM (all characters and suffixes)\n"
           "- the **manufacturer**\n- a datasheet, the device marking, or the device type and key specs")
    return (f"{lead}{replacement}\n\n{ask}\n\nFor a discontinued part, Rochester's sales team can also check authorized sources through the "
            "[Contact Us](https://www.rocelec.com/contact-us) page.")


def _catalog_rows(results) -> list:
    return [r for r in (results or []) if (r or {}).get("sourceType") == "catalog" or (r or {}).get("officialCatalogRecord")]


async def rochester_deterministic_answer(user_query: str, messages: list, results: list, topic_hint: str, *, part_finder_turn: bool,
                                         datasheet_rag_mode: bool, policy_route: bool, query_intent_kind: str = "", memory=None,
                                         memory_answer=None, client_config=None) -> tuple[str, list]:
    """Node's rochesterDeterministicAnswer chain (after retrieval). Returns (answer or "", possibly extended results)."""
    from ..catalog.catalog import fetch_rochester_catalog_evidence
    q = user_query
    catalog = _catalog_rows(results)
    commerce_supplement = bool(catalog)
    if is_rochester_compliance_policy_query(q):
        return build_rochester_compliance_policy_answer(q), results
    if is_rochester_fulfillment_guarantee_query(q):
        return build_rochester_fulfillment_answer(), results
    if is_rochester_spec_and_datasheet_query(q) and not datasheet_rag_mode:
        spec_part = extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0]
        return build_rochester_spec_and_datasheet_answer(results, spec_part), results
    if not part_finder_turn and commerce_supplement and is_rochester_product_list_turn(q, messages):
        cont = resolve_catalog_list_continuation(messages, q)
        ans = build_rochester_product_list_answer(results, q, catalog_continuation=cont,
                                                  listing_only=query_intent_kind == "catalog_list" and not rochester_query_requests_commerce(q))
        return ans or build_rochester_no_verified_products_message(q), results
    if is_rochester_prior_answer_recall_turn(q):
        ans = build_rochester_prior_answer_recall_answer(messages, q, topic_hint)
        if ans:
            return ans, results
    if is_part_identity_confirmation_follow_up(q, messages):
        confirm = (extract_part_candidates(q, max=1) or [""])[0] or topic_hint or resolve_authoritative_listed_mpn_from_thread(messages, q)
        if confirm:
            ans = build_part_identity_confirmation_answer(q, confirm, results, messages)
            if ans:
                return ans, results
    if is_typo_clarification_follow_up(q):
        listed = topic_hint or resolve_authoritative_listed_mpn_from_thread(messages, q)
        if listed:
            ans = build_rochester_typo_suffix_follow_up_answer(messages, q, listed, results)
            if ans:
                return ans, results
    if is_rochester_datasheet_turn(q, topic_hint) and not part_finder_turn:
        results = await ensure_datasheet_evidence(results, topic_hint, client_config)
        return build_rochester_datasheet_answer(results, topic_hint), results
    user_part = extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0]
    spec_lookup = is_rochester_spec_lookup_query(q)
    catalog_lookup = bool(user_part) and (is_rochester_catalog_lookup_query(q) or spec_lookup)
    if (not part_finder_turn and catalog_lookup and not spec_lookup and commerce_supplement and not is_rochester_technical_and_commerce_query(q)
            and is_rochester_availability_or_price_ask(q)):
        ans = build_rochester_part_availability_answer(results, user_part or extract_requested_catalog_part(q), q, messages)
        if ans:
            return ans, results
    comparison_ask = test(r"\b(?:better|worse)\s+(?:pick|choice|option|part|fit|than)\b|\bcompare[sd]?\b|\bvs\.?\b|\bversus\b|\binstead of\b", q, "i")
    if (not part_finder_turn and commerce_supplement and not policy_route and not (comparison_ask and topic_hint)
            and not (datasheet_rag_mode and not is_rochester_availability_or_price_ask(q) and has_official_datasheet_evidence(results))):
        req = extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0] or topic_hint
        em = resolve_evidence_part_match(results, req)
        if em.get("listedPart") and not em.get("exact"):
            ans = build_rochester_near_miss_evidence_answer(results, req, q)
            if ans:
                return ans, results
        elif req and not em.get("exact") and not em.get("listedPart") and is_rochester_unmatched_part_lookup(results, req):
            return build_rochester_part_not_found_answer(req, q, messages), results
    if (topic_hint and not part_finder_turn and test(r"\b(?:closest|replacement|alternative|substitute|equivalent|similar)\b", q, "i")
            and not extract_part_candidates(q, max=1)):
        try:
            rows = await fetch_rochester_catalog_evidence(topic_hint, client_config)
        except Exception:  # noqa: BLE001
            rows = None
        if isinstance(rows, list) and is_rochester_unmatched_part_lookup(rows, topic_hint) and not resolve_evidence_part_match(rows, topic_hint).get("listedPart"):
            return build_rochester_part_not_found_answer(topic_hint, q, messages), results
    if memory_answer and not part_finder_turn:
        return memory_answer, results
    if memory is not None and results:
        merge_catalog_into_memory(memory, catalog, topic_hint)
    if (not part_finder_turn and not policy_route and not is_rochester_technical_and_commerce_query(q)
            and not any((r or {}).get("productOrigin") for r in results)
            and (is_procurement_quantity_follow_up(q) or is_stock_or_price_follow_up(q) or is_commerce_confirmation_follow_up(q)
                 or is_stock_price_table_request(q) or is_quantity_comparison_request(q) or pending_commerce_quantity_awaiting_mpn(messages, q))):
        part = topic_hint or user_part
        ans = (try_answer_procurement_from_catalog_results(q, part, catalog, messages) or try_answer_procurement_from_memory(q, part, memory, messages)
               or try_answer_commerce_from_prior_assistant(q, part, messages))
        if ans:
            return ans, results
    return "", results


async def contextualize_follow_up_topic(user_query: str, messages: list, topic: str, call) -> str:
    """contextualizeFollowUpSearchQuery + the contextualPart rules: rewrite an ambiguous follow-up as a standalone query
    and take the part it resolves to as the turn's topic (the user's own longer MPN wins over a family prefix)."""
    import json

    from ..shared.conversation_context import should_contextualize_search_query
    from ..shared.conversation_entities import collect_user_introduced_parts
    from ..shared.part_numbers import is_secondary_part_mention, normalize_part_key
    from ..shared.conversation_context import resolve_company_topic_from_messages
    from ..util.jsre import replace
    prior = (messages or [])[:-1]
    if not prior or not should_contextualize_search_query(user_query, messages, is_follow_up=True, is_narrow_follow_up=False):
        return topic
    commerce = rochester_query_requests_commerce(user_query) or is_stock_or_price_follow_up(user_query) or is_procurement_quantity_follow_up(user_query)
    user_parts = collect_user_introduced_parts(messages) if (commerce or pending_commerce_quantity_awaiting_mpn(messages, user_query)) else []
    if user_parts:
        return topic
    ctx = [{"role": m["role"], "content": str(m.get("content") or "")[:900 if m["role"] == "assistant" else 500]}
           for m in messages if m and m.get("role") in ("user", "assistant")][-48:]
    try:
        out = await call([{"role": "system", "content": "Rewrite the latest user question as one concise, standalone web search query. Use the "
                           "conversation to resolve pronouns and references, including references to an earlier topic before a newer topic. Preserve "
                           "the user's requested detail and named entities. Do not answer the question, add facts, or choose a topic unsupported by "
                           "the conversation. Return only the query text."},
                          {"role": "user", "content": json.dumps({"conversation": ctx, "latestQuestion": user_query})}])
    except Exception:  # noqa: BLE001 — search stays available without the rewriter
        return topic
    rewritten = replace(replace(str(out or ""), r"^\s*[\"'`]|[\"'`]\s*$", "", "g"), r"\s+", " ", "g").strip()
    if not rewritten or len(rewritten) > 400:
        return topic
    part = (extract_part_candidates(rewritten, max=1) or [""])[0]
    keys = {normalize_part_key(p) for p in collect_user_introduced_parts(messages)}
    if part and keys and normalize_part_key(part) not in keys:
        anchor = resolve_authoritative_listed_mpn_from_thread(messages, user_query) or (list(collect_user_introduced_parts(messages)) or [""])[-1]
        short = normalize_part_key(part)
        if anchor and len(short) >= 3 and normalize_part_key(anchor).startswith(short):
            part = anchor
    if part and is_secondary_part_mention(user_query, part):
        subject = resolve_company_topic_from_messages(messages)
        if subject and normalize_part_key(subject) != normalize_part_key(part):
            part = subject
    if not part or is_rochester_prior_answer_recall_turn(user_query):
        return topic
    if commerce:
        return resolve_authoritative_listed_mpn_from_thread(messages, user_query) or topic or part
    return part

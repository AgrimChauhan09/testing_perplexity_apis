"""Rochester commerce orchestrator: LLM tool loop over live catalogue tools (port of server/core/rochesterOrchestrator.js).

Built on LangChain: the writer model is bound to the commerce tool specs, tool JSON goes back as ToolMessages.
"""
from __future__ import annotations

import json
import logging
import os

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from ..commerce.commerce_tools import (ROCHESTER_COMMERCE_TOOL_SPECS, apply_authoritative_commerce_pricing_from_tools,
                                       execute_rochester_commerce_tool)
from ..commerce.pricing_presentation import transform_inline_price_tier_content
from ..commerce.turn_commerce_intent import resolve_rochester_turn_commerce_intent
from ..intent.product_memory import is_commerce_pricing_table_follow_up, is_complete_pricing_break_request, is_stock_price_table_request
from ..prompts.rochester_prompt import is_rochester_parametric_engineering_query, rochester_query_requests_commerce
from ..shared.conversation_context import resolve_active_topic_part, slice_messages_for_active_topic_window
from ..shared.conversation_entity_resolve import resolve_active_part_for_follow_up
from ..shared.part_numbers import extract_requested_catalog_part
from ..util.js import num
from ..util.jsre import test

log = logging.getLogger("rochester.orchestrator")


def _max_rounds() -> int:
    return int(num(os.environ.get("ROCHESTER_ORCHESTRATOR_MAX_TOOL_ROUNDS") or 0)) or 5


def rochester_commerce_llm_first_enabled() -> bool:
    """Default: LLM conversation intelligence + tool loop. ROCHESTER_COMMERCE_DETERMINISTIC=1 for the regex-only fast path."""
    return str(os.environ.get("ROCHESTER_COMMERCE_DETERMINISTIC") or "0").strip() != "1"


ORCHESTRATOR_SYSTEM = """You are the Rochester commerce conversation-intelligence layer (GPT-5 nano).

Phase 1 — understand and act:
- Read the full conversation (not only the latest message) to resolve part numbers, quantities, and follow-ups such as "what about 500?", "are you sure?", price verification, or "show a table".
- Infer intent: unit/total price, quantity change, verify price, inventory, price breaks, new part (ask for MPN only).
- Choose Rochester commerce tools via function calling; call verify_product_quote when the user doubts a price.
- Never invent prices, stock counts, or tier breaks. Tool JSON is the source of truth.
- When tier data is missing, say Rochester's API did not return complete breaks — do not estimate tiers.
- Distinguish catalogue inventory from confirmed sellable availability when tools return both signals.
- When the user requests a table, include a markdown table with Quantity, Unit price, and Extended columns using only tool data.
- Show unit prices with the same decimal precision as tool JSON (up to 4 places, e.g. $0.9785 — never round catalogue tiers to $0.98).
- When quoting a quantity, always state unit price AND line total (quantity × unit price from tools) when tool JSON includes extendedPriceUsd.
- Keep answers concise and conversational; use **bold** for part numbers and key quantities when helpful.
- When AUTHORITATIVE ACTIVE MPN is provided, every tool must use that part_number unless the latest user message explicitly names a different orderable MPN.
- Never answer about a different MPN than the active one when the user only changed quantity or asked for a table.

Phase 2 is handled in a separate answer-generation pass after tool JSON returns — do not invent prices before tools run."""

ANSWER_FROM_TOOLS_SYSTEM = """You format the final Rochester commerce answer from tool JSON only.

- Use structured API numbers for unit price, tier, quantity, extended total, and stock (preserve fractional digits from JSON — up to 4 decimal places on unit prices).
- For price verification: state whether the live price matches the earlier quote; show previous vs verified unit price when tool data allows.
- Never calculate prices yourself — multiply quantity × unit price only if extendedPriceUsd is present in tool JSON.
- Be concise and natural; use **bold** for MPN and key numbers."""

TECHNICAL_QUESTION_RE = (r"\b(pins?|pinout|pin[- ]?count|package|packaging type|footprint|case|dimensions?|size|voltage|current|temperature|frequency|"
                         r"power|resistance|capacitance|inductance|gain|bandwidth|noise|tolerance|ratings?|specs?|specifications?|features?|functions?|"
                         r"characteristics?|datasheet|thermal|isolation|esd|interface|protocol|memory|speed|timing|channels?|bits?|efficiency|leakage|"
                         r"rds|vce|vgs|vds|vf)\b")
_XREF = r"\b(?:cross[\s-]?ref\w*|replacements?|replace|equivalents?|alternatives?|substitut\w*|second[\s-]source|drop[\s-]?in)\b"


def rochester_orchestrator_enabled() -> bool:
    return str(os.environ.get("ROCHESTER_ORCHESTRATOR") or "1").strip() != "0"


def should_delegate_to_rochester_orchestrator(user_query: str = "", messages=None, topic_hint: str = "", rochester_datasheet_rag_mode: bool = False,
                                              client_config=None) -> bool:
    if not rochester_orchestrator_enabled():
        return False
    if (client_config or {}).get("clientId") != "rochester-electronics":
        return False
    q = str(user_query or "").strip()
    if not q:
        return False
    if test(r"^\s*(hi|hello|hey|thanks|thank you)\b", q, "i") and len(q) < 48:
        return False
    if is_rochester_parametric_engineering_query(q) and not extract_requested_catalog_part(q) and not topic_hint:
        return False
    part = extract_requested_catalog_part(q) or topic_hint or resolve_active_part_for_follow_up(messages or [], q) or ""
    if part and (rochester_query_requests_commerce(q) or is_complete_pricing_break_request(q) or is_commerce_pricing_table_follow_up(q)
                 or is_stock_price_table_request(q)):
        return True
    if rochester_datasheet_rag_mode:
        return False
    if part and test(TECHNICAL_QUESTION_RE, q, "i"):
        return False
    if part and test(_XREF, q, "i"):
        return False
    if part:
        return True
    return rochester_query_requests_commerce(q)


def _format_thread(messages) -> str:
    lines = []
    for m in slice_messages_for_active_topic_window(messages or []):
        text = str((m or {}).get("content") or "").strip()
        if text:
            lines.append(f"{'Assistant' if m.get('role') == 'assistant' else 'User'}: {text[:4000]}")
    return "\n\n".join(lines)


def _memory_text(messages, topic_hint, user_query) -> str:
    try:
        from ..intent.product_memory import build_rochester_product_memory, format_product_memory_for_synthesis
    except ImportError:  # product memory stage 2 not ported yet
        return ""
    mem = build_rochester_product_memory(slice_messages_for_active_topic_window(messages or []))
    return format_product_memory_for_synthesis(mem, active_part=topic_hint, user_query=user_query) or ""


def _user_prompt(user_query, messages, topic_hint, memory_text) -> str:
    blocks = ["Conversation thread (most recent topic window):", _format_thread(messages) or "(empty)", "",
              f"Latest user message: {str(user_query or '').strip()}"]
    if topic_hint:
        blocks.append(f"AUTHORITATIVE ACTIVE MPN (use for all tools): {topic_hint}")
    pack = resolve_rochester_turn_commerce_intent(str(user_query or "").strip(), messages, topic_hint or "")
    if pack.get("intent"):
        blocks += ["", "Resolved turn context (application):",
                   json.dumps({"intent": pack["intent"], "partNumber": pack.get("partNumber") or topic_hint or None, "quantity": pack.get("quantity")},
                              separators=(",", ":"))]
    if memory_text:
        blocks += ["", "Structured product memory from earlier turns:", memory_text]
    blocks += ["", "Decide intent, call Rochester commerce tools as needed, then answer the user's latest message."]
    return "\n".join(blocks)


def _llm(temperature, max_tokens):
    from ..lc.llm import _model
    from ..shared.llm_provider_config import resolve_rochester_synthesis_config
    cfg = resolve_rochester_synthesis_config()
    if not cfg.get("url") or not cfg.get("apiKey"):
        return None
    return _model(cfg, temperature, max_tokens, False)


async def run_rochester_orchestrator(user_query: str = "", messages=None, topic_hint: str = "", client_config=None, client=None) -> dict:
    """LLM conversation intelligence (tools) + answer generation from live commerce API results."""
    messages = messages or []
    tool_llm = _llm(0.2, 1200)
    if tool_llm is None:
        return {"ok": False, "error": "Missing OpenAI API key for Rochester orchestrator."}
    prompt = _user_prompt(user_query, messages, topic_hint, _memory_text(messages, topic_hint, user_query))
    active = (resolve_active_topic_part(messages, user_query) or topic_hint or extract_requested_catalog_part(user_query)
              or resolve_active_part_for_follow_up(messages, user_query) or "")
    pack = resolve_rochester_turn_commerce_intent(user_query, messages, active or topic_hint)
    if not rochester_commerce_llm_first_enabled():
        try:
            from ..commerce.commerce_quote import try_deterministic_commerce_answer
        except ImportError:
            try_deterministic_commerce_answer = None
        if try_deterministic_commerce_answer:
            text = await try_deterministic_commerce_answer(intent_pack=pack, user_query=user_query, messages=messages,
                                                           topic_hint=active or topic_hint, client_config=client_config, client=client)
            if text:
                return {"ok": True, "text": text, "toolTrace": [], "intent": pack.get("intent")}

    chat = [SystemMessage(ORCHESTRATOR_SYSTEM), HumanMessage(prompt)]
    if active:
        chat.append(SystemMessage(f"AUTHORITATIVE ACTIVE MPN for tool calls: **{active}**. Do not use other MPNs from earlier unrelated turns."))
    ctx = {"clientConfig": client_config, "client": client, "userQuery": user_query, "topicHint": active, "activePart": active}
    trace, pricing = [], []
    bound = tool_llm.bind_tools(ROCHESTER_COMMERCE_TOOL_SPECS, tool_choice="auto")
    for _ in range(_max_rounds()):
        msg: AIMessage = await bound.ainvoke(chat)
        calls = msg.tool_calls or []
        if not calls:
            text = str(msg.content or "").strip()
            if text:
                grounded = apply_authoritative_commerce_pricing_from_tools(text, pricing)
                return {"ok": True, "text": transform_inline_price_tier_content(grounded), "toolTrace": trace}
            break
        chat.append(msg)
        for call in calls:
            name, args = call.get("name"), call.get("args") or {}
            result = await execute_rochester_commerce_tool(name, args, ctx)
            trace.append({"name": name, "args": args, "resultPreview": result[:500]})
            if name in ("get_all_price_breaks", "compare_quantity_prices", "get_product_price"):
                pricing.append({"name": name, "result": result})
            chat.append(ToolMessage(content=result, tool_call_id=call.get("id")))

    final_llm = _llm(0.25, 1600)
    res = await final_llm.ainvoke([*chat, SystemMessage(ANSWER_FROM_TOOLS_SYSTEM), HumanMessage(
        "Using only tool results above, write the final user-facing answer. Include unit + line total when quantity is known. "
        "Include a markdown pricing table if the user asked for one or compared quantities.")])
    final_text = str(res.content or "").strip()
    if not final_text:
        return {"ok": False, "error": "Orchestrator produced no final text.", "toolTrace": trace}
    grounded = apply_authoritative_commerce_pricing_from_tools(final_text, pricing)
    return {"ok": True, "text": transform_inline_price_tier_content(grounded), "toolTrace": trace}

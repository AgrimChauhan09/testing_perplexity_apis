"""Per-turn Rochester commerce intent (port of server/commerce/rochesterTurnCommerceIntent.js)."""
from __future__ import annotations

from ..intent.conversational_intent import is_new_part_request
from ..intent.engineering_signals import mask_engineering_how_much
from ..intent.product_memory import (is_bare_quantity_price_follow_up, is_commerce_confirmation_follow_up, is_commerce_pricing_table_follow_up,
                                     is_complete_pricing_break_request, is_inventory_availability_question, is_procurement_quantity_follow_up,
                                     is_quantity_comparison_request, is_stock_inventory_confirmation_question, is_stock_or_price_follow_up,
                                     is_stock_price_table_request)
from ..prompts.rochester_prompt import rochester_query_requests_commerce
from ..shared.conversation_context import resolve_active_topic_part
from ..shared.conversation_entities import parse_requested_unit_count, pending_commerce_quantity_awaiting_mpn
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part, normalize_part_key
from ..util.jsre import replace, search, test

UNIT_PRICE, TOTAL_PRICE, INVENTORY_LOOKUP, DATASHEET_LOOKUP = "UNIT_PRICE", "TOTAL_PRICE", "INVENTORY_LOOKUP", "DATASHEET_LOOKUP"
PART_INFORMATION, UPDATE_QUANTITY, ALL_PRICE_BREAKS = "PART_INFORMATION", "UPDATE_QUANTITY", "ALL_PRICE_BREAKS"
NEW_PART_REQUEST, NEW_TOPIC, PRICE_VERIFICATION, GENERAL_FOLLOW_UP = "NEW_PART_REQUEST", "NEW_TOPIC", "PRICE_VERIFICATION", "GENERAL_FOLLOW_UP"


def _last_qty(messages, skip_confirm=False):
    lst = messages if isinstance(messages, list) else []
    for m in reversed(lst[:-1]):
        if (m or {}).get("role") != "user":
            continue
        body = str(m.get("content") or "")
        if skip_confirm and is_stock_inventory_confirmation_question(body):
            continue
        n = parse_requested_unit_count(body)
        if n:
            return n
    return None


def resolve_order_quantity_from_turn(user_query: str = "", messages=None):
    """Order quantity for this turn — never treat scepticism stock counts as a new order size (productMemory version)."""
    if is_stock_inventory_confirmation_question(user_query):
        return _last_qty(messages, True)
    return parse_requested_unit_count(user_query) or pending_commerce_quantity_awaiting_mpn(messages or [], user_query) or _last_qty(messages, True)


def is_explicit_total_price_request(text: str = "") -> bool:
    q = str(text or "").strip().lower()
    if not q:
        return False
    return (test(r"\b(total|extended)\s+(?:price|cost|amount)\b", q) or test(r"\bshow\s+(?:me\s+)?(?:the\s+)?total\b", q)
            or test(r"\bare\s+you\s+sure\s+about\s+(?:the\s+)?total\b", q)
            or (test(r"\bhow\s+much\b", q) and test(r"\bfor\b", q) and test(r"\b(?:units?|pieces?|pcs)\b", q)))


def is_quantity_update_turn(text: str = "") -> bool:
    q = str(text or "").strip().lower()
    if not q or len(q) > 160:
        return False
    if not (parse_requested_unit_count(q) or test(r"\b\d[\d,]*\b", q)):
        return False
    return test(r"\b(?:what\s+about|how\s+about|instead|rather|switch\s+to)\b", q) or test(r"\binstead\b", q)


def _qty_in_update_phrase(q=""):
    q = str(q or "")
    if not test(r"\b(?:what\s+about|how\s+about|instead|rather)\b", q, "i"):
        return None
    m = search(r"\b(\d{1,9})\b", replace(q, ",", "", "g"))
    return int(m.group(1)) if m else None


def _resolve_quantity(q, messages):
    if is_stock_inventory_confirmation_question(q):
        return _last_qty(messages)
    if is_bare_quantity_price_follow_up(q):
        return parse_requested_unit_count(q) or _qty_in_update_phrase(q)
    return resolve_order_quantity_from_turn(q, messages)


def _pack(intent, part, qty, fresh, tool, total, **extra):
    return {"intent": intent, "partNumber": part, "quantity": qty, "requiresFreshRetrieval": fresh, "requiresTool": tool,
            "includeLineTotal": total, **extra}


def resolve_rochester_turn_commerce_intent(user_query: str = "", messages=None, topic_hint: str = "") -> dict:
    messages = messages or []
    q = str(user_query or "").strip()
    part = extract_requested_catalog_part(q) or topic_hint or resolve_active_topic_part(messages, q) or ""
    qty = _resolve_quantity(q, messages)
    if is_new_part_request(q):
        return _pack(NEW_PART_REQUEST, "", None, False, False, False)
    if test(r"\b(datasheet|data\s*sheet)\b", q, "i"):
        return _pack(DATASHEET_LOOKUP, part or (extract_part_candidates(q, max=1) or [""])[0] or "", None, True, False, False)
    if is_inventory_availability_question(q) and part:
        return _pack(INVENTORY_LOOKUP, part, qty, True, True, False)
    if is_stock_inventory_confirmation_question(q):
        return _pack(PRICE_VERIFICATION, part, qty, True, True, False, stockConfirmation=True)
    if is_commerce_confirmation_follow_up(q):
        return _pack(PRICE_VERIFICATION, part, qty, True, True, True)
    if is_bare_quantity_price_follow_up(q) and part:
        return _pack(UPDATE_QUANTITY, part, parse_requested_unit_count(q) or _qty_in_update_phrase(q), True, True, True)
    if is_complete_pricing_break_request(q) or is_stock_price_table_request(q) or is_commerce_pricing_table_follow_up(q):
        return _pack(ALL_PRICE_BREAKS, part, qty, True, True, bool(qty))
    if is_quantity_comparison_request(q):
        return _pack(UPDATE_QUANTITY, part, None, True, True, True)
    if is_quantity_update_turn(q) and part:
        return _pack(UPDATE_QUANTITY, part, qty, True, True, True)
    total_turn = is_explicit_total_price_request(q)
    commerce_qty = is_procurement_quantity_follow_up(q) or is_stock_or_price_follow_up(q) or rochester_query_requests_commerce(q)
    if total_turn and part:
        return _pack(TOTAL_PRICE, part, qty, False, True, True)
    if test(r"\b(stock|inventory|availability|in stock)\b", q, "i") and part and not test(r"\b(price|pricing|cost)\b", q, "i"):
        return _pack(INVENTORY_LOOKUP, part, qty, True, True, False)
    if commerce_qty and part and qty is not None:
        priced = total_turn or test(r"\b(?:price|pricing|cost|how much)\b", mask_engineering_how_much(q), "i") or test(r"\bunits?\b", q, "i")
        return _pack(TOTAL_PRICE if priced else UNIT_PRICE, part, qty, is_commerce_confirmation_follow_up(q), True, True)
    if commerce_qty and part:
        return _pack(UNIT_PRICE, part, qty, False, True, False)
    if part and normalize_part_key(part):
        return _pack(PART_INFORMATION, part, qty, False, False, False)
    return _pack(GENERAL_FOLLOW_UP, "", qty, False, False, False)

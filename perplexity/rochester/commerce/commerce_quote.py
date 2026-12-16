"""Deterministic Rochester catalogue quotes — totals are always quantity × unit price in code
(port of server/commerce/rochesterCommerceQuote.js)."""
from __future__ import annotations

import json
import math

from ..util.jsre import search, test
from .commerce_tools import execute_rochester_commerce_tool, format_commerce_tool_table_from_payload
from .pricing_presentation import format_count_en, format_usd_amount, tier_range_label  # noqa: F401 — re-exported like Node
from .turn_commerce_intent import (ALL_PRICE_BREAKS, INVENTORY_LOOKUP, PRICE_VERIFICATION, TOTAL_PRICE, UNIT_PRICE, UPDATE_QUANTITY,
                                   resolve_rochester_turn_commerce_intent)

_PRIOR_UNIT_PRICE_PATTERNS = [
    r"\*\*Unit price:\*\*\s*\$?([\d,]+(?:\.\d{2})?)",
    r"Unit price:\s*\$?([\d,]+(?:\.\d{2})?)",
    r"\*\*\$([\d,]+(?:\.\d{2})?)\*\*\s*(?:USD\s+)?(?:each|per unit)",
    r"\$([\d,]+(?:\.\d{2})?)\s*(?:USD\s+)?each\b",
    r"at\s+\*\*\$([\d,]+(?:\.\d{2})?)\*\*\s+each",
]


def _finite(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def extract_previous_unit_price_from_thread(messages=None):
    """Parse the last assistant-quoted unit price from thread prose (bullet or bold formats)."""
    for m in reversed(messages if isinstance(messages, list) else []):
        if (m or {}).get("role") != "assistant":
            continue
        body = str(m.get("content") or "")
        for p in _PRIOR_UNIT_PRICE_PATTERNS:
            hit = search(p, body, "i")
            if hit:
                v = _finite(hit.group(1).replace(",", ""))
                if v is not None and v > 0:
                    return v
    return None


def _parse_tool_json(raw: str = "") -> dict:
    try:
        out = json.loads(raw)
        return out if isinstance(out, dict) else {"ok": False}
    except (TypeError, ValueError):
        return {"ok": False}


def _format_single_price_block(part_number="", quantity=None, unit_price_usd=None, extended_price_usd=None, tier_label="", availability="",
                               currency="USD", emphasize_total=False, verification_note=False) -> str:
    currency = currency or "USD"
    lines = []
    if part_number:
        lines.append(f"**{part_number}** (Rochester catalogue)")
    if quantity is not None:
        lines.append(f"- **Quantity:** {format_count_en(quantity)} units")
    if tier_label:
        lines.append(f"- **Pricing tier:** {tier_label}")
    if unit_price_usd is not None:
        lines.append(f"- **Unit price:** {format_usd_amount(unit_price_usd)} {currency} each")
    else:
        lines.append("- **Unit price:** Not published in the guest catalogue for this quantity — contact Rochester for a formal quote.")
    if quantity is not None and extended_price_usd is not None:
        lines.append(f"- **Line total:** {format_usd_amount(extended_price_usd)} {currency} ({format_count_en(quantity)} × {format_usd_amount(unit_price_usd)})")
    elif emphasize_total and quantity is not None and unit_price_usd is None:
        lines.append("- **Line total:** Cannot be calculated without a published unit price.")
    if availability:
        lines.append(f"- **Availability:** {availability}")
    if verification_note:
        lines += ["", "*Revalidated from live Rochester commerce API (not prior chat prose).*"]
    lines += ["", "Pricing excludes shipping, taxes, and fees unless stated on rocelec.com."]
    return "\n".join(lines).strip()


def compute_extended_total(unit_price_usd, quantity):
    u, q = _finite(unit_price_usd), _finite(quantity)
    if u is None or q is None:
        return None
    q = math.floor(q)
    if q < 1:
        return None
    return math.floor(u * q * 100 + 0.5) / 100


def _validate_live_price_payload(data=None, quantity=None) -> bool:
    data = data or {}
    if not data.get("ok"):
        return False
    qty = _finite(quantity if quantity is not None else data.get("quantity"))
    if qty is None or math.floor(qty) < 1:
        return False
    qty = math.floor(qty)
    unit = data.get("liveUnitPriceUsd") if data.get("liveUnitPriceUsd") is not None else data.get("unitPriceUsd")
    if unit is not None and ((_finite(unit) is None) or _finite(unit) <= 0):
        return False
    ext = data.get("extendedPriceUsd")
    if ext is None and unit is not None:
        ext = compute_extended_total(unit, qty)
    if unit is not None and ext is not None:
        expect = compute_extended_total(unit, qty)
        if expect is not None and abs(expect - float(ext)) > 0.02:
            return False
    return unit is not None or data.get("tierLabel") is not None or data.get("availability") is not None


def format_price_verification_response(part_number="", quantity=1, previous_unit_usd=None, live_unit_usd=None, tier_label="", availability="",
                                       price_matches_previous=None, verified_via_api=True) -> str:
    if not verified_via_api:
        return ("I could not complete a live price verification against the Rochester Commerce API for this part. "
                "Please retry in a moment or confirm on rocelec.com.")
    ext = compute_extended_total(live_unit_usd, quantity) if live_unit_usd is not None else None
    tier = f" ({tier_label} tier)" if tier_label else ""
    lines = [f"I rechecked **{part_number}** on the Rochester Commerce API for **{format_count_en(quantity)}** units."]
    if price_matches_previous is True:
        lines.append(f"**Unchanged** — the unit price is still **{format_usd_amount(live_unit_usd)}**{tier}.")
    elif price_matches_previous is False and previous_unit_usd is not None:
        lines.append(f"**Updated** — the earlier quoted unit price was **{format_usd_amount(previous_unit_usd)}**; the live unit price is now "
                     f"**{format_usd_amount(live_unit_usd)}**{tier}.")
    elif previous_unit_usd is None:
        lines.append(f"The verified unit price is **{format_usd_amount(live_unit_usd)}**{tier}.")
    else:
        lines.append(f"Verified unit price: **{format_usd_amount(live_unit_usd)}**{tier} (prior quote in thread: **{format_usd_amount(previous_unit_usd)}**).")
    if ext is not None:
        lines.append(f"- **Line total:** {format_usd_amount(ext)} ({format_count_en(quantity)} × {format_usd_amount(live_unit_usd)})")
    if availability:
        lines.append(f"- **Availability:** {availability}")
    lines += ["", "*Source: live Rochester commerce guest API (not earlier chat prose).*"]
    return "\n".join(lines)


async def try_deterministic_commerce_answer(intent_pack=None, user_query: str = "", messages=None, topic_hint: str = "", client_config=None,
                                            client=None, timeout_ms=None):
    messages = messages or []
    pack = intent_pack or resolve_rochester_turn_commerce_intent(user_query, messages, topic_hint)
    ctx = {"clientConfig": client_config or {}, "client": client, "timeoutMs": timeout_ms, "userQuery": user_query, "topicHint": topic_hint,
           "activePart": pack.get("partNumber") or topic_hint, "bypassToolCache": pack.get("requiresFreshRetrieval")}
    part, intent, qty_in = pack.get("partNumber"), pack.get("intent"), pack.get("quantity")
    if not pack.get("requiresTool") or not part:
        return None

    async def tool(name, args, **over):
        return _parse_tool_json(await execute_rochester_commerce_tool(name, args, {**ctx, **over}))

    if intent == ALL_PRICE_BREAKS:
        data = await tool("get_all_price_breaks", {"part_number": part})
        if not data.get("ok"):
            return None
        table = format_commerce_tool_table_from_payload(data)
        if not table:
            return f"Rochester's guest API did not return volume pricing tiers for **{data.get('part_number') or part}**."
        lines = [f"Published volume pricing for **{data.get('part_number') or part}**:", table]
        if qty_in is not None and data.get("tiers"):
            price = await tool("get_product_price", {"part_number": part, "quantity": qty_in})
            if price.get("ok"):
                lines += ["", _format_single_price_block(price.get("part_number"), price.get("quantity"), price.get("unitPriceUsd"),
                                                         price.get("extendedPriceUsd"), price.get("tierLabel"), price.get("availability"),
                                                         price.get("currency"), emphasize_total=True)]
        return "\n".join(lines).strip()

    if intent == PRICE_VERIFICATION and pack.get("stockConfirmation"):
        data = await tool("get_live_inventory", {"part_number": part}, bypassToolCache=True)
        if not data.get("ok"):
            return None
        sellable = data.get("sellableUnits")
        units = f"{format_count_en(sellable)} units" if sellable is not None else "inventory"
        lines = [f"Yes — Rochester's catalogue currently lists **{data.get('part_number') or part}** with **{units}** reported."]
        if data.get("availability"):
            lines.append(f"- **Status:** {data['availability']}")
        if qty_in is not None and sellable is not None:
            lines.append(f"That covers your earlier request for **{format_count_en(qty_in)}** units." if qty_in <= sellable
                         else f"Your earlier request for **{format_count_en(qty_in)}** units may need Rochester confirmation beyond the listed quantity.")
        lines += ["", "*Revalidated from live Rochester commerce API (not prior chat prose).*"]
        return "\n".join(lines)

    if intent == PRICE_VERIFICATION:
        qty = max(1, qty_in or 1)
        previous = extract_previous_unit_price_from_thread(messages)
        data = await tool("verify_product_quote", {"part_number": part, "quantity": qty, "previous_price": previous}, bypassToolCache=True)
        if not _validate_live_price_payload(data, qty):
            return None
        return format_price_verification_response(data.get("part_number") or part, qty, previous, data.get("liveUnitPriceUsd"), data.get("tierLabel"),
                                                  data.get("availability"), data.get("priceMatchesPrevious"), True)

    if intent in (TOTAL_PRICE, UNIT_PRICE, UPDATE_QUANTITY):
        qty = max(1, qty_in or 1)
        data = await tool("get_product_price", {"part_number": part, "quantity": qty},
                          bypassToolCache=bool(pack.get("requiresFreshRetrieval") or intent == UPDATE_QUANTITY))
        if not _validate_live_price_payload(data, qty):
            return None
        return _format_single_price_block(data.get("part_number"), data.get("quantity") if data.get("quantity") is not None else qty,
                                          data.get("unitPriceUsd"), data.get("extendedPriceUsd"), data.get("tierLabel"), data.get("availability"),
                                          data.get("currency"), emphasize_total=bool(pack.get("includeLineTotal") or intent == TOTAL_PRICE))

    if intent == INVENTORY_LOOKUP:
        data = await tool("get_live_inventory", {"part_number": part}, bypassToolCache=pack.get("requiresFreshRetrieval"))
        if not data.get("ok"):
            return None
        sellable = data.get("sellableUnits")
        lines = [f"**{data.get('part_number') or part}**"]
        if sellable is not None:
            lines.append(f"- **Sellable units:** {format_count_en(sellable)}")
        if data.get("availability"):
            lines.append(f"- **Catalogue status:** {data['availability']}")
        if qty_in is not None and sellable is not None:
            lines.append(f"Yes — listed inventory can cover **{format_count_en(qty_in)}** units." if qty_in <= sellable
                         else f"Listed inventory (**{format_count_en(sellable)}** units) may not cover **{format_count_en(qty_in)}** units — confirm with Rochester.")
        elif test(r"\b(?:available|in stock)\b", user_query, "i"):
            lines.append("Yes — this part shows availability in the Rochester guest catalogue." if sellable is not None and sellable > 0
                         else "No confident in-stock signal from the guest catalogue — contact Rochester to confirm.")
        lines += ["", "*Source: Rochester commerce guest API.*"]
        return "\n".join(x for x in lines if x)
    return None

"""Rochester commerce tools for the orchestrator (port of server/commerce/rochesterCommerceTools.js)."""
from __future__ import annotations

import json
import math
import os

from ..shared.part_numbers import extract_requested_catalog_part, normalize_part_key
from ..shared.ttl_cache import TtlCache
from ..util.js import num, to_locale_en
from ..util.jsre import replace, rx, test
from .commerce_record import load_rochester_commerce_record
from .pricing_presentation import dedupe_volume_pricing_markdown, format_normalized_tiers_markdown_table, format_usd_amount, tier_range_label

_tool_cache = TtlCache(ttl_ms=num(os.environ.get("ROCHESTER_TOOL_CACHE_MS") or 0) or 90_000, max_entries=240)


def _fn(name, description, properties, required):
    return {"type": "function", "function": {"name": name, "description": description, "parameters": {
        "type": "object", "additionalProperties": False, "properties": properties, "required": required}}}


ROCHESTER_COMMERCE_TOOL_SPECS = [
    _fn("get_product_price", "Fetch the unit price (and tier if volume pricing applies) for a Rochester catalogue part at a specific order quantity.",
        {"part_number": {"type": "string", "description": "Catalogue OPN / MPN."},
         "quantity": {"type": "integer", "description": "Requested unit quantity (>= 1)."}}, ["part_number", "quantity"]),
    _fn("get_all_price_breaks", "Retrieve all published volume pricing tiers for a part, optionally filtered by min/max quantity.",
        {"part_number": {"type": "string"}, "min_quantity": {"type": "integer", "description": "Optional lower bound filter."},
         "max_quantity": {"type": "integer", "description": "Optional upper bound filter."}}, ["part_number"]),
    _fn("get_live_inventory", "Retrieve current catalogue inventory / availability for a part from Rochester commerce APIs.",
        {"part_number": {"type": "string"}}, ["part_number"]),
    _fn("verify_product_quote", "Re-fetch live catalogue pricing for a part/qty and compare with a previously quoted unit price when provided.",
        {"part_number": {"type": "string"}, "quantity": {"type": "integer"},
         "previous_price": {"type": "number", "description": "Previously quoted USD unit price, if any."}}, ["part_number", "quantity"]),
    _fn("compare_quantity_prices", "Compare unit pricing for multiple quantities of the same part.",
        {"part_number": {"type": "string"}, "quantities": {"type": "array", "items": {"type": "integer"}, "minItems": 2, "maxItems": 12}},
        ["part_number", "quantities"]),
]


def _js_str(v) -> str:
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def _cache_key(name, a) -> str:
    def g(k):
        return _js_str(a[k]) if a.get(k) is not None else ""
    qs = ",".join(_js_str(x) for x in a["quantities"]) if isinstance(a.get("quantities"), list) else ""
    return f"roc|tool|v1|{name}|{normalize_part_key(a.get('part_number') or '')}|q:{g('quantity')}|{g('min_quantity')}|{g('max_quantity')}|{qs}|{g('previous_price')}"


def tier_for_quantity(tiers, quantity):
    if not tiers or quantity is None:
        return None
    qty = math.floor(quantity)
    for t in tiers:
        if qty >= t["minQuantity"] and (t.get("maxQuantity") is None or qty <= t["maxQuantity"]):
            return t
    return tiers[0] if qty < tiers[0]["minQuantity"] else tiers[-1]


def _filter_tiers(tiers, lo, hi):
    lst = list(tiers or [])
    if isinstance(lo, (int, float)) and math.isfinite(lo):
        lst = [t for t in lst if t.get("maxQuantity") is None or t["maxQuantity"] >= lo]
    if isinstance(hi, (int, float)) and math.isfinite(hi):
        lst = [t for t in lst if t["minQuantity"] <= hi]
    return lst


def _price_row(record, quantity):
    tier = tier_for_quantity((record or {}).get("priceTiers") or [], quantity)
    unit = tier.get("unitPrice") if tier and tier.get("unitPrice") is not None else (record or {}).get("unitPriceUsd")
    return {"quantity": quantity, "tierLabel": tier_range_label(tier) if tier else "", "unitPriceUsd": unit,
            "extendedPriceUsd": unit * quantity if unit is not None and quantity is not None else None,
            "currency": (record or {}).get("currency") or "USD"}


def _keys_equiv(a="", b="") -> bool:
    ka, kb = normalize_part_key(a), normalize_part_key(b)
    if not ka or not kb:
        return False
    return ka == kb or replace(ka, r"roc$", "", "i") == replace(kb, r"roc$", "", "i")


def resolve_commerce_tool_part_number(args=None, ctx=None) -> str:
    """Bind tool lookups to the pipeline-resolved MPN when the model picks a stale thread part."""
    args, ctx = args or {}, ctx or {}
    requested = str(args.get("part_number") or "").strip()
    active = str(ctx.get("activePart") or ctx.get("topicHint") or ctx.get("resolvedPart") or "").strip()
    named = extract_requested_catalog_part(ctx.get("userQuery") or "")
    if named:
        return named
    if not active:
        return requested
    if not requested or not _keys_equiv(requested, active):
        return active
    return requested


def _int_floor(v, default=None):
    n = num(v)
    return math.floor(n) if math.isfinite(n) else default


async def _run_tool(name, args, ctx):
    part = str(resolve_commerce_tool_part_number(args, ctx) or args.get("part_number") or "").strip()
    if not part:
        return {"ok": False, "error": "part_number is required."}
    targs = {**args, "part_number": part}
    model_part = str(args.get("part_number") or "").strip()
    corrected = {"model_part_number": model_part, "used_part_number": part} if model_part and part and not _keys_equiv(model_part, part) else None
    fresh = name == "verify_product_quote" or bool(ctx.get("bypassToolCache"))
    key = _cache_key(name, targs)
    if not fresh:
        hit = _tool_cache.get(key)
        if hit is not None:
            return hit

    async def rec(bypass=False):
        return await load_rochester_commerce_record(part, ctx.get("clientConfig"), ctx.get("client"), bypass)

    def nf():
        return {"ok": False, "error": f"No catalogue record for {part}."}

    if name == "get_product_price":
        qty = max(1, _int_floor(targs.get("quantity"), 1) or 1)
        r = await rec()
        result = nf() if not r else {"ok": True, "part_number": r["partNumber"] or part, **_price_row(r, qty), "availability": r["availability"],
                                     "sellableUnits": r["sellableUnits"], "source": r["source"], "fetchedAt": r["fetchedAt"],
                                     **({"part_corrected": corrected} if corrected else {})}
    elif name == "get_all_price_breaks":
        r = await rec()
        if not r:
            result = nf()
        else:
            tiers = _filter_tiers(r["priceTiers"], targs.get("min_quantity"), targs.get("max_quantity"))
            result = {"ok": True, "part_number": r["partNumber"] or part, "currency": r["currency"] or "USD", "tiers": tiers, "tierCount": len(tiers),
                      "hasCompleteTierData": bool(tiers), "source": r["source"], "fetchedAt": r["fetchedAt"],
                      **({"part_corrected": corrected} if corrected else {})}
    elif name == "get_live_inventory":
        r = await rec()
        result = nf() if not r else {"ok": True, "part_number": r["partNumber"] or part, "availability": r["availability"],
                                     "sellableUnits": r["sellableUnits"], "totalInventoryRaw": r["totalInventoryRaw"],
                                     "stockingOptions": r["stockingOptions"], "source": r["source"], "fetchedAt": r["fetchedAt"]}
    elif name == "verify_product_quote":
        qty = max(1, _int_floor(args.get("quantity"), 1) or 1)
        r = await rec(True)
        if not r:
            result = nf()
        else:
            live = _price_row(r, qty)
            prev = num(args["previous_price"]) if args.get("previous_price") is not None else None
            matches = None if prev is None or live["unitPriceUsd"] is None else abs(live["unitPriceUsd"] - prev) < 0.011
            result = {"ok": True, "part_number": r["partNumber"] or part, "quantity": qty, "liveUnitPriceUsd": live["unitPriceUsd"],
                      "previousUnitPriceUsd": prev if prev is not None and math.isfinite(prev) else None, "priceMatchesPrevious": matches,
                      "tierLabel": live["tierLabel"], "availability": r["availability"], "source": r["source"], "fetchedAt": r["fetchedAt"]}
    elif name == "compare_quantity_prices":
        qs = [q for q in (_int_floor(x) for x in (args.get("quantities") if isinstance(args.get("quantities"), list) else [])) if q is not None and q >= 1][:12]
        if len(qs) < 2:
            result = {"ok": False, "error": "Provide at least two quantities."}
        else:
            r = await rec()
            result = nf() if not r else {"ok": True, "part_number": r["partNumber"] or part, "comparisons": [_price_row(r, q) for q in qs],
                                         "source": r["source"], "fetchedAt": r["fetchedAt"]}
    else:
        result = {"ok": False, "error": f"Unknown tool: {name}"}
    if not fresh and result.get("ok"):
        _tool_cache.set(key, result)
    return result


async def execute_rochester_commerce_tool(tool_name, raw_args, ctx=None) -> str:
    args = raw_args
    if isinstance(raw_args, str):
        try:
            args = json.loads(raw_args)
        except ValueError:
            return json.dumps({"ok": False, "error": "Invalid tool arguments JSON."})
    out = await _run_tool(str(tool_name or ""), args or {}, ctx or {})
    return json.dumps(out, separators=(",", ":"))


_TABLE_BLOCK_RE = rx(r"(?:\n|^)(?:#{1,3}\s*Volume pricing[^\n]*\n+)?\|[^\n]*\bQuantity\b[^\n]*\|[^\n]*\bUnit\s+[Pp]rice[^\n]*\|\s*\n\|[^\n]+\|\s*\n(?:\|[^\n]+\|\s*\n)+")


def _replace_or_append_table(text="", table="") -> str:
    block = str(table or "").strip()
    if not block:
        return str(text or "")
    body = dedupe_volume_pricing_markdown(str(text or ""))
    if _TABLE_BLOCK_RE.search(body):
        return _TABLE_BLOCK_RE.sub(lambda _m: f"\n{block}\n", body, count=1).rstrip()
    sep = "" if body.endswith("\n") or not body else "\n"
    return f"{body.rstrip()}{sep}{block if block.startswith(chr(10)) else chr(10) + block}".rstrip()


def format_commerce_tool_table_from_payload(payload=None) -> str:
    payload = payload or {}
    if isinstance(payload.get("tiers"), list) and payload["tiers"]:
        return format_normalized_tiers_markdown_table(payload["tiers"])
    comps = payload.get("comparisons")
    if isinstance(comps, list) and comps:
        lines = ["", "## Volume pricing", "", "| Quantity | Unit price | Extended |", "| --- | --- | --- |"]
        for row in comps:
            q = row["quantity"]
            unit = format_usd_amount(row["unitPriceUsd"]) if row.get("unitPriceUsd") is not None else "—"
            ext = format_usd_amount(row["extendedPriceUsd"]) if row.get("extendedPriceUsd") is not None else "—"
            label = f"{to_locale_en(q)} ({row['tierLabel']})" if row.get("tierLabel") else str(q)
            lines.append(f"| {label} | {unit} | {ext} |")
        return "\n".join(lines)
    return ""


def apply_authoritative_commerce_pricing_from_tools(text="", tool_results=None) -> str:
    """Replace LLM-rounded pricing tables with tiers from commerce tool JSON (full precision)."""
    out = dedupe_volume_pricing_markdown(str(text or ""))
    for tr in reversed(tool_results if isinstance(tool_results, list) else []):
        name = str(tr.get("name") or "")
        raw = tr.get("result") or tr.get("resultPreview")
        if not raw:
            continue
        try:
            payload = json.loads(raw) if isinstance(raw, str) else raw
        except ValueError:
            continue
        if not (payload or {}).get("ok"):
            continue
        if name == "get_product_price" and payload.get("unitPriceUsd") is not None:
            f = format_usd_amount(payload["unitPriceUsd"])
            out = replace(out, r"\*\*Unit price:\*\*\s*\$[0-9,]+(?:\.[0-9]+)?", lambda _m: f"**Unit price:** {f}", "gi")
            out = replace(out, r"\*\*\$[0-9,]+(?:\.[0-9]+)?\*\*\s*(?:USD\s+)?(?:each|per unit)", lambda _m: f"**{f}** each", "gi")
        if name in ("get_all_price_breaks", "compare_quantity_prices"):
            table = format_commerce_tool_table_from_payload(payload)
            if table:
                out = _replace_or_append_table(out, table)
    return dedupe_volume_pricing_markdown(out)


def has_tool_table(text="") -> bool:
    return test(r"\|\s*Quantity\b", str(text or ""), "i")

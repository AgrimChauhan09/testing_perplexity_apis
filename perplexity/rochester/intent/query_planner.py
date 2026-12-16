"""Query planner (port of server/intent/rochesterQueryPlanner.js)."""
from __future__ import annotations

from ..catalog.crawl_index import find_indexed_product_by_mpn, search_indexed_keywords
from ..shared.part_numbers import extract_part_candidates, extract_requested_catalog_part, normalize_part_key
from ..util.jsre import replace, rx, split, test

SPEC_RE = rx(r"\b(spec|specs|specification|datasheet|parameters?|electrical|pinout|voltage|current|package|rohs)\b", "i")


def plan_rochester_retrieval(query: str = "", commerce_plan=None) -> dict:
    cp = commerce_plan or {}
    raw = str(query or "").strip()
    exact = extract_requested_catalog_part(raw) or next((t for t in extract_part_candidates(raw, max=1) if len(normalize_part_key(t)) >= 6), "")
    stock_only = bool(cp.get("stockOnly"))
    live_stock = stock_only or test(r"\b(in\s+stock|available\s+now|only\s+show\s+in\s+stock)\b", raw, "i")
    live_price = bool(cp.get("needsLivePrice") or cp.get("priceMaxUsd") is not None)
    page_specs = bool(SPEC_RE.search(raw)) or bool(cp.get("wantsSpecs"))
    strategies = []
    if exact:
        strategies.append("exact_mpn")
    strategies.append("commerce_keyword")
    if not exact and len(split(raw, r"\s+")) >= 3:
        strategies.append("index_keyword")
    return {"rawQuery": raw, "exactMpn": exact, "strategies": strategies, "stockOnly": stock_only, "needsLiveStock": live_stock,
            "needsLivePrice": live_price, "needsPageSpecs": page_specs, "preferIndexedSpecs": page_specs and not live_stock and not live_price,
            "forceLivePage": live_price, "commercePlan": cp}


async def run_indexed_search_hints(retrieval_plan=None) -> dict:
    rp = retrieval_plan or {}
    hints = {"indexHits": [], "strategy": None}
    if rp.get("exactMpn"):
        row = find_indexed_product_by_mpn(rp["exactMpn"])
        if row:
            return {"indexHits": [row], "strategy": "exact_mpn"}
    if "index_keyword" not in (rp.get("strategies") or []):
        return hints
    tokens = [t for t in split(replace(rp["rawQuery"].lower(), r"\brochester\b", " ", "g"), r"\s+") if len(t) >= 4]
    rows = search_indexed_keywords(tokens, 10)
    if rows:
        hints = {"indexHits": rows, "strategy": "index_keyword"}
    return hints

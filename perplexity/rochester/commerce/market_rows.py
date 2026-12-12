"""Rochester rows in the market-pricing widget (port of server/routes/rochesterMarket.js)."""
from __future__ import annotations

import logging

from ..catalog.catalog import fetch_rochester_catalog_products, fetch_rochester_catalog_rows_by_ids
from ..catalog.part_index import part_key, profile_from_catalog_product
from ..node_platform.client_config import get_client_config
from ..node_platform.market_pricing import mpn_match, suffix_difference
from ..util.jsre import search, test

log = logging.getLogger("rochester.market")


def _pick(s, label) -> str:
    m = search(rf"^{label}:\s*(.+)$", str(s or ""), "mi")
    return m.group(1).strip() if m else ""


def _int(v) -> int:
    m = search(r"^\s*([+-]?\d+)", str(v or ""))
    return int(m.group(1)) if m else 0


async def rochester_own_listing(part_number: str) -> list[dict]:
    """Rochester's own live catalogue lines (price + stock) for a part; [] on failure."""
    try:
        cfg = get_client_config("rochester-electronics")
        try:
            products = await fetch_rochester_catalog_products(query=part_number, client_config=cfg)
        except Exception:  # noqa: BLE001
            products = []
        want = part_key(part_number)
        exact = [p for p in (profile_from_catalog_product(x) for x in products) if part_key(p["mpn"]) == want or part_key(p["mpn"]).startswith(want)][:3]
        if not exact:
            return []
        rows = (await fetch_rochester_catalog_rows_by_ids(product_ids=[p["productId"] for p in exact], client_config=cfg))["rows"]
        return [{"distributor": "Rochester Electronics", "manufacturerPartNumber": _pick(r.get("snippet"), "Manufacturer OPN") or part_number,
                 "availability": f"{_pick(r.get('snippet'), 'Total inventory on hand') or '0'} in stock", "unitPrice": _pick(r.get("snippet"), "Unit price"),
                 "priceTiers": _pick(r.get("snippet"), "Price tiers"), "url": r.get("url"), "source": "rochester_catalog"}
                for r in rows if r.get("sourceType") == "catalog"]
    except Exception as err:  # noqa: BLE001
        log.warning("[Market pricing] Rochester catalogue lookup failed: %s", err)
        return []


def apply_rochester_market_rows(result: dict, own: list[dict], part_number: str) -> dict:
    """Rochester row (exact MPN first, suffix variants labelled) in front of the distributor rows."""
    matched = [{**r, "matchStatus": mpn_match(r["manufacturerPartNumber"], part_number)} for r in own]
    matched = [r for r in matched if r["matchStatus"]]
    matched.sort(key=lambda r: (0 if r["matchStatus"] == "exact" else 1, -_int(r.get("availability"))))

    def to_row(r):
        n = _int(r.get("availability"))
        up = r.get("unitPrice")
        return {"supplier": "Rochester Electronics", "mpn": r["manufacturerPartNumber"], "stock": n, "stockText": r.get("availability") or "Not available",
                "unitPrice": up if up and not test(r"not\s*shown", up, "i") else "Not available", "priceBreaks": r.get("priceTiers") or "Not available",
                "leadTime": "In stock" if n > 0 else "Not available", "url": r.get("url")}

    exact = next((r for r in matched if r["matchStatus"] == "exact"), None)
    variants = [{**to_row(r), "matchStatus": "Variant — not exact requested MPN", "difference": suffix_difference(part_number, r["manufacturerPartNumber"])["text"]}
                for r in matched if r["matchStatus"] != "exact"]
    roch = ({**to_row(exact), "matchStatus": "Exact", "variants": variants} if exact
            else {"supplier": "Rochester Electronics", "matchStatus": "No exact MPN match", "variants": variants})
    result["suppliers"] = [roch, *(result.get("suppliers") or [])]
    result["stock"] = [*own, *(result.get("stock") or [])]
    result["enabledProviders"] = ["Rochester Electronics", *(result.get("enabledProviders") or [])]
    return result

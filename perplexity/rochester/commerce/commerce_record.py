"""Live commerce record for one OPN (port of server/commerce/rochesterCommerceRecord.js)."""
from __future__ import annotations

import math
from datetime import datetime, timezone

from ..catalog.catalog import CATALOG_TIMEOUT_MS, fetch_rochester_catalog_products
from ..catalog.catalog_extract import read_catalog_field
from ..catalog.catalog_filters import format_catalog_stock_status, normalize_rochester_price_tiers, product_unit_price_usd
from ..shared.part_numbers import normalize_part_key
from ..util.js import num


def pick_authoritative_price_tiers(product=None) -> list:
    """Guest API tierUnitPrice matches the rocelec.com pricing table; prefer it over scraped live tiers."""
    product = product or {}
    guest = normalize_rochester_price_tiers(product.get("_guestPriceTiers") or [])
    return guest or normalize_rochester_price_tiers(product.get("_livePagePriceTiers") or [])


def product_to_commerce_record(product) -> dict:
    fields = (product or {}).get("fields") or {}
    sellable = product.get("_sellableStockUnits")
    n = num(sellable) if sellable is not None else math.nan
    iso = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    return {
        "partNumber": read_catalog_field(fields, "ProductCode") or str(product.get("name") or "").strip(),
        "manufacturer": read_catalog_field(fields, "ManufacturerName__c") or read_catalog_field(fields, "Manufacturer__c") or "",
        "unitPriceUsd": product_unit_price_usd(product),
        "priceTiers": pick_authoritative_price_tiers(product),
        "sellableUnits": math.floor(n) if sellable is not None and math.isfinite(n) else None,
        "totalInventoryRaw": read_catalog_field(fields, "TotalInventory__c"),
        "availability": format_catalog_stock_status(fields, sellable_units=sellable),
        "stockingOptions": read_catalog_field(fields, "StockingOptions__c"),
        "currency": "USD",
        "datasheetUrl": read_catalog_field(fields, "DataSheetURL__c"),
        "source": "rochester-commerce-api",
        "fetchedAt": iso,
    }


async def load_rochester_commerce_record(part_number: str = "", client_config=None, client=None, bypass_cache: bool = False,
                                         timeout_ms=CATALOG_TIMEOUT_MS):
    part = str(part_number or "").strip()
    if not part:
        return None
    products = await fetch_rochester_catalog_products(part, client_config, client, timeout_ms, bypass_cache)
    if not products:
        return None
    want = normalize_part_key(part)
    hit = next((p for p in products if normalize_part_key(read_catalog_field(p.get("fields"), "ProductCode")) == want), products[0])
    return product_to_commerce_record(hit)

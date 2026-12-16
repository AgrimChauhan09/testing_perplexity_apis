"""Rochester dynamic site crawler — guest commerce network waterfall
(port of server/catalog/rochesterDynamicCrawler.js). `client` replaces JS fetchImpl:
an httpx.AsyncClient (a shared one is created when omitted)."""
from __future__ import annotations

import asyncio
import contextvars
import logging
import math
import os
import time
from urllib.parse import quote, urlencode

import httpx

from .page_extract import is_lwr_page_crawl_enabled
from .smart_crawler import apply_smart_page_policy

log = logging.getLogger("rochester.crawler")
DEFAULT_HEADERS = {"Accept": "application/json", "User-Agent": "RochesterElectronicsCrawler/1.0"}

# Per-request manifest (JS used a module global; a contextvar keeps concurrent requests apart).
_manifest: contextvars.ContextVar[dict | None] = contextvars.ContextVar("rochester_crawl_manifest", default=None)
_client: httpx.AsyncClient | None = None


def _http(client=None) -> httpx.AsyncClient:
    global _client
    if client is not None:
        return client
    if _client is None:
        _client = httpx.AsyncClient(follow_redirects=True)
    return _client


def _now() -> int:
    return int(time.time() * 1000)


def get_rochester_crawl_manifest():
    return _manifest.get()


def reset_rochester_crawl_manifest():
    _manifest.set(None)


def is_rochester_dynamic_crawler_enabled(client_config=None) -> bool:
    v = os.environ.get("ROCHESTER_DYNAMIC_CRAWLER")
    if v == "0":
        return False
    if v == "1":
        return True
    catalog = (client_config or {}).get("catalog") or {}
    if catalog.get("crawler") is False:
        return False
    return catalog.get("type") == "salesforce-commerce"


def _start_manifest(query="") -> dict:
    m = {"query": str(query or "")[:200], "steps": []}
    _manifest.set(m)
    return m


def _log_step(manifest, step, count=None, ms=None, detail=None, **extra):
    entry = {"step": step, "at": _now(), **{k: v for k, v in (("count", count), ("ms", ms), ("detail", detail)) if v is not None}, **extra}
    manifest["steps"].append(entry)
    bits = [step]
    if count is not None:
        bits.append(f"n={count}")
    if ms is not None:
        bits.append(f"{ms}ms")
    if detail:
        bits.append(detail)
    log.info("[Rochester crawler] %s", " ".join(bits))


async def crawler_fetch_json(url, client=None, timeout_ms: int = 8_000):
    r = await _http(client).get(url, headers=DEFAULT_HEADERS, timeout=timeout_ms / 1000)
    if r.status_code >= 400:
        raise RuntimeError(f"Rochester crawler HTTP {r.status_code} for {url}")
    return r.json()


def _base(cfg) -> str:
    return f"{cfg['origin']}/webruntime/api/services/data/{cfg['apiVersion']}/commerce/webstores/{cfg['webstoreId']}"


def commerce_search_products_url(cfg, search_term="", page: int = 0, skip_decoration: bool = True) -> str:
    params = urlencode({"searchTerm": str(search_term or ""), "page": str(max(0, page)), "includeQuantityRule": "false",
                        "skipDecoration": "true" if skip_decoration else "false", "language": "en-US", "asGuest": "true", "htmlEncode": "false"})
    return f"{_base(cfg)}/search/products?{params}"


def commerce_product_pricing_url(cfg, product_ids=None) -> str:
    params = urlencode({"productIds": ",".join(p for p in product_ids or [] if p), "language": "en-US", "asGuest": "true"})
    return f"{_base(cfg)}/pricing/products?{params}"


def commerce_product_pricing_detail_url(cfg, product_id) -> str:
    return f"{_base(cfg)}/pricing/products/{quote(str(product_id), safe='')}?" + urlencode({"language": "en-US", "asGuest": "true", "htmlEncode": "false"})


def commerce_bulk_products_url(cfg, product_ids=None) -> str:
    params = urlencode({"ids": ",".join(p for p in product_ids or [] if p), "includeAttributeSetInfo": "true", "includeQuantityRule": "true",
                        "includeProductSellingModels": "true", "includeGroupByAttributeVariationInfo": "true", "language": "en-US", "asGuest": "true", "htmlEncode": "false"})
    return f"{_base(cfg)}/products?{params}"


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


async def crawl_commerce_search_page(cfg, term, client=None, timeout_ms=8_000, page: int = 0, manifest=None) -> dict:
    t0 = _now()
    data = await crawler_fetch_json(commerce_search_products_url(cfg, term, page), client, timeout_ms)
    pp = (data or {}).get("productsPage") or {}
    products = pp.get("products") or []
    total = _num(pp.get("total"))
    total = int(total) if math.isfinite(total) else 0
    if manifest is not None:
        _log_step(manifest, "commerce.search.products", ms=_now() - t0, count=len(products), detail=f"term={str(term)[:40]} page={page} total≈{total}")
    return {"products": products, "total": total}


def _pricing_row_has_tiers(row) -> bool:
    t = ((row or {}).get("priceAdjustment") or {}).get("priceAdjustmentTiers")
    return isinstance(t, list) and len(t) > 0


def sellable_units_from_inventory_response(return_value):
    stock = (return_value or {}).get("stockResponse") if isinstance(return_value, dict) else None
    if not isinstance(stock, dict):
        return None

    def n(v):
        if v is None or v == "":
            return math.nan
        try:
            return float(v)
        except (TypeError, ValueError):
            return math.nan

    direct = n(stock.get("totalInventoryToFulFill"))
    if math.isfinite(direct) and direct >= 0:
        return direct
    per = [x for x in (n((l or {}).get("availableToFulfill")) for l in (stock.get("availabilityByLocation") or {}).values()) if math.isfinite(x) and x >= 0]
    if per:
        return sum(per)
    total = n(stock.get("totalInventory"))
    if math.isfinite(total) and total >= 0:
        return total
    if stock.get("hasInventory") is False:
        return 0
    return None


async def fetch_sellable_stock_units(cfg, product_id, client=None, timeout_ms=8_000):
    pid = str(product_id or "").strip()
    if not pid:
        return None
    url = f"{cfg['origin']}/webruntime/api/apex/execute?language=en-US&asGuest=true&htmlEncode=false"
    r = await _http(client).post(url, headers={**DEFAULT_HEADERS, "Content-Type": "application/json"}, timeout=timeout_ms / 1000,
                                 json={"namespace": "", "classname": "B2BInventoryController", "method": "getProductInventoryDetails",
                                       "isContinuation": False, "cacheable": False, "params": {"mapParams": {"productId": pid}}})
    if r.status_code >= 400:
        return None
    return sellable_units_from_inventory_response((r.json() or {}).get("returnValue"))


def _inv(p):
    v = ((p or {}).get("fields") or {}).get("TotalInventory__c")
    v = v.get("value") if isinstance(v, dict) else v
    return _num(v if v is not None else 0)


async def enrich_products_with_sellable_stock(cfg, products, client=None, timeout_ms=8_000, manifest=None) -> list:
    lst = [p for p in products or [] if (p or {}).get("id")] if isinstance(products, list) else []
    if not lst:
        return lst
    ordered = sorted(lst, key=lambda p: -_inv(p))
    t0 = _now()

    async def one(p):
        try:
            return p["id"], await fetch_sellable_stock_units(cfg, p["id"], client, timeout_ms)
        except Exception:
            return p["id"], None

    pairs = await asyncio.gather(*(one(p) for p in ordered[:12]))
    by_id = {k: v for k, v in pairs if v is not None}
    if manifest is not None and by_id:
        _log_step(manifest, "commerce.apex.inventory", ms=_now() - t0, count=len(by_id), detail=f"ids={len(by_id)}")
    if not by_id:
        return lst
    return [p if by_id.get(p["id"]) is None else {**p, "_sellableStockUnits": by_id[p["id"]]} for p in lst]


async def crawl_commerce_guest_pricing(cfg, product_ids, client=None, timeout_ms=8_000, manifest=None) -> list:
    ids = list(dict.fromkeys(p for p in product_ids or [] if p))
    if not ids:
        return []
    rows = []
    for i in range(0, len(ids), 40):
        chunk = ids[i:i + 40]
        t0 = _now()
        try:
            data = await crawler_fetch_json(commerce_product_pricing_url(cfg, chunk), client, timeout_ms)
        except Exception:
            data = {}
        items = (data or {}).get("pricingLineItemResults") or []
        rows.extend(r for r in items if (r or {}).get("success") is not False and (r or {}).get("productId"))
        if manifest is not None:
            _log_step(manifest, "commerce.pricing.products", ms=_now() - t0, count=len(items), detail=f"ids={len(chunk)}")
    missing = [r for r in rows if r.get("productId") and not _pricing_row_has_tiers(r)][:8]
    if not missing:
        return rows
    t1 = _now()

    async def detail(r):
        try:
            d = await crawler_fetch_json(commerce_product_pricing_detail_url(cfg, r["productId"]), client, timeout_ms)
            return d if (d or {}).get("productId") else None
        except Exception:
            return None

    by_id = {d["productId"]: d for d in await asyncio.gather(*(detail(r) for r in missing)) if d}
    if manifest is not None:
        _log_step(manifest, "commerce.pricing.product", ms=_now() - t1, count=len(by_id), detail=f"tierDetails={len(missing)}")
    return [by_id.get(r["productId"], r) for r in rows] if by_id else rows


async def crawl_commerce_bulk_products(cfg, product_ids, client=None, timeout_ms=8_000, manifest=None) -> list:
    ids = list(dict.fromkeys(p for p in product_ids or [] if p))
    out = []
    for i in range(0, len(ids), 20):
        chunk = ids[i:i + 20]
        t0 = _now()
        data = await crawler_fetch_json(commerce_bulk_products_url(cfg, chunk), client, timeout_ms)
        rows = [r for r in (data or {}).get("products") or [] if (r or {}).get("id") and r.get("success") is not False]
        out.extend(rows)
        if manifest is not None:
            _log_step(manifest, "commerce.products.bulk", ms=_now() - t0, count=len(rows), detail=f"ids={len(chunk)}")
    return out


def build_page_enrichment_plan(plan=None, products=None, retrieval_plan=None) -> dict:
    plan, rp, products = plan or {}, retrieval_plan or {}, products or []
    reasons = []
    if plan.get("needsLivePrice") or plan.get("priceMaxUsd") is not None or rp.get("needsLivePrice") or plan.get("explicitProductCount"):
        reasons.append("unit_price")
    if plan.get("wantsSpecs") or rp.get("needsPageSpecs"):
        reasons.append("spec_blocks")
    if not reasons:
        return {"needed": False, "reasons": [], "cap": 0}
    cap = max((plan.get("desiredProductCount") or 5) + 6, 12)
    return {"needed": True, "reasons": reasons, "cap": min(cap, len(products) or cap)}


async def enrich_crawled_products(products=None, cfg=None, plan=None, part_page_url_fn=None, manifest=None, retrieval_plan=None) -> list:
    lst = products if isinstance(products, list) else []
    plan = plan or {}
    ep = build_page_enrichment_plan(plan, lst, retrieval_plan)
    if not ep["needed"] or not lst:
        return lst
    m = manifest if manifest is not None else (_manifest.get() or _start_manifest(plan.get("rawQuery")))
    _log_step(m, "lwr.productPage.schedule", count=ep["cap"], detail=f"reasons={','.join(ep['reasons'])}")
    if not is_lwr_page_crawl_enabled():
        _log_step(m, "lwr.productPage.skip", detail="set ROCHESTER_LWR_CRAWL=1 (or ROCHESTER_CRAWL_PRICES=1) and pip install playwright")
        m["pageEnrichment"] = {"scheduled": ep["cap"], "enriched": 0}
        return lst
    pool = lst[:ep["cap"]]
    t0 = _now()
    live = bool(plan.get("needsLivePrice") or plan.get("priceMaxUsd") is not None)
    enriched = await apply_smart_page_policy(pool, retrieval_plan or {"needsLivePrice": live, "needsPageSpecs": bool(plan.get("wantsSpecs")), "forceLivePage": live},
                                             part_page_url_fn, m)
    with_price = sum(1 for p in enriched if p.get("_livePagePriceUsd") is not None)
    with_specs = sum(1 for p in enriched if p.get("_pageSpecBlocks"))
    _log_step(m, "lwr.productPage.done", ms=_now() - t0, count=with_price, detail=f"scraped={len(pool)} specs={with_specs}")
    m["pageEnrichment"] = {"scheduled": ep["cap"], "enriched": with_price, "specs": with_specs}
    by_id = {p.get("id"): p for p in lst}
    for p in enriched:
        if p.get("id"):
            by_id[p["id"]] = p
    return list(by_id.values())


def begin_rochester_crawl_trace(query, client_config=None):
    if not is_rochester_dynamic_crawler_enabled(client_config):
        return None
    return _start_manifest(query)

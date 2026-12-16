"""Refresh tiers for the Rochester smart crawler (port of server/catalog/rochesterCrawlPolicy.js)."""
from __future__ import annotations

import os
import time

from ..util.js import num_or
from ..util.jsre import test

REFRESH_CLASS = {"STATIC": "static", "VOLATILE": "volatile", "LIVE_ON_QUERY": "live-on-query"}
TTL_STATIC_SPEC_MS = num_or(os.environ.get("ROCHESTER_TTL_STATIC_MS"), 7 * 24 * 3600 * 1000)
TTL_VOLATILE_MS = num_or(os.environ.get("ROCHESTER_TTL_VOLATILE_MS"), 6 * 3600 * 1000)
TTL_SITEMAP_REGISTRY_MS = num_or(os.environ.get("ROCHESTER_TTL_SITEMAP_MS"), 24 * 3600 * 1000)


def now_ms() -> float:
    return time.time() * 1000


def classify_product_refresh_class(product: dict | None = None) -> str:
    fields = (product or {}).get("fields") or {}
    raw = fields.get("StockingOptions__c")
    stock = str((raw.get("value") if isinstance(raw, dict) else raw) or "")
    return REFRESH_CLASS["LIVE_ON_QUERY"] if test(r"in stock", stock, "i") else REFRESH_CLASS["STATIC"]


def should_skip_page_crawl(record, plan=None, now=None) -> bool:
    plan = plan or {}
    now = now_ms() if now is None else now
    if not record or not record.get("pageCrawledAt") or not record.get("pageContentHash"):
        return False
    if plan.get("forceLivePage") or record.get("_pendingApiChange"):
        return False
    age = now - record["pageCrawledAt"]
    if plan.get("needsLivePrice"):
        if record.get("unitPriceUsd") is None or age > TTL_VOLATILE_MS:
            return False
    if plan.get("needsPageSpecs"):
        if not record.get("specBlocks") or age > TTL_STATIC_SPEC_MS:
            return False
    return True


def should_use_indexed_specs(record, plan=None, now=None) -> bool:
    plan = plan or {}
    now = now_ms() if now is None else now
    if not record or not record.get("specBlocks"):
        return False
    if plan.get("needsLiveStock") or plan.get("needsLivePrice"):
        return False
    crawled = record.get("pageCrawledAt") or 0
    if plan.get("needsPageSpecs") and now - crawled > TTL_STATIC_SPEC_MS:
        return False
    return now - crawled < TTL_STATIC_SPEC_MS


def should_live_verify_stock(plan=None) -> bool:
    plan = plan or {}
    return bool(plan.get("needsLiveStock") or plan.get("stockOnly"))

"""Background index maintenance (port of server/catalog/rochesterIndexMaintenance.js)."""
from __future__ import annotations

import os
import time

from .crawl_index import get_rochester_index_stats, merge_page_extract_into_index, read_indexed_product
from .crawl_policy import TTL_VOLATILE_MS
from .page_extract import fetch_product_page_bundle
from .sitemap_crawler import sync_rochester_sitemap_discovery


def _env_int(k, d):
    try:
        return int(float(os.environ.get(k) or 0)) or d
    except ValueError:
        return d


async def run_rochester_index_maintenance(max_sitemap_urls=None, max_page_refresh=None, refresh_volatile_pages=False, sample_product_ids=None) -> dict:
    discover = await sync_rochester_sitemap_discovery(max_sitemap_urls if max_sitemap_urls is not None else _env_int("ROCHESTER_SITEMAP_BATCH", 2500))
    refreshed = 0
    cap = max_page_refresh if max_page_refresh is not None else _env_int("ROCHESTER_PAGE_REFRESH_BATCH", 8)
    if refresh_volatile_pages and cap > 0:
        now = int(time.time() * 1000)
        for i in range(cap):
            sid = (sample_product_ids or [None] * cap)[i] if i < len(sample_product_ids or []) else None
            if not sid:
                break
            row = read_indexed_product(sid)
            if not (row or {}).get("url") or now - (row.get("pageCrawledAt") or 0) < TTL_VOLATILE_MS:
                continue
            merge_page_extract_into_index(row["productId"], await fetch_product_page_bundle(row["url"]))
            refreshed += 1
    return {"discover": discover, "pageRefreshed": refreshed, "stats": get_rochester_index_stats()}

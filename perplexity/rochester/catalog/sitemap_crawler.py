"""Stream Rochester product sitemaps into the on-disk index (port of rochesterSitemapCrawler.js)."""
from __future__ import annotations

import time

import httpx

from ..util.jsre import find_all, match_all, test
from .crawl_index import read_sitemap_state, register_sitemap_url, write_sitemap_state
from .crawl_policy import TTL_SITEMAP_REGISTRY_MS

ORIGIN = "https://www.rocelec.com"
_UA = {"User-Agent": "RochesterElectronicsCrawler/1.0"}


async def _get_text(url: str) -> str:
    async with httpx.AsyncClient(timeout=60, follow_redirects=True) as c:
        return (await c.get(url, headers=_UA)).text


async def fetch_sitemap_child_urls() -> list[str]:
    xml = await _get_text(f"{ORIGIN}/sitemap.xml")
    return [m.group(1).strip() for m in match_all(r"<loc>([^<]+)", xml, "g") if test(r"sitemap-product", m.group(1), "i")]


async def stream_product_urls_from_sitemap(sitemap_url: str, max_urls: int = 50_000) -> list[dict]:
    xml = await _get_text(sitemap_url)
    out = []
    for m in match_all(r"<url>[\s\S]*?<loc>([^<]+)[\s\S]*?(?:<lastmod>([^<]+))?[\s\S]*?<\/url>", xml, "gi"):
        if len(out) >= max_urls:
            break
        loc = m.group(1).strip()
        if test(r"\/part\/", loc, "i"):
            out.append({"url": loc, "lastmod": (m.group(2) or "").strip()})
    return out


async def sync_rochester_sitemap_discovery(max_urls_per_run: int = 3000) -> dict:
    state = read_sitemap_state()
    registered = skipped = 0
    for sm in await fetch_sitemap_child_urls():
        prev = (state.get("sitemaps") or {}).get(sm) or {}
        now = int(time.time() * 1000)
        if prev.get("syncedAt") and now - prev["syncedAt"] < TTL_SITEMAP_REGISTRY_MS and prev.get("complete"):
            skipped += 1
            continue
        offset = prev.get("offset") or 0
        batch = await stream_product_urls_from_sitemap(sm, offset + max_urls_per_run)
        sl = batch[offset:offset + max_urls_per_run]
        for row in sl:
            register_sitemap_url(**row)
            registered += 1
        nxt = offset + len(sl)
        state.setdefault("sitemaps", {})[sm] = {"syncedAt": now, "offset": nxt, "totalSeen": len(batch), "complete": nxt >= len(batch)}
        if registered >= max_urls_per_run:
            break
    state["lastRunAt"] = int(time.time() * 1000)
    write_sitemap_state(state)
    return {"registered": registered, "skipped": skipped, "sitemaps": state.get("sitemaps")}


__all__ = ["find_all"]

"""Serper + Tavily search clients (ports of server/shared/serperSearch.js and tavilySearch.js)."""
from __future__ import annotations

import asyncio
import json
import logging

import httpx

from ..node_platform.client_config import is_allowed_domain
from ..util.jsre import replace, test

log = logging.getLogger("rochester.search")
ROCHESTER_DOMAINS = ["rocelec.com"]
DEFAULT_SERPER_SEARCH_URL = "https://google.serper.dev/search"
DEFAULT_TAVILY_SEARCH_URL = "https://api.tavily.com/search"


def site_scoped_query(query, domains=ROCHESTER_DOMAINS) -> str:
    q = str(query or "").strip()
    if not q or not isinstance(domains, list) or not domains:
        return q
    if test(r"\bsite:\S+", q, "i"):
        return q
    return f"{q} site:{domains[0] or 'rocelec.com'}"


def _map_organic(organic: list, domains) -> list[dict]:
    rows = [{"title": i.get("title") or "", "url": i.get("link") or i.get("url") or "", "snippet": i.get("snippet") or i.get("description") or ""} for i in organic]
    mapped = [r for r in rows if r["url"] and (not domains or is_allowed_domain(r["url"], domains))]
    if mapped or not (domains and "rocelec.com" in domains):
        return mapped
    return [r for r in rows if r["url"]]


async def serper_organic_search(q, api_key, search_url=DEFAULT_SERPER_SEARCH_URL, domains=ROCHESTER_DOMAINS, max_results=10, timeout_ms=20_000) -> list[dict]:
    async with httpx.AsyncClient(timeout=timeout_ms / 1000) as client:
        res = await client.post(search_url, headers={"X-API-KEY": api_key or "", "Content-Type": "application/json"},
                                content=json.dumps({"q": str(q or "").strip(), "num": min(20, max(1, max_results))}))
    text = res.text
    if res.status_code >= 400:
        raise RuntimeError(f"Serper Search API error ({res.status_code}): {text or res.reason_phrase}")
    try:
        data = json.loads(text)
    except ValueError as err:
        raise RuntimeError("Serper Search API returned invalid JSON") from err
    return _map_organic(data.get("organic") if isinstance(data.get("organic"), list) else [], domains)


def merge_serper_hits(lists=None, max_results: int = 10) -> list[dict]:
    seen, merged = set(), []
    for lst in lists or []:
        for item in lst or []:
            url = str(item.get("url") or "").strip()
            if not url or url in seen:
                continue
            seen.add(url)
            merged.append(item)
    return merged[:max_results]


async def fetch_serper_search_multi(queries=None, api_key=None, search_url=DEFAULT_SERPER_SEARCH_URL, domains=ROCHESTER_DOMAINS, max_results=10, max_queries=4) -> list[dict]:
    unique = list(dict.fromkeys(q for q in (str(x or "").strip() for x in (queries or [])) if q))[:max_queries]
    if not unique:
        return []
    per = min(20, max(max_results, 6))

    async def one(q):
        try:
            return await serper_organic_search(q, api_key, search_url, domains, per)
        except Exception:  # noqa: BLE001
            return []

    return merge_serper_hits(await asyncio.gather(*(one(q) for q in unique)), max_results)


async def fetch_serper_search_results(query=None, api_key=None, search_url=DEFAULT_SERPER_SEARCH_URL, domains=ROCHESTER_DOMAINS, max_results=10, queries=None) -> list[dict]:
    if isinstance(queries, list) and queries:
        return await fetch_serper_search_multi(queries, api_key, search_url, domains, max_results)
    return await serper_organic_search(site_scoped_query(query, domains), api_key, search_url, domains, max_results)


async def fetch_tavily_search_results(query=None, api_key=None, search_url=DEFAULT_TAVILY_SEARCH_URL, domains=ROCHESTER_DOMAINS, max_results=10) -> list[dict]:
    body = {"api_key": api_key, "query": str(query or "")[:400], "max_results": min(20, max(1, max_results)),
            "search_depth": "advanced", "chunks_per_source": 5, "include_raw_content": "text"}
    if domains:
        body["include_domains"] = list(domains)
    async with httpx.AsyncClient(timeout=30) as client:
        res = await client.post(search_url, headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"}, content=json.dumps(body))
    text = res.text
    if res.status_code >= 400:
        raise RuntimeError(f"Tavily Search API error ({res.status_code}): {text or res.reason_phrase}")
    try:
        data = json.loads(text)
    except ValueError as err:
        raise RuntimeError("Tavily Search API returned invalid JSON") from err
    rows = [{"title": i.get("title") or "", "url": i.get("url") or i.get("link") or "", "snippet": i.get("content") or i.get("snippet") or i.get("raw_content") or ""}
            for i in (data.get("results") if isinstance(data.get("results"), list) else [])]
    return [r for r in rows if r["url"] and (not domains or is_allowed_domain(r["url"], domains))]


async def discover_candidates(**options) -> list[str]:
    results = await fetch_tavily_search_results(**{**options, "domains": ["rocelec.com"], "max_results": options.get("max_results") or 12})
    seen, urls = set(), []
    for r in results:
        url = str(r.get("url") or "").strip()
        if not test(r"^https?:\/\/(?:www\.)?rocelec\.com\/part\/", url, "i"):
            continue
        key = replace(replace(url, r"[?#].*$", ""), r"\/$", "").lower()
        if not key or key in seen:
            continue
        seen.add(key)
        urls.append(url)
    log.info("[Rochester discovery] %s", json.dumps({"candidates": urls}))
    return urls

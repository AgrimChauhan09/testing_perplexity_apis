"""Attach official datasheet PDFs to live search results (port of server/shared/datasheetDiscovery.js)."""
from __future__ import annotations

import asyncio
from urllib.parse import urljoin, urlsplit, urlunsplit

import httpx

from ..util.jsre import match_all, replace, rx, test
from .part_numbers import extract_part_candidates, normalize_part_key, part_prefix_key
from .ttl_cache import create_ttl_cache

PDF_RE = rx(r"\.pdf(?:[?#]|$)", "i")
PAGE_FETCH_TIMEOUT_MS = 2_000
ENRICHMENT_DEADLINE_MS = 2_500
MAX_HTML_BYTES = 400_000
MAX_PAGES_CRAWLED = 4
_cache = create_ttl_cache(ttl_ms=900_000, max_entries=300)


def _normalized_url(url) -> str:
    try:
        p = urlsplit(str(url))
        if not p.scheme or not p.netloc:
            return ""
        return urlunsplit((p.scheme, p.netloc, p.path or "/", p.query, ""))
    except Exception:
        return ""


def _is_pdf(url) -> bool:
    return bool(PDF_RE.search(str(url or "")))


def _host_matches(url, domains) -> bool:
    try:
        host = (urlsplit(url).hostname or "").lower()
    except Exception:
        return False
    for d in domains or []:
        d = replace(str(d or "").lower(), r"^\.+", "", "")
        if d and (host == d or host.endswith(f".{d}")):
            return True
    return False


async def _fetch_html_head(url: str) -> str:
    async with httpx.AsyncClient(timeout=PAGE_FETCH_TIMEOUT_MS / 1000, follow_redirects=True) as c:
        async with c.stream("GET", url, headers={"Accept": "text/html,*/*"}) as r:
            if r.status_code >= 400 or not test(r"html", r.headers.get("content-type") or "", "i"):
                return ""
            buf, n = [], 0
            async for chunk in r.aiter_bytes():
                buf.append(chunk)
                n += len(chunk)
                if n >= MAX_HTML_BYTES:
                    break
            return b"".join(buf).decode("utf-8", "replace")


async def _linked_pdfs_from_pages(results, allowed) -> list:
    pages = [r for r in results if r.get("url") and not _is_pdf(r["url"])][:MAX_PAGES_CRAWLED]

    async def one(page):
        async def load():
            html = await _fetch_html_head(page["url"])
            if not html:
                return []
            urls = []
            for m in match_all(r"(?:href|src)\s*=\s*[\"']([^\"']+\.pdf(?:[?#][^\"']*)?)[\"']", html, "gi"):
                u = _normalized_url(urljoin(page["url"], m.group(1)))
                if u and _host_matches(u, allowed):
                    urls.append(u)
            return [{"title": f"{page.get('title') or 'Product'} datasheet (PDF)", "url": u, "snippet": "Linked official product datasheet.",
                     "sourceType": "datasheet", "officialTechnicalPdf": True} for u in urls[:2]]
        try:
            return await _cache.resolve(f"page|{','.join(allowed)}|{page['url']}", load)
        except Exception:
            return []

    return [x for lst in await asyncio.gather(*(one(p) for p in pages)) for x in lst]


async def find_document_datasheets(query: str = "", document_domains=None, fetch_search_results=None, search_api_key: str = "", search_url: str = "") -> list:
    document_domains = document_domains or []
    parts = [p for p in extract_part_candidates(query, max=2) if len(normalize_part_key(p)) >= 8]
    if not parts or not document_domains or not callable(fetch_search_results):
        return []

    async def one(part):
        async def load():
            hits = await fetch_search_results(query=f"{part} datasheet", api_key=search_api_key, search_url=search_url or None,
                                              domains=document_domains, max_results=4)
            prefix = part_prefix_key(part)
            ok = [h for h in (hits if isinstance(hits, list) else []) if (h or {}).get("url") and _host_matches(h["url"], document_domains)
                  and prefix in normalize_part_key(f"{h.get('title')} {h['url']}")]
            return [{"title": h.get("title") or f"{part} datasheet (PDF)", "url": h["url"], "snippet": h.get("snippet") or f"Official {part} datasheet.",
                     "sourceType": "datasheet", "officialTechnicalPdf": True} for h in ok[:3]]
        try:
            return await _cache.resolve(f"doc|{','.join(document_domains)}|{normalize_part_key(part)}", load)
        except Exception:
            return []

    return [x for lst in await asyncio.gather(*(one(p) for p in parts[:2])) for x in lst]


async def with_deadline(coro, ms, fallback):
    try:
        return await asyncio.wait_for(coro, ms / 1000)
    except Exception:
        return fallback


async def enrich_with_datasheets(results=None, domains=None, document_domains=None, document_datasheets=None, crawl_linked_pdfs: bool = True) -> list:
    seen, merged = set(), []

    def add(item):
        u = _normalized_url((item or {}).get("url") or (item or {}).get("link"))
        if u and u not in seen:
            seen.add(u)
            merged.append({**item, "url": u})

    for r in results or []:
        add(r)
    allowed = [*(domains or []), *(document_domains or [])]
    from_pages = await with_deadline(_linked_pdfs_from_pages(merged, allowed), ENRICHMENT_DEADLINE_MS, []) if crawl_linked_pdfs and merged else []
    for r in document_datasheets or []:
        add(r)
    for r in from_pages:
        add(r)
    return merged


def reset_datasheet_cache():
    _cache.clear()

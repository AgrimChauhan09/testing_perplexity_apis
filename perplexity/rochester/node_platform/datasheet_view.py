"""Datasheet viewer links + reachability probe (port of the parts of server/datasheetViewRoute.js
Rochester uses). The /api/datasheet/view route itself stays in Node; links signed here must
verify there, so the HMAC (secret, input, 20 hex chars) is identical."""
from __future__ import annotations

import hashlib
import hmac
import os
import time

import httpx

from ..answer.datasheet_url import (is_direct_datasheet_pdf_url, resolve_st_com_direct_pdf_url, sanitize_citation_url,
                                    widen_datasheet_fetch_candidates)
from ..util.js import encode_uri_component
from ..util.jsre import replace, rx, search, test
from .client_config import ROCHESTER_CLIENT_CONFIG

CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"


def fetch_headers_for_url(target: str = "") -> dict:
    u = str(target or "").lower()
    base = {"Accept": "application/pdf,application/octet-stream,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9"}
    if test(r"widen\.net|widencdn\.net", u, "i"):
        return {**base, "User-Agent": CHROME_UA, "Referer": "https://www.rocelec.com/", "Origin": "https://www.rocelec.com"}
    if test(r"st\.com", u, "i"):
        return {**base, "User-Agent": CHROME_UA, "Referer": "https://www.st.com/"}
    if test(r"ti\.com", u, "i"):
        return {**base, "User-Agent": CHROME_UA, "Referer": "https://www.ti.com/"}
    if test(r"nexperia\.com", u, "i"):
        return {**base, "User-Agent": CHROME_UA, "Referer": "https://www.nexperia.com/", "Origin": "https://www.nexperia.com"}
    if test(r"onsemi\.com", u, "i"):
        return {**base, "User-Agent": CHROME_UA, "Referer": "https://www.onsemi.com/"}
    if test(r"microchip\.com", u, "i"):
        return {**base, "User-Agent": CHROME_UA, "Referer": "https://www.microchip.com/"}
    return {**base, "User-Agent": "Mozilla/5.0 (compatible; RochesterCatalogBot/1.0; +https://www.rocelec.com/)"}


def _view_secret() -> str:
    return os.environ.get("DATASHEET_VIEW_SECRET") or ROCHESTER_CLIENT_CONFIG.get("clientSecret") or "datasheet-view"


def sign_datasheet_view_url(target: str = "") -> str:
    return hmac.new(_view_secret().encode(), str(target).encode(), hashlib.sha256).hexdigest()[:20]


def is_datasheet_document_url(url: str = "") -> bool:
    u = str(url or "")
    if not test(r"^https?:\/\/", u, "i"):
        return False
    return is_direct_datasheet_pdf_url(u) or test(r"\.pdf(?:$|[?#/])", u, "i") or test(r"widen\.net\/(?:s|view|content)\/", u, "i")


def to_browser_view_datasheet_url(url: str = "", client_id: str = "rochester-electronics") -> str:
    raw = str(url or "").strip()
    if raw.startswith("/api/datasheet/view"):
        return raw
    at = raw.find("#")
    base = raw[:at] if at >= 0 else raw
    fragment = raw[at:] if at >= 0 else ""
    target = sanitize_citation_url(base)
    if not target or not is_datasheet_document_url(target):
        return raw
    return f"/api/datasheet/view?url={encode_uri_component(target)}&sig={sign_datasheet_view_url(target)}{fragment}"


def map_citation_urls_for_browser(urls=None, client_id: str = "rochester-electronics") -> list[str]:
    out, seen = [], set()
    for url in urls or []:
        nxt = to_browser_view_datasheet_url(str(url or "").strip(), client_id)
        if not nxt or nxt in seen:
            continue
        seen.add(nxt)
        out.append(nxt)
    return out


def rewrite_markdown_datasheet_links_for_browser(text: str = "", client_id: str = "rochester-electronics") -> str:
    def sub(m):
        view = to_browser_view_datasheet_url(m.group(2), client_id)
        return m.group(0) if view == m.group(2) else f"[{m.group(1)}]({view})"

    rewritten = replace(str(text or ""), r"\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)", sub, "g")
    seen: set[str] = set()
    lines = []
    for line in rewritten.split("\n"):
        if search(r"^\s*\[[^\]]+\]\((\/api\/datasheet\/view\?[^)\s]+)\)\s*$", line):
            key = line.strip()
            if key in seen:
                continue
            seen.add(key)
        lines.append(line)
    return replace("\n".join(lines), r"\n{3,}", "\n\n", "g")


_PROBE_OK_TTL = 6 * 3600
_PROBE_FAIL_TTL = 30 * 60
_probe_cache: dict[str, tuple[float, dict]] = {}


async def probe_datasheet_url(target: str = "", timeout_ms: int = 7000) -> dict:
    """{"status": "ok"|"broken"|"unknown", "url", "reason"?}"""
    primary = sanitize_citation_url(target)
    if not primary or not is_direct_datasheet_pdf_url(primary):
        return {"status": "broken", "url": primary, "reason": "not a PDF url"}
    cached = _probe_cache.get(primary)
    if cached and cached[0] > time.time():
        return cached[1]
    candidates = [primary]
    if test(r"widen\.net|widencdn\.net", primary, "i"):
        candidates = widen_datasheet_fetch_candidates(primary) + candidates
    if test(r"st\.com", primary, "i"):
        direct = resolve_st_com_direct_pdf_url(primary)
        if direct and direct != primary:
            candidates = [direct] + candidates
    definitive = False
    reason = ""
    async with httpx.AsyncClient(follow_redirects=True, timeout=timeout_ms / 1000) as client:
        for url in dict.fromkeys(candidates):
            try:
                async with client.stream("GET", url, headers={**fetch_headers_for_url(url), "Range": "bytes=0-1023"}) as res:
                    ct = str(res.headers.get("content-type") or "").lower()
                    if res.status_code >= 400 or res.status_code < 200:
                        definitive = definitive or 400 <= res.status_code < 500
                        reason = f"HTTP {res.status_code}"
                        continue
                    head = b""
                    async for chunk in res.aiter_bytes():
                        head += chunk
                        if len(head) >= 8:
                            break
                    if not ("pdf" in ct or head[:8].decode("latin1").startswith("%PDF")):
                        definitive = True
                        reason = "HTML instead of PDF"
                        continue
                    result = {"status": "ok", "url": url}
                    _probe_cache[primary] = (time.time() + _PROBE_OK_TTL, result)
                    return result
            except httpx.TimeoutException:
                reason = "timeout"
            except Exception as err:  # noqa: BLE001
                reason = str(err)
    result = {"status": "broken" if definitive else "unknown", "url": primary, "reason": reason}
    if result["status"] == "broken":
        _probe_cache[primary] = (time.time() + _PROBE_FAIL_TTL, result)
    return result


__all__ = ["fetch_headers_for_url", "sign_datasheet_view_url", "to_browser_view_datasheet_url", "map_citation_urls_for_browser",
           "rewrite_markdown_datasheet_links_for_browser", "probe_datasheet_url", "is_datasheet_document_url", "rx"]

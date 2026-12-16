"""Read actual PDF spec-table rows when the index has no evidence (port of server/rag/rochesterLiveSpecTables.js).

Deviation: Node parses the PDF with the ingest pipeline (pdfjs extractPdf → outlineSections → chunkSections);
here PyMuPDF reads the pages and its table finder yields the rows ("cell | cell | …"). Same gates: approved
HTTPS domains only, ≤ 12 MB, ≤ 150 pages, the PDF must document the asked part, and only rows of a table
that has a MIN / TYP / MAX column are returned, re-ranked with the same lightweight reranker.
"""
from __future__ import annotations

import asyncio
import logging
import os
from urllib.parse import urljoin, urlsplit

import httpx

from ..answer.datasheet_url import refine_datasheet_url_for_part, widen_datasheet_fetch_candidates
from ..commerce.commerce_record import load_rochester_commerce_record
from ..node_platform.client_config import citation_domains, is_allowed_domain
from ..node_platform.datasheet_view import fetch_headers_for_url
from ..rag_lib.search_milvus import lightweight_rerank
from ..shared.part_numbers import normalize_part_key
from ..shared.ttl_cache import TtlCache
from ..shared.web_search import serper_organic_search
from ..shared.llm_provider_config import resolve_serper_api_key, resolve_serper_search_url
from ..util.jsre import find_all, replace, test

log = logging.getLogger("rochester.live_spec_tables")
MAX_PDF_BYTES = 12 * 1024 * 1024
PDF_TIMEOUT_S = 6.0
MAX_PDF_PAGES = 150
_pdf_cache = TtlCache(15 * 60_000, 16)
_MTM_RE = r"\b(?:min(?:imum)?|typ(?:ical)?|max(?:imum)?)\.?\s*(?:\||$)"


def _approved(url: str, domains) -> str:
    try:
        u = urlsplit(str(url or ""))
    except ValueError:
        return ""
    if u.scheme != "https" or u.username or u.password or u.port or not is_allowed_domain(u.geturl(), domains):
        return ""
    return u.geturl()


async def _load_pdf(url: str, domains) -> dict | None:
    target = url
    async with httpx.AsyncClient(timeout=PDF_TIMEOUT_S, follow_redirects=False) as client:
        for _ in range(4):
            allowed = _approved(target, domains)
            if not allowed:
                return None
            async with client.stream("GET", allowed, headers=fetch_headers_for_url(allowed)) as res:
                loc = res.headers.get("location")
                if 300 <= res.status_code < 400 and loc:
                    target = urljoin(allowed, loc)
                    continue
                if res.status_code >= 400 or int(res.headers.get("content-length") or 0) > MAX_PDF_BYTES:
                    return None
                body = bytearray()
                async for chunk in res.aiter_bytes():
                    body.extend(chunk)
                    if len(body) > MAX_PDF_BYTES:
                        return None
            if b"%PDF-" not in bytes(body[:1024]):
                return None
            pages = await asyncio.to_thread(_extract, bytes(body))
            return {"pages": pages, "url": allowed.split("#")[0]}
    return None


def _extract(data: bytes) -> list[dict]:
    import pymupdf
    pages = []
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        for i, page in enumerate(doc):
            if i >= MAX_PDF_PAGES:
                break
            tables = []
            try:
                for t in page.find_tables().tables:
                    rows = [" | ".join(str(c or "").replace("\n", " ").strip() for c in row) for row in t.extract()]
                    tables.append("\n".join(r for r in rows if r.strip(" |")))
            except Exception:  # noqa: BLE001 — table finder is best effort per page
                pass
            pages.append({"page": i + 1, "text": page.get_text("text"), "tables": tables})
    return pages


def _documents_part(pages, part) -> bool:
    key = normalize_part_key(part)
    for p in pages[:6]:
        for tok in find_all(r"[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*", p["text"]):
            cand = normalize_part_key(tok)
            if cand == key or (cand.startswith(key) and test(r"^[a-z][a-z0-9]{0,5}$", cand[len(key):], "i")):
                return True
    return False


async def _lookup_pdf_urls(part, config, domains) -> list[str]:
    api_key = resolve_serper_api_key()

    async def hits():
        if not api_key:
            return []
        try:
            return await serper_organic_search(f'"{part}" datasheet filetype:pdf ({" OR ".join(f"site:{h}" for h in domains)})', api_key,
                                               resolve_serper_search_url(), domains, 6, 4_000)
        except Exception:  # noqa: BLE001
            return []

    async def record():
        try:
            return await load_rochester_commerce_record(part, config, timeout_ms=3_500)
        except Exception:  # noqa: BLE001
            return None

    h, rec = await asyncio.gather(hits(), record())
    urls = [x.get("url") for x in h]
    catalog = refine_datasheet_url_for_part(part, (rec or {}).get("datasheetUrl") or "")
    key = normalize_part_key(part)
    ti = []
    if test(r"^(?:TIS|TI|Texas Instruments(?: Incorporated)?)$", str((rec or {}).get("manufacturer") or "").strip(), "i"):
        ti = [f"https://www.ti.com/lit/ds/symlink/{slug}.pdf" for slug in dict.fromkeys([key, replace(key, r"(\d)[a-z]$", "$1", "i")])]
    out = [_approved(u, domains) for u in [*ti, *urls[:2], catalog]]
    return list(dict.fromkeys(u for u in out if u))


async def search_live_rochester_spec_tables(query: str, part: str = "", pdf: dict | None = None, top_k: int = 8, config=None) -> list[dict]:
    config = config or {}
    domains = citation_domains(config)
    if pdf and pdf.get("url"):
        urls = [u for u in [_approved(pdf["url"], domains)] if u]
    else:
        urls = await _lookup_pdf_urls(part, config, domains) if part else []

    async def one(url):
        async def load():
            cands = list(dict.fromkeys([url, *widen_datasheet_fetch_candidates(url)]))[:2] if is_allowed_domain(url, config.get("documentDomains")) else [url]
            docs = await asyncio.gather(*(_safe_load(c, domains) for c in cands))
            doc = next((d for d in docs if d), None)
            if not doc:
                raise RuntimeError("No readable PDF")
            return doc

        try:
            document = await _pdf_cache.resolve(url, load)
        except Exception:  # noqa: BLE001
            return []
        if not document or (part and not _documents_part(document["pages"], part)):
            return []
        want_page = (pdf or {}).get("page")
        rows = []
        for p in document["pages"]:
            if want_page and p["page"] != want_page:
                continue
            for t in p["tables"]:
                if test(_MTM_RE, t, "im"):
                    rows.append({"text": t, "is_table": True, "section_path": "", "page": p["page"], "datasheet_url": document["url"]})
        footnotes = list(dict.fromkeys(line for p in document["pages"] for line in p["text"].split("\n")
                                       if test(r"^[†‡*]?\s*full range is\b", line, "i")))
        ranked = lightweight_rerank(query, rows, top_k)
        return [{"text": f"{r['text']}\n\n{footnotes[0]}" if i == 0 and len(footnotes) == 1 else r["text"], "page": r.get("page"),
                 "section": r.get("section_path"), "datasheet": document["url"]} for i, r in enumerate(ranked)]

    results = await asyncio.gather(*(one(u) for u in urls))
    return next((r for r in results if r), [])


async def _safe_load(url, domains):
    try:
        return await _load_pdf(url, domains)
    except Exception as err:  # noqa: BLE001
        log.debug("[live spec tables] %s: %s", url, err)
        return None

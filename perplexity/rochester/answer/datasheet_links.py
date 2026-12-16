"""Datasheet link integrity: only evidence-backed PDF URLs may be links; page-anchored section links.

Port of server/answer/rochesterDatasheetLinks.js (ensureReachableDatasheetUrls lives with the
datasheet viewer probe in node_platform).
"""
from __future__ import annotations

from urllib.parse import unquote

from ..shared.testpack_registry import lookup_testpack_datasheet_url
from ..util.js import is_finite, num
from ..util.jsre import replace, search, test
from .datasheet_url import datasheet_url_matches_part, is_direct_datasheet_pdf_url, refine_datasheet_url_for_part, sanitize_citation_url


def split_pdf_fragment(url: str = "") -> dict:
    raw = str(url or "").strip()
    i = raw.find("#")
    return {"base": raw, "fragment": ""} if i < 0 else {"base": raw[:i], "fragment": raw[i:]}


def unwrap_proxy_datasheet_url(url: str = "") -> dict:
    p = split_pdf_fragment(url)
    m = search(r"^\/api\/datasheet\/view\?url=([^&#]+)", p["base"], "i")
    if not m:
        return p
    try:
        target = unquote(m.group(1), errors="strict")
    except Exception:
        target = m.group(1)
    return {"base": target, "fragment": p["fragment"]}


def datasheet_url_key(url: str = "") -> str:
    return sanitize_citation_url(unwrap_proxy_datasheet_url(url)["base"]).lower()


def _add_url(s: set, url, part: str = "") -> None:
    clean = sanitize_citation_url(str(url or ""))
    if not clean or not is_direct_datasheet_pdf_url(clean):
        return
    s.add(clean.lower())
    if part:
        refined = refine_datasheet_url_for_part(part, clean)
        if refined:
            s.add(refined.lower())


def collect_verified_datasheet_urls(search_results=None, parts=None) -> set:
    s: set = set()
    for row in search_results if isinstance(search_results, list) else []:
        if not row or row.get("datasheetUnreachable"):
            continue
        meta = row.get("metadata") or {}
        part = row.get("listProductMpn") or meta.get("productName") or ""
        _add_url(s, row.get("url") or row.get("link"), part)
        _add_url(s, row.get("datasheetUrl") or meta.get("datasheetUrl"), part)
        m = search(r"(?:^|\n)Datasheet:\s*(https?:\/\/[^\s]+)", str(row.get("snippet") or ""), "im")
        if m:
            _add_url(s, m.group(1), part)
    for part in parts or []:
        if part:
            _add_url(s, lookup_testpack_datasheet_url(part), part)
    return s


def _looks_like_datasheet_link(label: str = "", url: str = "") -> bool:
    base = unwrap_proxy_datasheet_url(url)["base"]
    if is_direct_datasheet_pdf_url(sanitize_citation_url(base)):
        return True
    if test(r"^\/api\/datasheet\/view", url, "i"):
        return True
    return test(r"\b(datasheet|data\s*sheet|pdf)\b", label, "i") and test(r"\.pdf\b", base, "i")


def enforce_verified_datasheet_links(markdown: str = "", verified_urls=None) -> str:
    verified = verified_urls or set()

    def link(m):
        label, url = m.group(1), m.group(2)
        if not _looks_like_datasheet_link(label, url) or datasheet_url_key(url) in verified:
            return m.group(0)
        return label

    out = replace(str(markdown or ""), r"\[([^\]]+)\]\(([^)\s]+)\)", link, "g")
    out = replace(out, r"\n#{1,3}\s*Datasheet[^\n]*\n(?:(?!\n#{1,3}\s)[\s\S])*?(?=\n#{1,3}\s|\s*$)",
                  lambda m: m.group(0) if test(r"\]\((?:https?:\/\/|\/api\/datasheet\/view)", m.group(0), "i") else "", "gi")
    return replace(out, r"\n{3,}", "\n\n", "g").strip()


def _clean_section_name(section: str = "") -> str:
    s = replace(replace(str(section or ""), r"\s+", " ", "g"), r"^[\d.\s]+(?=[A-Za-z])", "", "")
    return s.strip()[:80]


def build_datasheet_section_links(search_results=None, part: str = "", datasheet_url: str = "", max_: int = 2) -> list[str]:
    doc_key = datasheet_url_key(datasheet_url)
    if not doc_key:
        return []
    mpn = str(part or "").strip()
    out, seen = [], set()
    for row in search_results if isinstance(search_results, list) else []:
        if not row or row.get("sourceType") != "datasheet" or row.get("datasheetUnreachable"):
            continue
        page = num(row.get("pdfPage"))
        if not is_finite(page) or page < 1 or page in seen:
            continue
        if page == 1 and not row.get("pdfSection"):
            continue
        row_key = datasheet_url_key(row.get("url") or "")
        same = row_key == doc_key or bool(mpn and row_key and datasheet_url_matches_part(row.get("url"), mpn)
                                          and datasheet_url_key(refine_datasheet_url_for_part(mpn, row.get("url"))) == doc_key)
        if not same:
            continue
        seen.add(page)
        pg = int(page) if float(page).is_integer() else page
        section = _clean_section_name(row.get("pdfSection"))
        label = f"{mpn or 'Datasheet'} datasheet — {section + ', ' if section else ''}page {pg}"
        out.append(f"[{label}]({sanitize_citation_url(datasheet_url)}#page={pg})")
        if len(out) >= max_:
            break
    return out


def append_datasheet_section_links(markdown: str = "", section_links=None) -> str:
    text = str(markdown or "")
    links = section_links or []
    if not links:
        return text

    def href(l):
        m = search(r"\]\(([^)]+)\)", l)
        return m.group(1) if m else "\u0000"

    fresh = [l for l in links if href(l) not in text]
    if not fresh:
        return text
    block = "\n\n".join(fresh)
    if test(r"^#{1,3}\s*Datasheet\b", text, "im"):
        return replace(text, r"(^#{1,3}\s*Datasheet[^\n]*\n[\s\S]*?)(?=\n#{1,3}\s+\S|\s*$)",
                       lambda m: f"{m.group(0).rstrip()}\n\n{block}", "im")
    return f"{text}\n\n## Datasheet\n\n{block}".strip()

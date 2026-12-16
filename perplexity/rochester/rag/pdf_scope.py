"""PDF-scoped questions (port of server/rag/rochesterPdfScope.js)."""
from __future__ import annotations

from urllib.parse import unquote, urlparse

from ..shared.part_numbers import extract_part_candidates
from ..util.jsre import find_all, match_all, replace, rx, search, test


def _parse_pdf_reference(value) -> dict | None:
    inp = replace(str(value or "").strip(), r"^[\"']|[\"']$", "", "g")
    url = ""
    filename = rx(r"[/\\]").split(inp)[-1]
    if test(r"^https?:\/\/", inp, "i"):
        u = urlparse(inp)
        if not u.scheme or not u.netloc:
            return None
        filename = unquote(u.path.split("/")[-1])
        url = f"{u.scheme}://{u.netloc.lower()}{u.path or '/'}"
    if not test(r"^[^/\\\u0000-\u001f]{1,200}\.pdf$", filename, "i"):
        return None
    return {"filename": filename, "url": url}


_PDF_REF_RE = rx(r"https?:\/\/[^\s<>\"'`]+\.pdf(?:[?#][^\s<>\"'`]*)?|[\"'`]([^\"'`\r\n]+\.pdf)[\"'`]|[\p{L}\p{N}_.-]+\.pdf\b", "giu")


def rochester_pdf_scope(query: str, selected=None) -> list[dict] | None:
    text = str(query or "")
    if selected is not None:
        references = selected if isinstance(selected, list) else [selected]
    else:
        references = [m.group(1) or m.group(0) for m in _PDF_REF_RE.finditer(text)]
    if not references and selected is None:
        return None
    documents: list[dict] = []
    for value in references:
        ref = _parse_pdf_reference(value)
        if ref and not any(p["url"] == ref["url"] and p["filename"].lower() == ref["filename"].lower() for p in documents):
            documents.append(ref)
        if len(documents) == 4:
            break
    page = search(r"\b(?:pdf\s+)?page\s+(\d{1,5})\b", text, "i")
    if len(documents) == 1 and page and int(page.group(1)) > 0:
        documents[0]["page"] = int(page.group(1))
    return documents


def rochester_spec_table_part(query: str) -> str:
    text = str(query or "")
    if test(r"\b(?:stock|pricing|price|quote|inventory|availability|lead time|MOQ)\b", text, "i"):
        return ""
    table = r"\b(?:specification table|electrical characteristics|test conditions|guaranteed (?:limits?|min(?:imum)?s?|max(?:imum)?s?)|spec(?:ification)? limits?)\b"
    values = r"\b(?:typ(?:ical)?|min(?:imum)?|max(?:imum)?|values?|parameters?|limits?|table)\b"
    if not test(table, text, "i") or not test(values, text, "i"):
        return ""
    words = len(rx(r"\s+").split(text.strip()))
    asks = len(find_all(r",|\band\b|\?", text, "gi"))
    if words > 18 or asks >= 3:
        return ""
    parts = extract_part_candidates(text, max=2)
    return parts[0] if len(parts) == 1 else ""

"""Catalogue row helpers (port of server/catalog/rochesterCatalogExtract.js)."""
from __future__ import annotations

from ..shared.part_numbers import normalize_part_key
from ..util.js import is_finite, parse_int
from ..util.jsre import replace, search, test


def part_from_catalog_row(row: dict | None = None) -> str:
    row = row or {}
    m = search(r"Manufacturer OPN:\s*([^\n]+)", row.get("snippet") or "", "i")
    if m and m.group(1).strip():
        return m.group(1).strip()
    return str(row.get("title") or "").split("|")[0].strip()


def catalog_row_in_stock_score(row: dict | None = None) -> float:
    sn = str((row or {}).get("snippet") or "")
    am = search(r"Availability:\s*([^\n]+)", sn, "i")
    avail = am.group(1) if am else ""
    if test(r"out of stock", avail, "i"):
        return 0
    inv = search(r"Total inventory on hand:\s*([\d,]+)", sn, "i")
    paren = search(r"In Stock\s*\(([\d,]+)\)", avail, "i")
    raw = (inv.group(1) if inv else None) or (paren.group(1) if paren else None)
    if raw:
        n = parse_int(replace(str(raw), ",", "", "g"))
        if is_finite(n) and n > 0:
            return n
    return 1 if test(r"in stock", avail, "i") else 0


def is_better_catalog_row_for_opn(candidate: dict | None = None, incumbent: dict | None = None) -> bool:
    return catalog_row_in_stock_score(candidate) > catalog_row_in_stock_score(incumbent)


def read_catalog_field(fields, key) -> str:
    raw = (fields or {}).get(key)
    if raw is None:
        return ""
    if isinstance(raw, dict) and "value" in raw:
        v = raw.get("value")
        return ("" if v is None else str(v)).strip()
    return str(raw).strip()


def catalog_family_key(product) -> str:
    code = read_catalog_field((product or {}).get("fields") or {}, "ProductCode")
    if not code:
        return ""
    core = search(r"^([A-Z]{1,4}\d{2,}[A-Z0-9]*(?:-\d+(?:\.\d+)?)?)", code, "i")
    if core:
        return normalize_part_key(core.group(1))
    return normalize_part_key(code)[:14]


def diversify_catalog_by_family(products=None, limit: int = 5) -> list:
    lst = products if isinstance(products, list) else []
    out: list = []
    seen: set = set()

    def fam(p):
        return catalog_family_key(p) or read_catalog_field(p.get("fields"), "ProductCode")

    for p in lst:
        f = fam(p)
        if f in seen:
            continue
        seen.add(f)
        out.append(p)
        if len(out) >= limit:
            break
    if len(out) < limit:
        for p in lst:
            if any(p is o for o in out):
                continue
            f = fam(p)
            if f in seen:
                continue
            seen.add(f)
            out.append(p)
            if len(out) >= limit:
                break
    if len(out) < limit:
        for p in lst:
            if any(p is o for o in out):
                continue
            out.append(p)
            if len(out) >= limit:
                break
    return out[:limit]


def dedupe_catalog_search_results(rows=None, limit: int = 20) -> list:
    seen_url: set = set()
    part_index: dict = {}
    out: list = []
    for row in rows or []:
        if (row or {}).get("sourceType") != "catalog" and not (row or {}).get("officialCatalogRecord"):
            continue
        url = str(row.get("url") or row.get("link") or "").strip().lower()
        pk = normalize_part_key(part_from_catalog_row(row))
        if url and url in seen_url:
            continue
        if pk and pk in part_index:
            idx = part_index[pk]
            if is_better_catalog_row_for_opn(row, out[idx]):
                if url:
                    seen_url.add(url)
                out[idx] = row
            continue
        if url:
            seen_url.add(url)
        if pk:
            part_index[pk] = len(out)
        out.append(row)
        if limit and len(out) >= limit:
            break
    return out

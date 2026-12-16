"""Datasheet URL normalisation (port of server/answer/rochesterDatasheetUrl.js)."""
from __future__ import annotations

from ..shared.part_numbers import normalize_part_key, part_prefix_key
from ..util.js import try_decode_uri_component
from ..util.jsre import replace, rx, search, test


def resolve_widen_viewer_to_download_url(url: str = "") -> str:
    u = str(url or "").strip()
    if not u:
        return u
    m = search(r"rocelec\.widen\.net\/view\/pdf\/([^/]+)\/([^/?#]+)", u, "i")
    if m:
        return f"https://rocelec.widen.net/download/rocelec/{m.group(1)}/{m.group(2)}"
    m = search(r"embed\.widencdn\.net\/pdf\/plus\/rocelec\/([^/]+)\/([^/?#]+)", u, "i")
    if m:
        return f"https://rocelec.widen.net/download/rocelec/{m.group(1)}/{m.group(2)}"
    if test(r"^http:\/\/", u, "i"):
        u = replace(u, r"^http:", "https:", "i")
    return u


def widen_datasheet_fetch_candidates(url: str = "") -> list[str]:
    raw = str(url or "").strip()
    if not raw:
        return []
    normalized = normalize_rochester_datasheet_url(raw)
    out: list[str] = []

    def add(u):
        v = str(u or "").strip()
        if v:
            out.append(v)

    add(normalized)
    add(resolve_widen_viewer_to_download_url(raw))
    m = (search(r"rocelec\.widen\.net\/download\/rocelec\/([^/]+)\/([^/?#]+)", normalized, "i")
         or search(r"embed\.widencdn\.net\/pdf\/plus\/rocelec\/([^/]+)\/([^/?#]+)", raw, "i")
         or search(r"rocelec\.widen\.net\/view\/pdf\/([^/]+)\/([^/?#]+)", raw, "i"))
    if m:
        id_, file = m.group(1), m.group(2)
        add(f"https://rocelec.widen.net/download/rocelec/{id_}/{file}")
        add(f"https://embed.widencdn.net/pdf/plus/rocelec/{id_}/{file}")
        add(f"https://rocelec.widen.net/view/pdf/{id_}/{file}")
    return list(dict.fromkeys(out))


def st_com_resource_datasheet_url_from_part(part: str = "") -> str:
    p = replace(str(part or "").strip(), r"[\s_-]+", "", "g")
    if not test(r"^STM32", p, "i"):
        return ""
    p = replace(p, r"TR$", "", "i")
    m = search(r"^(STM32L\d{3}[A-Z]{2})", p, "i") or search(r"^(STM32[A-Z0-9]{4,12})", p, "i")
    family = m.group(1) if m else ""
    if not family:
        return ""
    return f"https://www.st.com/resource/en/datasheet/{family.lower()}.pdf"


def resolve_st_com_direct_pdf_url(url: str = "") -> str:
    u = str(url or "").strip()
    if not u or not test(r"st\.com", u, "i"):
        return u
    m = search(r"^(https?:\/\/[^?\s]+\.pdf)(?=\/jcr:)", u, "i")
    if m:
        return m.group(1)
    m = search(r"^(https?:\/\/[^?\s]+\/files\/[^/?\s]+\.pdf)", u, "i")
    if m:
        return m.group(1)
    m = search(r"^(https?:\/\/[^?\s]+\/resource\/[^?\s]+\/[^/?\s]+\.pdf)(?:\?|$)", u, "i")
    if m:
        return m.group(1)
    return replace(u, r"^http:", "https:", "i")


def normalize_rochester_datasheet_url(url: str = "") -> str:
    u = str(url or "").strip()
    if not u or not test(r"^https?:\/\/", u, "i"):
        return ""
    u = resolve_widen_viewer_to_download_url(u)
    if test(r"st\.com", u, "i"):
        return resolve_st_com_direct_pdf_url(u)
    m = search(r"^(https?:\/\/[^?\s]+\.pdf)(?=\/jcr:)", u, "i")
    if m:
        return m.group(1)
    if test(r"widen\.net", u, "i") or test(r"widencdn\.net", u, "i"):
        u = replace(u, r"([?&])t\.download=true&?", lambda mm: "?" if mm.group(1) == "?" else "", "gi")
        u = replace(replace(u, r"\?&", "?", "g"), r"\?$", "", "g")
        if not test(r"\.pdf(\?|$)", u, "i") and test(r"\/view\/pdf\/", u, "i"):
            return u
        if not test(r"\.pdf(\?|$)", u, "i"):
            m = search(r"^(https?:\/\/[^?\s]+\.pdf)", u, "i")
            if m:
                return m.group(1)
        return u
    return u


def sanitize_citation_url(url: str = "") -> str:
    u = str(url or "").strip()
    if not u:
        return ""
    u = replace(u, r"<\/?[^>]+>", "", "g")
    u = replace(u, r"\s+", "", "g")
    return normalize_rochester_datasheet_url(u)


def is_rochester_product_page_url(url: str = "") -> bool:
    u = str(url or "").strip().lower()
    if not test(r"^https?:\/\/", u, "i"):
        return False
    if test(r"rocelec\.com\/part\/", u, "i"):
        return True
    if test(r"rocelec\.com", u, "i") and not test(r"\.pdf(\?|$)", u, "i") and not test(r"widen\.net", u, "i"):
        if test(r"\/part\/", u, "i") or test(r"\/products?\/", u, "i"):
            return True
    return False


def is_direct_datasheet_pdf_url(url: str = "") -> bool:
    u = sanitize_citation_url(str(url or "").strip())
    if not u or not test(r"^https?:\/\/", u, "i"):
        return False
    if is_rochester_product_page_url(u):
        return False
    if test(r"\.pdf(?:$|[?#/])", u, "i"):
        return True
    if test(r"widen\.net\/(?:s|view|content)\/", u, "i"):
        return True
    if test(r"\/lit\/(?:ds|pdf|gpn)\/", u, "i"):
        return True
    return False


def _last_seg(s_: str) -> str:
    return s_.split("/")[-1]


def _part_hint_in_url_blob(url: str = "", part: str = "") -> bool:
    hint = str(part or "").strip()
    if not hint:
        return True
    decoded = try_decode_uri_component(str(url or ""))
    blob = normalize_part_key(f"{url} {decoded}")
    req = normalize_part_key(hint)
    if req in blob:
        return True
    prefix = part_prefix_key(hint)
    if len(prefix) >= 6 and prefix in blob:
        return True
    slug_key = normalize_part_key(replace(replace(_last_seg(rx(r"[?#]").split(decoded)[0]), r"\.pdf$", "", "i"),
                                          r"[-_](?:datasheet|ds|en)$", "", "i"))
    if len(slug_key) >= 5 and test(r"\d", slug_key) and req.startswith(slug_key):
        return True
    file = _last_seg(decoded.split("?")[0])
    widen = search(r"^RE_DSHEET_(.+?)\.pdf$", file, "i")
    if widen:
        file_key = normalize_part_key(widen.group(1))
        return req in file_key or (len(prefix) >= 6 and prefix in file_key)
    if test(r"st\.com", decoded, "i"):
        if test(r"\/resource\/[^/]+\/datasheet\/", decoded, "i"):
            slug = replace(_last_seg(decoded.split("?")[0]), r"\.pdf$", "", "i")
            sk = normalize_part_key(slug)
            if sk and (sk in blob or sk in req or req in sk or (len(prefix) >= 6 and (prefix in blob or prefix in sk))):
                return True
        if test(r"\/files\/[^/]+\.pdf", decoded, "i"):
            m = search(r"\/files\/([A-Za-z0-9._-]+\.pdf)", decoded, "i")
            st_key = normalize_part_key(replace(m.group(1) if m else "", r"\.pdf$", "", "i"))
            return bool(st_key) and (st_key in req or req in st_key or (len(prefix) >= 6 and prefix in st_key))
    return False


def refine_datasheet_url_for_part(part: str = "", url: str = "") -> str:
    hint = str(part or "").strip()
    u = sanitize_citation_url(str(url or "").strip())
    if not u or not is_direct_datasheet_pdf_url(u):
        return ""
    if hint and datasheet_url_matches_part(u, hint):
        return u
    if test(r"st\.com", u, "i"):
        resource = st_com_resource_datasheet_url_from_part(hint)
        if resource and is_direct_datasheet_pdf_url(resource):
            if not hint or datasheet_url_matches_part(resource, hint):
                return resource
        if test(r"\/content\/ccc\/", u, "i") and resource:
            return resource
        if hint and not datasheet_url_matches_part(u, hint):
            return resource or ""
    if hint and not datasheet_url_matches_part(u, hint):
        return ""
    return u


def catalog_datasheet_url_from_snippet(item: dict | None = None, part_hint: str = "") -> str:
    item = item or {}
    snippet = str(item.get("snippet") or "")
    m = search(r"(?:^|\n)Datasheet:\s*(https?:\/\/[^\s]+)", snippet, "im")
    url = sanitize_citation_url(str(m.group(1) if m else "").strip())
    if not url or not is_direct_datasheet_pdf_url(url):
        return ""
    hint = str(part_hint or "").strip()
    if not hint:
        return url
    om = search(r"Manufacturer OPN:\s*([^\n]+)", snippet, "i")
    opn = om.group(1).strip() if om else ""
    listed = opn or str(item.get("title") or "").split("|")[0].strip()
    if listed and normalize_part_key(listed) != normalize_part_key(hint):
        prefix = part_prefix_key(hint)
        blob = normalize_part_key(f"{item.get('title') or ''} {snippet}")
        if prefix not in blob:
            return ""
    return refine_datasheet_url_for_part(hint, url) or url


def datasheet_url_matches_part(url: str = "", part: str = "") -> bool:
    hint = str(part or "").strip()
    if not is_direct_datasheet_pdf_url(url):
        return False
    if not hint:
        return True
    return _part_hint_in_url_blob(url, hint)


def filter_search_results_for_exact_part(results=None, requested_part: str = "") -> list[dict]:
    part = str(requested_part or "").strip()
    rows = results if isinstance(results, list) else []
    if not part:
        by_url: dict[str, dict] = {}
        for r in rows:
            by_url[sanitize_citation_url(r.get("url") or "")] = r
        return [r for r in by_url.values() if r.get("url")]
    want = normalize_part_key(part)
    seen: set[str] = set()
    out = []
    for row in rows:
        url = sanitize_citation_url(row.get("url") or "")
        if url and url in seen:
            continue
        list_mpn = str(row.get("listProductMpn") or "").strip()
        title_part = list_mpn or rx(r"[|—–]").split(str(row.get("title") or ""))[0].strip()
        title_key = normalize_part_key(title_part)
        mpn_match = bool(title_key) and title_key == want
        if url and is_direct_datasheet_pdf_url(url):
            if not datasheet_url_matches_part(url, part):
                continue
        elif not mpn_match:
            continue
        if list_mpn and normalize_part_key(list_mpn) != want:
            continue
        if url:
            seen.add(url)
        out.append(row)
    return out


def pick_verified_datasheet_url(candidates=None, part: str = "") -> str:
    from ..shared.testpack_registry import lookup_testpack_datasheet_url
    hint = str(part or "").strip()
    urls = []
    for c in candidates or []:
        if c is None:
            continue
        if isinstance(c, str):
            raw = c
        else:
            raw = c.get("url") or c.get("datasheet") or (c.get("metadata") or {}).get("datasheetUrl") or c.get("link") or ""
        u = sanitize_citation_url(raw)
        if u:
            urls.append(u)
    unique = list(dict.fromkeys(urls))
    if hint:
        for u in unique:
            if datasheet_url_matches_part(u, hint):
                return u
        return refine_datasheet_url_for_part(hint, lookup_testpack_datasheet_url(hint)) or ""
    for u in unique:
        if is_direct_datasheet_pdf_url(u):
            return u
    return ""

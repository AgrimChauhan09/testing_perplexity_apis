"""Which part does the evidence actually describe? Catalogue match, documented family match,
near-miss ("did you mean") detection and the deterministic closest-match answer.

Port of the evidence-match half of server/answer/rochesterDeterministicAnswers.js
(pickBestDatasheetUrl … shouldReplaceWithNearMissEvidenceAnswer).
"""
from __future__ import annotations

from ..catalog.catalog_extract import catalog_row_in_stock_score, dedupe_catalog_search_results
from ..catalog.catalog_filters import snippet_field
from ..commerce.pricing_presentation import (format_commerce_number_runs, format_price_tiers_markdown_table,
                                             format_usd_amount, parse_published_price_tiers)
from ..intent.product_memory import is_procurement_quantity_follow_up, is_stock_or_price_follow_up
from ..rag.datasheet_rag import part_tokens_from_text
from ..shared.grounded_answer_finalize import (datasheet_url_from_result, format_datasheet_markdown_section,
                                               select_results_for_official_sources)
from ..shared.part_numbers import extract_part_candidates, normalize_part_key, part_prefix_key
from ..shared.testpack_registry import lookup_testpack_datasheet_url
from ..util.js import num
from ..util.jsre import escape, replace, rx, search, split, test
from .datasheet_url import catalog_datasheet_url_from_snippet, datasheet_url_matches_part
from .deterministic_answers import is_rochester_availability_or_price_ask


def _is_catalog(r) -> bool:
    return bool(r and (r.get("officialCatalogRecord") or r.get("sourceType") == "catalog"))


def pick_best_datasheet_url(results=None, part: str = ""):
    hint = str(part or "").strip()
    pool = select_results_for_official_sources(results, topic_hint=hint, query=f"{hint} datasheet") if hint else (results or [])
    for item in pool:
        if not _is_catalog(item):
            continue
        fs = catalog_datasheet_url_from_snippet(item, hint)
        if fs:
            return {"url": fs, "title": f"{hint or 'Part'} datasheet (PDF)"}
    for item in pool:
        url = datasheet_url_from_result(item)
        if not url:
            continue
        title = item.get("title") or f"{hint} datasheet (PDF)"
        if not hint:
            return {"url": url, "title": title}
        mpn = item.get("listProductMpn") or _listed_part_from_catalog_item(item, hint)
        if mpn and normalize_part_key(mpn) == normalize_part_key(hint):
            return {"url": url, "title": title}
        if datasheet_url_matches_part(url, hint):
            return {"url": url, "title": title}
    mapped = lookup_testpack_datasheet_url(hint)
    return {"url": mapped, "title": f"{hint} datasheet (PDF)"} if mapped else None


def pick_catalog_page_url(results=None, part: str = "") -> str:
    hint = str(part or "").strip()
    pool = select_results_for_official_sources(results, topic_hint=hint, query=hint) if hint else (results or [])
    prefix = part_prefix_key(hint) if hint else ""
    for item in pool:
        if not _is_catalog(item):
            continue
        url = str(item.get("url") or item.get("link") or "").strip()
        if not url or not test(r"^https?:\/\/", url, "i"):
            continue
        if not hint:
            return url
        if prefix in normalize_part_key(f"{item.get('title') or ''} {url} {item.get('snippet') or ''}"):
            return url
    return ""


def _listed_part_from_catalog_item(item=None, fallback: str = "") -> str:
    item = item or {}
    m = search(r"Manufacturer OPN:\s*([^\n]+)", f"{item.get('title') or ''}\n{item.get('snippet') or ''}", "i")
    if m and m.group(1).strip():
        return m.group(1).strip()
    return (extract_part_candidates(item.get("title") or "", max=1) or [None])[0] or fallback


def is_rochester_house_sku_alias(entered: str = "", listed: str = "") -> bool:
    a, b = normalize_part_key(entered), normalize_part_key(listed)
    if not a or not b or a == b:
        return a == b and bool(a)
    if b == f"{a}+" or a == f"{b}+":
        return True
    house = r"^(ROC|REI|ROCHESTER)$"
    if b.startswith(a) and test(house, b[len(a):], "i"):
        return True
    return a.startswith(b) and test(house, a[len(b):], "i")


def _is_near_miss_part_key(e: str = "", l: str = "") -> bool:
    if not e or not l or e == l or is_rochester_house_sku_alias(e, l):
        return False
    if l.startswith(e) or e.startswith(l):
        return True
    if (len(e) >= 6 and e in l) or (len(l) >= 6 and l in e):
        return True
    ep, lp = part_prefix_key(e), part_prefix_key(l)
    return len(ep) >= 6 and ep == lp and abs(len(e) - len(l)) <= 4


def is_plausible_near_miss_key(e: str = "", l: str = "") -> bool:
    if not e or not l:
        return False
    if _is_near_miss_part_key(e, l):
        return True
    i = 0
    while i < len(e) and i < len(l) and e[i] == l[i]:
        i += 1
    return i >= 5 and i >= 0.6 * min(len(e), len(l))


def resolve_catalog_match_for_request(results=None, requested_part: str = "") -> dict:
    req = str(requested_part or "").strip()
    req_key = normalize_part_key(req)
    empty = {"exact": False, "listedPart": "", "pageUrl": "", "pdfUrl": ""}
    if not req_key:
        return empty
    best, best_listed, exact, best_score = None, "", False, -1
    for item in [r for r in (results if isinstance(results, list) else []) if _is_catalog(r)]:
        listed = _listed_part_from_catalog_item(item, req)
        lk = normalize_part_key(listed)
        if lk == req_key or is_rochester_house_sku_alias(req_key, lk):
            exact = True
            score = catalog_row_in_stock_score(item)
            if not best or score > best_score:
                best, best_listed, best_score = item, listed, score
            continue
        if not exact and not best and is_plausible_near_miss_key(req_key, lk):
            best, best_listed, best_score = item, listed, catalog_row_in_stock_score(item)
    if not best:
        return empty
    page = str(best.get("url") or best.get("link") or "").strip()
    pdf = pick_best_datasheet_url(results, best_listed or req)
    return {"exact": exact, "listedPart": best_listed, "pageUrl": page if test(r"^https?:\/\/", page, "i") else "",
            "pdfUrl": (pdf or {}).get("url") or ""}


def _mpn_from_evidence_row(row=None) -> str:
    row = row or {}
    meta = row.get("metadata") or {}
    return (str(row.get("listProductMpn") or "").strip() or str(meta.get("productName") or meta.get("productGeneric") or "").strip()
            or (extract_part_candidates(str(row.get("title") or ""), max=1) or [""])[0] or "")


def _document_parts_of_row(row=None) -> list[str]:
    row = row or {}
    raw = str(row.get("documentParts") or (row.get("metadata") or {}).get("documentParts") or "")
    return [s.strip() for s in raw.split(",") if s.strip()]


def is_digit_placeholder_designation(token: str = "") -> bool:
    return test(r"^\d{1,2}X[A-Z]{1,2}\d{2,}[A-Z0-9]*$", str(token or "").strip())


def is_family_designation(token: str = "") -> bool:
    t = str(token or "").strip()
    if is_digit_placeholder_designation(t):
        return True
    return len(t) >= 5 and test(r"[A-Z]", t) and test(r"\d", t) and test(r"x", t) and test(r"^[A-Za-z0-9-]+$", t)


def family_designation_pattern(token: str = ""):
    raw = str(token or "").strip()

    def esc(s):
        return replace(s.lower(), r"[^a-z0-9]", "", "g")

    if is_digit_placeholder_designation(raw):
        m = search(r"^(\d{1,2})X(.+)$", raw)
        return rx(f"^[a-z]{{0,3}}{esc(m.group(1))}[0-9]{esc(m.group(2))}")
    body = "".join("[a-z0-9]" if c == "x" else escape(c.lower()) for c in raw if not test(r"[-\s/]", c))
    return rx(f"^{body}")


def _resolve_family_designation_match(results, designation: str):
    pattern = family_designation_pattern(designation)
    literal = normalize_part_key(designation)
    catalog_matches, documented = [], False
    for row in results if isinstance(results, list) else []:
        listed = str((_listed_part_from_catalog_item(row, "") if _is_catalog(row) else "") or row.get("listProductMpn") or "").strip()
        listed = split(listed, r"\s+")[0] if listed else ""
        if listed and pattern.search(normalize_part_key(listed)) and listed not in catalog_matches and _is_catalog(row):
            catalog_matches.append(listed)
        blob = normalize_part_key(f"{row.get('snippet') or ''} {row.get('text') or ''} {row.get('documentParts') or ''}")
        if row.get("sourceType") == "datasheet" and (literal in blob or any(pattern.search(normalize_part_key(p)) for p in _document_parts_of_row(row))):
            documented = True
    if not catalog_matches and not documented:
        return None
    return {"kind": "family", "requestedPart": designation, "listedPart": catalog_matches[0] if catalog_matches else "",
            "catalogMatches": catalog_matches, "documentParts": catalog_matches, "documentedInDatasheet": documented}


def _requested_part_has_own_listing(rows, req_key: str) -> bool:
    for r in rows:
        if not _is_catalog(r):
            continue
        m = search(r"\/part\/[A-Za-z0-9]+-([A-Za-z0-9]+)", str(r.get("url") or r.get("productPageUrl") or ""))
        keys = [r.get("listProductMpn"), split(str(r.get("title") or ""), r"\s+[|–-]\s+|\s+")[0], m.group(1) if m else None]
        if req_key in [normalize_part_key(str(k or "")) for k in keys]:
            return True
    return False


def _is_datasheet_evidence_row(row=None) -> bool:
    row = row or {}
    if _is_catalog(row):
        return False
    return row.get("sourceType") == "datasheet" or bool(row.get("documentId") or (row.get("metadata") or {}).get("documentId"))


def _datasheet_row_part_keys(row=None) -> set:
    row = row or {}
    toks = row.get("partTokens")
    if isinstance(toks, list) and toks:
        return {normalize_part_key(t) for t in toks}
    return {normalize_part_key(t) for t in part_tokens_from_text(f"{row.get('snippet') or ''}\n{row.get('text') or ''}")}


def _doc_key(row) -> str:
    return str(row.get("documentId") or (row.get("metadata") or {}).get("documentId") or row.get("url") or "")


def _rows_print_part_for_document(rows, row, req_key: str) -> bool:
    dk = _doc_key(row)
    return any(_is_datasheet_evidence_row(r) and (not dk or _doc_key(r) == dk) and req_key in _datasheet_row_part_keys(r) for r in rows)


DOCUMENTED_PART_MIN_CHUNKS = 2


def resolve_documented_family_match(results=None, requested_part: str = ""):
    req = str(requested_part or "").strip()
    if is_family_designation(req):
        return _resolve_family_designation_match(results, req)
    req_key = normalize_part_key(req)
    if not req_key or len(req_key) < 4:
        return None
    rows = results if isinstance(results, list) else []
    if _requested_part_has_own_listing(rows, req_key):
        return None
    for row in rows:
        meta = row.get("metadata") or {}
        listed = str(row.get("listProductMpn") or meta.get("productName") or "").strip()
        lk = normalize_part_key(listed)
        if not lk or lk == req_key:
            continue
        generic = str(row.get("listProductGeneric") or meta.get("productGeneric") or "").strip()
        parts = _document_parts_of_row(row)
        gk = normalize_part_key(generic)
        is_base = gk == req_key and lk.startswith(req_key)
        is_variant = any(normalize_part_key(p) == req_key for p in parts)
        is_ref = (_is_datasheet_evidence_row(row) and len(gk) >= 4 and len(req_key) > len(gk) and req_key.startswith(gk)
                  and lk.startswith(req_key) and _rows_print_part_for_document(rows, row, req_key))
        if not is_base and not is_variant and not is_ref:
            continue
        return {"kind": "base" if is_base or lk.startswith(req_key) else "variant", "requestedPart": req,
                "listedPart": listed, "documentParts": parts}
    if test(r"[a-z]", req_key) and test(r"\d", req_key) and len(req_key) >= 5:
        by_doc: dict[str, dict] = {}
        for row in rows:
            if not _is_datasheet_evidence_row(row) or req_key not in _datasheet_row_part_keys(row):
                continue
            listed = str(row.get("listProductMpn") or (row.get("metadata") or {}).get("productName") or "").strip()
            if not listed or normalize_part_key(listed) == req_key:
                continue
            dk = str(row.get("documentId") or (row.get("metadata") or {}).get("documentId") or row.get("url") or listed)
            e = by_doc.setdefault(dk, {"row": row, "listed": listed, "n": 0})
            e["n"] += 1
        ranked = sorted(by_doc.values(), key=lambda e: -e["n"])
        if ranked and ranked[0]["n"] >= DOCUMENTED_PART_MIN_CHUNKS:
            b = ranked[0]
            return {"kind": "documented", "requestedPart": req, "listedPart": b["listed"], "documentParts": _document_parts_of_row(b["row"])}
    return None


def resolve_evidence_part_match(results=None, requested_part: str = "") -> dict:
    """Catalogue first, then consensus MPN from RAG/datasheet rows (suffix / typo near-miss)."""
    req = str(requested_part or "").strip()
    req_key = normalize_part_key(req)
    if not req_key:
        return {"exact": False, "enteredPart": "", "listedPart": "", "pageUrl": "", "pdfUrl": ""}
    catalog = resolve_catalog_match_for_request(results, req)
    if not catalog["exact"]:
        family = resolve_documented_family_match(results, req)
        if family:
            pdf = pick_best_datasheet_url(results, family.get("listedPart") or req)
            return {"exact": True, "familyMatch": family, "enteredPart": req, "listedPart": family["listedPart"],
                    "pageUrl": catalog["pageUrl"] or "", "pdfUrl": (pdf or {}).get("url") or catalog["pdfUrl"] or ""}
    if catalog["listedPart"]:
        return {**catalog, "enteredPart": req}
    counts: dict[str, dict] = {}
    for row in results if isinstance(results, list) else []:
        mpn = _mpn_from_evidence_row(row)
        k = normalize_part_key(mpn)
        if not k or len(k) < 4:
            continue
        prev = counts.get(k)
        counts[k] = {"mpn": mpn, "n": (prev["n"] if prev else 0) + 1}
    ranked = sorted(counts.values(), key=lambda e: -e["n"])  # stable, like JS sort
    if not ranked:
        return {"exact": False, "enteredPart": req, "listedPart": "", "pageUrl": "", "pdfUrl": ""}
    top = ranked[0]["mpn"]
    tk = normalize_part_key(top)
    if tk == req_key or is_rochester_house_sku_alias(req_key, tk):
        pdf = pick_best_datasheet_url(results, top)
        return {"exact": True, "enteredPart": req, "listedPart": top, "pageUrl": "", "pdfUrl": (pdf or {}).get("url") or ""}
    dominant = len(ranked) == 1 or (ranked[0]["n"] >= 2 and ranked[0]["n"] > (ranked[1]["n"] if len(ranked) > 1 else 0))
    if not dominant or not _is_near_miss_part_key(req_key, tk):
        return {"exact": False, "enteredPart": req, "listedPart": "", "pageUrl": "", "pdfUrl": ""}
    pdf = pick_best_datasheet_url(results, top)
    return {"exact": False, "enteredPart": req, "listedPart": top, "pageUrl": "", "pdfUrl": (pdf or {}).get("url") or ""}


# ── catalogue part details / near-miss answer ────────────────────────────────

def _pick_catalog_row_for_part(results, mpn: str):
    rows = dedupe_catalog_search_results([r for r in (results if isinstance(results, list) else []) if r and r.get("sourceType") == "catalog"], 8)
    key = part_prefix_key(mpn)
    blob = lambda r: normalize_part_key(f"{r.get('title') or ''} {r.get('snippet') or ''}")  # noqa: E731
    return (next((r for r in rows if normalize_part_key(mpn) in blob(r)), None)
            or next((r for r in rows if key in blob(r)), None) or (rows[0] if rows else None))


def build_catalog_part_details_table(results=None, mpn: str = "") -> dict:
    match = _pick_catalog_row_for_part(results, mpn)
    sn = (match or {}).get("snippet") or ""

    def read(label):
        return snippet_field(sn, label) or ""

    lines = ["## Part details", "", "| Attribute | Value |", "|---|---|"]
    for label in ("Manufacturer OPN", "Manufacturer", "Technology Subcategory", "Technology Group", "Category", "Description", "Package",
                  "Availability", "Total inventory on hand", "Unit price", "Manufacturer life cycle", "RoHS", "Packaging"):
        v = read(label)
        if v:
            lines.append(f"| {label} | {format_commerce_number_runs(v).replace('|', chr(92) + '|')} |")
    tiers = parse_published_price_tiers(read("Price tiers") or read("Published price tiers"))
    if tiers:
        lines.append("| Volume pricing | See table below |")
        lines.append(format_price_tiers_markdown_table(tiers).strip())
    return {"table": "\n".join(lines), "match": match, "read": read}


def _closest_openers():
    return [
        lambda e, l: f"We do not list **{e}** exactly on Rochester's catalogue. You may have missed a letter, digit, or packaging suffix — the closest match to what you entered is **{l}**.",
        lambda e, l: f"**{e}** is not listed exactly on rocelec.com. The nearest Rochester catalogue line is **{l}** — confirm the full OPN before ordering.",
        lambda e, l: f"Rochester does not show **{e}** as an exact orderable part. The closest catalogue match is **{l}** (suffix or packaging may differ from what you typed).",
        lambda e, l: f"I could not find **{e}** verbatim on Rochester Electronics. A missing character at the end is common; the closest listed part is **{l}**.",
        lambda e, l: f"There is no exact hit for **{e}** in our catalogue. The closest suffix match we list is **{l}**.",
        lambda e, l: f"Your entry **{e}** does not match a Rochester line exactly — double-check spelling and suffix. The closest match is **{l}**.",
    ]


def _pick_closest_match_opener(entered: str = "", listed: str = "") -> str:
    lst = _closest_openers()
    e, l = str(entered).strip(), str(listed).strip()
    data = f"{e}|{l}".encode("utf-16-le")
    h = 0
    for k in range(0, len(data), 2):
        h = (h * 31 + (data[k] | (data[k + 1] << 8))) & 0xFFFFFFFF
    return lst[h % len(lst)](e, l)


def _rag_rows_for_listed_part(results, listed: str):
    key = normalize_part_key(listed)
    return [r for r in (results if isinstance(results, list) else []) if normalize_part_key(_mpn_from_evidence_row(r)) == key]


def _rag_function_sentence(results, listed: str) -> str:
    for row in _rag_rows_for_listed_part(results, listed):
        sn = str(row.get("snippet") or row.get("text") or "").strip()
        if not sn or len(sn) < 30 or test(r"^List of (tables|figures)", sn, "i"):
            continue
        for l in sn.split("\n"):
            l = replace(l, r"^\[[^\]]+\]\s*", "", "").strip()
            if len(l) > 40 and test(r"watchdog|reset|supervisor|power[- ]fail|backup|monitor|early warning", l, "i"):
                return replace(l, r"\s+", " ", "g")[:320]
    return ""


def _near_miss_overview_bullets(results, listed: str) -> list[str]:
    read = build_catalog_part_details_table(results, listed)["read"]
    bullets = []

    def push(label, value):
        v = str(value or "").strip()
        if not v or test(r"not shown|n\/a", v, "i"):
            return
        bullets.append(f"- **{label}:** {replace(v, r'\s+', ' ', 'g')[:200]}")

    push("Manufacturer", read("Manufacturer"))
    push("Category", read("Category") or read("Technology Subcategory"))
    push("Description", read("Description"))
    push("Package", read("Package"))
    push("RoHS", read("RoHS"))
    fn = _rag_function_sentence(results, listed)
    if fn and len(bullets) < 8:
        push("Function", fn)
    return bullets[:8]


def _try_procurement(q, listed, results):
    try:
        from ..intent.product_memory import try_answer_procurement_from_catalog_results
    except ImportError:  # product-memory stage 2 not ported yet
        return ""
    return try_answer_procurement_from_catalog_results(q, listed, results) or ""


def _near_miss_commerce_brief(results, listed: str, user_query: str) -> str:
    from ..prompts.rochester_prompt import rochester_query_requests_commerce
    q = str(user_query or "").strip()
    if not q or (not rochester_query_requests_commerce(q) and not is_procurement_quantity_follow_up(q) and not is_stock_or_price_follow_up(q)
                 and not test(r"\b(?:need|want|require|order|qty|quantity|pieces?|pcs|units?)\b", q, "i")):
        return ""
    strict = _try_procurement(q, listed, results)
    if strict:
        paras = [p for p in split(strict, r"\n\n+") if not test(r"^##\s", p.strip(), "i") and not test(r"^\|", p.strip())]
        return "\n\n".join(paras[:2]).strip()
    read = build_catalog_part_details_table(results, listed)["read"]
    stock, inv, price = read("Availability"), read("Total inventory on hand"), read("Unit price")
    bits = []
    if test(r"in stock", stock or "", "i"):
        bits.append(f"Rochester lists **{listed}** as in stock{f' (**{inv}** units on hand in the catalogue)' if inv else ''}.")
    elif stock:
        bits.append(f"Catalogue availability for **{listed}:** {stock}.")
    if price and not test(r"not shown", price, "i"):
        amt = format_usd_amount(num(replace(str(price), r"[^0-9.]", "", "g")))
        bits.append(f"Published catalogue unit price: **{amt or price}** (confirm tier for your quantity with Rochester).")
    return " ".join(bits)


def build_rochester_near_miss_evidence_answer(results=None, requested_part: str = "", user_query: str = "") -> str:
    match = resolve_evidence_part_match(results, requested_part)
    if not match["listedPart"] or match["exact"]:
        return ""
    entered = match.get("enteredPart") or str(requested_part or "").strip()
    listed = match["listedPart"]
    read = build_catalog_part_details_table(results, listed)["read"]
    lines = [_pick_closest_match_opener(entered, listed), ""]
    prose = []
    desc, mfg, cat = read("Description"), read("Manufacturer"), read("Category") or read("Technology Subcategory")
    if desc:
        prose.append(replace(desc, r"\s+", " ", "g").strip())
    elif mfg and cat:
        prose.append(f"**{listed}** is listed as a **{mfg}** {cat}.")
    fn = _rag_function_sentence(results, listed)
    if fn and not any(fn[:40] in p for p in prose):
        prose.append(fn)
    if prose:
        lines.append(" ".join(prose[:2]))
    bullets = _near_miss_overview_bullets(results, listed)
    if bullets:
        lines += ["", f"## Technical overview — {listed}", *bullets]
    commerce = _near_miss_commerce_brief(results, listed, user_query or requested_part)
    if commerce:
        lines += ["", commerce]
    page = resolve_catalog_match_for_request(results, listed)["pageUrl"] or pick_catalog_page_url(results, listed)
    if page:
        lines += ["", f"[{listed} – Rochester Electronics]({page})"]
    pdf = match.get("pdfUrl") or (pick_best_datasheet_url(results, listed) or {}).get("url") or ""
    ds = format_datasheet_markdown_section(listed, pdf)
    if ds:
        lines += ["", ds]
    lines += ["", f"Does **{listed}** look like the part you meant? If not, share the full manufacturer OPN or a datasheet scan and I can check again."]
    return "\n".join(lines).strip()


def has_official_datasheet_evidence(results=None) -> bool:
    # A Milvus chunk (page / section of the indexed sheet) is datasheet text even when its link is the maker's
    # HTML product page (st.com/…/stps160.html) rather than a PDF: technical turns are answered from it.
    return any(r and (r.get("ragPerplexityFallback") or (r.get("sourceType") == "datasheet" and (
        r.get("officialTechnicalPdf") or r.get("pdfPage") is not None or r.get("pdfSection"))))
        for r in (results if isinstance(results, list) else []))


def is_technical_datasheet_answer(text: str = "", results=None, user_query: str = "") -> bool:
    out = str(text or "").strip()
    if len(out) < 160 or not test(r"\d", out) or is_rochester_availability_or_price_ask(user_query):
        return False
    return has_official_datasheet_evidence(results)


def is_near_miss_part_evidence_turn(results=None, requested_part: str = "") -> bool:
    m = resolve_evidence_part_match(results, requested_part)
    return bool(m["listedPart"] and not m["exact"])


def should_replace_with_near_miss_evidence_answer(text: str = "", results=None, requested_part: str = "", user_query: str = "") -> bool:
    m = resolve_evidence_part_match(results, requested_part)
    if not m["listedPart"] or m["exact"] or is_rochester_house_sku_alias(requested_part, m["listedPart"]):
        return False
    out = str(text or "").strip()
    if not out or test(r"^not verified in retrieved sources", out, "i"):
        return True
    if is_technical_datasheet_answer(out, results, user_query):
        return False
    entered = str(m.get("enteredPart") or requested_part or "").strip()
    if test(r"##\s*Technical overview", out, "i") and len(out) >= 400 and (entered in out or m["listedPart"] in out):
        return False
    if m["listedPart"] not in out and not (entered and entered in out):
        return True
    q = str(user_query or requested_part or "")
    return (test(r"stock|pricing|price|inventory|units|pieces|cost|need\s+[\d,]+", q, "i")
            and not test(r"\bclosest\b|\bnot listed exactly\b|\bpossible match\b|\bconfirm\b", out, "i"))


_FALSE_ABSENCE_RE = rx(r"\b(not (?:currently )?(?:in )?continued manufacture|not available from Rochester|not listed by Rochester|cannot find this part|technical characteristics.*not available|not available from the sources)\b", "i")


def answer_denies_catalog_listing(text: str = "", user_query: str = "", results=None) -> bool:
    from ..shared.part_numbers import extract_requested_catalog_part
    q = str(user_query or "").strip()
    if not _FALSE_ABSENCE_RE.search(str(text or "")):
        return False
    part = extract_requested_catalog_part(q) or (extract_part_candidates(q, max=1) or [""])[0] or ""
    if not part:
        return False
    if resolve_catalog_match_for_request(results, part)["listedPart"] or resolve_evidence_part_match(results, part)["listedPart"]:
        return True
    prefix = part_prefix_key(part)
    for row in results if isinstance(results, list) else []:
        blob = normalize_part_key(f"{row.get('title') or ''} {row.get('snippet') or ''} {row.get('listProductMpn') or ''}")
        if normalize_part_key(part) in blob or (len(prefix) >= 6 and prefix in blob):
            return True
    return False

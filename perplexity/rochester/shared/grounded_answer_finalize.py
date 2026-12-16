"""Polish the writer's markdown and append server-built, evidence-verified sources.

Port of server/shared/groundedAnswerFinalize.js.
"""
from __future__ import annotations

from urllib.parse import unquote, urlsplit

from ..answer.datasheet_link_inject import (apply_verified_datasheets_markdown, consolidate_datasheet_markdown,
                                            datasheet_parts_for_turn, should_attach_rochester_datasheet,
                                            strip_datasheet_sections)
from ..answer.datasheet_links import (append_datasheet_section_links, build_datasheet_section_links,
                                      collect_verified_datasheet_urls, enforce_verified_datasheet_links)
from ..answer.datasheet_url import (catalog_datasheet_url_from_snippet, datasheet_url_matches_part, is_direct_datasheet_pdf_url,
                                    is_rochester_product_page_url, refine_datasheet_url_for_part, sanitize_citation_url)
from ..commerce.pricing_presentation import (format_commerce_number_runs, format_price_tiers_markdown_table,
                                             parse_published_price_tiers, transform_inline_price_tier_content)
from ..node_platform.datasheet_view import rewrite_markdown_datasheet_links_for_browser
from ..util.js import num
from ..util.jsre import escape, find_all, match_all, replace, search, split, test
from .answer_sanitizer import flatten_rochester_research_headings
from .assistant_voice import naturalize_assistant_voice
from .part_numbers import extract_part_candidates, normalize_part_key, part_prefix_key
from .related_questions import split_embedded_related_questions
from .testpack_registry import lookup_testpack_datasheet_url


def _url(u: str):
    try:
        p = urlsplit(str(u).strip())
        if not p.scheme or not p.netloc:
            return None
        return p
    except ValueError:
        return None


def _is_weak_root_url(url: str) -> bool:
    p = _url(url)
    if not p:
        return True
    path = replace(p.path or "/", r"\/+$", "", "") or "/"
    if path in ("/", ""):
        return True
    return test(r"^\/(en|en-us|en-gb|de|fr|zh|ja)$", path, "i") or test(r"\/search\/?$", path, "i")


def strip_official_sources_section(text: str = "") -> str:
    tail = r"(?=\n#{0,3}\s*Related questions\b|\s*$)"
    out = replace(str(text), r"\n#{1,3}\s*Official sources[\s\S]*?" + tail, "", "i")
    out = replace(out, r"\nOfficial sources\s*\n[\s\S]*?" + tail, "", "i")
    out = replace(out, r"\nVideos\s*(\n|$)", "\n", "gi")
    return replace(out, r"\n---\s*$", "", "").rstrip()


def extract_product_hints_from_query(query: str = "") -> list[str]:
    q = str(query or "").lower()
    hints: list[str] = []
    for p in (r"\b(lcm\s*\d{3,4})\b", r"\b(lpp\s*\d{2,4})\b", r"\b(ncf\s*\d{2,4})\b", r"\b([a-z]{2,8}\s*\d{2,5}[a-z]?)\b"):
        for m in match_all(p, q, "gi"):
            c = replace(m.group(1), r"\s+", "", "g").lower()
            if len(c) >= 4 and c not in hints:
                hints.append(c)
    return hints


def extract_search_hints(query: str = "") -> list[str]:
    hints = list(extract_product_hints_from_query(query))
    for part in extract_part_candidates(query, max=4):
        k = normalize_part_key(part)
        if k not in hints:
            hints.append(k)
    return hints


def filter_results_to_part(results=None, query: str = "") -> dict:
    lst = results if isinstance(results, list) else []
    parts = extract_part_candidates(query, max=2)
    if not parts or not lst:
        return {"results": lst, "matched": False}
    prefixes = [part_prefix_key(p) for p in parts]
    rel = [i for i in lst if any(px in normalize_part_key(f"{i.get('title') or ''} {i.get('url') or i.get('link') or ''} {i.get('snippet') or ''}") for px in prefixes)]
    return {"results": rel, "matched": True} if rel else {"results": lst, "matched": False}


def _is_datasheet_result(item) -> bool:
    url = sanitize_citation_url(str(item.get("url") or item.get("link") or "").strip())
    if url and is_direct_datasheet_pdf_url(url):
        mpn = item.get("listProductMpn") or ""
        return not (mpn and not datasheet_url_matches_part(url, mpn))
    blob = f"{item.get('title') or ''} {url}"
    return test(r"\.pdf(\?|$)", blob, "i") and test(r"datasheet|data sheet|dsheet|\bds\b", blob, "i")


def _normalize_source_url_key(url: str = "") -> str:
    p = _url(url)
    if not p:
        return str(url).strip().lower()
    path = replace(p.path, r"\/+$", "", "") or "/"
    return f"{(p.hostname or '').lower()}{path.lower()}"


def _score(item, hints) -> float:
    title = str(item.get("title") or item.get("name") or "")
    url = str(item.get("url") or item.get("link") or "")
    snippet = str(item.get("snippet") or item.get("content") or "")
    blob = f"{title} {url} {snippet}".lower()
    compact = normalize_part_key(blob)
    score = 0
    for h in hints:
        spaced = replace(h, r"(\d+)", " $1", "")
        if h in blob:
            score += 12
        elif spaced.strip() in blob:
            score += 8
        elif len(h) >= 6 and part_prefix_key(h) in compact:
            score += 7
    if item.get("officialCatalogRecord") or item.get("sourceType") == "catalog":
        score += 22
    if _is_datasheet_result(item):
        score += 10
    if test(r"\.pdf(\?|$)", url, "i"):
        score += 4
    if test(r"\/products?\/", url, "i"):
        score += 3
    if _is_weak_root_url(url):
        score -= 20
    if any(test("lcm300", h) for h in hints):
        if test(r"lcm600|lcm1000|lcm1500|lcm3000", blob) and not test("lcm300", blob):
            score -= 15
    if any(test("lpp300", h) for h in hints):
        if test(r"lpp200|lpp100|lpp\d{3}", blob) and not test("lpp300", blob):
            score -= 20
        if test(r"lcm\d{3}", blob) and not test("lpp300", blob):
            score -= 12
    if is_generic_application_url(url):
        score -= 18
    if is_low_value_source_url(url, title):
        score -= 14
    if test(r"\/getmedia\/", url, "i") and test(r"\.pdf", url, "i"):
        score += 5
    strong = next((h for h in hints if len(h) >= 8), None) or (hints[0] if hints else None)
    if strong and len(strong) >= 8 and part_prefix_key(strong) not in compact:
        score -= 28
    if len(title) > 8:
        score += 1
    return score


def datasheet_url_from_result(item=None) -> str:
    item = item or {}
    meta = item.get("metadata") or {}
    explicit = sanitize_citation_url(str(item.get("datasheetUrl") or meta.get("datasheetUrl") or "").strip())
    url = sanitize_citation_url(str(item.get("url") or item.get("link") or explicit or "").strip())
    mpn = str(item.get("listProductMpn") or meta.get("productName") or "").strip()
    if not url or not test(r"^https?:\/\/", url, "i") or is_unusable_source_url(url):
        return ""
    if not is_direct_datasheet_pdf_url(url):
        return ""
    if item.get("sourceType") == "datasheet" or item.get("officialTechnicalPdf"):
        if item.get("documentId") or meta.get("documentId"):
            return url
        if mpn:
            return refine_datasheet_url_for_part(mpn, url) or ""
        return url
    if mpn and not datasheet_url_matches_part(url, mpn):
        mapped = lookup_testpack_datasheet_url(mpn)
        if mapped and sanitize_citation_url(mapped) == url:
            return url
        if mapped and not item.get("url"):
            return mapped
        return ""
    return url


def is_unusable_source_url(url: str = "") -> bool:
    u = str(url or "").strip()
    if not test(r"^https?:\/\/", u, "i"):
        return True
    low = u.lower()
    if test(r"\/jcr:content\/", low, "i") and not test(r"\.pdf(\?|$)", low, "i"):
        return True
    return test(r"\.pdf\/jcr:", low, "i") or test(r"\/jcr:content\/t$", low, "i")


def is_generic_rochester_source_url(url: str = "", title: str = "") -> bool:
    path, t = str(url).lower(), str(title).lower()
    if test(r"^https?:\/\/(?:www\.)?rocelec\.com\/?$", str(url).strip(), "i"):
        return True
    if test(r"\/knowledge-base\/?$", path, "i"):
        return True
    if test(r"knowledge\.rocelec\.com", path, "i") and not test(r"\/part\/", path, "i"):
        return True
    if test(r"featured[-_ ]?products", t, "i") or test(r"featured[-_ ]?products", path, "i"):
        return True
    if test(r"\/products\/discrete\/?$", path, "i") or test(r"^home\s*-\s*rochester", t, "i"):
        return True
    return test(r"maxlinear partners", t, "i") or test(r"managing your online account", t, "i")


CATALOG_SNIPPET_FIELDS = ["Manufacturer OPN", "Rochester SKU", "Description", "Manufacturer", "Category", "Package", "Packaging",
                          "RoHS", "Lead-free", "Availability", "Total inventory on hand", "Unit price", "Price tiers", "ECCN",
                          "HTS", "TLS360", "Datasheet"]


def format_catalog_kv_snippet(snippet: str = "") -> str:
    text = replace(str(snippet), r"\s+", " ", "g").strip()
    if not test(r"Manufacturer OPN:", text, "i") and not test(r"Rochester SKU:", text, "i"):
        return text
    label_pat = "|".join(escape(f) for f in CATALOG_SNIPPET_FIELDS)
    marks = [{"label": m.group(1), "colonAt": m.start(), "valueStart": m.end()} for m in match_all(f"\\b({label_pat}):\\s*", text, "gi")]
    if len(marks) < 2:
        return text
    rows = []
    for i, mk in enumerate(marks):
        end = marks[i + 1]["colonAt"] if i + 1 < len(marks) else len(text)
        rows.append({"label": mk["label"], "value": text[mk["valueStart"]:end].strip()})
    ds_row = next((r for r in rows if test(r"^datasheet$", r["label"], "i")), None)
    lines = ["## Part details", "", "| Field | Value |", "| --- | --- |"]
    pricing = ""
    for r in rows:
        if test(r"^datasheet$", r["label"], "i"):
            continue
        val = format_commerce_number_runs(r["value"].replace("|", "\\|"))
        if test(r"^price tiers$", r["label"], "i"):
            tiers = parse_published_price_tiers(r["value"])
            if tiers:
                val = "See volume pricing table below"
                pricing = format_price_tiers_markdown_table(tiers)
        lines.append(f"| {r['label']} | {val} |")
    out = "\n".join(lines) + pricing
    opn = next((r["value"] for r in rows if test(r"manufacturer opn", r["label"], "i")), None)
    m = search(r"https?:\/\/[^\s]+", ds_row["value"], "i") if ds_row else None
    ds = format_datasheet_markdown_section(opn or "this part", m.group(0) if m else "")
    return f"{out}\n\n{ds}" if ds else out


def format_datasheet_markdown_section(part_label: str = "", pdf_url: str = "") -> str:
    part = str(part_label or "this part").strip()
    url = sanitize_citation_url(str(pdf_url or "").strip())
    if not url or not test(r"^https?:\/\/", url, "i") or is_unusable_source_url(url):
        return ""
    ok = (datasheet_url_from_result({"url": url, "officialTechnicalPdf": True, "sourceType": "datasheet"})
          or test(r"\.pdf(\?|$)", url, "i") or test(r"widen\.net", url, "i"))
    return f"## Datasheet\n\n[{part} datasheet (PDF)]({url})" if ok else ""


def select_results_for_official_sources(results=None, topic_hint: str = "", query: str = "") -> list:
    topic_hint, query = str(topic_hint or "").strip(), str(query or "").strip()
    rank_q = f"{topic_hint} datasheet official" if topic_hint else query
    pool = results if isinstance(results, list) else []
    if topic_hint:
        on = filter_results_to_part(pool, topic_hint)
        if on["matched"]:
            pool = on["results"]
        else:
            px = part_prefix_key(topic_hint)
            pool = [i for i in pool if px in normalize_part_key(f"{i.get('title') or ''} {i.get('url') or i.get('link') or ''} {i.get('snippet') or ''}")]
    return rank_search_results_for_query(pool, rank_q)


def is_low_value_source_url(url: str = "", title: str = "") -> bool:
    path, t = str(url).lower(), str(title).lower()
    if test(r"\/videos?\/?$", path, "i") or t in ("videos", "video"):
        return True
    if test(r"\/watt-range\/", path, "i") or test(r"\d+\s*-\s*\d+\s*watt", t, "i"):
        return True
    return test(r"open-frame,\s*low power ac-dc", t, "i") and not test(r"lpp300|lcm300|datasheet", t, "i")


def is_generic_application_url(url: str = "") -> bool:
    p = _url(url)
    if not p:
        return False
    path = (p.path or "/").lower()
    if "/applications/" in path and "/products/" not in path:
        return True
    return test(r"\/(infusion-pumps|vital-signs|patient-monitoring)\/", path, "i")


def rank_search_results_for_query(results=None, query: str = "") -> list:
    hints = extract_search_hints(query)
    lst = results if isinstance(results, list) else []
    if not hints:
        return lst
    scored = [(i, idx, _score(i, hints)) for idx, i in enumerate(lst)]
    scored = [s for s in scored if s[2] > -10]
    scored.sort(key=lambda s: (-s[2], s[1]))
    return [s[0] for s in scored]


def _datasheet_title_from_url(url: str = "") -> str:
    file = unquote(str(url).split("?")[0].split("/")[-1] or "")
    m = search(r"^RE_DSHEET_(.+?)\.pdf$", file, "i")
    if not m:
        return ""
    part = replace(replace(m.group(1), r"[-_](ROC[A-Z]?|REI|ROCV)$", "", "i"), "_", " ", "g").strip()
    return f"{part} datasheet (PDF)" if part else ""


def _humanize_source_title(item, url: str = "", company_name: str = "Rochester") -> str:
    title = replace(str(item.get("title") or item.get("name") or ""), r"\s+", " ", "g").strip()
    low = url.lower()
    dt = _datasheet_title_from_url(url)
    if dt:
        return dt
    if not title or test(r"^Rochester\s+lcm\d*$", title, "i") or len(title) < 6:
        if test("lpp300", low):
            title = "LPP300 series product page"
        elif test("lcm300", low):
            title = "LCM300 series product page"
        elif test(r"\.pdf", low):
            title = "Product datasheet (PDF)"
        else:
            title = f"{company_name or 'Rochester'} page"
    if test(r"\|\s*\d+\s*w", title, "i") and not test(r"\]\(", title):
        title = title.split("|")[0].strip() or title
    if test(r"\.pdf(\?|$)", url, "i") and not test(r"pdf|datasheet|sheet", title, "i"):
        title = f"{title} (PDF)"
    return f"{title[:97]}…" if len(title) > 100 else title


def build_official_sources_markdown(results=None, *, query: str = "", topic_hint: str = "", max_items: int = 5, company_name=None,
                                    parametric_research: bool = False, omit_official_sources: bool = False) -> str:
    if omit_official_sources:
        return ""
    topic_hint = str(topic_hint or "").strip()
    ranked = select_results_for_official_sources(results, topic_hint=topic_hint, query=query)
    lines = ["## Official sources"]
    seen_url, seen_title = set(), set()

    if parametric_research:
        try:
            from .parametric_presentation import build_parametric_datasheet_sources_markdown
            block = build_parametric_datasheet_sources_markdown(results)
        except ImportError:
            block = ""
        for line in str(block).split("\n"):
            t = line.strip()
            if not t.startswith("- ["):
                continue
            m = search(r"\[([^\]]+)\]\((https?:\/\/[^)]+)\)", t)
            if not m:
                continue
            u = sanitize_citation_url(m.group(2))
            if not u or _normalize_source_url_key(u) in seen_url:
                continue
            seen_url.add(_normalize_source_url_key(u))
            lines.append(f"- [{m.group(1)}]({u})")

    list_mode = any(r.get("listProductMpn") for r in ranked)

    def usable(item):
        url = sanitize_citation_url(str(item.get("url") or item.get("link") or "").strip())
        if not url or _is_weak_root_url(url) or is_generic_application_url(url) or is_unusable_source_url(url):
            return None
        if is_rochester_product_page_url(url):
            return None
        if list_mode or item.get("listProductMpn"):
            url = datasheet_url_from_result(item) or ("" if item.get("listProductMpn") else url)
            if not url or not is_direct_datasheet_pdf_url(url):
                return None
        title = _humanize_source_title(item, url, company_name)
        if is_low_value_source_url(url, title) or is_generic_rochester_source_url(url, title):
            return None
        pg = num(item.get("pdfPage"))
        if item.get("sourceType") == "datasheet" and pg > 1 and is_direct_datasheet_pdf_url(url):
            url = f"{url}#page={int(pg) if float(pg).is_integer() else pg}"
        if _normalize_source_url_key(url) in seen_url or title.lower() in seen_title:
            return None
        return {"url": url, "title": title}

    def append(e):
        seen_url.add(_normalize_source_url_key(e["url"]))
        seen_title.add(e["title"].lower())
        lines.append(f"- [{e['title']}]({e['url']})")

    for item in ranked:
        e = usable(item)
        if not e:
            continue
        append(e)
        if len(lines) - 1 >= max_items:
            break
    has_pdf = lambda: any(test(r"\.pdf", l, "i") for l in lines)  # noqa: E731
    if not has_pdf():
        ds = next((i for i in ranked if _is_datasheet_result(i) and usable(i)), None)
        if ds:
            append(usable(ds))
    if not has_pdf() and topic_hint:
        for item in ranked:
            fs = catalog_datasheet_url_from_snippet(item, topic_hint)
            if fs:
                append({"url": fs, "title": f"{topic_hint} datasheet (PDF)"})
                break
    if not has_pdf() and topic_hint:
        mapped = lookup_testpack_datasheet_url(topic_hint)
        if mapped:
            append({"url": mapped, "title": f"{topic_hint} datasheet (PDF)"})
    return "" if len(lines) == 1 else "\n".join(lines)


def _strip_stray_source_bullets(text: str = "") -> str:
    keep = []
    for line in str(text).split("\n"):
        t = line.strip()
        if t:
            if test(r"^[-*]\s+\*\*.+\*\*\s*[–—-]\s*$", t) or test(r"^[-*]\s+\*\*.+\*\*\s*[–—-]\s*\)?\.pdf\s*$", t, "i") \
                    or test(r"^[-*]\s+\[.+\]\(\s*\)\s*$", t):
                continue
            if test(r"^[-*]\s+", t) and not test(r"\]\(https?:\/\/", t):
                if test(r"\|\s*\d+\s*w", t, "i") or test(r"^(Medical Grade|Infusion Pumps|Vital Signs)", replace(t, r"^[-*]\s+", "", ""), "i") \
                        or test(r"Series\s*\|", t, "i") or (test(r"\.pdf\s*$", t, "i") and not test(r"\]\(", t)):
                    continue
        keep.append(line)
    return "\n".join(keep)


def _strip_unusable_bare_urls(text: str = "") -> str:
    out_lines = []
    for line in str(text).split("\n"):
        out = line
        for u in find_all(r"https?:\/\/[^\s)\]>]+", line, "gi"):
            if is_unusable_source_url(u):
                out = replace(out.replace(u, "", 1), r"Datasheet:\s*$", "", "i").rstrip()
        out_lines.append(out)
    return "\n".join(out_lines)


def polish_grounded_answer_body(text: str = "", skip_catalog_kv_table: bool = False, skip_price_tier_tables: bool = False) -> str:
    out = str(text).replace("\r\n", "\n")
    out = replace(out, r"^\s*---\s*$", "", "gm")
    out = replace(out, r"\n---\s*\n", "\n\n", "g")
    out = _strip_unusable_bare_urls(_strip_stray_source_bullets(out))
    if not skip_catalog_kv_table and test(r"Manufacturer OPN:", out, "i") and not test(r"\|\s*Field\s*\|", out, "i"):
        out = format_catalog_kv_snippet(out)
    if not skip_price_tier_tables:
        out = transform_inline_price_tier_content(out)
    out = replace(out, r",\s*\.", ".", "g")
    out = replace(out, r"\n{3,}", "\n\n", "g")
    out = "\n".join(l.rstrip() for l in out.split("\n"))
    return naturalize_assistant_voice(out).rstrip()


def _worked_calc(s: str) -> bool:
    return test(r"\\\[|\\\(|^\s*\|.*\|\s*$|[=≈]\s*[-−]?\d", s, "m")


def condense_narrow_follow_up_answer(text: str = "") -> str:
    body = strip_official_sources_section(str(text))
    body = polish_grounded_answer_body(split_embedded_related_questions(body)["answerText"])
    hm = search(r"(?:^|\n)#{1,3}\s+\S", body, "m")
    heading_at = hm.start() if hm else -1
    calc_after = heading_at > 0 and _worked_calc(body[heading_at:])
    if heading_at > 0:
        lead = body[:heading_at].strip()
        if len(lead) >= 160 and not test(r":\s*$", lead) and not calc_after:
            body = lead
        else:
            body = replace(replace(body, r"\n#{1,3}\s*(?:Related questions|Official sources|Sources)\b[\s\S]*$", "", "i"), r"^#{1,3}\s+", "", "gm").strip()
    body = replace(body, r"^\s*[-*]\s+.+(\n\s*[-*]\s+.+)*$", lambda m: m.group(0) if test(r"\d", m.group(0)) else "", "gm").strip()
    body = replace(body, r"\n{3,}", "\n\n", "g").strip()
    if not body:
        body = polish_grounded_answer_body(strip_official_sources_section(str(text))).strip()
    cap = 1800 if test(r"^\s*[-*]\s+.*\d", body, "m") else 900
    if len(body) > cap and not _worked_calc(body):
        cut = body[:cap]
        last = max(cut.rfind(". "), cut.rfind(".\n"), cut.rfind("? "), cut.rfind("?\n"))
        if last > 200:
            body = cut[:last + 1].strip()
    return body


def _format_related_questions_block(questions=None) -> str:
    lst = [str(q or "").strip() for q in (questions or []) if str(q or "").strip()]
    return "\n\n## Related questions\n" + "\n".join(f"- {q}" for q in lst) if lst else ""


def _pdf_url_for_part(search_results, part: str = "") -> str:
    from ..answer.evidence_match import pick_best_datasheet_url
    best = pick_best_datasheet_url(search_results, part)
    return (best or {}).get("url") or lookup_testpack_datasheet_url(part) or ""


def is_part_clarification_reply(text: str = "") -> bool:
    t = replace(str(text or ""), r"\n#{1,3}\s*Datasheet\b[\s\S]*$", "", "i").strip()
    if not t or len(t) > 600:
        return False
    return test(r"\b(please\s+(?:provide|share|specify|confirm|tell me)|could you (?:provide|share|specify|confirm)|which (?:exact )?(?:part|mpn|device|model))\b[^.?\n]*\b(part(?:\s+number)?|mpn|opn|model|device)\b", t, "i")


def _inject_verified_datasheet_links(body: str, search_results, query: str = "", topic_hint: str = "", messages=None, conversation_state=None) -> str:
    out = str(body or "")
    if not should_attach_rochester_datasheet(query, messages=messages or [], topic_hint=topic_hint or "",
                                             conversation_state=conversation_state, search_results=search_results):
        return strip_datasheet_sections(out)
    parts = datasheet_parts_for_turn(query, topic_hint=topic_hint, conversation_state=conversation_state,
                                     search_results=search_results, messages=messages or [])
    if is_part_clarification_reply(out):
        return strip_datasheet_sections(out)
    body_key = normalize_part_key(out)
    grounded = {normalize_part_key(p) for p in [topic_hint, *extract_part_candidates(query, max=4)] if p}
    entries = []
    for p in parts:
        k = normalize_part_key(p)
        if k and (k in grounded or k in body_key):
            u = _pdf_url_for_part(search_results, p)
            if u:
                entries.append({"part": p, "url": u})
    return apply_verified_datasheets_markdown(out, entries) if entries else out


def finalize_grounded_search_answer(raw_text: str = "", search_results=None, **o) -> str:
    """Standard / Pro grounded writer output: polished body + ranked official links from evidence.

    Keyword options mirror the JS options object in snake_case (query, topic_hint, narrow_follow_up,
    datasheet_only, enforce_verified_pdf_links, prune_hollow_datasheet, …).
    """
    from ..answer.answer_validate import prune_hollow_datasheet_sections
    search_results = search_results or []
    query, topic_hint = o.get("query") or "", o.get("topic_hint") or ""
    related_questions = o.get("related_questions") or []
    link_parts = [p for p in [topic_hint, *extract_part_candidates(query, max=4)] if p]
    verified = collect_verified_datasheet_urls(search_results, link_parts) if o.get("enforce_verified_pdf_links") else None

    def to_browser(text):
        return rewrite_markdown_datasheet_links_for_browser(enforce_verified_datasheet_links(text, verified) if verified is not None else text,
                                                            "rochester-electronics")

    if o.get("narrow_follow_up") and not o.get("commerce_prose_turn"):
        return to_browser(condense_narrow_follow_up_answer(raw_text))

    if o.get("prior_answer_recall") or o.get("typo_suffix_turn") or o.get("near_miss_turn") or o.get("part_identity_confirm_turn"):
        plain = polish_grounded_answer_body(
            strip_official_sources_section(split_embedded_related_questions(str(raw_text))["answerText"]),
            skip_catalog_kv_table=bool(o.get("typo_suffix_turn") or o.get("bare_part_narrative_turn") or o.get("near_miss_turn") or o.get("part_identity_confirm_turn")))
        body = plain.strip()
        if o.get("part_identity_confirm_turn"):
            body = replace(body, r"\n##\s*Part details[\s\S]*$", "", "i").strip()
        return to_browser(body)

    sp = split_embedded_related_questions(str(raw_text))
    body = polish_grounded_answer_body(
        strip_official_sources_section(sp["answerText"]),
        skip_catalog_kv_table=bool(o.get("typo_suffix_turn") or o.get("bare_part_narrative_turn") or o.get("near_miss_turn") or o.get("policy_informational_turn")),
        skip_price_tier_tables=bool(o.get("commerce_prose_turn")))
    if o.get("bare_part_narrative_turn"):
        body = replace(body, r"\n##\s*Part details[\s\S]*?(?=\n##\s+[A-Za-z]|\s*$)", "\n\n", "i").strip()
    if o.get("skip_datasheet_inject") or o.get("conversational_turn"):
        body = strip_datasheet_sections(body)
    elif o.get("prune_hollow_datasheet") and not o.get("datasheet_only") and not o.get("omit_official_sources") and not o.get("policy_informational_turn"):
        body = _inject_verified_datasheet_links(body, search_results, query=query, topic_hint=topic_hint,
                                                messages=o.get("messages") or [], conversation_state=o.get("conversation_state"))
    if is_part_clarification_reply(body):
        body = strip_datasheet_sections(body)
    body = replace(body, r"\[([^\]]+)\]\(\s*\)", "$1", "g")

    if o.get("datasheet_only"):
        return to_browser(consolidate_datasheet_markdown(body).strip())

    if verified is not None:
        body = enforce_verified_datasheet_links(body, verified)
        section_part = topic_hint or (link_parts[0] if link_parts else "")
        part_pdf = _pdf_url_for_part(search_results, section_part) if section_part else ""
        if part_pdf and part_pdf in body:
            body = append_datasheet_section_links(body, build_datasheet_section_links(search_results, section_part, part_pdf))

    if o.get("prune_hollow_datasheet"):
        body = flatten_rochester_research_headings(prune_hollow_datasheet_sections(body))

    official = build_official_sources_markdown(search_results, query=query, topic_hint=topic_hint, max_items=5,
                                               company_name=o.get("company_name"), parametric_research=bool(o.get("parametric_research")),
                                               omit_official_sources=bool(o.get("omit_official_sources")))
    if official and is_part_clarification_reply(body):
        official = ""
    if test(r"^#{1,3}\s*Datasheet\b", body, "im") and official:
        kept = [l for l in official.split("\n") if not test(r"datasheet|\.pdf", l, "i")]
        official = "\n".join(kept) if len(kept) > 1 else ""
    related = related_questions if related_questions else sp["questions"]
    body = consolidate_datasheet_markdown(body)
    parts = [body]
    if official:
        parts += ["", official]
    rb = _format_related_questions_block(related)
    if rb:
        parts.append(rb.lstrip())
    return to_browser("\n".join(parts).strip())

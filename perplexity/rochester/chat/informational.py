"""Rochester informational / policy evidence (the Pro tier's site-search half, server/chat/rochesterProTier.js):
our rocelec.com site index first, static policy pages, the Perplexity Search API only when ROCHESTER_SITE_WEB_SEARCH=1
(or the site index is off), the product-origin row and the "## Sources" footer."""
from __future__ import annotations

import logging
import math
import os

import httpx

from ..intent.query_interpretation import (build_rochester_informational_search_query, build_rochester_rag_perplexity_fallback_query,
                                           dedupe_search_results_by_url, perplexity_domain_filter_for_query_route)
from ..rag.policy_evidence import policy_evidence_for_rochester_query
from ..rag.site_index import is_rochester_site_index_enabled, search_rochester_site
from ..shared.part_numbers import extract_part_candidates
from ..shared.ttl_cache import TtlCache
from ..util.jsre import escape, match_all, replace, search, split, test

log = logging.getLogger("rochester.informational")
ROCHESTER_DOMAINS = ["rocelec.com"]
ROCHESTER_ITEM_ORIGIN_QUESTION_RE = (r"\b(?:manufactur\w*|made\s+by|who\s+makes|original\s+(?:manufacturer|stock|parts?)|remaining\s+stock|broker\w*|sourc\w*|"
                                     r"origin|genuine|authentic\w*|counterfeit|documentation|documents?|certificates?|coc|traceab\w*|licensed|replicat\w*)\b")


def rochester_site_web_search_allowed() -> bool:
    return test(r"^(1|true|on|yes)$", str(os.environ.get("ROCHESTER_SITE_WEB_SEARCH") or "").strip(), "i")


def mark_rochester_site_evidence(row=None) -> dict:
    row = row or {}
    return {**row, "rochesterSiteEvidence": True, "sourceType": row.get("sourceType") or "site_search"}


async def rochester_site_index_rows(query: str, top_k: int = 6) -> list[dict]:
    if not is_rochester_site_index_enabled():
        return []
    try:
        return [{**r, "rochesterSiteEvidence": True} for r in await search_rochester_site(query, top_k=top_k)]
    except Exception as err:  # noqa: BLE001
        log.warning("[Rochester site index] search failed: %s", err)
        return []


async def fetch_perplexity_search_results(query, api_key, search_url="https://api.perplexity.ai/search", domains=None, max_results=10,
                                          use_domain_filter=True) -> list[dict]:
    domains = ROCHESTER_DOMAINS if domains is None else domains
    body = {"query": query, "max_results": min(20, max(1, int(max_results or 10)))}
    if use_domain_filter and isinstance(domains, list) and domains:
        body["search_domain_filter"] = list(domains)
    async with httpx.AsyncClient(timeout=20) as c:
        res = await c.post(search_url, headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}, json=body)
    if res.status_code >= 400:
        raise RuntimeError(f"Perplexity Search API error ({res.status_code}): {res.text or res.reason_phrase}")
    data = res.json()
    return data.get("results") if isinstance(data.get("results"), list) else []


def is_usable_perplexity_search_api_key(api_key="") -> bool:
    k = str(api_key or "").strip()
    return bool(k and k != "rochester-commerce")


LIFECYCLE_NEED_RE = (r"\b(?:continu\w*\s+(?:production|supply|manufactur\w*)|keep\s+(?:producing|building|manufacturing)|eol|end[-\s]of[-\s]life|"
                     r"discontinu\w*|obsolete|no\s+longer\s+(?:made|manufactured|produced)|last[-\s]time[-\s]buy|five\s+more\s+years|\d+\s+more\s+years)\b")
FAMILY_TOKEN_RE = r"\b[A-Za-z]{0,6}-?\d{2,6}[A-Za-z0-9]*(?:-?x{1,3})?\b"


def expand_rochester_site_query(search_q: str = "", user_query: str = "", messages=None) -> str:
    """Site-index query for policy turns: add the device families named earlier and the service words the pages use."""
    extra = []
    if test(LIFECYCLE_NEED_RE, str(user_query or ""), "i"):
        extra.append("licensed manufacturing design and authorized replication end-of-life continued production")
    users = [m for m in (messages or []) if (m or {}).get("role") == "user"]
    prior = " ".join(str(m.get("content") or "") for m in users[-3:-1])
    toks = [m.group(0) for m in match_all(FAMILY_TOKEN_RE, prior, "g")]
    fams = list(dict.fromkeys(t for t in toks if test(r"[a-z]", t, "i") and test(r"\d", t)
                              and not test(r"^\d+(?:v|a|ma|mhz|bit|kbit|mbit|mbps)$", t, "i")))[:3]
    q = str(search_q or "")
    for f in fams:
        if f.lower() not in q.lower():
            extra.append(f)
    return f"{q} {' '.join(extra)}".strip() if extra else q


async def fetch_rochester_informational_evidence(user_query: str, topic_hint: str = "", query_route=None, perplexity_api_key: str = "",
                                                 search_url: str = "https://api.perplexity.ai/search", client_config=None,
                                                 max_search_results: int = 6, messages=None, search_fn=None) -> list[dict]:
    search_fn = search_fn or fetch_perplexity_search_results
    qr = query_route or {}
    static = policy_evidence_for_rochester_query(user_query) if qr.get("kind") == "service_policy" else []
    search_q = build_rochester_informational_search_query(user_query, qr, topic_hint)
    site = await rochester_site_index_rows(expand_rochester_site_query(search_q, user_query, messages), top_k=min(8, max(4, max_search_results or 6)))
    if site and not rochester_site_web_search_allowed():
        log.info("[Rochester retrieval] strategy=site_index kind=%s hits=%s", qr.get("kind"), len(site))
        return dedupe_search_results_by_url([*site, *static])
    if not perplexity_api_key or (is_rochester_site_index_enabled() and not rochester_site_web_search_allowed()):
        return dedupe_search_results_by_url([*site, *static]) if site or static else []
    dom = perplexity_domain_filter_for_query_route(qr, client_config)
    hits = []
    try:
        hits = await search_fn(search_q, perplexity_api_key, search_url, dom or ROCHESTER_DOMAINS, max_search_results, bool(dom))
    except Exception as err:  # noqa: BLE001
        log.warning("[Rochester informational search] Perplexity failed: %s", err)
    if not hits and (site or static):
        return dedupe_search_results_by_url([*site, *static])
    return dedupe_search_results_by_url([*site, *static, *hits])


async def fetch_rochester_rag_perplexity_fallback(user_query: str, messages=None, topic_hint: str = "", perplexity_api_key: str = "",
                                                  search_url: str = "https://api.perplexity.ai/search", client_config=None, max_search_results: int = 6,
                                                  query_route=None, search_fn=None) -> list[dict]:
    """Weak datasheet RAG evidence: Pro never pays for web search here — only our rocelec.com site index (Standard/Serper keeps its
    web fallback when a non-Perplexity `search_fn` is passed)."""
    eff = query_route if isinstance(query_route, dict) else {"kind": "general_theory", "reason": "rag_retrieval_gap"}
    informational = eff.get("kind") in ("product_documentation", "sourcing_documentation", "service_policy")
    pplx = search_fn is None or test(r"perplexity", str(search_url or ""), "i")
    gap_part = "" if informational else str(topic_hint or (extract_part_candidates(user_query, max=1) or [""])[0] or "").strip()
    datasheet_gap = not pplx and bool(gap_part) and is_usable_perplexity_search_api_key(perplexity_api_key)
    if informational:
        search_q = build_rochester_informational_search_query(user_query, eff, topic_hint)
    elif datasheet_gap:
        pre = "" if gap_part.lower() in user_query.lower() else gap_part + " "
        search_q = replace(f"{pre}{user_query} datasheet specifications", r"\s+", " ", "g").strip()[:600]
    else:
        search_q = build_rochester_rag_perplexity_fallback_query(user_query, messages or [], topic_hint)
    if pplx or (not datasheet_gap and is_rochester_site_index_enabled() and not rochester_site_web_search_allowed()):
        site_q = search_q if informational else " ".join(x for x in (topic_hint, user_query) if x)
        rows = [{**r, "ragPerplexityFallback": True} for r in await rochester_site_index_rows(site_q, top_k=5)
                if informational or r.get("siteIndexCosine") is None or r["siteIndexCosine"] >= 0.35]
        log.info("[Rochester retrieval] strategy=site_index_fallback kind=%s hits=%s", eff.get("kind"), len(rows))
        return rows
    if not is_usable_perplexity_search_api_key(perplexity_api_key):
        return []
    dom = None if datasheet_gap else perplexity_domain_filter_for_query_route(eff, client_config)
    try:
        hits = await search_fn(search_q, perplexity_api_key, search_url, dom if dom else (client_config or {}).get("domains"), max_search_results, bool(dom))
    except Exception as err:  # noqa: BLE001
        log.warning("[Rochester RAG fallback] search failed: %s", err)
        return []
    out = []
    for i, h in enumerate(hits):
        url = str(h.get("url") or h.get("link") or "").strip()
        if url and test(r"^https?:\/\/", url, "i"):
            out.append({"title": h.get("title") or f"Web result {i + 1}", "url": url, "snippet": str(h.get("snippet") or h.get("text") or "").strip(),
                        "sourceType": "site_search", "ragPerplexityFallback": True})
    return out


def build_rochester_product_origin_row(catalog_row, part: str = ""):
    """Catalogue facts about where one part comes from (Rochester-built vs original OCM product)."""
    s = str((catalog_row or {}).get("snippet") or "")
    if not s:
        return None

    def field(name):
        m = search(f"^{escape(name)}:\\s*(.+)$", s, "im")
        return m.group(1).strip() if m else ""

    mpn = field("Manufacturer OPN") or part
    sku, mfr, ds = field("Rochester SKU"), field("Manufacturer"), field("Datasheet")
    built = test(r"rochester", mfr, "i") or test(r"^REI$", mfr, "i") or test(r"-ROC[A-Z0-9]*$", sku, "i") or test(r"RE_DSHEET", ds, "i")
    lines = [
        f"PRODUCT ORIGIN (Rochester catalogue record for {mpn}) — use this for any question about who makes THIS item:",
        f"Manufacturer OPN: {mpn}",
        f"Rochester SKU: {sku}" if sku else "",
        f"Catalogue manufacturer: {mfr or 'Not specified in available data.'}",
        f"Description: {field('Description')}" if field("Description") else "",
        f"Availability: {field('Availability')}" if field("Availability") else "",
        (f"Origin: the catalogue lists ROCHESTER ELECTRONICS as the manufacturer{f' (Rochester SKU {sku})' if sku else ''} — this line is a Rochester-manufactured "
         "device (licensed / authorized manufacturing to the original datasheet), not leftover stock from the original component manufacturer. Say so plainly. "
         "Lot-specific documents (CoC, test data) still come with the order.") if built else
        (f"Origin: the catalogue lists {mfr or 'the original component manufacturer'} as the manufacturer — Rochester supplies this line as an authorized "
         "distributor of original manufacturer (OCM) product; nothing in the record says Rochester manufactures it. Do not claim Rochester builds it."),
        "General capability pages (licensed manufacturing, replication) describe services; they do not change this item's origin. "
        "Shipment- or lot-specific proof must be confirmed for the actual order.",
    ]
    return {"title": f"{mpn} – product origin (Rochester catalogue)", "url": catalog_row.get("url") or "", "snippet": "\n".join(x for x in lines if x),
            "sourceType": "catalog", "officialCatalogRecord": True, "productOrigin": "rochester_manufactured" if built else "ocm_original"}


_STOP = set("the and for with that this from your you are can will have has not but all any its our their they them what when which who how into about "
            "rochester electronics".split(" "))


def _content_words(text="") -> set:
    return {w for w in replace(str(text or "").lower(), r"[^a-z0-9\s]", " ", "g").split() if len(w) > 3 and w not in _STOP}


def append_rochester_site_sources(answer: str = "", results=None, question: str = "") -> str:
    """Append "## Sources" with the site pages the answer draws on (word overlap), at most two."""
    text = str(answer or "")
    rows = [r for r in results or [] if r.get("rochesterSiteEvidence") and test(r"^https?:\/\/", str(r.get("url") or ""), "i")]
    if not text.strip() or not rows or test(r"\]\(https?:\/\/[^)]*rocelec\.com", text, "i"):
        return text
    aw = _content_words(text)
    privacy = test(r"\b(privacy|personal data|gdpr|cookies?|data protection)\b", str(question or ""), "i")
    scored = []
    for r in rows:
        if not privacy and test(r"\b(privacy|cookie)", f"{r.get('title') or ''} {r.get('url') or ''}", "i"):
            continue
        words = _content_words(f"{r.get('title') or ''} {r.get('snippet') or ''}")
        hits = sum(1 for w in words if w in aw)
        if hits >= 3:
            scored.append((r, hits / math.sqrt(max(len(words), 1))))
    scored = sorted(scored, key=lambda x: -x[1])[:2]
    if not scored:
        return text
    seen, lines = set(), []
    for r, _ in scored:
        url = str(r["url"]).strip()
        if url in seen:
            continue
        seen.add(url)
        title = replace(replace(str(r.get("title") or url), r"[[\]]", "", "g"), r"\s+", " ", "g").strip()[:90]
        lines.append(f"- [{title}]({url})")
    return f"{text.strip()}\n\n## Sources\n\n" + "\n".join(lines)


_search_cache = TtlCache(ttl_ms=300_000, max_entries=200)


_ORIGIN_MFR_NAMES = {"STM": "STMicroelectronics", "TIS": "Texas Instruments", "ONS": "onsemi", "NXP": "NXP", "ANA": "Analog Devices", "ADI": "Analog Devices",
                     "MAX": "Analog Devices (Maxim)", "INF": "Infineon", "CYP": "Infineon (Cypress)", "RNS": "Renesas", "MCH": "Microchip",
                     "ATM": "Microchip (Atmel)", "NEX": "Nexperia", "ROH": "ROHM"}


def enforce_rochester_product_origin(text: str = "", results=None) -> str:
    """The writer must not contradict the PRODUCT ORIGIN row (OCM original vs Rochester-built)."""
    row = next((r for r in (results if isinstance(results, list) else []) if (r or {}).get("productOrigin")), None)
    if not row or not text:
        return text
    snip = str(row.get("snippet") or "")
    m = search(r"^Manufacturer OPN:\s*(.+)$", snip, "im")
    mpn = (m.group(1).strip() if m else "") or "this part"
    m = search(r"^Catalogue manufacturer:\s*(.+)$", snip, "im")
    mfr_raw = m.group(1).strip() if m else ""
    mfr = _ORIGIN_MFR_NAMES.get(mfr_raw.upper()) or mfr_raw or "the original manufacturer"
    ocm = row["productOrigin"] == "ocm_original"
    wrong = (r"\b(?:Rochester\b[^.\n]{0,80}\b(?:licensed\s+(?:semiconductor\s+)?manufacturer|manufactur(?:es|ing|ed)|produc(?:es|ing|ed)|builds?|replicat\w*)"
             r"[^.\n]*(?:part|device|product|design|wafer|die|process)|(?:produced|manufactured|built)\s+(?:by|under\s+license\s+by)\s+Rochester)" if ocm else
             r"\b(?:remaining|leftover)\s+original\s+(?:manufacturer\s+)?stock\b|\bdoes\s+not\s+manufacture\b|\bnot\s+(?:a\s+)?Rochester[-\s]manufactured\b")
    fix = (f"{mpn} is original {mfr} product that Rochester supplies as an authorized distributor; Rochester does not manufacture this part." if ocm else
           f"{mpn} is listed with Rochester Electronics as the manufacturer, i.e. it is a Rochester-manufactured device built under license to the original datasheet.")
    replaced = False
    out_lines = []
    for line in str(text).split("\n"):
        if test(r"^\s*\|", line):
            out_lines.append(line)
            continue
        sents = []
        for s in split(line, r"(?<=[.!?])\s+(?=[A-Z*\"(])", ""):
            if not test(wrong, s, "i") or test(r"\b(?:not|never)\b[^.]{0,30}\b(?:manufactur|produc|build)", s, "i") == ocm:
                sents.append(s)
                continue
            if replaced:
                continue
            replaced = True
            sents.append(fix)
        out_lines.append(" ".join(x for x in sents if x))
    return "\n".join(out_lines)

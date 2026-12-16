"""Rochester live catalogue over the guest Salesforce Commerce API (port of server/catalog/rochesterCatalog.js).

The storefront is a Salesforce LWR shell, so search engines never see the datasheet URL; the guest
Commerce API does: search the OPN, then read DataSheetURL__c off the product record. JS `fetchImpl`
arguments are `client` (an httpx.AsyncClient or None) here.
"""
from __future__ import annotations

import logging
import os

from ..answer.datasheet_url import normalize_rochester_datasheet_url, refine_datasheet_url_for_part
from ..commerce.commerce_intent import plan_rochester_commerce_search, score_commerce_search_hit
from ..commerce.pricing_presentation import format_price_tiers_inline
from ..rag.retrieval_pipeline import begin_rochester_retrieval
from ..shared.part_numbers import (extract_part_candidates, extract_requested_catalog_part, normalize_part_key, part_prefix_key,
                                   sanitize_part_typography)
from ..shared.ttl_cache import TtlCache
from ..util.js import num, num_str
from ..util.jsre import escape, replace, rx, search, test
from .catalog_extract import catalog_family_key, dedupe_catalog_search_results
from .catalog_filters import (apply_catalog_hard_filters, augment_commerce_plan_with_package_terms, extract_min_output_current_ma,
                              extract_output_voltage_hint, format_catalog_stock_status, is_catalog_product_in_stock,
                              merge_guest_pricing_into_products, parse_query_constraints, prioritize_catalog_products_for_display,
                              product_output_current_ma, product_unit_price_usd)
from .dynamic_crawler import (begin_rochester_crawl_trace, commerce_search_products_url, crawl_commerce_bulk_products,
                              crawl_commerce_guest_pricing, crawl_commerce_search_page, enrich_crawled_products,
                              enrich_products_with_sellable_stock, get_rochester_crawl_manifest, is_rochester_dynamic_crawler_enabled)
from .page_extract import fetch_product_page_bundle
from .smart_crawler import index_commerce_product_batch
from .taxonomy import diversify_catalog_products, filter_products_by_taxonomy, product_matches_taxonomy

log = logging.getLogger("rochester.catalog")

DEFAULT_ORIGIN = "https://www.rocelec.com"
DEFAULT_WEBSTORE_ID = "0ZE4w0000008UotGAE"
DEFAULT_API_VERSION = "v68.0"
CATALOG_TIMEOUT_MS = 8_000
MAX_PRODUCTS_FETCHED = 2
MAX_COMMERCE_SEARCH_PRODUCTS = 20
MAX_PARAMETRIC_SEARCH_TERMS = 3
MAX_PARAMETRIC_CANDIDATES = 24
MAX_PARAMETRIC_DETAIL_FETCH = 6


def _cache_ms() -> float:
    v = num(os.environ.get("ROCHESTER_CATALOG_CACHE_MS") or 0)
    return v if v else 120_000


catalog_cache = TtlCache(ttl_ms=_cache_ms(), max_entries=200)
SKIP_CATALOG_TOKENS = {"tls360"}
MANUFACTURER_LABEL = {"REI": "Rochester Electronics"}


def catalog_config(client_config=None) -> dict:
    cat = (client_config or {}).get("catalog") or {}
    return {"origin": replace(str(cat.get("origin") or DEFAULT_ORIGIN), r"\/+$", "", ""),
            "webstoreId": os.environ.get("ROCHESTER_WEBSTORE_ID") or cat.get("webstoreId") or DEFAULT_WEBSTORE_ID,
            "apiVersion": cat.get("apiVersion") or DEFAULT_API_VERSION, "productPath": cat.get("productPath") or "/part/"}


def uses_rochester_catalog(client_config) -> bool:
    return ((client_config or {}).get("catalog") or {}).get("type") == "salesforce-commerce"


def catalog_part_from_query(query: str = "") -> str:
    return resolve_catalog_part_token(query, 8)


def resolve_catalog_part_token(query: str = "", min_length: int = 6) -> str:
    req = extract_requested_catalog_part(query)
    if req and len(normalize_part_key(req)) >= min_length:
        return req
    for t in extract_part_candidates(query, max=4):
        k = normalize_part_key(t)
        if len(k) >= min_length and k not in SKIP_CATALOG_TOKENS:
            return t
    return ""


def commerce_search_terms_from_query(query: str = "") -> list[str]:
    q = str(query or "").strip()
    if not q:
        return []
    terms: list[str] = []

    def add(t):
        if t not in terms:
            terms.append(t)

    full = catalog_part_from_query(q)
    if full:
        add(full)
    for t in extract_part_candidates(q, max=3):
        k = normalize_part_key(t)
        if len(k) >= 4 and k not in SKIP_CATALOG_TOKENS:
            add(t)
    if should_run_parametric_catalog_search(q):
        for t in build_parametric_catalog_search_terms(q):
            add(t)
    if not terms:
        compact = _normalize_parametric_search_term(q)
        if len(compact) >= 3:
            add(compact[:80])
    return terms[:MAX_PARAMETRIC_SEARCH_TERMS + 1]


PRODUCT_DISCOVERY_RE = rx(r"\b(regulator|ldo|linear|buck|boost|converter|mosfet|transistor|diode|capacitor|resistor|inductor|sensor|adc|dac|fpga|mcu|microcontroller|memory|dram|sram|flash|eeprom|fpga|op\s*amp|amplifier|driver|supervisor|reset|clock|oscillator|filter|switch|relay|connector|crystal|led|igbt|sic|gan|rf|wifi|bluetooth|ethernet|phy|transceiver|voltage|current|surface[- ]?mount|smd|sot[- ]?\d|soic|msop|qfn|dfn|bga|wlcsp|package|in stock|datasheet|part number|sku|opn|semiconductor|ic\b)", "i")


def should_run_parametric_catalog_search(query: str = "") -> bool:
    q = str(query or "").strip()
    if not q or catalog_part_from_query(q):
        return False
    if test(r"\b(tls\s*360|what is tls)\b", q, "i") and not PRODUCT_DISCOVERY_RE.search(q):
        return False
    if test(r"\b(password|gdpr|careers|job opening|privacy policy|cookie)\b", q, "i") and not PRODUCT_DISCOVERY_RE.search(q):
        return False
    return bool(PRODUCT_DISCOVERY_RE.search(q) or test(r"\b\d+(?:\.\d+)?\s*v\b", q, "i") or test(r"\b\d+\s*(ma|a|ua|µa|mhz|ghz|khz)\b", q, "i"))


def _parse_output_voltage_volts(query: str = ""):
    m = search(r"\b(\d+(?:\.\d+)?)\s*v\b", str(query), "i")
    if not m:
        return None
    n = float(m.group(1))
    return n if 0 < n <= 48 else None


def _ldo_family_search_terms(volts) -> list[str]:
    if volts is None:
        return ["LDO", "linear regulator", "voltage regulator"]
    v = replace(num_str(volts), r"\.0$", "", "")
    return [f"IC VOLT REG {v}V", f"{v}V LDO", f"linear regulator {v}V", f"fixed voltage regulator {v}V"]


def _normalize_parametric_search_term(query: str = "") -> str:
    out = replace(str(query), r"\bsurface[- ]?mount(?:ed)?\b", "SMD", "gi")
    out = replace(out, r"\blow[- ]?drop[- ]?out\b", "LDO", "gi")
    return replace(out, r"\s+", " ", "g").strip()[:120]


def build_parametric_catalog_search_terms(query: str = "") -> list[str]:
    q = _normalize_parametric_search_term(query)
    volts = _parse_output_voltage_volts(q)
    terms: list[str] = []

    def add(t):
        if t not in terms:
            terms.append(t)

    wants_ldo = test(r"\b(ldo|low dropout|volt reg|regulator)\b", q, "i")
    if wants_ldo:
        for t in _ldo_family_search_terms(volts):
            add(t)
        if volts is not None:
            add(f"IC VOLT REG {replace(num_str(volts), r'\.0$', '', '')}V")
        if test(r"\b(surface[- ]?mount|smd)\b", q, "i"):
            add(f"LDO {num_str(volts)}V SMD" if volts is not None else "LDO SMD")
    if volts is not None and not wants_ldo:
        add(f"{num_str(volts)}V")
    if len(q) >= 4:
        add(q)
    compact = replace(replace(q, r"\b(in a|for a|i need|looking for|find me|show me|list)\b", "", "gi"), r"\s+", " ", "g").strip()
    if len(compact) >= 6 and compact != q:
        add(compact)
    return terms[:MAX_PARAMETRIC_SEARCH_TERMS]


PARAMETRIC_NOISE_RE = rx(r"\b(mesfet|jfet|igbt driver|shift register|tvS diode|zener diode|modem|clock driver|translator)\b", "i")


def field(fields, key) -> str:
    raw = (fields or {}).get(key)
    if raw is None:
        return ""
    if isinstance(raw, dict) and "value" in raw:
        v = raw.get("value")
        return ("" if v is None else _s(v)).strip()
    return _s(raw).strip()


def _s(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, float):
        return num_str(v)
    return str(v)


def _parametric_blob(product) -> str:
    f = product.get("fields") or {}
    return (f"{product.get('name') or ''} {field(f, 'ProductCode')} {field(f, 'Description')} {field(f, 'TechnologyCategory__c')} "
            f"{field(f, 'PackageType__c')} {field(f, 'PackagePinCount__c')}").lower()


def score_parametric_product(product, query: str = "") -> float:
    blob = _parametric_blob(product)
    q = str(query).lower()
    score = 0
    min_ma = extract_min_output_current_ma(query)
    if min_ma is not None:
        got = product_output_current_ma(product)
        if got is not None:
            score += 18 if got >= min_ma else -6
    if test(r"\b(ldo|low[- ]?dropout|regulator|volt reg)\b", q, "i"):
        if test(r"\b(ldo|low.?dropout|volt reg|voltage regulator)\b", blob, "i"):
            score += 14
        elif test(r"\bregulator\b", blob):
            score += 6
        else:
            score -= 4
    volts = _parse_output_voltage_volts(q)
    if volts is not None:
        v = num_str(volts)
        pats = [rx(f"\\b{v}v\\b", "i"), rx(f"\\b{v}\\.0v\\b", "i"), rx(f"reg\\s+{v}v\\b", "i"), rx(f"\\b{v.replace('.', '', 1)}\\b", "i")]
        if any(p.search(blob) for p in pats):
            score += 12
        elif test(r"\bvolt reg\b", blob):
            score -= 3
    if test(r"\b(surface[- ]?mount|smd)\b", q, "i"):
        if test(r"\b(sot|soic|msop|qfn|dfn|son|wlcsp|tssop|sc-70|sc70|pdso|psso)\b", blob, "i"):
            score += 5
        if test(r"\btube\b", blob, "i") and not test(r"\bt\/r\b", blob, "i"):
            score -= 1
    for pkg in ("sot-23", "sot23", "msop", "soic", "qfn", "dfn", "son"):
        if pkg.replace("-", "", 1) in q or pkg in q:
            if pkg.replace("-", "", 1) in blob:
                score += 8
    if PARAMETRIC_NOISE_RE.search(blob) and not test(r"\b(ldo|volt reg)\b", blob, "i"):
        score -= 10
    if test(r"\b5\s*v\b", q, "i") and test(r"\b(ldo|regulator|dropout)\b", q, "i"):
        if test(r"\b(ldo|low.?dropout|volt reg|1117)\b", blob, "i"):
            score += 14
        if test(r"\b5\s*v|5\.0v|5v\b", blob, "i"):
            score += 11
        if test(r"\b(sot|soic|msop|qfn|dfn|son|wlcsp|sc-70|surface|smd)\b", blob, "i"):
            score += 9
    if len(field(product.get("fields") or {}, "Description")) > 12:
        score += 1
    return score


async def _search_page_meta(cfg, term, client, timeout_ms, page=0) -> dict:
    return await crawl_commerce_search_page(cfg, term, client, timeout_ms, page, get_rochester_crawl_manifest())


async def _search_page(cfg, term, client, timeout_ms, page=0) -> list:
    return (await _search_page_meta(cfg, term, client, timeout_ms, page))["products"]


def _commerce_search_summary(plan, total, detail_count) -> str:
    terms = ", ".join(plan.get("searchTerms") or []) or "catalogue"
    lines = [f"Question: {plan.get('rawQuery')}", f"Commerce API search terms: {terms}",
             f"Approximate catalogue matches: {total}" if total > 0 else "Catalogue search completed.",
             f"Detailed product records loaded: {detail_count}"]
    if plan.get("preferInStock"):
        lines.append("Ranking preference: in-stock / availability first.")
    if plan.get("stockOnly"):
        lines.append("Filter: in-stock lines prioritized.")
    if plan.get("isBrowseQuery"):
        lines.append("Intent: product browse / list.")
    if plan.get("taxonomyId"):
        lines.append(f"Taxonomy filter (required): {plan.get('taxonomyLabel') or plan.get('taxonomyId')}")
    return "\n".join(lines)


def _log_commerce_search_summary(plan, total, detail_count, client_config=None):
    tag = "Rochester crawler" if is_rochester_dynamic_crawler_enabled(client_config) else "Rochester commerce"
    log.info("[%s] %s", tag, _commerce_search_summary(plan, total, detail_count).replace("\n", " | "))


async def _safe_meta(cfg, term, client, timeout_ms, page):
    try:
        return await _search_page_meta(cfg, term, client, timeout_ms, page)
    except Exception:  # noqa: BLE001
        return {"products": [], "total": 0}


async def _collect_ranked_commerce_hits(cfg, plan, client, timeout_ms, extra_terms=None) -> dict:
    terms = [t for t in dict.fromkeys([*(plan.get("searchTerms") or []), *(extra_terms or [])]) if t]
    by_id: dict = {}
    total = 0
    need = plan["desiredProductCount"] + 4
    for term in terms:
        for page in range(plan.get("maxSearchPages") or 1):
            res = await _safe_meta(cfg, term, client, timeout_ms, page)
            total = max(total, res["total"])
            for p in res["products"]:
                if not (p or {}).get("id"):
                    continue
                sc = score_commerce_search_hit(p, plan["rawQuery"], plan) + score_parametric_product(p, plan["rawQuery"]) + _score_catalog_hit(p, term)
                prev = by_id.get(p["id"])
                if not prev or sc > prev[1]:
                    by_id[p["id"]] = (p, sc)
            if len(by_id) >= need:
                break
        if len(by_id) >= need:
            break
    ranked = [p for p, _ in sorted(by_id.values(), key=lambda x: -x[1])]
    return {"ranked": ranked, "totalMatches": total}


async def _collect_products_for_package_constraint(cfg, plan, query, client, timeout_ms, product_limit, filter_plan, existing=None):
    cons = parse_query_constraints(query, plan)
    if not cons.get("requirePackage") and not cons.get("requireSurfaceMount"):
        return existing or []
    seen = {p.get("id") for p in existing or [] if p.get("id")}
    details = list(existing or [])
    max_pages = min(6, max(plan.get("maxSearchPages") or 1, 4))
    for term in dict.fromkeys(plan.get("searchTerms") or []):
        for page in range(max_pages):
            products = (await _safe_meta(cfg, term, client, timeout_ms, page))["products"]
            if not products:
                break
            ids = [p.get("id") for p in products if p.get("id") and p.get("id") not in seen]
            if not ids:
                if page > 0:
                    break
                continue
            seen.update(ids)
            bulk = await _fetch_products_by_ids(cfg, ids, client, timeout_ms)
            if plan.get("taxonomyId"):
                bulk = filter_products_by_taxonomy(bulk, plan["taxonomyId"])
            bulk = apply_catalog_hard_filters(bulk, filter_plan, query)
            if not bulk:
                continue
            merged, mids = [], set()
            for r in [*details, *bulk]:
                if not (r or {}).get("id") or r["id"] in mids:
                    continue
                mids.add(r["id"])
                merged.append(r)
            details = diversify_catalog_products(merged, product_limit)
            if len(details) >= product_limit:
                return details[:product_limit]
    return details


def _format_life_cycle(code="", tls="") -> str:
    t = str(tls or "").strip()
    if t:
        return t
    key = str(code or "").strip()
    return {"1": "Active", "2": "EOL", "3": "NRND"}.get(key) or key or ""


def _manufacturer_label(code, vendor_ref) -> str:
    mapped = MANUFACTURER_LABEL.get(str(code or "").upper()) or str(code or "").strip()
    original = str(vendor_ref or "").strip()
    if mapped and original and normalize_part_key(mapped) != normalize_part_key(original):
        return f"{mapped}; original manufacturer {original}"
    return mapped or original


def part_page_url(origin, product_path, product) -> str:
    slug = product.get("urlName") or f"{product.get('id')}-{field(product.get('fields'), 'ProductCode')}"
    return f"{origin}{product_path}{slug}"


def _score_catalog_hit(product, part) -> float:
    key = normalize_part_key(part)
    f = product.get("fields")
    code = normalize_part_key(field(f, "ProductCode"))
    name = normalize_part_key(product.get("name") or field(f, "Name"))
    sku = normalize_part_key(field(f, "StockKeepingUnit"))
    s = 0
    if code == key:
        s += 12
    if name == key:
        s += 10
    if sku == key:
        s += 8
    if key in code or key in name or key in sku:
        s += 4
    if is_catalog_product_in_stock(product):
        s += 20
    return s


def _mentions_part(product, part) -> bool:
    f = product.get("fields")
    blob = normalize_part_key(f"{product.get('name') or ''} {field(f, 'ProductCode')} {field(f, 'StockKeepingUnit')} {product.get('urlName') or ''}")
    key = normalize_part_key(part)
    return key in blob or (len(key) >= 6 and part_prefix_key(key) in blob)


def catalog_snippet(fields, sellable_units=None) -> str:
    def inv():
        if sellable_units is not None:
            return num_str(sellable_units) if isinstance(sellable_units, (int, float)) else str(sellable_units)
        return "0" if test(r"out of stock", field(fields, "StockingOptions__c"), "i") else field(fields, "TotalInventory__c")

    tls = field(fields, "TLS360__c")
    rows = [
        ("Manufacturer OPN", field(fields, "ProductCode")),
        ("Rochester SKU", field(fields, "StockKeepingUnit") or field(fields, "Name")),
        ("Description", field(fields, "Description")),
        ("Manufacturer", _manufacturer_label(field(fields, "Manufacturer__c"), field(fields, "Vendor_Reference_Code__c"))),
        ("Technology Subcategory", field(fields, "TechnologySubcategory__c")),
        ("Technology Group", field(fields, "TechnologyGroup__c")),
        ("Category", field(fields, "TechnologyCategory__c")),
        ("Package", "-".join(x for x in (field(fields, "PackageType__c"), field(fields, "PackagePinCount__c")) if x)),
        ("Packaging", ", qty ".join(x for x in (field(fields, "PackagingType__c"), field(fields, "PackagingQuantity__c")) if x)),
        ("RoHS", field(fields, "RoHSCompliance__c")),
        ("Lead-free", field(fields, "LeadFree__c")),
        ("Availability", format_catalog_stock_status(fields, sellable_units=sellable_units)),
        ("Total inventory on hand", inv()),
        ("Unit price", f"${field(fields, 'UnitPrice__c')}" if field(fields, "UnitPrice__c") else "Not shown"),
        ("Manufacturer life cycle", _format_life_cycle(field(fields, "LifeCycle__c"), field(fields, "TLS360_Life_Cycle__c"))),
        ("ECCN", field(fields, "ECCN__c")),
        ("Moisture sensitivity", field(fields, "MoistureSensitivityLevel__c")),
        ("HTS", field(fields, "HTSCode__c")),
        ("TLS360", "Yes" if tls == "true" else "No" if tls == "false" else ""),
        ("Datasheet", field(fields, "DataSheetURL__c")),
    ]
    return "\n".join(f"{label}: {value}" for label, value in rows if value)


def _format_price_tiers(product) -> str:
    tiers = product.get("_guestPriceTiers") if isinstance(product.get("_guestPriceTiers"), list) and product.get("_guestPriceTiers") \
        else (product.get("_livePagePriceTiers") or [])
    return format_price_tiers_inline(tiers) if tiers else ""


def catalog_snippet_from_product(product) -> str:
    snippet = catalog_snippet(product.get("fields") or {}, product.get("_sellableStockUnits"))
    pt = _format_price_tiers(product)
    if pt:
        snippet += f"\nPrice tiers: {pt}"
    ltb = r"\blast\s*time\s*(buy|ship)\b"
    kept = [f"{b.get('title')}:\n{str(b.get('text') or '').strip()}" for b in product.get("_pageSpecBlocks") or []
            if not test(ltb, str(b.get("title") or ""), "i") and not test(ltb, str(b.get("text") or ""), "i")]
    if kept:
        snippet += "\n\n" + "\n\n".join(kept)
    if product.get("_liveAvailabilityText"):
        snippet += f"\nLive page availability: {product['_liveAvailabilityText']}"
    if product.get("_indexedSpecs"):
        snippet += "\n(Page specs served from crawl index; stock verified via live commerce API when required.)"
    return snippet


def to_search_results(product, part, origin, product_path) -> list[dict]:
    f = product.get("fields") or {}
    code = field(f, "ProductCode") or part
    out = [{"title": field(f, "SEOTitle__c") or f"{code} | Rochester Electronics", "url": part_page_url(origin, product_path, product),
            "snippet": catalog_snippet_from_product(product), "sourceType": "catalog", "officialCatalogRecord": True}]
    raw = normalize_rochester_datasheet_url(field(f, "DataSheetURL__c"))
    ds = refine_datasheet_url_for_part(code, raw) or raw
    if ds:
        out.append({"title": f"{code} datasheet (PDF)", "url": ds, "snippet": f"Official Rochester Electronics datasheet for {code}.",
                    "sourceType": "datasheet", "officialTechnicalPdf": True, "listProductMpn": code})
    return out


async def _fetch_products_by_ids(cfg, ids, client, timeout_ms) -> list:
    return await crawl_commerce_bulk_products(cfg, ids, client, timeout_ms, get_rochester_crawl_manifest())


async def _enrich_with_guest_pricing(cfg, products, client, timeout_ms) -> list:
    lst = [p for p in (products or []) if (p or {}).get("id")]
    if not lst:
        return lst
    pricing = await crawl_commerce_guest_pricing(cfg, [p["id"] for p in lst], client, timeout_ms, get_rochester_crawl_manifest())
    merged = merge_guest_pricing_into_products(lst, pricing)
    return await enrich_products_with_sellable_stock(cfg, merged, client, timeout_ms, get_rochester_crawl_manifest())


def _merge_unique(existing=None, incoming=None) -> list:
    by = {}
    for p in [*(existing or []), *(incoming or [])]:
        if (p or {}).get("id"):
            by[p["id"]] = p
    return list(by.values())


async def _pricing_then_filters(cfg, products, plan, query, client, timeout_ms) -> list:
    lst = [p for p in (products or []) if (p or {}).get("id")]
    if not lst:
        return []
    lst = await _enrich_with_guest_pricing(cfg, lst, client, timeout_ms)
    if plan.get("priceMaxUsd") is not None or plan.get("stockOnly") or plan.get("needsLivePrice"):
        any_price = any(product_unit_price_usd(p) is not None for p in lst)
        lst = apply_catalog_hard_filters(lst, {**plan, "skipPriceFilter": False, "priceFilterSoft": plan.get("priceMaxUsd") is not None and not any_price},
                                         plan.get("rawQuery") or query)
    return lst


async def _expand_for_price_cap(cfg, plan, query, client, timeout_ms, details, product_limit) -> list:
    if plan.get("priceMaxUsd") is None or len(details) >= product_limit:
        return details
    merged = list(details)
    seen = {p.get("id") for p in merged if p.get("id")}
    for term in (plan.get("searchTerms") or [])[:4]:
        for page in range(12):
            if len(merged) >= product_limit:
                break
            products = (await _safe_meta(cfg, term, client, timeout_ms, page))["products"]
            if not products:
                break
            more_ids = [p.get("id") for p in products if p.get("id") and p.get("id") not in seen]
            if not more_ids:
                continue
            more = await _fetch_products_by_ids(cfg, more_ids[:28], client, timeout_ms)
            if plan.get("taxonomyId"):
                more = filter_products_by_taxonomy(more, plan["taxonomyId"])
            more = await _pricing_then_filters(cfg, more, plan, query, client, timeout_ms)
            seen.update(p["id"] for p in more if p.get("id"))
            merged = _merge_unique(merged, more)
        if len(merged) >= product_limit:
            break
    return merged


def search_url(cfg, part, page=0) -> str:
    return commerce_search_products_url(cfg, part, page)


async def search_rochester_catalog(query: str = "", client_config=None, client=None, timeout_ms=CATALOG_TIMEOUT_MS,
                                   max_results=MAX_PARAMETRIC_DETAIL_FETCH) -> list[dict]:
    """Keyword catalogue search for parametric questions (voltage, LDO, package, …)."""
    if not should_run_parametric_catalog_search(query):
        return []
    cfg = catalog_config(client_config)
    if not cfg["webstoreId"]:
        return []
    terms = build_parametric_catalog_search_terms(query)

    async def load():
        by_id: dict = {}
        for term in terms:
            try:
                products = await _search_page(cfg, term, client, timeout_ms)
            except Exception:  # noqa: BLE001
                products = []
            for p in products:
                if not (p or {}).get("id"):
                    continue
                sc = score_parametric_product(p, query)
                prev = by_id.get(p["id"])
                if not prev or sc > prev[1]:
                    by_id[p["id"]] = (p, sc)
        ranked = [p for p, s in sorted((x for x in by_id.values() if x[1] >= 8), key=lambda x: -x[1])][:min(max_results, MAX_PARAMETRIC_CANDIDATES)]
        if not ranked:
            return []
        details = await _fetch_products_by_ids(cfg, [p["id"] for p in ranked[:MAX_PARAMETRIC_DETAIL_FETCH]], client, timeout_ms)
        label = _normalize_parametric_search_term(query)[:40] or "catalogue"
        return [r for p in details for r in to_search_results(p, field(p.get("fields") or {}, "ProductCode") or label, cfg["origin"], cfg["productPath"])]

    return await catalog_cache.resolve(f"roc|param|{cfg['webstoreId']}|{normalize_part_key('|'.join(terms))}", load)


async def fetch_rochester_catalog_evidence(query: str = "", client_config=None, client=None, timeout_ms=CATALOG_TIMEOUT_MS,
                                           max_results=MAX_PARAMETRIC_DETAIL_FETCH, bypass_cache=False) -> list[dict]:
    """OPN lookup when possible; otherwise parametric catalogue search."""
    if not uses_rochester_catalog(client_config):
        return []
    if catalog_part_from_query(query):
        return await lookup_rochester_catalog(query, client_config, client, timeout_ms, bypass_cache)
    return await search_rochester_catalog(query, client_config, client, timeout_ms, max_results)


async def _load_enriched_catalog_products_for_part(part: str = "", client_config=None, client=None, timeout_ms=CATALOG_TIMEOUT_MS) -> list:
    token = resolve_catalog_part_token(part, 6)
    if not token:
        return []
    cfg = catalog_config(client_config)
    if not cfg["webstoreId"]:
        return []
    page = (await crawl_commerce_search_page(cfg, token, client, timeout_ms, 0, None))["products"]
    by_score = lambda lst: sorted(lst, key=lambda p: -_score_catalog_hit(p, token))  # noqa: E731
    hits = by_score([p for p in page if _mentions_part(p, token)])[:MAX_PRODUCTS_FETCHED]
    if not hits and page:
        hits = page[:MAX_PRODUCTS_FETCHED]
    if not hits:
        prefix = part_prefix_key(token)
        hits = by_score([p for p in page if prefix in normalize_part_key(f"{field(p.get('fields'), 'ProductCode')} {p.get('name') or ''} {p.get('id') or ''}")
                         or _score_catalog_hit(p, token) >= 8])[:MAX_PRODUCTS_FETCHED]
    if not hits:
        return []
    details = await _fetch_products_by_ids(cfg, [h["id"] for h in hits], client, timeout_ms)
    details = await _enrich_with_guest_pricing(cfg, details, client, timeout_ms)
    if len(details) == 1 and os.environ.get("ROCHESTER_COMMERCE_LIVE_TIERS") != "0":
        product = details[0]
        url = part_page_url(cfg["origin"], cfg["productPath"], product)
        if url:
            try:
                bundle = await fetch_product_page_bundle(url)
                if (bundle or {}).get("priceTiers"):
                    product["_livePagePriceTiers"] = bundle["priceTiers"]
                if (bundle or {}).get("unitPriceUsd") is not None:
                    product["_livePagePriceUsd"] = bundle["unitPriceUsd"]
            except Exception as err:  # noqa: BLE001
                log.warning("[Rochester commerce live tiers] %s", err)
    return prioritize_catalog_products_for_display(details, limit=max(1, len(details)), prefer_in_stock=True)


async def fetch_rochester_catalog_products(query: str = "", client_config=None, client=None, timeout_ms=CATALOG_TIMEOUT_MS, bypass_cache=False) -> list:
    """Live commerce product record(s) for an OPN — optional cache bypass for price verification."""
    part = resolve_catalog_part_token(query, 6)
    if not part:
        return []
    cfg = catalog_config(client_config)
    if not cfg["webstoreId"]:
        return []

    def loader():
        return _load_enriched_catalog_products_for_part(part, client_config, client, timeout_ms)

    if bypass_cache:
        return await loader()
    return await catalog_cache.resolve(f"roc|{cfg['webstoreId']}|{normalize_part_key(part)}|v2", loader)


async def fetch_rochester_catalog_rows_by_ids(product_ids=None, client_config=None, client=None, timeout_ms=CATALOG_TIMEOUT_MS) -> dict:
    ids = list(dict.fromkeys(i for i in (product_ids or []) if i))[:40]
    if not ids:
        return {"rows": [], "products": []}
    cfg = catalog_config(client_config)
    if not cfg["webstoreId"]:
        return {"rows": [], "products": []}
    details = await _fetch_products_by_ids(cfg, ids, client, timeout_ms)
    details = await _enrich_with_guest_pricing(cfg, details, client, timeout_ms)
    order = {i: n for n, i in enumerate(ids)}
    details.sort(key=lambda p: order.get(p.get("id"), 99))
    rows = [r for p in details for r in to_search_results(p, field(p.get("fields") or {}, "ProductCode"), cfg["origin"], cfg["productPath"])]
    return {"rows": rows, "products": details}


async def lookup_rochester_catalog(query: str = "", client_config=None, client=None, timeout_ms=CATALOG_TIMEOUT_MS, bypass_cache=False) -> list[dict]:
    part = resolve_catalog_part_token(query, 6)
    if not part:
        return []
    details = await fetch_rochester_catalog_products(part, client_config, client, timeout_ms, bypass_cache)
    if not details:
        return []
    cfg = catalog_config(client_config)
    rows = [r for p in details for r in to_search_results(p, part, cfg["origin"], cfg["productPath"])]
    return dedupe_catalog_search_results(rows, len(rows))


def _apply_excluded(products=None, exclude_keys=None) -> list:
    skip = {normalize_part_key(k) for k in exclude_keys or [] if normalize_part_key(k)}
    if not skip:
        return products or []
    out = []
    for p in products or []:
        code = normalize_part_key(field((p or {}).get("fields") or {}, "ProductCode"))
        if code and code not in skip:
            out.append(p)
    return out


_PART_LOOKUP_ASK = r"\b(spec|stock|datasheet|availability|pieces?|pcs|pricing|price|cost|need\s+\d|\d[\d,]*\s*[-–]?\s*units?\b|build)\b"


async def fetch_rochester_commerce_search_results(query: str = "", client_config=None, max_results: int = 10, client=None,
                                                  timeout_ms=CATALOG_TIMEOUT_MS, catalog_continuation=None, bypass_cache=False) -> list[dict]:
    """Live rocelec.com commerce API → search-shaped rows for synthesis."""
    if not uses_rochester_catalog(client_config):
        return []
    cfg = catalog_config(client_config)
    if not cfg["webstoreId"]:
        return []
    plan = plan_rochester_commerce_search(query, max_results=max_results, catalog_continuation=catalog_continuation)
    plan = augment_commerce_plan_with_package_terms(plan.get("rawQuery") or query, plan)
    product_limit = min(MAX_COMMERCE_SEARCH_PRODUCTS, plan["desiredProductCount"] if plan.get("explicitProductCount")
                        else max(plan["desiredProductCount"], max_results))
    qp = sanitize_part_typography(query)
    part = resolve_catalog_part_token(qp, 4)
    named = extract_requested_catalog_part(qp) or (extract_part_candidates(qp, max=1) or [""])[0] or ""
    lookup_turn = bool(named and len(named) >= 6) or bool(part and (not plan.get("isBrowseQuery") or plan.get("wantsSpecs") or test(_PART_LOOKUP_ASK, qp, "i")))
    token = named or part
    if lookup_turn and token and not plan.get("wantsComparison"):
        rows = await lookup_rochester_catalog(token, client_config, client, timeout_ms)
        if rows:
            cap = product_limit * 2 if plan.get("explicitProductCount") else max(4, product_limit * 2)
            return dedupe_catalog_search_results(rows, cap)

    legacy = commerce_search_terms_from_query(query)
    exclude_key = ",".join((plan.get("excludePartKeys") or [])[:24])
    cache_key = (f"roc|commerce|{cfg['webstoreId']}|{normalize_part_key('|'.join([*plan['searchTerms'], *legacy]))}|{product_limit}|"
                 f"{1 if plan.get('preferInStock') else 0}|{1 if plan.get('stockOnly') else 0}|{plan.get('taxonomyId') or 'none'}|"
                 f"{(plan.get('manufacturerHint') or {}).get('key') or ''}|ex:{normalize_part_key(exclude_key)}")

    async def run_search():
        begin_rochester_crawl_trace(query, client_config)
        retrieval_plan = (await begin_rochester_retrieval(query, plan, client_config))["retrievalPlan"]

        def page_url_fn(p):
            return part_page_url(cfg["origin"], cfg["productPath"], p)

        tax = plan.get("taxonomyId")
        pool = product_limit + 45 if tax and plan.get("explicitProductCount") else product_limit + 28 if tax else product_limit + 6
        got = await _collect_ranked_commerce_hits(cfg, plan, client, timeout_ms, [] if tax else legacy)
        ranked, total = got["ranked"], got["totalMatches"]
        candidates = ranked[:pool]
        if not candidates:
            return []
        details = await _fetch_products_by_ids(cfg, [p["id"] for p in candidates], client, timeout_ms)
        await index_commerce_product_batch(details, page_url_fn)
        scored = sorted(((p, score_commerce_search_hit(p, plan["rawQuery"], plan) + score_parametric_product(p, plan["rawQuery"])
                          + _score_catalog_hit(p, (plan.get("searchTerms") or [""])[0])) for p in details), key=lambda x: -x[1])
        ql = plan["rawQuery"].lower()
        if test(r"\b5\s*v\b", ql) and test(r"\b(ldo|regulator|dropout)\b", ql):
            ldo = [x for x in scored if test(r"\b(ldo|low.?dropout|volt reg|1117|linear reg)\b", _parametric_blob(x[0]), "i")
                   and not test(r"\b(5962|military|xgafc|xcept|rad[\s-]?hard)\b", _parametric_blob(x[0]), "i")]
            if len(ldo) >= min(3, product_limit):
                scored = ldo
        details = [p for p, _ in scored]

        async def more_from(plan_over, slice_n, extra):
            exp = await _collect_ranked_commerce_hits(cfg, {**plan, **plan_over}, client, timeout_ms, extra)
            ids = [p["id"] for p in exp["ranked"][:slice_n] if not any(d.get("id") == p["id"] for d in details)]
            return await _fetch_products_by_ids(cfg, ids, client, timeout_ms) if ids else None

        if tax:
            before = len(details)
            details = filter_products_by_taxonomy(details, tax)
            if len(details) < product_limit:
                more = await more_from({"maxSearchPages": 4}, pool + 20, [])
                if more:
                    details = filter_products_by_taxonomy([*details, *more], tax)
            log.info("[Rochester taxonomy] taxonomyId=%s matched=%s scanned=%s required=%s", tax, len(details), before, product_limit)
            if not details:
                return []

        filter_plan = {**plan, "skipPriceFilter": True} if plan.get("needsLivePrice") else plan
        fq = plan.get("rawQuery") or query
        details = _apply_excluded(apply_catalog_hard_filters(details, filter_plan, fq), plan.get("excludePartKeys"))
        pc = parse_query_constraints(query, plan)
        if len(details) < product_limit and (pc.get("requirePackage") or pc.get("requireSurfaceMount")):
            details = await _collect_products_for_package_constraint(cfg, plan, query, client, timeout_ms, product_limit, filter_plan, details)

        ldo_q = extract_output_voltage_hint(plan["rawQuery"]) is not None and test(r"\b(ldo|regulator|dropout|linear regulator)\b", plan["rawQuery"], "i")

        def families():
            return len({catalog_family_key(p) or p.get("id") for p in details})

        if ldo_q and families() < product_limit:
            for term in (plan.get("searchTerms") or [])[:8]:
                exp = await _collect_ranked_commerce_hits(cfg, {**plan, "searchTerms": [term], "maxSearchPages": 1}, client, timeout_ms, [])
                ids = [p["id"] for p in exp["ranked"][:4] if not any(d.get("id") == p["id"] for d in details)]
                if not ids:
                    continue
                more = await _fetch_products_by_ids(cfg, ids, client, timeout_ms)
                details = diversify_catalog_products(apply_catalog_hard_filters([*details, *more], filter_plan, query), product_limit)
                if families() >= product_limit:
                    break

        if len(details) < product_limit:
            more = await more_from({"maxSearchPages": 5}, pool + 50, [] if tax else legacy)
            if more:
                merged = filter_products_by_taxonomy([*details, *more], tax) if tax else [*details, *more]
                merged = apply_catalog_hard_filters(merged, filter_plan, query)
                if len(merged) > len(details):
                    details = merged

        if plan.get("needsLivePrice") or plan.get("priceMaxUsd") is not None or plan.get("wantsSpecs") or retrieval_plan.get("needsPageSpecs"):
            price_pool = apply_catalog_hard_filters(details, {**plan, "stockOnly": True, "skipPriceFilter": True} if plan.get("stockOnly")
                                                    else {**plan, "skipPriceFilter": True}, query)
            price_pool = price_pool[:max(product_limit + 6, 12)]
            enriched = await enrich_crawled_products(price_pool, cfg=cfg, plan=plan, part_page_url_fn=page_url_fn,
                                                     manifest=get_rochester_crawl_manifest(), retrieval_plan=retrieval_plan)
            priced = await _pricing_then_filters(cfg, enriched, plan, query, client, timeout_ms)
            pool_ids = {p.get("id") for p in price_pool}
            details = _merge_unique([p for p in details if p.get("id") not in pool_ids], priced)

        if plan.get("stockOnly") and not plan.get("needsLivePrice"):
            details = apply_catalog_hard_filters(details, {**plan, "stockOnly": True}, query)
            if len(details) < product_limit:
                more = await more_from({"maxSearchPages": 5}, pool + 40, [] if tax else legacy)
                if more:
                    merged = filter_products_by_taxonomy([*details, *more], tax) if tax else [*details, *more]
                    merged = apply_catalog_hard_filters(merged, {**plan, "stockOnly": True}, query)
                    if merged:
                        details = merged

        if plan.get("explicitProductCount") or plan.get("preferInStock") or plan.get("parametricRegulator"):
            target = max(1, min(product_limit, 5))

            def satisfied():
                if plan.get("parametricRegulator"):
                    return len(details) >= target
                return sum(1 for p in details if is_catalog_product_in_stock(p)) >= product_limit

            if not satisfied():
                for term in list(dict.fromkeys(plan.get("searchTerms") or []))[:5]:
                    for page in range(14 if plan.get("parametricRegulator") else 12):
                        if satisfied():
                            break
                        products = (await _safe_meta(cfg, term, client, timeout_ms, page))["products"]
                        if not products:
                            break
                        ids = [p.get("id") for p in products if p.get("id") and not any(d.get("id") == p.get("id") for d in details)]
                        if not ids:
                            continue
                        more = await _fetch_products_by_ids(cfg, ids, client, timeout_ms)
                        if tax:
                            more = filter_products_by_taxonomy(more, tax)
                        more = apply_catalog_hard_filters(more, filter_plan, query)
                        if more:
                            details = _apply_excluded([*details, *more], plan.get("excludePartKeys"))
                    if satisfied():
                        break

        min_ma = extract_min_output_current_ma(plan.get("rawQuery") or query)
        if min_ma is not None and len(details) > 1:
            def k(p):
                g = product_output_current_ma(p)
                return (-(1 if g is not None and g >= min_ma else 0), -(g or 0))
            details = sorted(details, key=k)

        details = prioritize_catalog_products_for_display(details, limit=max(product_limit * 4, product_limit),
                                                          prefer_in_stock=bool(plan.get("preferInStock") or plan.get("explicitProductCount")))
        scan = min(max(product_limit + 55, 60), len(details)) if plan.get("priceMaxUsd") is not None else len(details)
        details = await _pricing_then_filters(cfg, details[:scan], plan, query, client, timeout_ms)
        details = await _expand_for_price_cap(cfg, plan, query, client, timeout_ms, details, product_limit)
        bias = plan.get("explicitProductCount") or plan.get("stockOnly") or plan.get("parametricRegulator") or plan.get("preferInStock")
        div_pool = details
        if bias:
            ins = [p for p in details if is_catalog_product_in_stock(p)]
            if ins:
                div_pool = ins
        details = diversify_catalog_products(div_pool, product_limit)
        details = prioritize_catalog_products_for_display(details, limit=product_limit, prefer_in_stock=True, in_stock_only_when_enough=bool(bias))
        details = _apply_excluded(details, plan.get("excludePartKeys"))
        details = await _pricing_then_filters(cfg, details, plan, query, client, timeout_ms)
        if not details:
            return []
        if tax:
            details = [p for p in details if product_matches_taxonomy(p, tax)]
        label = _normalize_parametric_search_term(query)[:40] or (plan.get("searchTerms") or ["catalogue"])[0]
        per_row_ds = not plan.get("isBrowseQuery") or plan.get("wantsSpecs") or len(details) <= 6
        rows = []
        for p in details:
            rs = to_search_results(p, field(p.get("fields") or {}, "ProductCode") or label, cfg["origin"], cfg["productPath"])
            rows += rs if per_row_ds else [r for r in rs if r["sourceType"] == "catalog"]
        _log_commerce_search_summary(plan, total, len(details), client_config)
        return rows

    if plan.get("stockOnly") or bypass_cache:
        return await run_search()
    return await catalog_cache.resolve(cache_key, run_search)


def reset_rochester_catalog_cache() -> None:
    catalog_cache.clear()

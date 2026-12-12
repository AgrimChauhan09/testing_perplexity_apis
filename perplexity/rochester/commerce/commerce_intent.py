"""Turns natural-language Rochester questions into commerce API search plans.

Port of server/commerce/rochesterCommerceIntent.js.
"""
from __future__ import annotations

import math

from ..catalog.catalog_filters import (build_discrete_switch_commerce_search_terms, build_linear_regulator_commerce_search_terms,
                                       extract_output_voltage_hint)
from ..catalog.taxonomy import (apply_taxonomy_to_commerce_plan, build_taxonomy_commerce_search_terms, detect_taxonomy_intent,
                                is_power_management_subcategory)
from ..intent.product_memory import is_prior_product_list_follow_up
from ..shared.part_numbers import (extract_part_candidates, extract_requested_catalog_part, normalize_part_key,
                                   sanitize_part_typography)
from ..util.js import is_finite, num
from ..util.jsre import match_all, replace, rx, search, test


def _parse_max_unit_price_usd(query: str = ""):
    m = search(r"\b(?:under|below|less than|priced under)\s+\$?\s*(\d+(?:\.\d+)?)", str(query or ""), "i")
    return num(m.group(1)) if m else None


SKIP_CATALOG_TOKENS = {"tls360"}


def _catalog_part_from_query(query: str = "") -> str:
    return next((t for t in extract_part_candidates(query, max=4)
                 if len(normalize_part_key(t)) >= 8 and normalize_part_key(t) not in SKIP_CATALOG_TOKENS), "")


COUNT_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10}

MANUFACTURER_HINTS = [
    {"re": rx(r"\btexas\s+instruments\b|\b(?:^|\s)ti(?:\s|$)", "i"), "search": "Texas Instruments", "key": "ti"},
    {"re": rx(r"\brenesas\b", "i"), "search": "Renesas", "key": "renesas"},
    {"re": rx(r"\banalog\s+devices\b|\b(?:^|\s)adi(?:\s|$)", "i"), "search": "Analog Devices", "key": "adi"},
    {"re": rx(r"\bfairchild\b", "i"), "search": "Fairchild", "key": "fairchild"},
    {"re": rx(r"\bstmicro\b|\bst\s+micro\b", "i"), "search": "STMicroelectronics", "key": "stm"},
    {"re": rx(r"\bnxp\b", "i"), "search": "NXP", "key": "nxp"},
    {"re": rx(r"\bmicrochip\b", "i"), "search": "Microchip", "key": "microchip"},
    {"re": rx(r"\binfineon\b", "i"), "search": "Infineon", "key": "infineon"},
    {"re": rx(r"\bon\s*semi\b|\bonsemi\b", "i"), "search": "onsemi", "key": "onsemi"},
]

TECHNOLOGY_FALLBACK_TERMS = [
    (r"\b(timer|555|oscillator|clock)\b", "timer"),
    (r"\b(ldo|regulator|volt(?:age)?\s+reg)\b", "voltage regulator"),
    (r"\b(mosfet|fet|transistor)\b", "mosfet"),
    (r"\b(memory|sram|dram|flash|eeprom)\b", "memory"),
    (r"\b(mcu|microcontroller|processor)\b", "microcontroller"),
    (r"\b(sensor|adc|dac)\b", "sensor"),
    (r"\b(operational amplifiers?|op[- ]?amps?)\b", "operational amplifier"),
    (r"\b(diode|rectifier)\b", "diode"),
    (r"\b(connector|relay|switch)\b", "connector"),
]

BROWSE_RE = rx(r"\b(products?|parts?|catalog(?:ue)?|skus?|opns?|components?|semiconductors?|inventory|line[\s-]?card)\b", "i")

PRODUCT_COUNT_TOKEN = r"(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)"
PRODUCT_COUNT_NOUNS = r"(?:products?|parts?|items?|skus?|opns?|options?|examples?|suggestions?|regulators?|converters?|ics?|op[- ]?amps?)"
_ADJACENT_RE = rx(rf"\b{PRODUCT_COUNT_TOKEN}\s+(?:different\s+)?{PRODUCT_COUNT_NOUNS}\b", "i")
_LOOSE_RE = rx(rf"\b{PRODUCT_COUNT_TOKEN}\b[\s\S]{{0,120}}?\b(?:different\s+)?{PRODUCT_COUNT_NOUNS}\b", "gi")
_MORE_RE = rx(rf"\b{PRODUCT_COUNT_TOKEN}\s+more\b", "i")
_NOUN_END_RE = rx(f"{PRODUCT_COUNT_NOUNS}$", "i")


def _normalize_parametric_search_term(query: str = "") -> str:
    s = replace(str(query), r"\bsurface[- ]?mount(?:ed)?\b", "SMD", "gi")
    s = replace(s, r"\blow[- ]?drop[- ]?out\b", "LDO", "gi")
    return replace(s, r"\s+", " ", "g").strip()[:120]


def _strip_boilerplate(query: str = "") -> str:
    s = str(query)
    for p in (r"\brochester(\s+electronics)?\b", r"\brocelec\.com\b", r"\b(on your (site|website)|from your (site|catalog(?:ue)?))\b",
              r"\b(show me|give me|tell me|list|find|search for|looking for|i need|can you|please)\b",
              r"\b(any|some|few|random|example|sample)\b"):
        s = replace(s, p, " ", "gi")
    s = _LOOSE_RE.sub(" ", s)
    s = replace(s, r"\bof\s+(them|yours)\b", " ", "gi")
    return replace(s, r"\s+", " ", "g").strip()


def _parse_count_token(token) -> int:
    raw = str(token or "").lower()
    if test(r"^\d+$", raw):
        return min(20, max(1, int(raw)))
    return min(20, COUNT_WORDS.get(raw) or 5)


def _count_token_is_output_voltage(query, token, match_index=0) -> bool:
    t = str(token or "")
    if not test(r"^\d{1,2}$", t):
        return False
    q = str(query or "")
    idx = match_index if match_index >= 0 else (search(rf"\b{t}\b", q).start() if search(rf"\b{t}\b", q) else -1)
    if idx < 0:
        return False
    return test(rf"^{t}\.\d+\s*v\b", q[idx:].strip(), "i")


MEASUREMENT_UNIT_RE = rx(r"^(?:[.,]\d|\s*(?:[-–]|to)\s*\d|\s*(?:k|m|µ|u|n|p|g)?(?:v|a|w|hz|bps|sps|s|Ω|ohms?|db|bits?|lsbs?|bytes?|°|%|c\b|f\b|x\b)(?![a-z]))", "i")


def _token_index(q, token, match_index) -> int:
    return q.lower().find(str(token or "").lower(), match_index) if match_index >= 0 else -1


def _count_token_is_measurement(query, token, match_index=-1) -> bool:
    q, t = str(query or ""), str(token or "")
    idx = _token_index(q, t, match_index)
    if idx < 0:
        return False
    if test(r"[\d.,\-–=±×]\s*$", q[max(0, idx - 2):idx]):
        return True
    return bool(MEASUREMENT_UNIT_RE.search(q[idx + len(t):]))


def _noun_is_compound(query, m) -> bool:
    end = m.end()
    return test(r"^-[a-z]", str(query or "")[end:end + 2], "i")


def _count_token_is_index_label(query, token, match_index=-1) -> bool:
    q = str(query or "")
    idx = _token_index(q, token, match_index)
    if idx < 0:
        return False
    return test(r"\b(?:pins?|pin\s*(?:no\.?|number|#)|#|no\.|figures?|fig\.?|tables?|equations?|eq\.?|sections?|steps?|pages?|p\.|channels?|ch\.?|rev\.?|revision|turns?|options?|cases?|modes?|bits?|bytes?|registers?|address(?:es)?)\s*$",
                q[max(0, idx - 24):idx], "i")


def _noun_is_singular_reference(query, m) -> bool:
    q = str(query or "")
    nm = _NOUN_END_RE.search(m.group(0))
    rel = nm.start() if nm else -1
    noun_start = m.start() + rel
    if noun_start < m.start():
        return False
    return test(r"\b(?:this|that|the|same|my|our|your|its)\s+(?:same\s+)?$", q[max(0, noun_start - 16):noun_start], "i")


def _valid_count_match(q, m) -> bool:
    return bool(m) and not _count_token_is_output_voltage(q, m.group(1), m.start()) and not _count_token_is_measurement(q, m.group(1), m.start()) \
        and not _count_token_is_index_label(q, m.group(1), m.start()) and not _noun_is_compound(q, m) and not _noun_is_singular_reference(q, m)


def product_list_count_from_query(query: str = ""):
    """Detects "Find 3 Rochester Electronics products …" list counts. Returns {count, explicit} or None."""
    q = str(query or "")
    adj = _ADJACENT_RE.search(q)
    if _valid_count_match(q, adj):
        return {"count": _parse_count_token(adj.group(1)), "explicit": True}
    for loose in _LOOSE_RE.finditer(q):
        if _valid_count_match(q, loose):
            return {"count": _parse_count_token(loose.group(1)), "explicit": True}
    if test(r"\b(a few|several)\s+(products?|parts?)\b", q, "i"):
        return {"count": 5, "explicit": True}
    if test(r"\bsome\s+(products?|parts?|examples?)\b", q, "i"):
        return {"count": 6, "explicit": True}
    more = _MORE_RE.search(q)
    if more:
        return {"count": _parse_count_token(more.group(1)), "explicit": True}
    return None


def parse_desired_product_count(query: str = "", default_count: int = 10) -> int:
    hit = product_list_count_from_query(query)
    return hit["count"] if hit else min(20, max(1, default_count))


def extract_manufacturer_hint(query: str = ""):
    q = str(query or "")
    hits = [r for r in MANUFACTURER_HINTS if r["re"].search(q)]
    if not hits:
        return None
    h = sorted(hits, key=lambda r: -len(r["search"]))[0]
    return {"search": h["search"], "key": h["key"]}


def _technology_fallback_term(query: str = "") -> str:
    return next((term for p, term in TECHNOLOGY_FALLBACK_TERMS if test(p, str(query or ""), "i")), "")


def is_rochester_browse_query(query: str = "") -> bool:
    q = str(query or "").strip()
    if not q or _catalog_part_from_query(q):
        return False
    if test(r"\b(this|that|the)\s+product\b", q, "i") and test(r"\b(rohs|lead[- ]?free|package|stock|price|datasheet|spec|compliant|eccn|hts)\b", q, "i"):
        return False
    return (bool(BROWSE_RE.search(q)) or test(r"\b(what do you (sell|carry|stock)|recommend|suggest)\b", q, "i")
            or test(r"\bgive\s+(?:me\s+)?\d{1,2}\s+(?:different\s+)?(?:products?|parts?|items?)\b", q, "i"))


DISCOVERY_PRONOUN_RE = rx(r"\b(it|its|it's|this part|that part|the same part|what about it|that same)\b", "i")


def is_rochester_catalog_discovery_turn(query: str = "") -> bool:
    q = str(query or "").strip()
    if not q or is_prior_product_list_follow_up(q) or DISCOVERY_PRONOUN_RE.search(q):
        return False
    if test(r"\b(this|that)\s+product\b", q, "i") and test(r"\b(rohs|lead[- ]?free|package|datasheet|spec|compliant|stock|price)\b", q, "i"):
        return False
    if test(r"\bany\b", q, "i") and test(r"\bfrom\b", q, "i") and len(q) < 100:
        return False
    named = extract_requested_catalog_part(q) or (extract_part_candidates(sanitize_part_typography(q), max=1) or [""])[0]
    explicit = product_list_count_from_query(q)
    if named and len(normalize_part_key(named)) >= 4:
        if not (explicit and explicit.get("explicit")) and test(r"\b(spec|specs|specification|datasheet|stock|availability|package|category|manufacturer|rohs|price)\b", q, "i"):
            return False
    if is_rochester_browse_query(q):
        return True
    plan = plan_rochester_commerce_search(q)
    if plan.get("explicitProductCount") or plan.get("isBrowseQuery"):
        return True
    tech = _technology_fallback_term(q)
    if tech and test(r"\b(show|list|give|find|options?|recommend|suggest|need|looking)\b", q, "i"):
        return True
    if build_linear_regulator_commerce_search_terms(q):
        return True
    return test(r"\b(start (a )?new search|different (parts?|products?)|another (part|product)|new topic)\b", q, "i")


def build_commerce_search_terms(query: str = "") -> list[str]:
    q = str(query or "").strip()
    if not q:
        return ["semiconductor"]
    terms: dict[str, None] = {}

    def add(t):
        terms.setdefault(t, None)

    full = _catalog_part_from_query(q)
    if full:
        add(full)
    for tok in extract_part_candidates(q, max=4):
        if len(normalize_part_key(tok)) >= 4:
            add(tok)
    mfr = extract_manufacturer_hint(q)
    tech = _technology_fallback_term(q)
    ldo = build_linear_regulator_commerce_search_terms(q)
    if ldo:
        for t in ldo:
            add(t)
        if test(r"\b(surface[- ]?mount|smd)\b", q, "i"):
            v = extract_output_voltage_hint(q)
            from ..util.js import num_str
            add(f"LDO {num_str(v)}V SMD" if v is not None else "LDO SMD")
    if mfr and mfr.get("search") and tech:
        add(f"{mfr['search']} {tech}")
        add(mfr["search"])
    else:
        if mfr and mfr.get("search"):
            add(mfr["search"])
        if tech:
            add(tech)
    compact = replace(_normalize_parametric_search_term(_strip_boilerplate(q)), r"\b(in stock|in-stock|stock|inventory|available|availability)\b", " ", "gi")
    compact = replace(compact, r"\s+", " ", "g").strip()
    if len(compact) >= 4 and not (mfr and tech):
        add(compact)
    if len(compact) >= 8:
        shorter = replace(replace(compact, r"\b(with|that|have|has|and|for|the|are|any)\b", " ", "gi"), r"\s+", " ", "g").strip()
        if len(shorter) >= 5 and shorter != compact:
            add(shorter)
    if not terms or is_rochester_browse_query(q):
        if tech:
            add(tech)
        elif mfr and mfr.get("search"):
            add(mfr["search"])
        else:
            add("IC")
    return [t for t in terms if len(t) >= 3 and not test(r"^(from|the|and|for|with|your|any)$", t.strip(), "i")][:5]


def plan_rochester_commerce_search(query: str = "", max_results: int | None = None, catalog_continuation=None) -> dict:
    cont = catalog_continuation or None
    raw = str((cont or {}).get("baseUserQuery") or query or "").strip()
    max_results = 10 if max_results is None else max_results
    list_count = {"count": cont["count"], "explicit": True} if cont else product_list_count_from_query(raw)
    explicit = bool(list_count)
    desired = (cont or {}).get("count") if cont and cont.get("count") is not None else (
        list_count["count"] if list_count else parse_desired_product_count(raw, max_results))
    prefer_in_stock = explicit or test(r"\b(in stock|in-stock|available|availability|inventory|on hand|stock level|how many|qty|quantity)\b", raw, "i")
    stock_only = (test(r"\b(only\s+in[- ]?stock|in[- ]?stock only)\b", raw, "i")
                  or test(r"\b(show|list|find)\s+(?:me\s+)?(?:only\s+)?in[- ]?stock\b", raw, "i")
                  or (test(r"\bin[- ]?stock\b", raw, "i")
                      and (explicit or test(r"\b(products?|parts?|skus?)\b", raw, "i") or test(r"\bpower[-\s]+management\b", raw, "i")
                           or test(r"\b(voltage supervisors?|battery[-\s]*management|op[- ]?amps?)\b", raw, "i")
                           or _parse_max_unit_price_usd(raw) is not None)))
    mfr = extract_manufacturer_hint(raw)
    terms = build_commerce_search_terms(raw)
    reg_terms = build_linear_regulator_commerce_search_terms(raw)
    if reg_terms:
        terms = reg_terms
    else:
        sw = build_discrete_switch_commerce_search_terms(raw)
        if sw:
            terms = sw
    is_browse = is_rochester_browse_query(raw)
    wants_specs = test(r"\b(spec|specs|specification|datasheet|pdf|detail|parameters?|electrical)\b", raw, "i")
    wants_cmp = test(r"\b(compare|versus|vs\.?|difference|better)\b", raw, "i")
    price_max = _parse_max_unit_price_usd(raw)
    pages = 2 if desired > 12 else 1
    if price_max is not None and price_max <= 10:
        tax = detect_taxonomy_intent(raw)
        terms = build_taxonomy_commerce_search_terms(tax, raw, mfr) if tax else ["diode", "transistor", "resistor", "capacitor"]
        pages = 4
    plan = apply_taxonomy_to_commerce_plan(raw, {
        "rawQuery": raw, "searchTerms": terms, "desiredProductCount": desired, "explicitProductCount": explicit,
        "preferInStock": prefer_in_stock, "stockOnly": stock_only, "manufacturerHint": mfr, "isBrowseQuery": is_browse,
        "wantsSpecs": wants_specs, "wantsComparison": wants_cmp, "maxSearchPages": pages, "needsLivePrice": price_max is not None,
        "priceMaxUsd": price_max, "priceFilterSoft": price_max is not None,
    })
    if plan.get("taxonomyId") == "mosfet":
        sw = build_discrete_switch_commerce_search_terms(raw) or []
        if sw:
            plan = {**plan, "searchTerms": list(dict.fromkeys([*sw, *(plan.get("searchTerms") or [])]))[:6]}
    if plan.get("taxonomyId") and mfr:
        plan = {**plan, "searchTerms": build_taxonomy_commerce_search_terms(plan["taxonomyId"], raw, mfr),
                "maxSearchPages": max(plan.get("maxSearchPages") or 1, 4)}
    if cont and cont.get("excludePartKeys"):
        plan = {**plan, "excludePartKeys": list(cont["excludePartKeys"]), "listContinuation": True,
                "continuationUserQuery": str(query or "").strip()}
    if reg_terms and test(r"\b(find|show|list|give|need|looking|recommend|suggest)\b", raw, "i"):
        plan = {**plan, "parametricRegulator": True, "preferInStock": True, "maxSearchPages": max(plan.get("maxSearchPages") or 1, 10)}
    if plan.get("isBrowseQuery") or plan.get("explicitProductCount") or test(r"\b(find|show|list|give me|recommend)\b", raw, "i"):
        plan = {**plan, "preferInStock": True}
    return plan


def _field_text(fields, key) -> str:
    raw = (fields or {}).get(key)
    if raw is None:
        return ""
    if isinstance(raw, dict) and "value" in raw:
        v = raw.get("value")
        return str("" if v is None else v).strip()
    return str(raw).strip()


def score_commerce_search_hit(product, query: str = "", plan=None) -> float:
    plan = plan or {}
    fields = (product or {}).get("fields") or {}
    blob = f"{(product or {}).get('name') or ''} {_field_text(fields, 'ProductCode')} {_field_text(fields, 'Description')} {_field_text(fields, 'TechnologyCategory__c')}".lower()
    q = str(query or "").lower()
    score = 0.0
    for tok in extract_part_candidates(query, max=3):
        if normalize_part_key(tok) in blob:
            score += 14
    mh = plan.get("manufacturerHint")
    if mh:
        vendor = _field_text(fields, "Vendor_Reference_Code__c").lower()
        seo = _field_text(fields, "SEOTitle__c").lower()
        mfg = _field_text(fields, "Manufacturer__c").lower()
        hint = mh.get("key") or str(mh.get("search") or "").lower()
        score += 22 if (vendor == "ti" or hint in vendor or hint in seo or hint in mfg) else -12
    stocking = _field_text(fields, "StockingOptions__c")
    inv = num(_field_text(fields, "TotalInventory__c") or "0")
    if plan.get("preferInStock") or plan.get("stockOnly"):
        if test(r"in stock", stocking, "i"):
            score += 18
        elif plan.get("stockOnly"):
            score -= 80
        else:
            score -= 6
        if is_finite(inv) and inv > 0:
            score += min(10, math.log10(inv + 1) * 3)
    if test(r"\b(ldo|regulator)\b", q) and test(r"\b(regulator|ldo|volt)\b", blob):
        score += 10
    if test(r"\b(timer|555)\b", q) and test(r"\b(timer|555)\b", blob):
        score += 10
    if plan.get("taxonomyId") == "power_management":
        score += 35 if is_power_management_subcategory(_field_text(fields, "TechnologySubcategory__c")) else -40
        if test(r"\bfuse\b", _field_text(fields, "Description"), "i"):
            score -= 50
    if plan.get("taxonomyId") == "switching_regulator":
        b2 = f"{_field_text(fields, 'TechnologyGroup__c')} {_field_text(fields, 'Description')}".lower()
        if test(r"\b(ldo|linear reg)\b", b2, "i"):
            score -= 50
        elif test(r"\b(switch|buck|boost|dc-dc|converter)\b", b2, "i"):
            score += 30
        else:
            score -= 20
    if len(_field_text(fields, "Description")) > 10:
        score += 1
    return score

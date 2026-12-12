"""Hard filters, parametric constraints and diversity for Rochester commerce catalogue rows.

Port of server/catalog/rochesterCatalogFilters.js.
"""
from __future__ import annotations

import json
import logging
import math

from ..shared.part_numbers import extract_part_candidates
from ..util.js import is_finite, num, num_str, to_locale_en
from ..util.jsre import match_all, replace, rx, search, test
from .catalog_extract import (catalog_family_key, dedupe_catalog_search_results, diversify_catalog_by_family,  # noqa: F401
                              read_catalog_field)
from .taxonomy import is_ldo_technology_group, product_matches_taxonomy

log = logging.getLogger("rochester.catalog_filters")

SURFACE_MOUNT_RE = rx(r"\b(smd|surface[- ]?mount|soic|sot[- ]?\d|wson|dfn|qfn|msop|tssop|vson|x2son|wlcsp|bga|lqfp|tqfp|son\b)", "i")
THROUGH_HOLE_RE = rx(r"\b(dip|pdip|to-?\d{2,3}|through[- ]?hole|tht)\b", "i")


def _extract_manufacturer_hint(q):
    from ..commerce.commerce_intent import extract_manufacturer_hint
    return extract_manufacturer_hint(q)


def _f(product):
    return (product or {}).get("fields") or {}


def _inv(fields) -> float:
    return num(read_catalog_field(fields, "TotalInventory__c") or "0")


def parse_stock_status(fields=None) -> str:
    fields = fields or {}
    stocking = read_catalog_field(fields, "StockingOptions__c")
    inv = _inv(fields)
    has_inv = is_finite(inv) and inv > 0
    if test(r"in stock", stocking, "i"):
        return "In Stock"
    if test(r"out of stock", stocking, "i"):
        return "Out of Stock"
    if has_inv:
        return "In Stock"
    return stocking or "Unknown"


def format_catalog_stock_status(fields=None, sellable_units=None) -> str:
    fields = fields or {}
    if isinstance(sellable_units, (int, float)) and is_finite(sellable_units):
        return f"In Stock ({to_locale_en(sellable_units)})" if sellable_units > 0 else "Out of Stock"
    inv = _inv(fields)
    stocking = read_catalog_field(fields, "StockingOptions__c")
    if test(r"out of stock", stocking, "i"):
        return "Out of Stock"
    if is_finite(inv) and inv > 0:
        return f"In Stock ({to_locale_en(inv)})"
    return parse_stock_status(fields)


def is_catalog_product_in_stock(product) -> bool:
    fields = _f(product)
    sellable = (product or {}).get("_sellableStockUnits")
    if sellable is not None and is_finite(num(sellable)):
        return num(sellable) > 0
    if test(r"out of stock", read_catalog_field(fields, "StockingOptions__c"), "i"):
        return False
    if parse_stock_status(fields) == "In Stock":
        return True
    inv = _inv(fields)
    return is_finite(inv) and inv > 0


def manufacturer_matches_hint(product, hint) -> bool:
    if not hint:
        return True
    fields = _f(product)
    blob = f"{read_catalog_field(fields, 'Manufacturer__c')} {read_catalog_field(fields, 'Vendor_Reference_Code__c')} {read_catalog_field(fields, 'SEOTitle__c')}".lower()
    key = str(hint.get("key") or hint.get("search") or "").lower()
    srch = str(hint.get("search") or "").lower()
    if key and key in blob:
        return True
    if srch and srch in blob:
        return True
    if key == "ti" and (test(r"\btexas instruments\b", blob) or test(r"\bvendor.*\bti\b", blob)):
        return True
    if key == "onsemi" and (test(r"\bon\s*semi\b", blob) or test(r"\bons;", blob) or "onsemi" in blob):
        return True
    return False


def parse_max_unit_price_usd(query: str = ""):
    m = search(r"\b(?:under|below|less than|priced under)\s+\$?\s*(\d+(?:\.\d+)?)", str(query or ""), "i")
    return num(m.group(1)) if m else None


def product_unit_price_usd(product):
    p = (product or {}).get("_guestUnitPriceUsd")
    if p is not None and is_finite(p):
        return p
    fields = _f(product)
    for key in ("UnitPrice__c", "ListPrice__c", "Price__c", "Unit_Price__c"):
        n = num(replace(str(read_catalog_field(fields, key)), r"[^0-9.]", "", "g"))
        if is_finite(n) and n > 0:
            return n
    return None


def product_matches_package_type(product, required: str = "") -> bool:
    pkg = str(required or "").strip().lower()
    if not pkg:
        return True
    fields = _f(product)
    blob = " ".join(read_catalog_field(fields, k) for k in ("PackageType__c", "Description", "ProductCode", "PackagingType__c")).lower()
    if pkg in blob:
        return True
    return pkg == "soic" and test(r"\bsoic\d*\b", blob, "i")


def infer_regulator_type(product) -> str:
    fields = _f(product)
    grp = read_catalog_field(fields, "TechnologyGroup__c")
    blob = f"{grp} {read_catalog_field(fields, 'Description')} {read_catalog_field(fields, 'ProductCode')}".lower()
    if is_ldo_technology_group(grp) or test(r"\b(ldo|linear reg|low.?dropout)\b", blob, "i"):
        return "LDO"
    if test(r"1117|2985|2940|1086|lp2985|tps7a|adp3339|tps777", blob, "i"):
        return "LDO"
    if test(r"\b(lm26\d{2}|lm2596|simple switcher)\b", blob, "i"):
        return "switching"
    if test(r"\b(switching|dc-dc|dc\/dc|buck|boost|buck-boost|flyback|step[- ]down)\b", blob, "i"):
        return "switching"
    if test(r"\b(charge pump)\b", blob, "i"):
        return "charge pump"
    return "unknown"


def _ok_v(s):
    n = num(s)
    return n if is_finite(n) and 0 < n <= 48 else None


_RATING_BEFORE = rx(r"\b(?:rated|rating|ratings|abs(?:olute)?[- ]?max(?:imum)?|max(?:imum)?|withstands?|tolerates?|tolerant|survives?|up to|limit(?:ed)?|breakdown)\b[^.?!,;]{0,20}$", "i")
_RATING_AFTER = rx(r"^\s*(?:abs(?:olute)?[- ]?max|max(?:imum)?\b|rating|tolerant|withstand)", "i")
_SOURCE_BEFORE = rx(r"(?:\b(?:from|powered by|fed by|v\s?(?:in|cc|dd|bat|bus|s|supply|control|ctrl)\w*|input|supply)\b[^.?!,;]{0,20}|\b(?:v\s?(?:in|cc|dd|bat|bus|s|supply|control|ctrl)\w*)\s*(?:=|:)\s*)$", "i")
_SOURCE_AFTER = rx(r"^\s*(?:\w+\s+){0,2}?(?:input|supply|rail|adapter|battery|cell|source|bus|mains)\b", "i")
_INPUT_LABEL = rx(r"\b(?:v\s?(?:in|cc|dd|control|ctrl|bat|bus|s|supply)\w*|input|supply|control)\s*(?:=|:|of|at)?\s*$", "i")


def extract_output_voltage_hint(text: str = ""):
    """Output voltage for regulator parametric queries (not Vin when the user says "from a 5 V input")."""
    q = str(text or "")
    labelled = (search(r"\b(\d+(?:\.\d+)?)\s*v\s+(?:out(?:put)?)\b", q, "i")
                or search(r"\b(?:v\s?out|output(?:\s+voltage)?)\s*(?:=|:|of|at|is)?\s*(\d+(?:\.\d+)?)\s*v\b", q, "i"))
    conversion = search(r"\b\d+(?:\.\d+)?\s*v\s*(?:to|->|→)\s*(\d+(?:\.\d+)?)\s*v\b", q, "i")
    if not labelled and conversion:
        n = _ok_v(conversion.group(1))
        if n is not None:
            return n
    if labelled:
        n = _ok_v(labelled.group(1))
        if n is not None:
            return n
    before = search(r"\b(\d+(?:\.\d+)?)\s*v\b[\s\S]{0,64}?\b(linear|ldo|low[- ]?dropout|regulator)\b", q, "i")
    if before:
        n = _ok_v(before.group(1))
        if n is not None:
            return n
    volts = []
    for m in match_all(r"\b(\d+(?:\.\d+)?)\s*v\b", q, "gi"):
        pre40 = q[max(0, m.start() - 40):m.start()]
        if (_RATING_BEFORE.search(pre40) or _RATING_AFTER.search(q[m.end():m.end() + 24])
                or _SOURCE_BEFORE.search(pre40) or _SOURCE_AFTER.search(q[m.end():m.end() + 32])):
            continue
        volts.append(m)
    if len(volts) >= 2 and test(r"\b(from|input|vin|supply)\b", q, "i"):
        n = _ok_v(volts[0].group(1))
        if n is not None:
            return n
    unlabelled = [m for m in volts if not _INPUT_LABEL.search(q[max(0, m.start() - 16):m.start()])]
    if volts and not unlabelled:
        return None
    if unlabelled:
        return _ok_v(unlabelled[0].group(1))
    return None


def _v_label(v) -> str:
    return replace(num_str(v), r"\.0$", "", "")


def build_linear_regulator_commerce_search_terms(query: str = ""):
    q = str(query or "").strip()
    if not test(r"\b(ldo|linear regulator|low[- ]?dropout)\b", q, "i") and not test(r"\b(linear)\b[\s\S]{0,24}\bregulator\b", q, "i"):
        return None
    out_v = extract_output_voltage_hint(q)
    if out_v is None:
        return ["LDO", "linear regulator", "voltage regulator"]
    v = _v_label(out_v)
    return [f"{v}V LDO", f"linear regulator {v}V", f"IC VOLT REG {v}V", f"fixed voltage regulator {v}V"]


def extract_min_output_current_ma(query: str = ""):
    q = str(query or "")
    m = search(r"\b(?:at least|minimum|min\.?|>=)\s*(\d+(?:\.\d+)?)\s*(ma|a)\b", q, "i") or search(r"\b(\d+(?:\.\d+)?)\s*(ma|a)\b", q, "i")
    if not m:
        return None
    n = num(m.group(1))
    if not is_finite(n) or n <= 0:
        return None
    return n * 1000 if str(m.group(2) or "ma").lower() == "a" else n


def product_output_current_ma(product):
    fields = _f(product)
    blob = f"{read_catalog_field(fields, 'Description')} {read_catalog_field(fields, 'ProductCode')}"
    ma = search(r"\b(\d+(?:\.\d+)?)\s*ma\b", blob, "i")
    if ma:
        return num(ma.group(1))
    a = search(r"\b(\d+(?:\.\d+)?)\s*a\b", blob, "i")
    if a:
        n = num(a.group(1))
        if 0 < n < 50:
            return n * 1000
    return None


FIXED_OUTPUT_TENTHS = {"12": 1.2, "15": 1.5, "18": 1.8, "25": 2.5, "27": 2.7, "28": 2.8, "30": 3.0, "33": 3.3, "36": 3.6, "50": 5.0}


def _decode_fixed_output_volts_from_opn(code: str = ""):
    c = str(code or "").upper()
    if not c or test(r"\bADJ\b", c) or test(r"[-/]ADJ(?:[-/]|$)", c):
        return None
    dec = search(r"[-/](\d+\.\d+)(?:[-/A-Z]|$)", c)
    if dec:
        n = num(dec.group(1))
        if 0.8 <= n <= 48:
            return n
    dash = search(r"[-/](\d{2})(?:[-/A-Z]|$)", c)
    if dash and dash.group(1) in FIXED_OUTPUT_TENTHS:
        return FIXED_OUTPUT_TENTHS[dash.group(1)]
    before = list(match_all(r"(\d{2})(?=[A-Z]{2,})", c, "g"))
    if before and before[-1].group(1) in FIXED_OUTPUT_TENTHS:
        return FIXED_OUTPUT_TENTHS[before[-1].group(1)]
    return None


def product_output_voltage_volts(product):
    fields = _f(product)
    code = read_catalog_field(fields, "ProductCode")
    blob = f"{code} {read_catalog_field(fields, 'Description')}"
    if test(r"1117-50|1117-5\.0|1117-5\b|lp2985-50|nCP1117-5", code, "i"):
        return 5
    if test(r"1117-33|lp2951.*3\.3|adm\d+.*3\.3|lp\d+.*3\.3", code, "i"):
        return 3.3
    from_opn = _decode_fixed_output_volts_from_opn(code)
    if from_opn is not None:
        return from_opn
    ex = search(r"\b(\d+(?:\.\d+)?)\s*[- ]?v(?:olt)?s?\b", blob, "i")
    if ex:
        return num(ex.group(1))
    suf = search(r"(?:^|[-_])(\d{1,2}(?:\.\d+)?)(?:[A-Z]{0,4})?$", code, "i")
    if suf:
        n = num(suf.group(1))
        if 1 <= n <= 48:
            return n
    dash = search(r"-(\d+(?:\.\d+)?)(?:[A-Z]|$)", code, "i")
    if dash:
        n = num(dash.group(1))
        if n == 50 and test(r"1117", code, "i"):
            return 5
        if 1 <= n <= 48:
            return n
    return None


def voltage_matches(required_v, product) -> bool:
    if required_v is None or not is_finite(required_v):
        return True
    got = product_output_voltage_volts(product)
    return got is not None and abs(got - required_v) < 0.26


def product_is_surface_mount(product) -> bool:
    fields = _f(product)
    pkg = f"{read_catalog_field(fields, 'PackageType__c')} {read_catalog_field(fields, 'Description')} {read_catalog_field(fields, 'PackagingType__c')}"
    if THROUGH_HOLE_RE.search(pkg):
        return False
    if SURFACE_MOUNT_RE.search(pkg) or test(r"\b(wson|son|dfn|qfn|sot|soic|msop|tssop|wlcsp|bga|csp)\b", pkg, "i"):
        return True
    return test(r"\b(dcy|dcyg|dcyr|drl|dbv|drv|dck|dse|d)\b", pkg, "i")


def _first_defined(row, keys):
    for k in keys:
        v = row.get(k)
        if v is not None:
            return v
    return None


def normalize_rochester_price_tiers(raw_tiers=None) -> list[dict]:
    by_min: dict[float, dict] = {}
    for row in raw_tiers if isinstance(raw_tiers, list) else []:
        if not isinstance(row, dict):
            continue
        mn = num(_first_defined(row, ("minimumQuantity", "minQuantity", "lowerBound", "quantity", "breakQuantity", "startQuantity", "qty")))
        pr_raw = _first_defined(row, ("tierUnitPrice", "unitPrice", "price", "amount", "value"))
        price = num(replace(str(pr_raw if pr_raw is not None else ""), r"[^0-9.]", "", "g"))
        mx_raw = _first_defined(row, ("maximumQuantity", "maxQuantity", "endQuantity", "maxQty", "upperBound"))
        mx = None if mx_raw is None or mx_raw == "" else num(replace(str(mx_raw), r"[^0-9.]", "", "g"))
        if mx is None or not is_finite(mx) or mx >= 1_000_000_000:
            mx = None
        if not is_finite(mn) or mn < 1 or not is_finite(price) or price <= 0:
            continue
        by_min[mn] = {"minQuantity": mn, "maxQuantity": mx if mx is not None and mx >= mn else None, "unitPrice": price}
    return sorted(by_min.values(), key=lambda t: t["minQuantity"])


def _collect_price_tier_arrays(value, out=None, depth=0):
    out = [] if out is None else out
    if not value or depth > 4:
        return out
    if isinstance(value, list):
        for item in value:
            _collect_price_tier_arrays(item, out, depth + 1)
        return out
    if not isinstance(value, dict):
        return out
    for key, child in value.items():
        if isinstance(child, list) and test(r"tier|break|price", key, "i"):
            out.extend(child)
        elif child and isinstance(child, (dict, list)):
            _collect_price_tier_arrays(child, out, depth + 1)
    return out


def resolve_guest_pricing_tiers(pricing_row=None) -> list[dict]:
    pricing_row = pricing_row or {}
    raw = _collect_price_tier_arrays(pricing_row)
    b = pricing_row.get("unitPrice")
    if b is None:
        b = pricing_row.get("lowestUnitPrice")
    base = num(replace(str(b if b is not None else ""), r"[^0-9.]", "", "g"))
    if not raw or not is_finite(base) or base <= 0:
        return normalize_rochester_price_tiers(raw)
    refined = []
    for tier in raw:
        if not isinstance(tier, dict):
            continue
        tv = tier.get("tierUnitPrice")
        if tv is None:
            tv = tier.get("unitPrice")
        rounded = num(replace(str(tv if tv is not None else ""), r"[^0-9.]", "", "g"))
        adj = num(tier.get("adjustmentValue"))
        unit = rounded
        if is_finite(rounded) and rounded > 0:
            unit = rounded
        elif tier.get("adjustmentType") == "PercentageBasedAdjustment" and is_finite(adj) and 0 <= adj < 100:
            computed = base * (1 - adj / 100)
            if is_finite(computed) and computed > 0:
                unit = computed
        elif not is_finite(unit) or unit <= 0:
            unit = base
        refined.append({**tier, "tierUnitPrice": unit, "unitPrice": unit})
    return normalize_rochester_price_tiers(refined or raw)


def merge_guest_pricing_into_products(products=None, pricing_line_items=None) -> list:
    products = products or []
    by_id = {}
    for row in pricing_line_items or []:
        pid = (row or {}).get("productId")
        r = row.get("unitPrice") if row else None
        if r is None and row:
            r = row.get("lowestUnitPrice")
        n = num(replace(str(r), r"[^0-9.]", "", "g"))
        if not pid:
            continue
        tiers = resolve_guest_pricing_tiers(row)
        if (is_finite(n) and n > 0) or tiers:
            by_id[pid] = {"unitPrice": n if is_finite(n) and n > 0 else (tiers[0]["unitPrice"] if tiers else None), "tiers": tiers}
    if not by_id:
        return products
    out = []
    for p in products:
        pricing = by_id.get((p or {}).get("id"))
        if not pricing:
            out.append(p)
            continue
        fields = dict(p.get("fields") or {})
        if pricing["unitPrice"] is not None:
            fields["UnitPrice__c"] = {"value": num_str(pricing["unitPrice"])}
        np_ = {**p, "fields": fields}
        if pricing["unitPrice"] is not None:
            np_["_guestUnitPriceUsd"] = pricing["unitPrice"]
        if pricing["tiers"]:
            np_["_guestPriceTiers"] = pricing["tiers"]
        out.append(np_)
    return out


def prioritize_catalog_products_for_display(products=None, limit=None, prefer_in_stock=True, in_stock_only_when_enough=False) -> list:
    products = products or []
    lim = max(1, limit if limit is not None else len(products))

    def inv(p):
        v = num(read_catalog_field(_f(p), "TotalInventory__c") or "0")
        return v if is_finite(v) else 0

    srt = sorted(products, key=lambda p: (-(1 if is_catalog_product_in_stock(p) else 0), -inv(p)))
    if not prefer_in_stock:
        return srt[:lim]
    ins = [p for p in srt if is_catalog_product_in_stock(p)]
    if in_stock_only_when_enough or len(ins) >= lim:
        return ins[:lim]
    return [*ins, *[p for p in srt if not is_catalog_product_in_stock(p)]][:lim]


def augment_commerce_plan_with_package_terms(query: str = "", plan=None) -> dict:
    plan = plan or {}
    pkg = parse_query_constraints(query, plan)["requirePackage"]
    if not pkg:
        return plan
    lab = pkg.upper()
    head = []
    if plan.get("taxonomyLabel"):
        head.append(f"{lab} {plan['taxonomyLabel']}")
    head += [f"{lab} op amp", f"{lab} operational amplifier"]
    head += [f"{lab} {t}" for t in plan.get("searchTerms") or []]
    merged = [t for t in dict.fromkeys([*head, *(plan.get("searchTerms") or [])]) if len(str(t).strip()) >= 3]
    return {**plan, "searchTerms": merged[:8], "maxSearchPages": max(plan.get("maxSearchPages") or 1, 6), "packageConstrained": True}


def query_wants_fixed_output_voltage_filter(query: str = "") -> bool:
    q = str(query or "")
    if test(r"\b(mosfet|nfet|pfet|n[- ]?channel|p[- ]?channel|igbt|load switch|high[- ]side|low[- ]side)\b", q, "i"):
        return False
    if test(r"\b(ldo|low[- ]?dropout|linear regulator)\b", q, "i") or test(r"\bfixed\s+(?:output\s+)?voltage\b", q, "i"):
        return True
    return test(r"\b(voltage|volt)\s+reg(?:ulator)?\b", q, "i") and test(r"\b\d+(?:\.\d+)?\s*v\b", q, "i")


def build_discrete_switch_commerce_search_terms(query: str = ""):
    q = str(query or "").strip()
    if not test(r"\b(mosfet|nfet|pfet|fet|igbt)\b", q, "i"):
        return None
    terms = []
    if test(r"\bn[- ]?channel|nfet\b", q, "i"):
        terms += ["N channel MOSFET", "N-CH MOSFET"]
    elif test(r"\bp[- ]?channel|pfet\b", q, "i"):
        terms += ["P channel MOSFET", "P-CH MOSFET"]
    else:
        terms += ["MOSFET", "power MOSFET"]
    load_v = next((n for n in (num(m.group(1)) for m in match_all(r"\b(\d+(?:\.\d+)?)\s*v\b", q, "gi")) if 8 <= n <= 60), None)
    if load_v is not None:
        terms.append(f"{num_str(load_v)}V MOSFET")
    if test(r"\b(logic[- ]?level|microcontroller|mcu|3\.3\s*v|2\.5\s*v)\b", q, "i"):
        terms.append("logic level MOSFET")
    if test(r"\bautomotive\b", q, "i"):
        terms.append("automotive MOSFET")
    return list(dict.fromkeys(terms))[:6]


def parse_query_constraints(query: str = "", plan=None) -> dict:
    plan = plan or {}
    q = str(query or "")
    max_price = parse_max_unit_price_usd(q)
    pkg = "soic" if test(r"\bsoic\b", q, "i") else "qfn" if test(r"\bqfn\b", q, "i") else "bga" if test(r"\bbga\b", q, "i") else ""
    return {
        "outputVoltageV": extract_output_voltage_hint(q) if query_wants_fixed_output_voltage_filter(q) else None,
        "requireSurfaceMount": test(r"\bsurface[- ]?mount(?:ed)?\b", q, "i") or test(r"\bsmd\b", q, "i"),
        "requirePackage": pkg,
        "requireLdo": test(r"\b(ldo|low[- ]?dropout|linear regulator)\b", q, "i"),
        "requireSwitching": test(r"\b(switching regulator|dc[- ]?dc|buck|boost|buck[- ]?boost)\b", q, "i"),
        "requireInStock": bool(plan.get("stockOnly")),
        "maxUnitPriceUsd": max_price,
        "requireVerifiedPrice": max_price is not None and is_finite(max_price),
        "manufacturerHint": plan.get("manufacturerHint") or _extract_manufacturer_hint(q),
    }


def apply_catalog_hard_filters(products=None, plan=None, query: str = "") -> list:
    plan = plan or {}
    c = parse_query_constraints(query, plan)
    kept, rejected = [], []
    for p in products or []:
        reason = ""
        if plan.get("taxonomyId") and not product_matches_taxonomy(p, plan["taxonomyId"]):
            reason = "taxonomy_mismatch"
        elif c["manufacturerHint"] and not manufacturer_matches_hint(p, c["manufacturerHint"]):
            reason = "manufacturer_mismatch"
        elif c["requireInStock"] and not is_catalog_product_in_stock(p):
            reason = "not_in_stock"
        elif c["requireLdo"] and infer_regulator_type(p) != "LDO":
            reason = "not_ldo"
        elif c["requireSwitching"] and plan.get("taxonomyId") != "switching_regulator" and infer_regulator_type(p) == "LDO":
            reason = "ldo_not_switching"
        elif c["requireSwitching"] and plan.get("taxonomyId") != "switching_regulator" and infer_regulator_type(p) != "switching":
            reason = "not_switching_regulator"
        elif not voltage_matches(c["outputVoltageV"], p):
            reason = "output_voltage_mismatch"
        elif c["requireSurfaceMount"] and not product_is_surface_mount(p):
            reason = "package_not_surface_mount"
        elif c["requirePackage"] and not product_matches_package_type(p, c["requirePackage"]):
            reason = "package_mismatch"
        elif c["requireVerifiedPrice"] and not plan.get("skipPriceFilter"):
            price = product_unit_price_usd(p)
            if price is None:
                if not plan.get("priceFilterSoft"):
                    reason = "price_not_shown"
            elif price >= c["maxUnitPriceUsd"]:
                reason = "price_above_max"
        if reason:
            rejected.append({"part": read_catalog_field(_f(p), "ProductCode"), "reason": reason})
        else:
            kept.append(p)
    if rejected:
        log.info("[Rochester filter] %s", json.dumps({"rejected": rejected[:12], "kept": len(kept)}))
    return kept


def query_wants_discrete_mosfet(query: str = "") -> bool:
    q = str(query or "")
    return test(r"\b(mosfets?|nfet|pfet|n[- ]?channel|p[- ]?channel)\b", q, "i") and not test(r"\b(ldo|linear regulator|low[- ]?dropout)\b", q, "i")


def query_wants_parametric_catalog_fallback(query: str = "") -> bool:
    q = str(query or "")
    return query_wants_discrete_mosfet(q) or (query_wants_fixed_output_voltage_filter(q) and extract_output_voltage_hint(q) is not None)


def build_parametric_search_queries(query: str = "") -> list[str]:
    q = str(query or "").strip()
    if not q:
        return []
    out = []
    ldo = build_linear_regulator_commerce_search_terms(q)
    if ldo:
        out.append(ldo[0])
        ma = extract_min_output_current_ma(q)
        if ma:
            out.append(f"{ldo[0]} {num_str(ma / 1000) + 'A' if ma >= 1000 else num_str(ma) + 'mA'}")
        if len(ldo) > 1:
            out.append(ldo[1])
    fet = build_discrete_switch_commerce_search_terms(q)
    if fet:
        out.append(fet[0])
        load = next((t for t in fet if test(r"\d+V MOSFET", t, "i")), None)
        if load:
            out.append(f"{fet[0]} {load}")
        if "logic level MOSFET" in fet:
            out.append("logic level MOSFET")
    if q not in out:
        out.append(q)
    return list(dict.fromkeys(x for x in out if x))[:3]


def extract_part_from_search_hit(item=None) -> str:
    item = item or {}
    title = str(item.get("title") or item.get("name") or "")
    url = str(item.get("url") or item.get("link") or "")
    snippet = str(item.get("snippet") or item.get("content") or item.get("text") or item.get("description") or "")
    ft = (extract_part_candidates(title, max=1) or [""])[0]
    if ft:
        return ft
    path = search(r"\/part\/([^/?#]+)", url, "i")
    if path:
        from urllib.parse import unquote
        try:
            tok = replace(unquote(path.group(1), errors="strict"), r"[_+]", "-", "g")
            fu = (extract_part_candidates(tok, max=1) or [""])[0]
            if fu:
                return fu
        except UnicodeDecodeError:
            pass
    return (extract_part_candidates(f"{title} {snippet}", max=1) or [""])[0]


def search_hit_to_catalog_shape(item=None) -> dict:
    item = item or {}
    desc = f"{item.get('title') or item.get('name') or ''} {item.get('snippet') or item.get('content') or item.get('text') or item.get('description') or ''}"
    return {"fields": {"ProductCode": extract_part_from_search_hit(item), "Description": desc}}


def search_hit_looks_like_mosfet(item=None) -> bool:
    item = item or {}
    blob = f"{item.get('title') or ''} {item.get('snippet') or item.get('content') or ''} {extract_part_from_search_hit(item)}".lower()
    if test(r"\b(ldo|linear regulator|low[- ]?dropout|voltage regulator)\b", blob, "i") and not test(r"\bmosfet\b", blob, "i"):
        return False
    if test(r"\bgate[- ]?driver\b", blob, "i") and not test(r"\bmosfet\b", blob, "i"):
        return False
    return test(r"\b(mosfet|n-ch|p-ch|n-channel|p-channel|nfet|pfet)\b", blob, "i")


def apply_search_result_hard_filters(results=None, query: str = "") -> list:
    results = results or []
    q = str(query or "")
    c = parse_query_constraints(q)
    wants_fet = query_wants_discrete_mosfet(q)
    if not (wants_fet or c["requireLdo"] or c["outputVoltageV"] is not None):
        return results
    kept, rejected = [], []
    for item in results:
        shape = search_hit_to_catalog_shape(item)
        part = read_catalog_field(shape["fields"], "ProductCode") or item.get("title") or ""
        if wants_fet:
            if not search_hit_looks_like_mosfet(item):
                rejected.append({"part": part, "reason": "not_mosfet"})
                continue
            kept.append(item)
            continue
        if c["requireLdo"] and infer_regulator_type(shape) == "switching":
            rejected.append({"part": part, "reason": "switching_not_ldo"})
            continue
        if c["outputVoltageV"] is not None and not voltage_matches(c["outputVoltageV"], shape):
            rejected.append({"part": part, "reason": "output_voltage_mismatch"})
            continue
        kept.append(item)
    if rejected:
        log.info("[Rochester web filter] %s", json.dumps({"rejected": rejected[:12], "kept": len(kept)}))
    return kept


def snippet_field(snippet: str = "", label: str = "") -> str:
    m = search(f"{label}:\\s*([^\\n]+)", str(snippet or ""), "i")
    return m.group(1).strip() if m else ""


def build_product_list_markdown_table(catalog_rows=None, requested_count=None, listing_only=False, max_rows=None) -> str:
    limit = requested_count if requested_count and is_finite(requested_count) else max_rows
    rows = dedupe_catalog_search_results(catalog_rows or [], limit or 20)
    if limit:
        rows = rows[:limit]
    if not rows:
        return ""
    lines = []
    if requested_count and len(rows) < requested_count:
        lines += [f"Only **{len(rows)}** verified Rochester product{'' if len(rows) == 1 else 's'} matched your filters.", ""]

    def part_of(item, sn):
        return snippet_field(sn, "Manufacturer OPN") or (str(item.get("title") or "").split("|")[0].strip() if item.get("title") else "") or "—"

    if listing_only:
        lines += ["| # | Part Number | Manufacturer | Description | Product page |", "|---|---|---|---|---|"]
        for i, item in enumerate(rows):
            sn = item.get("snippet") or ""
            url = str(item.get("url") or item.get("link") or "").strip()
            lines.append(f"| {i + 1} | {part_of(item, sn)} | {snippet_field(sn, 'Manufacturer') or '—'} | "
                         f"{(snippet_field(sn, 'Description') or '—')[:120]} | {f'[Product page]({url})' if url else '—'} |")
        return "\n".join(lines)
    lines += ["| # | Part Number | Manufacturer | Technology Subcategory | Description | Stock | Price | Package | Rochester Link |",
              "|---|---|---|---|---|---|---|---|---|"]
    for i, item in enumerate(rows):
        sn = item.get("snippet") or ""
        stock = snippet_field(sn, "Availability") or "Not shown"
        inv_line = snippet_field(sn, "Total inventory on hand")
        if inv_line and test(r"in stock", stock, "i") and not test(r"\(\d", stock):
            n = num(replace(inv_line, r"[^0-9.]", "", "g"))
            if is_finite(n) and n > 0:
                stock = f"In Stock ({to_locale_en(n)})"
        url = str(item.get("url") or item.get("link") or "").strip()
        lines.append(f"| {i + 1} | {part_of(item, sn)} | {snippet_field(sn, 'Manufacturer') or '—'} | "
                     f"{snippet_field(sn, 'Technology Subcategory') or '—'} | {(snippet_field(sn, 'Description') or '—')[:80]} | "
                     f"{stock} | {snippet_field(sn, 'Unit price') or 'Not shown'} | {snippet_field(sn, 'Package') or 'Not shown'} | "
                     f"{f'[View]({url})' if url else '—'} |")
    seen, ds_rows = set(), []
    for item in rows:
        ds = snippet_field(item.get("snippet"), "Datasheet")
        if not ds or not test(r"^https?:\/\/", ds, "i") or ds in seen:
            continue
        seen.add(ds)
        ds_rows.append(f"- **{snippet_field(item.get('snippet'), 'Manufacturer OPN')}**: [Datasheet (PDF)]({ds})")
    if ds_rows:
        lines += ["", "**Datasheets**", *ds_rows]
    return "\n".join(lines).strip()


__all__ = [n for n in dir() if not n.startswith("_") and n not in ("json", "logging", "math", "log")]

"""User language → Rochester commerce taxonomy (port of server/catalog/rochesterTaxonomy.js)."""
from __future__ import annotations

from ..util.jsre import escape, replace, search, test
from .catalog_extract import diversify_catalog_by_family, read_catalog_field as _rf


def normalize_subcategory_label(value="") -> str:
    return replace(str(value or "").strip().lower(), r"\s+", " ", "g")


def _sub_is(fields, expected) -> bool:
    return normalize_subcategory_label(_rf(fields, "TechnologySubcategory__c")) == normalize_subcategory_label(expected)


def is_power_management_subcategory(sub="") -> bool:
    return normalize_subcategory_label(sub) in ("power management", "pwr mgmt")


def is_ldo_technology_group(group="") -> bool:
    g = normalize_subcategory_label(group)
    return "ldo" in g or "linear regulator" in g


def _wants_pm(q) -> bool:
    return test(r"\bpower[-\s]+management\b", q, "i") or (test(r"\bpmic\b", q, "i") and test(r"\b(products?|parts?|find|show|list|give)\b", q, "i"))


def _blob(fields) -> str:
    return f"{_rf(fields, 'TechnologyGroup__c')} {_rf(fields, 'TechnologySubcategory__c')} {_rf(fields, 'Description')} {_rf(fields, 'ProductCode')}"


def has_explicit_eol_evidence(fields) -> bool:
    code = _rf(fields, "ProductCode")
    text = f"{_rf(fields, 'Description')} {code} {_rf(fields, 'TLS360_Life_Cycle__c')}".lower()
    if test(r"\b(eol|end of life|end-of-life|obsolete|ltb|last time buy|nrnd|not recommended for new designs)\b", text):
        return True
    if test(r"\bEOL\b", code):
        return True
    return str(_rf(fields, "LifeCycle__c") or "") == "2"


def _f(p):
    return (p or {}).get("fields") or {}


def _m_sensors(p):
    f = _f(p)
    return _sub_is(f, "Sensors") and not test(r"\baud[- ]?vid\b", _rf(f, "TechnologySubcategory__c"), "i")


def _m_diodes(p):
    f = _f(p)
    sub = normalize_subcategory_label(_rf(f, "TechnologySubcategory__c"))
    return sub == "diodes" or "diode" in sub or "diode" in normalize_subcategory_label(_rf(f, "TechnologyGroup__c"))


def _m_op_amps(p):
    f = _f(p)
    grp, desc = _rf(f, "TechnologyGroup__c"), _rf(f, "Description")
    sub = normalize_subcategory_label(_rf(f, "TechnologySubcategory__c"))
    blob = _blob(f).lower()
    if test(r"\b(timer|oscillator|555\s*type|\bne555\b|\blm555\b|\b555\s+type\b)", f"{grp} {desc} {blob}".lower(), "i"):
        return False
    if test(r"\boperational amplifiers?\b", grp, "i"):
        return True
    if "amplifier" in sub and not test(r"\b(audio|video)\b", sub, "i"):
        return True
    if test(r"\bop[- ]?amp\b", desc, "i") or test(r"\boperational amplifier\b", desc, "i"):
        return True
    return any(x in blob for x in ("operational amplifier", "op amp", "op-amp"))


def _m_battery(p):
    f = _f(p)
    if normalize_subcategory_label(_rf(f, "TechnologySubcategory__c")) == "battery management":
        return True
    if test(r"\bbattery management\b", _rf(f, "TechnologyGroup__c"), "i"):
        return True
    return is_power_management_subcategory(_rf(f, "TechnologySubcategory__c")) and test(r"\bbattery\b", _rf(f, "Description"), "i")


def _m_supervisor(p):
    f = _f(p)
    sub = normalize_subcategory_label(_rf(f, "TechnologySubcategory__c"))
    blob = _blob(f).lower()
    if test(r"\b(ldo|linear reg)\b", blob, "i"):
        return False
    if "supervisor" in sub or "reset" in sub:
        return True
    return test(r"\b(supervisor|reset|watchdog|uvlo|voltage monitor)\b", blob, "i")


def _m_pm(p):
    f = _f(p)
    sub, cat, desc, grp = _rf(f, "TechnologySubcategory__c"), _rf(f, "TechnologyCategory__c"), _rf(f, "Description"), _rf(f, "TechnologyGroup__c")
    if not is_power_management_subcategory(sub):
        return False
    if test(r"^product$", cat, "i") and not sub:
        return False
    if test(r"\bfuse\b", desc, "i") or test(r"transmission\s+controller", desc, "i"):
        return False
    return True


def _m_mosfet(p):
    f = _f(p)
    blob = _blob(f).lower()
    if test(r"\b(ldo|linear reg|voltage regulator)\b", blob, "i") and not test(r"\bmosfet\b", blob, "i"):
        return False
    if test(r"\bgate[- ]?driver\b", blob, "i") and not test(r"\bmosfet\b", blob, "i"):
        return False
    if test(r"\b(mosfet|n-ch|p-ch|n-channel|p-channel|nfet|pfet)\b", blob, "i"):
        return True
    sub = normalize_subcategory_label(_rf(f, "TechnologySubcategory__c"))
    grp = normalize_subcategory_label(_rf(f, "TechnologyGroup__c"))
    return "mosfet" in sub or "mosfet" in grp or "fet" in grp


def _m_switching(p):
    f = _f(p)
    grp, desc, sub = _rf(f, "TechnologyGroup__c"), _rf(f, "Description"), _rf(f, "TechnologySubcategory__c")
    blob = f"{grp} {desc}".lower()
    if is_ldo_technology_group(grp) or test(r"\b(ldo|linear reg|low.?dropout)\b", blob, "i"):
        return False
    if test(r"\b(switching|dc-dc|dc\/dc|buck|boost|flyback|converter)\b", blob, "i"):
        return True
    return is_power_management_subcategory(sub) and test(r"\b(switch|buck|boost|dc.?dc)\b", blob, "i")


TAXONOMY_PROFILES = {
    "sensors": {"id": "sensors", "label": "Sensors", "commercePhrases": ["sensor", "MEMS sensor", "temperature sensor", "pressure sensor"],
                "detect": lambda q: test(r"\bsensors?\b", q, "i") and test(r"\b(category|products?|parts?|find|list|in the)\b", q, "i"), "matches": _m_sensors},
    "diodes": {"id": "diodes", "label": "Diodes", "commercePhrases": ["diode", "rectifier", "Schottky diode"],
               "detect": lambda q: test(r"\bdiodes?\b", q, "i") and test(r"\b(find|list|products?|parts?|on\s*semi|onsemi)\b", q, "i"), "matches": _m_diodes},
    "op_amps": {"id": "op_amps", "label": "Operational Amplifiers", "commercePhrases": ["operational amplifier", "op amp", "amplifier"],
                "detect": lambda q: test(r"\b(operational amplifiers?|op[- ]?amps?)\b", q, "i"), "matches": _m_op_amps},
    "battery_management": {"id": "battery_management", "label": "Battery Management", "commercePhrases": ["battery management", "battery charger", "fuel gauge"],
                           "detect": lambda q: test(r"\bbattery[-\s]*management\b", q, "i"), "matches": _m_battery},
    "voltage_supervisor": {"id": "voltage_supervisor", "label": "Voltage supervisor / reset", "commercePhrases": ["voltage supervisor", "reset ic", "supervisor ic", "watchdog"],
                           "detect": lambda q: test(r"\b(voltage supervisors?|reset\s+ics?|supervisor\s+ics?)\b", q, "i") or (test(r"\b(reset|supervisor)\b", q, "i") and test(r"\b(find|products?|parts?|ics?)\b", q, "i")),
                           "matches": _m_supervisor},
    "eol_lifecycle": {"id": "eol_lifecycle", "label": "EOL / end-of-life", "commercePhrases": ["end of life", "EOL", "obsolete", "last time buy"],
                      "detect": lambda q: test(r"\b(eol|end[- ]of[- ]life|end of life)\b", q, "i") and test(r"\b(products?|parts?|listed|find|list)\b", q, "i"),
                      "matches": lambda p: has_explicit_eol_evidence(_f(p))},
    "power_management": {"id": "power_management", "label": "Power Management", "commercePhrases": ["power management", "PMIC", "voltage regulator"],
                         "detect": _wants_pm, "matches": _m_pm},
    "mosfet": {"id": "mosfet", "label": "MOSFET", "commercePhrases": ["MOSFET", "N-channel MOSFET", "power MOSFET"],
               "detect": lambda q: test(r"\bmosfets?\b", q, "i") or (test(r"\b(nfet|pfet|n[- ]?channel|p[- ]?channel)\b", q, "i") and test(r"\b(fet|transistor|switch|load)\b", q, "i")),
               "matches": _m_mosfet},
    "switching_regulator": {"id": "switching_regulator", "label": "Switching regulator / DC-DC", "commercePhrases": ["switching regulator", "dc-dc converter", "buck converter", "boost converter"],
                            "detect": lambda q: test(r"\b(switching\s+regulators?|dc[-\s]?dc\s+converters?|dc\/dc)\b", q, "i") or (test(r"\b(buck|boost|buck[-\s]?boost)\b", q, "i") and test(r"\b(regulators?|converters?|products?|parts?|find|show|list)\b", q, "i")),
                            "matches": _m_switching},
}
TAXONOMY_DETECT_ORDER = ["eol_lifecycle", "sensors", "diodes", "op_amps", "battery_management", "voltage_supervisor", "mosfet", "power_management", "switching_regulator"]


def detect_taxonomy_intent(query: str = ""):
    q = str(query or "").strip()
    if not q:
        return None
    for id_ in TAXONOMY_DETECT_ORDER:
        if TAXONOMY_PROFILES[id_]["detect"](q):
            return id_
    return None


def product_matches_taxonomy(product, taxonomy_id) -> bool:
    if not taxonomy_id or taxonomy_id not in TAXONOMY_PROFILES:
        return True
    return bool(TAXONOMY_PROFILES[taxonomy_id]["matches"](product))


def _grab(pat, sn) -> str:
    m = search(pat, sn, "i")
    return m.group(1).strip() if m else ""


def filter_catalog_search_results_by_taxonomy(results=None, query: str = "") -> list:
    tid = detect_taxonomy_intent(query)
    if not tid:
        return results
    out = []
    for row in results if isinstance(results, list) else []:
        if (row or {}).get("sourceType") != "catalog" and not (row or {}).get("officialCatalogRecord"):
            out.append(row)
            continue
        sn = f"{row.get('title') or ''}\n{row.get('snippet') or ''}"
        pseudo = {"fields": {"ProductCode": {"value": _grab(r"Manufacturer OPN:\s*([^\n|]+)", sn)},
                             "Description": {"value": _grab(r"Description:\s*([^\n|]+)", sn) or row.get("title") or ""},
                             "TechnologyGroup__c": {"value": _grab(r"Technology Group:\s*([^\n|]+)", sn)},
                             "TechnologySubcategory__c": {"value": _grab(r"Technology Subcategory:\s*([^\n|]+)", sn)}}}
        if tid == "op_amps" and test(r"\b(timer|oscillator|555\s*type|\bne555|\blm555\b)", sn, "i"):
            continue
        if product_matches_taxonomy(pseudo, tid):
            out.append(row)
    return out


def taxonomy_search_terms(taxonomy_id) -> list[str]:
    return list((TAXONOMY_PROFILES.get(taxonomy_id) or {}).get("commercePhrases") or [])


def build_taxonomy_commerce_search_terms(taxonomy_id, raw_query: str = "", manufacturer_hint=None) -> list[str]:
    prof = TAXONOMY_PROFILES.get(taxonomy_id)
    if not prof:
        return []
    terms = list(dict.fromkeys(prof["commercePhrases"]))
    if prof.get("label") and prof["label"] not in terms:
        terms.append(prof["label"])
    if (manufacturer_hint or {}).get("search") and manufacturer_hint["search"] not in terms:
        terms.append(manufacturer_hint["search"])
    return [t for t in (str(x).strip() for x in terms) if len(t) >= 3][:6]


def taxonomy_display_label(taxonomy_id) -> str:
    return (TAXONOMY_PROFILES.get(taxonomy_id) or {}).get("label") or taxonomy_id or ""


def diversify_catalog_products(products=None, limit: int = 3) -> list:
    return diversify_catalog_by_family(products or [], limit)


def apply_taxonomy_to_commerce_plan(raw_query: str = "", plan=None) -> dict:
    plan = plan or {}
    tid = detect_taxonomy_intent(raw_query)
    if not tid:
        return plan
    terms = build_taxonomy_commerce_search_terms(tid, raw_query, plan.get("manufacturerHint"))
    return {**plan, "taxonomyId": tid, "taxonomyLabel": taxonomy_display_label(tid), "searchTerms": terms or plan.get("searchTerms"),
            "maxSearchPages": max(plan.get("maxSearchPages") or 1, 3), "strictTaxonomy": True}


def filter_products_by_taxonomy(products=None, taxonomy_id=None) -> list:
    if not taxonomy_id:
        return products
    return [p for p in products if product_matches_taxonomy(p, taxonomy_id)]


__all__ = ["escape"]

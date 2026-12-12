"""Device category from datasheet TEXT, not from MPN prefixes (port of pipeline/src/rag/retrieval/categoryEvidence.js)."""
from __future__ import annotations

from ..util.jsre import find_all, replace, test

CATEGORY_LEXICON = {
    "linear_ldo": r"\b(?:ldo|low[- ]?dropout|linear (?:voltage )?regulators?|dropout voltage|fixed[- ]output (?:voltage )?regulators?)\b",
    "discrete_mosfet": r"\b(?:mosfets?|r\s*ds\s*\(?on\)?|drain[- ]to[- ]source|drain[- ]source|gate[- ]source|n-channel|p-channel|trench(?:fet)?)\b",
    "microcontroller": r"\b(?:microcontrollers?|mcus?|cortex-m\d\+?|flash (?:program )?memory|cpu core|risc cpu|instruction set|nvic|bootloader)\b",
    "op_amp": r"\b(?:op(?:erational)?[- ]?amp(?:lifier)?s?|gain[- ]bandwidth|slew rate|input offset voltage|rail-to-rail (?:input|output)|zero[- ]drift|common[- ]mode rejection)\b",
    "adc": r"\b(?:analog[- ]to[- ]digital converters?|(?:delta|sigma)[- ]sigma|ΔΣ|[kmg]?sps|data rates?|effective number of bits|enob|integral nonlinearity|analog front[- ]end|afe)\b",
    "dac": r"\b(?:digital[- ]to[- ]analog converters?|dacs?)\b",
    "comparator": r"\b(?:comparators?)\b",
    "battery_charger": r"\b(?:battery chargers?|chargers?|charge (?:current|termination|controller)|li-?ion|li-?polymer|cell charg\w*|battery (?:management|monitors?|packs?|protection)|cell balancing|fuel gauges?)\b",
    "switching_regulator": r"\b(?:buck|boost|step[- ](?:down|up) (?:converters?|regulators?)|switch(?:ing|ed)?[- ]mode|dc[- ](?:to[- ])?dc converters?|pwm controllers?|switching regulators?)\b",
    "voltage_reference": r"\b(?:voltage references?|shunt references?|reference voltage tolerance)\b",
}
DOMINANCE_RATIO = 2
DOMINANCE_MIN = 6
CATEGORY_LABEL = {"linear_ldo": "linear-regulator / LDO", "discrete_mosfet": "MOSFET", "microcontroller": "microcontroller",
                  "op_amp": "operational-amplifier", "adc": "analog-to-digital converter", "dac": "digital-to-analog converter",
                  "comparator": "comparator", "voltage_reference": "voltage reference"}


def requested_category(requirements=None):
    r = requirements or {}
    cat = r.get("product_category") if r.get("product_category") is not None else r.get("productCategory")
    if cat and cat in CATEGORY_LEXICON:
        return cat
    ldo = r.get("require_ldo") if r.get("require_ldo") is not None else r.get("requireLdo")
    return "linear_ldo" if ldo else None


def category_evidence(text: str = "", requirements=None) -> dict:
    category = requested_category(requirements)
    blob = str(text or "")
    counts = {cat: len(find_all(p, blob, "gi")) for cat, p in CATEGORY_LEXICON.items()}
    other_cat, other = None, 0
    for cat, n in counts.items():
        if cat != category and n > other:
            other, other_cat = n, cat
    return {"category": category, "own": counts[category] if category else 0, "other": other, "otherCategory": other_cat}


def evidence_is_other_category(text: str = "", requirements=None) -> bool:
    ev = category_evidence(text, requirements)
    if not ev["category"] or not str(text or "").strip():
        return False
    if ev["own"] == 0 and ev["other"] >= 1:
        return True
    return ev["other"] >= DOMINANCE_MIN and ev["other"] >= ev["own"] * DOMINANCE_RATIO


def identity_is_other_category(text: str = "", requirements=None) -> bool:
    ev = category_evidence(text, requirements)
    if not ev["category"] or not str(text or "").strip():
        return False
    if ev["own"] == 0:
        return ev["other"] >= 1
    return ev["other"] >= 2 and ev["other"] > ev["own"]


def identity_is_inconclusive(text: str = "", requirements=None) -> bool:
    ev = category_evidence(text, requirements)
    return bool(ev["category"]) and ev["own"] == 0 and ev["other"] == 0


def is_measurement_or_doc_token(token: str = "") -> bool:
    t = replace(str(token or ""), r"[-\s/]", "", "g")
    if not t:
        return True
    if test(r"^[A-Z]?\d+(?:\.\d+)?(?:ns|us|µs|ms|ps|mv|ma|ua|na|mhz|khz|ghz|hz|v|a|w|mw|kb|mb|pf|nf|uf|ohms?|°?c|k)$", t, "i"):
        return True
    if test(r"^S[A-Z]{3}\d{3}[A-Z]?$", t, "i") or test(r"^(?:docid|ds|an|um|rm|es|tn)\d{4,}$", t, "i") or test(r"^en\.?dm\d+$", t, "i"):
        return True
    return test(r"^(?:sot|sod|soic|so|tssop|ssop|msop|qfn|vqfn|dfn|wson|vson|son|lqfp|tqfp|qfp|bga|fbga|lga|dip|pdip|to|dpak|d2pak|sc|lfpak|plcc|wlcsp|csp)\d{1,4}[a-z]{0,3}$", t, "i")

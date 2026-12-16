"""Rochester part-profile index (port of server/catalog/rochesterPartIndex.js).

Catalogue metadata (Technology Group / Subcategory, Description, Package) for every storefront part;
answers "which parts are gate drivers" and "what is similar to STM806SM6F". Stock and price are never
taken from here — the caller fetches them live for the shortlisted ids.
"""
from __future__ import annotations

import gzip
import json
import logging
import math
import os
from pathlib import Path

from ..env import DATA_DIR
from ..util.js import num, num_str
from ..util.jsre import match_all, replace, rx, search, split, test

log = logging.getLogger("rochester.part_index")
DEFAULT_FILES = [DATA_DIR / "rochester_part_profiles.jsonl.gz", DATA_DIR / "rochester_part_profiles.jsonl"]
_state: dict | None = None


def part_key(s) -> str:
    return replace(str(s or "").upper(), r"[^A-Z0-9]", "", "g")


def same_or_suffix_part(a="", b="") -> bool:
    x, y = part_key(a), part_key(b)
    if not x or not y:
        return False
    if x == y:
        return True
    s, l = (x, y) if len(x) <= len(y) else (y, x)
    return len(s) >= 6 and l.startswith(s) and len(l) - len(s) <= 4


def close_spelling(a="", b="") -> bool:
    x, y = part_key(a), part_key(b)
    if not x or not y:
        return False
    n = 0
    while n < min(len(x), len(y)) and x[n] == y[n]:
        n += 1
    return n >= max(6, math.ceil(min(len(x), len(y)) * 0.7))


def _code(p) -> str:
    f = (p or {}).get("fields") or {}
    pc = f.get("ProductCode")
    if isinstance(pc, dict):
        v = pc.get("value")
    else:
        v = pc
    if v is None:
        v = (p or {}).get("name") or ""
    return str(v)


def pick_live_product(products=None, part=""):
    products = products or []
    return (next((p for p in products if part_key(_code(p)) == part_key(part)), None)
            or next((p for p in products if same_or_suffix_part(_code(p), part)), None)
            or next((p for p in products if close_spelling(_code(p), part)), None))


def text_tokens(text="") -> dict:
    """Insertion-ordered token set (a dict: JS Set order matters for slicing)."""
    out: dict = {}
    for raw in split(str(text or "").lower(), r"[\s,;/()|]+", ""):
        w = replace(raw, r"^[^a-z0-9µ]+|[^a-z0-9µ%]+$", "", "g")
        if not w:
            continue
        out[w] = True
        if "-" in w:
            out[w.replace("-", "")] = True
            for x in w.split("-"):
                if x:
                    out[x] = True
    return out


def is_identifier_term(term="") -> bool:
    s = str(term or "").strip()
    if not s:
        return False
    if test(r"^\d+(?:\.\d+)?\s*-?\s*(?:v|mv|a|ma|ua|w|mw|bit|bits|ch|channel|channels|mhz|khz|ghz|mbps|kbps|gbps|kbit|mbit|gbit|ns|us|ms|pin|pins|°c|c)$", s, "i"):
        return False
    if not test(r"\s", s) and test(r"\d", s) and test(r"[a-z]", s, "i") and len(replace(s, r"[^a-z0-9]", "", "gi")) >= 4:
        return True
    if test(r"^\d{4,}$", s):
        return True
    return test(r"^(?:arm|cortex(?:-?[amr])?|powerpc|power\s*architecture|mips|risc-?v|x86|sparc|8051|avr|pic|msp430|coldfire|powerquicc|transputer|hotlink)$", s, "i")


def _norm(s) -> str:
    return f" {replace(replace(str(s or '').lower(), r'[^a-z0-9.%µ]+', ' ', 'g'), r'\s+', ' ', 'g').strip()} "


def phrase_in(text="", phrase="") -> bool:
    t = _norm(text)
    p = _norm(phrase).strip()
    if not p:
        return True
    if f" {p} " in t:
        return True
    joined = p.replace(" ", "")
    return len(joined) >= 4 and joined in t.replace(" ", "")


def _profiles_path() -> Path:
    env = os.environ.get("ROCHESTER_PART_PROFILES")
    if env:
        return Path(env)
    return next((f for f in DEFAULT_FILES if f.exists()), DEFAULT_FILES[0])


def _blob(p) -> str:
    if p.get("_blob") is None:
        p["_blob"] = f"{p.get('description') or ''} {p.get('group') or ''} {p.get('subcategory') or ''}"
    return p["_blob"]


def load_part_index(force: bool = False):
    global _state
    f = _profiles_path()
    try:
        mtime = f.stat().st_mtime
    except OSError:
        return None
    if _state and not force and _state["mtime"] == mtime:
        return _state
    raw = f.read_bytes()
    text = gzip.decompress(raw).decode("utf8") if f.suffix == ".gz" else raw.decode("utf8")
    profiles = []
    for line in text.split("\n"):
        if not line.strip():
            continue
        try:
            p = json.loads(line)
        except ValueError:
            continue
        if not isinstance(p, dict) or not p.get("productId") or p.get("active") is False:
            continue
        _blob(p)
        profiles.append(p)
    by_key, by_generic, groups = {}, {}, {}
    for p in profiles:
        for k in (part_key(p.get("mpn")), part_key(p.get("sku"))):
            if k and k not in by_key:
                by_key[k] = p
        g = part_key(p.get("generic"))
        if g:
            by_generic.setdefault(g, []).append(p)
        if p.get("group"):
            groups[p["group"]] = groups.get(p["group"], 0) + 1
    _state = {"profiles": profiles, "byKey": by_key, "byGeneric": by_generic, "groups": groups, "mtime": mtime, "file": str(f)}
    log.info("[part index] %s profiles, %s technology groups from %s", len(profiles), len(groups), f.name)
    return _state


def technology_groups(min_count: int = 3) -> list[str]:
    s = load_part_index()
    if not s:
        return []
    return [g for g, n in sorted(s["groups"].items(), key=lambda kv: -kv[1]) if n >= min_count]


_group_phrase_cache: dict = {}


def group_device_phrases(groups=None, max_n: int = 1) -> list[str]:
    s = load_part_index()
    if not s:
        return []
    out = []
    for g in groups or []:
        key = str(g).lower()
        if key not in _group_phrase_cache:
            counts: dict = {}
            total = 0
            for p in s["profiles"]:
                if str(p.get("group")).lower() != key:
                    continue
                words = [w for w in split(replace(str(p.get("description") or "").lower(), r"[^a-z0-9\s-]", " ", "g"), r"\s+", "") if w]
                if len(words) < 2 or test(r"\d", words[0]):
                    continue
                ph = f"{words[0]} {words[1]}"
                counts[ph] = counts.get(ph, 0) + 1
                total += 1
            _group_phrase_cache[key] = [ph for ph, n in sorted(counts.items(), key=lambda kv: -kv[1]) if total and n / total >= 0.25]
        out.extend(_group_phrase_cache[key][:max_n])
    return list(dict.fromkeys(out))


def find_part_profile(part=""):
    s = load_part_index()
    key = part_key(part)
    if not s or len(key) < 3:
        return None
    if key in s["byKey"]:
        return s["byKey"][key]
    best = None
    for k, p in s["byKey"].items():
        if len(k) < 5:
            continue
        if (key.startswith(k) or k.startswith(key)) and (not best or abs(len(k) - len(key)) < abs(len(part_key(best.get("mpn"))) - len(key))):
            best = p
    return best


COMPANIES = [
    {"fam": "ADI", "codes": ["ANA", "ADI", "MAX", "MXM", "LIN", "LTC", "DAL", "DSC", "HTT", "PMI"],
     "names": r"\b(analog\s*devices?|adi|maxim(?:\s*integrated)?|linear\s*tech\w*|ltc|dallas|hittite)\b|^analog$",
     "brands": [(r"\bmaxim\b", ["MAX", "MXM"]), (r"\blinear\s*tech\w*|\bltc\b", ["LIN", "LTC"]), (r"\bdallas\b", ["DAL", "DSC"]), (r"\bhittite\b", ["HTT"])]},
    {"fam": "TI", "codes": ["TIS", "NSC", "BUR", "BEN", "UNI", "LMN"],
     "names": r"\b(texas\s*instruments?|ti|national\s*semi\w*|burr[\s-]?brown|unitrode|benchmarq|luminary)\b",
     "brands": [(r"\bnational\b", ["NSC"]), (r"\bburr", ["BUR"]), (r"\bunitrode\b", ["UNI"]), (r"\bbenchmarq\b", ["BEN"])]},
    {"fam": "ONSEMI", "codes": ["ONS", "FSC", "SNY", "CSI"], "names": r"\b(on\s*semi\w*|onsemi|fairchild|sanyo|catalyst)\b",
     "brands": [(r"\bfairchild\b", ["FSC"]), (r"\bsanyo\b", ["SNY"]), (r"\bcatalyst\b", ["CSI"])]},
    {"fam": "INFINEON", "codes": ["INF", "IRF", "CYP", "SPA", "SIE", "RAM", "SIM"],
     "names": r"\b(infineon|international\s*rectifier|irf|cypress|spansion|siemens|ramtron|simtek)\b",
     "brands": [(r"\binternational\s*rectifier|\birf\b", ["IRF"]), (r"\bcypress\b", ["CYP"]), (r"\bspansion\b", ["SPA"])]},
    {"fam": "NXP", "codes": ["NXP", "FRE", "MOT", "PHI"], "names": r"\b(nxp|freescale|motorola|philips)\b",
     "brands": [(r"\bfreescale\b", ["FRE"]), (r"\bmotorola\b", ["MOT"]), (r"\bphilips\b", ["PHI"])]},
    {"fam": "RENESAS", "codes": ["RNS", "ISL", "IDT", "HAR", "XCR", "ELA", "QSI", "NEC"],
     "names": r"\b(renesas|intersil|idt|integrated\s*device|harris|xicor|elantec|quality\s*semi\w*|nec)\b",
     "brands": [(r"\bintersil\b", ["ISL"]), (r"\bidt\b|integrated\s*device", ["IDT"]), (r"\bharris\b", ["HAR"])]},
    {"fam": "STM", "codes": ["STM"], "names": r"\b(st\s*micro\w*|stmicro\w*|stm|st)\b"},
    {"fam": "NEX", "codes": ["NEX", "WEE"], "names": r"\b(nexperia|ween)\b"},
    {"fam": "MICROCHIP", "codes": ["MIC", "ATM", "MCL", "SMC", "MSC", "SST"],
     "names": r"\b(microchip|atmel|micrel|smsc|microsemi|supertex|sst|silicon\s*storage)\b",
     "brands": [(r"\batmel\b", ["ATM"]), (r"\bmicrel\b", ["MCL"]), (r"\bsmsc\b", ["SMC"]), (r"\bmicrosemi\b", ["MSC"])]},
    {"fam": "TOSHIBA", "codes": ["TOS"], "names": r"\btoshiba\b"},
    {"fam": "ROHM", "codes": ["ROH"], "names": r"\b(rohm|lapis)\b"},
    {"fam": "SKYWORKS", "codes": ["SKY"], "names": r"\bskyworks\b"},
    {"fam": "ISSI", "codes": ["ISS"], "names": r"\b(issi|integrated\s*silicon)\b"},
    {"fam": "SITIME", "codes": ["SIT"], "names": r"\bsitime\b"},
    {"fam": "ALLEGRO", "codes": ["ALL"], "names": r"\ballegro\b"},
    {"fam": "AMS", "codes": ["AMS"], "names": r"\b(ams(?:[\s-]*osram)?|osram)\b"},
    {"fam": "INTEL", "codes": ["INT", "ALT"], "names": r"\b(intel|altera)\b", "brands": [(r"\baltera\b", ["ALT"])]},
    {"fam": "AMD", "codes": ["AMD", "XLX"], "names": r"\b(amd|advanced\s*micro\s*devices|xilinx)\b", "brands": [(r"\bxilinx\b", ["XLX"])]},
    {"fam": "LATTICE", "codes": ["LAT", "SLB", "VAN"], "names": r"\b(lattice|siliconblue|vantis)\b"},
    {"fam": "MICRON", "codes": ["MCN"], "names": r"\bmicron\b"},
    {"fam": "NISSHINBO", "codes": ["NIS", "RIC"], "names": r"\b(nisshinbo|njr|new\s*japan\s*radio|ricoh)\b", "brands": [(r"\bricoh\b", ["RIC"])]},
    {"fam": "MAXLINEAR", "codes": ["MXL", "SIP", "LAN"], "names": r"\b(maxlinear|exar|sipex|lantiq)\b"},
    {"fam": "CIRRUS", "codes": ["CIR", "WOL"], "names": r"\b(cirrus(?:\s*logic)?|wolfson)\b", "brands": [(r"\bwolfson\b", ["WOL"])]},
    {"fam": "SEMTECH", "codes": ["SET"], "names": r"\bsemtech\b"},
    {"fam": "AMPLEON", "codes": ["AMP"], "names": r"\bampleon\b"},
    {"fam": "UBLOX", "codes": ["UBL"], "names": r"\bu[\s-]?blox\b"},
    {"fam": "QORVO", "codes": ["QVO"], "names": r"\b(qorvo|triquint|rfmd)\b"},
    {"fam": "ZILOG", "codes": ["ZLG", "LLF"], "names": r"\bzilog\b"},
    {"fam": "BROADCOM", "codes": ["BDC", "AVG", "PMA", "AGE", "LUC"], "names": r"\b(broadcom|avago|agilent|agere|lucent)\b"},
    {"fam": "WOLFSPEED", "codes": ["WOS"], "names": r"\b(wolfspeed|cree)\b"},
    {"fam": "ABRACON", "codes": ["ABR"], "names": r"\babracon\b"},
    {"fam": "DIODES", "codes": ["PER", "DIO"], "names": r"\b(diodes\s*inc\w*|pericom)\b"},
    {"fam": "GSI", "codes": ["GSI", "GAL"], "names": r"\b(gsi\s*tech\w*|galvantech)\b"},
    {"fam": "REI", "codes": ["REI"], "names": r"^(?:rochester(?:\s*electronics)?|rei)$", "noTextScan": True},
]
MANUFACTURER_FAMILY = {code: c["fam"] for c in COMPANIES for code in c["codes"]}


def manufacturer_families(code="") -> set:
    return {MANUFACTURER_FAMILY.get(c, c) for c in split(str(code or "").upper(), r"[;,\s]+", "") if c}


def _shares_family(code, families) -> bool:
    return any(f in families for f in manufacturer_families(code))


def families_for_manufacturer_name(name="") -> set:
    out: set = set()
    s = str(name or "").strip()
    if not s:
        return out
    for c in COMPANIES:
        if test(c["names"], s, "i"):
            out.add(c["fam"])
    if not out and test(r"^[A-Z]{3}$", s, "i") and s.upper() in MANUFACTURER_FAMILY:
        out.add(MANUFACTURER_FAMILY[s.upper()])
    return out


MFR_NEGATION_RE = r"\b(?:not|no|except|excluding|besides|other\s+than|instead\s+of|apart\s+from|rather\s+than|non|without)\s+(?:from\s+|by\s+|the\s+)?$"
MFR_CUE_BEFORE_RE = r"\b(?:from|by|only|of|made\s+by|manufactured\s+by|brand)\s+$"
MFR_CUE_AFTER_RE = r"^\s*(?:parts?|devices?|chips?|ics?|only|brand|components?)\b"


def _manufacturers_named_in_text(text="") -> list:
    s = str(text or "")
    out = []
    for c in COMPANIES:
        if c.get("noTextScan"):
            continue
        for m in match_all(c["names"], s, "gi"):
            name = m.group(0).strip()
            if not name:
                continue
            before = s[max(0, m.start() - 30):m.start()]
            if test(MFR_NEGATION_RE, before, "i"):
                continue
            after = s[m.end():m.end() + 20]
            if len(name) <= 4 and not (test(MFR_CUE_BEFORE_RE, before, "i") or test(MFR_CUE_AFTER_RE, after, "i")):
                continue
            out.append({"name": name, "fam": c["fam"]})
            break
    return out


def manufacturer_named_in_text(text="") -> str:
    found = _manufacturers_named_in_text(text)
    return found[0]["name"] if len(found) == 1 else ""


def manufacturer_codes_for_name(name="") -> list[str]:
    fams = families_for_manufacturer_name(name)
    return [code for c in COMPANIES if c["fam"] in fams for code in c["codes"]]


def brand_codes_for_manufacturer_name(name="") -> set:
    out: set = set()
    for c in COMPANIES:
        for pat, codes in c.get("brands") or []:
            if test(pat, str(name or ""), "i"):
                out.update(codes)
    return out


def _manufacturer_matches(p, name) -> bool:
    fams = families_for_manufacturer_name(name)
    if fams:
        return _shares_family(p.get("manufacturer"), fams)
    return str(name).lower() in f"{p.get('manufacturer')} {p.get('description')}".lower()


def _is_rochester_built(p) -> bool:
    return test(r"(?:^|[;,\s])REI(?:$|[;,\s])", str(p.get("manufacturer") or ""), "i")


def must_term_hit(p, term="") -> bool:
    if phrase_in(_blob(p), term):
        return True
    if not is_identifier_term(term):
        return False
    key = replace(replace(str(term).upper(), r"X+$", "", "i"), r"[^A-Z0-9]", "", "g")
    if len(key) < 3:
        return False
    hay = f"{part_key(p.get('mpn'))} {part_key(p.get('generic'))} {replace(str(p.get('description') or '').upper(), r'[^A-Z0-9 ]', '', 'g')}"
    return key in hay


RELEVANCE_RANKS = 25


def _in_stock_snapshot(p) -> bool:
    return test(r"^in stock", str(p.get("stockingOption") or "").strip(), "i")


def _onhand(p) -> float:
    v = p.get("onHandSnapshot")
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and v else 0


def find_parts_by_requirement(q=None) -> list:
    q = q or {}
    profiles = q.get("profiles")
    if profiles is None:
        st = load_part_index()
        profiles = st["profiles"] if st else None
    if not profiles:
        return []
    groups = {str(g).lower() for g in q.get("groups") or []}
    device = [d for d in q.get("deviceTerms") or [] if d]
    must = [m for m in q.get("mustTerms") or [] if m]
    must_ids = [m for m in must if is_identifier_term(m)]
    must_words = [m for m in must if not is_identifier_term(m)]
    any_terms = [a for a in q.get("anyTerms") or [] if a]
    exclude = {part_key(k) for k in q.get("excludeKeys") or []}
    exclude_mfr = {f for m in q.get("excludeManufacturers") or [] for f in manufacturer_families(m)}
    mfr = str(q.get("manufacturer") or "").lower()
    pkg = replace(str(q.get("packageHint") or "").lower(), r"[^a-z0-9]", "", "g")
    brand_codes = brand_codes_for_manufacturer_name(q.get("manufacturer"))
    if not groups and not device:
        return []
    desc_check = q.get("descriptionCheck")
    doc_rel = q.get("docRelevance") or {}
    scored = []
    for p in profiles:
        _blob(p)
        if q.get("requireDocs") and not p.get("documentIds"):
            continue
        if part_key(p.get("mpn")) in exclude:
            continue
        if exclude_mfr and _shares_family(p.get("manufacturer"), exclude_mfr):
            continue
        in_group = bool(groups) and (str(p.get("group")).lower() in groups or str(p.get("subcategory")).lower() in groups)
        device_hit = any(phrase_in(p.get("description"), d) for d in device)
        if not in_group and not device_hit:
            continue
        if q.get("strictGroups") and groups and not in_group:
            continue
        if must_ids and not any(must_term_hit(p, m) for m in must_ids):
            continue
        words_missing = bool(must_words) and not all(must_term_hit(p, m) for m in must_words)
        if words_missing and not p.get("documentIds"):  # catalogue words decide only when there is no datasheet to check
            continue
        if mfr and not _manufacturer_matches(p, mfr) and not (_is_rochester_built(p) and any(is_identifier_term(m) for m in must)):
            continue
        desc = desc_check(p) if callable(desc_check) else None
        if desc is False and not p.get("documentIds"):  # a datasheet, when indexed, is the source of truth
            continue
        score = (3 if in_group else 0) + ((1 if in_group else 3) if device_hit else 0) + (4 if desc == "confirmed" else 0) - (2 if words_missing else 0)
        for a in any_terms:
            if must_term_hit(p, a):
                score += q.get("anyWeight") or 1.5
        for a in q.get("avoidTerms") or []:
            if phrase_in(p["_blob"], a):
                score -= 6
        if pkg and pkg in replace(str(p.get("package")).lower(), r"[^a-z0-9]", "", "g"):
            score += 2
        if brand_codes and any(c in brand_codes for c in split(str(p.get("manufacturer") or "").upper(), r"[;,\s]+", "")):
            score += 4
        rel, rel_bonus = None, 0.0
        if doc_rel:
            for d in p.get("documentIds") or []:
                r = doc_rel.get(d)
                if r and (not rel or r["rank"] < rel["rank"]):
                    rel = r
            if rel:
                rel_bonus = max(0.0, 6 * (1 - (rel["rank"] - 1) / RELEVANCE_RANKS)) * min(1, len(doc_rel) / 15)
            score += rel_bonus
        stock_bonus = 0  # stock breaks ties only (sort below), it never outranks the request fit
        if p.get("datasheetUrl"):
            score += 0.5
        scored.append({"p": p, "score": score, "desc": desc, "rel": rel, "stockBonus": stock_bonus, "relBonus": rel_bonus})
    scored.sort(key=lambda s: (-s["score"], s["rel"]["rank"] if s["rel"] else 1e9, -(1 if s["p"].get("documentIds") else 0),
                               -(1 if _in_stock_snapshot(s["p"]) else 0), -_onhand(s["p"])))
    per_family = q.get("perFamily") or 2
    families: dict = {}
    for s in scored:
        fam = part_key(s["p"].get("generic")) or part_key(s["p"].get("mpn"))
        families.setdefault(fam, []).append(s)
    limit = q.get("limit") or 30
    out = []
    for members in families.values():
        members.sort(key=lambda s: (-(s["score"] - (s["stockBonus"] or 0) - (s["relBonus"] or 0)),
                                    -(1 if _in_stock_snapshot(s["p"]) else 0), -_onhand(s["p"])))
        for s in members[:per_family]:
            item = {**s["p"], "_score": s["score"]}
            if s["desc"]:
                item["_desc"] = s["desc"]
            if s["rel"]:
                item["_relevance"] = s["rel"]
            out.append(item)
            if len(out) >= limit:
                return out
    return out


SPEC_TOKEN_RE = r"(\d+(?:\.\d+)?)\s*(v|a|ma|ua|µa|w|mw|ohm|Ω|k|m|mhz|khz|ghz|%|ns|us|ms|bit|ch|°c)\b"


def _numtok(s: str) -> str:
    return num_str(num(s))


def spec_tokens(text="") -> dict:
    return dict.fromkeys((f"{_numtok(m.group(1))}{m.group(2).lower()}" for m in match_all(SPEC_TOKEN_RE, str(text), "gi")), True)


def _near_spec(token, sset) -> bool:
    m = search(r"^(\d+(?:\.\d+)?)(.+)$", token)
    if not m:
        return False
    v = float(m.group(1))
    for t in sset:
        n = search(r"^(\d+(?:\.\d+)?)(.+)$", t)
        if n and n.group(2) == m.group(2) and v > 0 and abs(float(n.group(1)) - v) / v <= 0.01:
            return True
    return False


def core_number(mpn="") -> str:
    m = search(r"^[A-Z]{1,5}(\d{3,5})", str(mpn).upper())
    return m.group(1) if m else ""


def package_family(pkg="") -> str:
    m = search(r"(SOIC|SOP|SSOP|TSSOP|MSOP|QFN|DFN|QFP|LQFP|TQFP|BGA|DIP|PDIP|SOT|TO|SC|LCC|PLCC|CDIP|CERDIP|CFP|SON|WSON|VSON|UQFN|WLCSP|DPAK|D2PAK)[- ]?\d*", str(pkg).upper())
    return m.group(1) if m else ""


def profile_from_catalog_product(p=None) -> dict:
    p = p or {}
    f = p.get("fields") or {}

    def v(k):
        x = f.get(k)
        val = x.get("value") if isinstance(x, dict) and "value" in x else x
        return str(val if val is not None else "").strip()

    pins = num(v("PackagePinCount__c"))
    return {"productId": p.get("id"), "mpn": v("ProductCode"), "generic": v("ProductGeneric__c"), "sku": v("StockKeepingUnit"),
            "manufacturer": v("Manufacturer__c"), "description": v("Description"), "category": v("TechnologyCategory__c"),
            "subcategory": v("TechnologySubcategory__c"), "group": v("TechnologyGroup__c"), "package": v("PackageType__c"),
            "pins": (int(pins) if pins == int(pins) else pins) if math.isfinite(pins) and pins else None,
            "stockingOption": v("StockingOptions__c"), "datasheetUrl": v("DataSheetURL__c"), "live": True}


def find_replacement_candidates(part="", limit: int = 12, prefer_in_stock: bool = True, original_profile=None, exclude_keys=None,
                                exclude_manufacturers=None, manufacturer: str = "", profiles=None) -> dict:
    pool = profiles
    if pool is None:
        st = load_part_index()
        pool = st["profiles"] if st else None
    orig = original_profile or (None if profiles is not None else find_part_profile(part))
    if not pool or not orig:
        return {"original": None, "candidates": []}
    orig_words = {w for w in text_tokens(orig.get("description")) if len(w) >= 3 and not test(r"^\d", w)}
    orig_specs = spec_tokens(orig.get("description"))
    orig_pkg = package_family(orig.get("package"))
    orig_key = part_key(orig.get("mpn"))
    orig_core = core_number(orig.get("mpn"))
    skip = {part_key(k) for k in exclude_keys or []}
    skip_mfr = {f for m in exclude_manufacturers or [] for f in manufacturer_families(m)}
    scored = []
    for p in pool:
        k = part_key(p.get("mpn"))
        if k == orig_key or k in skip:
            continue
        if skip_mfr and _shares_family(p.get("manufacturer"), skip_mfr):
            continue
        if manufacturer and not _manufacturer_matches(p, manufacturer):
            continue
        same_group = bool(orig.get("group")) and p.get("group") == orig.get("group")
        same_sub = bool(orig.get("subcategory")) and p.get("subcategory") == orig.get("subcategory")
        if not same_group and not same_sub:
            continue
        words = text_tokens(p.get("description"))
        shared = sum(1 for w in orig_words if w in words)
        word_sim = shared / len(orig_words) if orig_words else 0
        if word_sim < 0.34:
            continue
        specs = spec_tokens(p.get("description"))
        spec_hits = sum(1 for t in orig_specs if t in specs or _near_spec(t, specs))
        spec_miss = 0
        for t in orig_specs:
            unit = replace(t, r"^[\d.]+", "", "")
            if not (t in specs or _near_spec(t, specs)) and any(replace(x, r"^[\d.]+", "", "") == unit for x in specs):
                spec_miss += 1
        same_pkg = bool(orig_pkg) and package_family(p.get("package")) == orig_pkg
        same_pins = bool(orig.get("pins")) and p.get("pins") == orig.get("pins")
        same_family = bool(part_key(p.get("generic"))) and part_key(p.get("generic")) == part_key(orig.get("generic"))
        same_core = bool(orig_core) and core_number(p.get("mpn")) == orig_core
        score = (3 if same_group else 1) + word_sim * 4 + spec_hits * 3 - spec_miss * 2 + (2 if same_pkg else 0) + (1 if same_pins else 0) + (3 if same_core else 0)
        if prefer_in_stock and _in_stock_snapshot(p):
            score += 2.5
        scored.append({"p": p, "score": score, "match": {"sameGroup": same_group, "samePackageFamily": same_pkg, "samePinCount": same_pins,
                                                          "sharedSpecs": spec_hits, "sameFamily": same_family, "sameCoreNumber": same_core}})
    scored.sort(key=lambda s: -s["score"])
    seen: dict = {}
    cands = []
    for s in scored:
        fam = part_key(s["p"].get("generic")) or part_key(s["p"].get("mpn"))
        n = seen.get(fam, 0)
        if n >= 2:
            continue
        seen[fam] = n + 1
        cands.append({**s["p"], "_score": s["score"], "_match": s["match"]})
        if len(cands) >= limit:
            break
    return {"original": orig, "candidates": cands}

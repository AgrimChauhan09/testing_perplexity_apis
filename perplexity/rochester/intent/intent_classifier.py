"""LLM intent classification for Rochester chat turns (port of server/intent/rochesterIntentClassifier.js)."""
from __future__ import annotations

import hashlib
import json
import math
import os
import time

from ..util.jsre import replace, rx, search, test

ROCHESTER_LLM_INTENTS = ["commerce", "policy", "parametric", "part_technical", "general_theory", "other"]

SYSTEM_PROMPT = 'You classify the LATEST user message in a chat with Rochester Electronics (an authorized distributor and licensed manufacturer of semiconductors). Use the conversation to resolve references ("it", "that", "them", "the part", "those").\n\nReturn ONLY a JSON object:\n{"intent": "<one of: commerce | policy | parametric | part_technical | general_theory | other>",\n "part": "<the orderable part number this turn is about — named now or clearly referenced from the conversation — else empty string>",\n "reason": "<max 12 words: what the latest message asks, with references resolved>",\n "needs_site_info": <true | false>,\n "site_query": "<when needs_site_info is true: a standalone web search query for Rochester Electronics\' official website that would find the policy / process page answering this; else empty string>"}\n\nneeds_site_info is true when a correct answer depends on Rochester Electronics\' published policies, procedures or services rather than on a catalogue stock/price number or a datasheet value: delivery, shipping, lead times, order processing or expediting, what information an order or delivery confirmation requires, sourcing and authorization, certificates of conformance, traceability, documentation supplied with parts, quality, returns, warranty, lifecycle / long-term supply programs, website workflows. It is false for a plain stock / price / quantity check and for technical specifications.\n\nIntent definitions:\n- commerce: availability, stock, price, quote, quantity, minimum order, ordering, delivery / shipping timing, arrival dates, lead time, or whether Rochester can supply or ship a quantity of a specific part. Any question about WHEN or WHETHER goods can reach the customer is commerce.\n- policy: questions about Rochester itself and its services or processes, not about a part\'s specifications (this includes sourcing / documentation / certificate / traceability questions even when a part is named): obsolescence / lifecycle support, long-term or multi-year supply needs (annual volumes over several years, "for another N years" — even when a quantity is given, this is a supply-program question, not a stock check), licensed manufacturing, replication, authorized sourcing vs brokers, certificates, traceability, quality, returns, warranty, website / account workflows (uploading a part or BOM list, handling shortfalls, requesting quotes or help, payment methods, order tracking, invoices), Rochester programs, services, markets, locations, careers, news and white papers. "TLS360" / "Through Life Support 360" is a Rochester lifecycle program, NOT a part number (part stays empty).\n- parametric: the user wants candidate parts found, recommended, listed or compared by requirements (device type, voltage, current, temperature, package, manufacturer, stock, power) and has not fixed one specific part; also refinements of such a search ("only ST", "include other manufacturers", "compare the closest matches").\n  A message that only adds or changes requirements during such a search ("Single 5 V supply, rail-to-rail, low offset", "must work at -40 °C") is parametric too, even if an earlier answer recommended a part — the search must be re-run with the new requirements.\n- part_technical: a technical, specification, datasheet, pinout, package, power, compatibility or comparison question about specific identified part(s) — the user is asking ABOUT a part, not adding search requirements. A specific part\'s listing / classification field (ECCN, HTS code, RoHS, REACH, lead-free, MSL) is part_technical too — it is printed on that part\'s catalogue record — not policy.\n- general_theory: a general electronics concept question not about a specific part.\n- other: greetings, thanks, small talk, or anything else.'

_RESOLUTION_BODY = '\nAlso resolve the request into a catalogue query (add these keys to the same JSON):\n "task": "find_parts" when the user wants parts listed / found / recommended by type or requirements; "replacement" when they want an alternative, replacement, substitute, equivalent, cross-reference or second source for a specific part; else "none",\n "device_type": "<the device type in catalogue words, e.g. gate driver, supervisory circuit, LDO regulator, op amp, MOSFET; empty if none>",\n "device_type_variants": [<2-4 other ways a datasheet title or description names this device type, e.g. synchronous buck converter → "step-down converter", "buck regulator", "step-down regulator"; never part numbers>],\n "technology_groups": [<0-3 names copied EXACTLY from CATALOGUE_GROUPS below that this device type belongs to; when the device kind the user named spans several groups, list them (flash → "Serial Flash", "Parallel Flash"; non-volatile memory → "Serial EEPROMs", "Parallel Flash", "Non-Volatile SRAMs"; diode or protection device → "ESD/TVS/Surge/OVP", "Zener Diodes/ Volt Ref", "Rectifier/Schottky Diodes"; optocoupler → "Optocouplers"); pick "Serial …" / "Parallel …" only when the user said so>],\n "must_terms": [<short words a matching part\'s catalogue description or part number literally contains: a device family / architecture / part-number stem ("68000", "80C186", "74HC4067", "ADSP-21xx", "ARM", "Cortex-A"), an interface ("SPI", "I2C"), or a device-defining feature ("high side", "half bridge", "rail-to-rail", "N-channel", "TVS"); only what the user required. NEVER numbers with units, manufacturer names (use "manufacturer"), generic words ("device", "component", "logic device", "family", "compatible"), or application / use words ("legacy", "industrial controller", "firmware storage", "ambient", "gateway", "motor drive", "isolation", "long-term availability"). An "embedded Linux" processor is an application processor: "Cortex-A", not a Cortex-M MCU>],\n "spec_requirements": [<EVERY numeric requirement the user stated, one entry each, none dropped (memory size too: "at least 512 Kbit" → {"parameter": "capacity", "value": 512, "unit": "Kbit", "comparison": "at_least"}), checked against datasheets: {"parameter": "<datasheet parameter, e.g. high-side offset voltage, output current, supply voltage, propagation delay>", "synonyms": [<2-4 symbols / names datasheets print for it, e.g. propagation delay → "tpd", "tPLH", "tPHL"; supply voltage → "VCC", "VDD"; data rate → "signaling rate", "bit rate">], "value": <number>, "value_max": <upper number for a range, else null>, "unit": "<V | mA | W | kHz | MHz | ns | Mbps | kVrms | °C | ...>", "comparison": "<at_least | at_most | about | within>", "condition": "<test condition the user tied to it, e.g. \"VCC = 3.3 V\", else empty>", "mandatory": <false only when the user said if possible / preferably / ideally / nice to have, else true>} - "under", "below", "less than", "<", "max", "or better" for an error / offset / drift / noise / delay / current draw → at_most; "at least", "over", "above", ">", "min" → at_least; a supply / input / operating voltage or temperature the part must work at → within (one value, or value + value_max for a range: "-40 to 85 °C" → {"parameter": "operating temperature", "synonyms": ["TA"], "value": -40, "value_max": 85, "unit": "°C", "comparison": "within"}); e.g. "600V high-side gate drivers" → {"parameter": "high-side offset voltage", "value": 600, "unit": "V", "comparison": "at_least"}>],\n "datasheet_features": [<qualitative device features the user asked for that a short catalogue description may not state, each {"feature": "<short phrase>", "variants": [<other ways a datasheet writes it>], "mandatory": <false only for if possible / preferably / ideally, else true>}: terminal / pin count ("2-terminal" → variants ["two-terminal", "2-lead"]), output type ("open-drain", "push-pull", "current output"), construction or qualification ("hermetic", "AEC-Q100", "radiation hardened"), functional features ("shutdown pin", "power-good", "watchdog", "thermal shutdown"); an absence the user asks for is written as the presence datasheets state ("no external FETs" → {"feature": "integrated FETs", "variants": ["integrated MOSFETs", "integrated power MOSFETs", "integrated power stage"]}; "no external crystal" → "internal oscillator"); a qualifier the user attached to a number is ALSO a feature ("5 kVrms reinforced isolation" → spec isolation voltage ≥ 5 kVrms AND feature "reinforced isolation"; "rail-to-rail output" → feature); a feature may also be in must_terms; never numbers with units (spec_requirements), manufacturer names, stock words or application words>],\n "other_requirements": [<every OTHER requirement the user stated that the keys above do not hold, as short phrases (interface or readout such as "I2C digital readout of bus voltage and current", "bidirectional", "0.1% gain error", "quiescent current under 1 uA", "1/32 microstepping", "default output high"); never a feature the user said is not needed / optional; never the application or context the part is for ("for a 400 V battery-management board", "for a motor drive"): that is not a part requirement; empty when none>]. A voltage in the application that the part itself must withstand IS a spec requirement: an isolated part on a 400 V battery or bus → {"parameter": "working isolation voltage", "synonyms": ["VIOWM", "VIORM"], "value": 400, "unit": "V", "comparison": "at_least"} (an isolation rating the user states, e.g. "5 kVrms isolation", stays {"parameter": "isolation voltage", "synonyms": ["VISO", "withstand isolation voltage"]}; never turn it into the working voltage); a non-isolated part on a 48 V bus → its supply / input / bus voltage rating at_least 48 V,\n "package": "<package the user required, e.g. 8-SOIC, else empty>",\n "manufacturer": "<manufacturer the user required, else empty>",\n "in_stock_required": <true when the user asks for parts in stock / available stock / available now>,\n "quantity": <the order quantity as a number, or null>,\n "replacement_for": "<the part to replace when task is replacement, resolved from the conversation, else empty>",\n "exclude_shown_parts": <true when the user wants other / more / different options than the parts already listed in the conversation>,\n "different_manufacturer": <true when the user wants parts from a different manufacturer than the ones already listed>\n\nNever put a part number or family stem in any key unless the user wrote it in the conversation: candidate parts are found in the catalogue and datasheets, not suggested by you.\nA follow-up such as "any other part?", "from a different manufacturer?", "cheaper ones?", "only 8-SOIC" right after a part list keeps the same task and target (same replacement_for / device type) with the new constraint.\nIn a follow-up of the same search ("It needs to operate at −40 °C", "Which options have the lowest dropout?", "Now include other manufacturers"), the resolution must carry EVERY requirement from the user\'s earlier messages in that search — device type, all spec_requirements (e.g. output voltage 3.3 V, output current ≥ 500 mA, input 5 V), other_requirements, package, manufacturer, in_stock_required — plus the new one. Drop or change a requirement only when the user explicitly removes or changes it ("include other manufacturers" removes only the manufacturer).\nFor a fixed-output regulator name the output voltage parameter "output voltage" (comparison "about") and the input "input voltage"; an operating-temperature range such as −40 °C to 85 °C is {"parameter": "operating temperature", "value": -40, "value_max": 85, "unit": "°C", "comparison": "within"}; a minimum alone such as −40 °C is {"value": -40, "comparison": "within"}.\n\n'


def resolution_prompt(groups=None) -> str:
    groups = groups or []
    if not groups:
        return ""
    return "\n" + _RESOLUTION_BODY + "CATALOGUE_GROUPS: " + " | ".join(groups)


_groups_cache: list[str] | None = None


def catalogue_groups() -> list[str]:
    global _groups_cache
    if _groups_cache:
        return _groups_cache
    try:
        from ..rag.part_source import technology_group_names
        _groups_cache = technology_group_names(min_count=5)[:220]
    except Exception:
        _groups_cache = []
    return _groups_cache


NUMERIC_TERM_RE = rx(r"^\s*[<>≥≤]?\s*\d+(?:\.\d+)?\s*(?:k|m|µ|u)?(?:v|a|w|hz|ohm|Ω|°c|c|f|h)\b", "i")
UNIT_RE = rx(r"^(?:(k|m|µ|μ|u|n|p|g)?(v|a|w|hz|ohm|Ω|°c|f|h|s|bps)(?:rms|pk|peak|dc)?|(?:k|m|g)?(?:bits?|b|bytes?)|(?:kilo|mega|giga)(?:bits?|bytes?))$", "i")


def _js_number(v) -> float:
    if v is None:
        return math.nan
    if isinstance(v, bool):
        return float(v)
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip()
    if s == "":
        return 0.0
    try:
        return float(s)
    except ValueError:
        return math.nan


def _num_out(x: float):
    return int(x) if float(x).is_integer() else x


def parse_spec_requirements(raw, must_terms=None) -> list[dict]:
    out = []
    for r in raw if isinstance(raw, list) else []:
        r = r if isinstance(r, dict) else {}
        value = _js_number(r.get("value"))
        unit = str(r.get("unit") or "").strip()
        if not math.isfinite(value) or not UNIT_RE.search(replace(unit, r"\s", "", "g")):
            continue
        cmp = str(r.get("comparison") or "at_least").lower()
        vmax = _js_number(r.get("value_max")) if r.get("value_max") not in (None, "") else math.nan
        lo, hi = (min(value, vmax), max(value, vmax)) if math.isfinite(vmax) else (value, None)
        out.append({"parameter": str(r.get("parameter") or "").strip()[:60], "value": _num_out(lo), "unit": unit,
                    **({"valueMax": _num_out(hi)} if hi is not None else {}),
                    "comparison": cmp if cmp in ("at_least", "at_most", "about", "within") else "at_least",
                    "synonyms": [x[:24] for x in _list(r.get("synonyms"))][:5],
                    "condition": str(r.get("condition") or "").strip()[:40],
                    "mandatory": r.get("mandatory") is not False and str(r.get("mandatory")).lower() != "false"})
    for t in must_terms or []:
        m = search(r"^\s*[<>≥≤]?\s*(\d+(?:\.\d+)?)\s*((?:k|m|µ|u)?(?:v|a|w|hz|ohm|Ω|°c|f|h))\b", str(t), "i")
        if m and not any(x["value"] == float(m.group(1)) and x["unit"].lower() == m.group(2).lower() for x in out):
            out.append({"parameter": "", "value": _num_out(float(m.group(1))), "unit": m.group(2), "comparison": "at_least", "mandatory": True})
    return out


def _list(v) -> list[str]:
    items = v if isinstance(v, list) else ([v] if v else [])
    return [s for s in (str(x if x is not None else "").strip() for x in items) if s]


def _true(v) -> bool:
    return v is True or str(v).lower() == "true"


def parse_resolution(obj=None, groups=None):
    obj, groups = obj or {}, groups or []
    task = str(obj.get("task") or "none").lower()
    if task not in ("find_parts", "replacement"):
        return None
    known = {g.lower(): g for g in groups}
    qraw = obj.get("quantity")
    qty = _js_number(replace("" if qraw is None else str(qraw), r"[^0-9.]", "", "g"))
    feats = []
    for f in obj.get("datasheet_features") if isinstance(obj.get("datasheet_features"), list) else []:
        f = {"feature": f, "variants": []} if isinstance(f, str) else (f if isinstance(f, dict) else {})
        feat = {"feature": str(f.get("feature") or "").strip()[:40],
                "variants": [s for s in (str(x or "").strip()[:40] for x in (f.get("variants") if isinstance(f.get("variants"), list) else [])) if s][:4],
                "mandatory": f.get("mandatory") is not False and str(f.get("mandatory")).lower() != "false"}
        if feat["feature"] and not NUMERIC_TERM_RE.search(feat["feature"]):
            feats.append(feat)
    specs = parse_spec_requirements(obj.get("spec_requirements"), _list(obj.get("must_terms")))
    sym = {"at_least": ">=", "at_most": "<=", "about": "about"}
    # Requirements the finder cannot check against a datasheet (non-numeric asks, or beyond 10 specs / 8 features) stay visible as
    # "not checked", so a row is never a full match on them.
    other = [t[:80] for t in _list(obj.get("other_requirements"))][:6]
    other += [f"{x['parameter'] or 'value'} {sym.get(x['comparison'], x['comparison'])} {x['value']} {x['unit']}" for x in specs[10:]] + [f["feature"] for f in feats[8:]]
    return {
        "task": task, "deviceType": str(obj.get("device_type") or "").strip()[:60],
        "technologyGroups": [known[g.lower()] for g in _list(obj.get("technology_groups")) if g.lower() in known][:3],
        "mustTerms": [t[:40] for t in _list(obj.get("must_terms")) if not NUMERIC_TERM_RE.search(t)][:4],
        "specRequirements": specs[:10], "otherRequirements": other,
        "deviceTypeVariants": [x[:40] for x in _list(obj.get("device_type_variants"))][:4],
        "datasheetFeatures": feats[:8], "packageHint": str(obj.get("package") or "").strip()[:40],
        "manufacturer": str(obj.get("manufacturer") or "").strip()[:40], "inStockRequired": _true(obj.get("in_stock_required")),
        "quantity": _num_out(qty) if math.isfinite(qty) and qty > 0 else None,
        "replacementFor": str(obj.get("replacement_for") or "").strip()[:64],
        "excludeShownParts": _true(obj.get("exclude_shown_parts")), "differentManufacturer": _true(obj.get("different_manufacturer")),
    }


PART_SEARCH_RE = rx(r"\b(?:i\s+need|we\s+need|find|recommend|suggest|looking\s+for|what\s+(?:parts|options)|which\s+(?:parts|devices)|do\s+you\s+have)\b", "i")
CACHE_TTL_MS = 120_000
_cache: dict[str, dict] = {}


def _now() -> int:
    return int(time.time() * 1000)


def _tail_key(messages=None, user_query: str = "") -> str:
    lst = [m for m in (messages if isinstance(messages, list) else []) if m and m.get("role") in ("user", "assistant")][-6:]
    tail = "\n".join(f"{m['role']}:{str(m.get('content') or '')[:400]}" for m in lst)
    return hashlib.sha1(f"{str(user_query or '').strip().lower()}\n{tail}".encode()).hexdigest()


def remember_rochester_llm_intent(user_query, messages, intent) -> None:
    if not intent:
        return
    now = _now()
    for k in [k for k, v in _cache.items() if now - v["at"] > CACHE_TTL_MS]:
        del _cache[k]
    _cache[_tail_key(messages, user_query)] = {"at": now, "intent": intent}


def get_rochester_llm_intent(user_query: str = "", messages=None):
    hit = _cache.get(_tail_key(messages, user_query))
    if not hit or _now() - hit["at"] > CACHE_TTL_MS:
        return None
    return hit["intent"]


SITE_INFO_CUES = rx(r"\b(deliver\w*|ship\w*|lead[\s-]?times?|expedit\w*|arriv\w*|reach\w*|transit|courier|freight|incoterms?|customs|export|import duty|tariff|certificat\w*|c\s?of\s?c|coc|traceab\w*|documentation|paperwork|warrant\w*|returns?|rma|quality|authori[sz]\w*|broker\w*|counterfeit|lifecycle|life[\s-]?cycle|obsolete|eol|end[\s-]of[\s-]life|last[\s-]time[\s-]buy|ltb|long[\s-]term|years?|annual\w*|replicat\w*|licensed|account|upload|bom|payment|terms|credit|invoice|how (?:do|can) i (?:order|buy|place)|order process|process|policy|policies|when (?:will|can|would))\b", "i")
PART_LISTING_FIELD_RE = rx(r"\b(?:eccn|export\s+control\s+classification(?:\s+number)?|export\s+classification|hts(?:\s+code)?|harmoni[sz]ed\s+tariff|schedule\s+b|rohs|reach\s+complian\w*|lead[\s-]?free|pb[\s-]?free|msl|moisture\s+sensitivity)\b", "i")
LISTING_POLICY_RE = rx(r"\b(?:certificat\w*|c\s?of\s?c|coc|traceab\w*|documentation|paperwork|policy|policies|all\s+(?:your\s+)?(?:parts|products)|every\s+part|do\s+you\s+(?:provide|offer|supply))\b", "i")
DEVICE_BEHAVIOUR_RE = rx(r"\b(?:sleep\w*|wake\w*|standby|shut\s?down|quiescent|supply\s+current|current|voltage|draws?|threshold|pins?|frequency|timing|delay|propagation|rise|fall|duty|pwm|thermal|junction|dissipat\w*|resistor|capacitor|inductor|gain|offset|noise|bandwidth|slew|hysteresis|uvlo|lockout|soft[\s-]?start|enable|clamp|register|output|input|logic\s+(?:high|low)|coast|brake|decay|bridge|fet|mosfet|rds\(?on\)?)\b", "i")
ROCHESTER_POLICY_WORD_RE = rx(r"\b(?:ship\w*|deliver\w*|lead[\s-]?times?|warrant\w*|returns?|rma|certificat\w*|c\s?of\s?c|traceab\w*|counterfeit|authori[sz]ed|quality\s+(?:system|policy|standard)|payment|invoice|terms|account|order\w*|stock|price|pricing|quote|eccn|hts|rohs|reach\b|export|tariff|lifecycle|obsolete|eol|last[\s-]time[\s-]buy|policy|policies|rocelec|rochester)\b", "i")


def is_part_listing_field_question(intent, user_query: str = "") -> bool:
    q = str(user_query or "")
    if not intent or intent.get("intent") != "policy" or not str(intent.get("part") or "").strip():
        return False
    return bool(PART_LISTING_FIELD_RE.search(q)) and not LISTING_POLICY_RE.search(q)


def is_device_behaviour_misread_as_policy(llm, q: str = "", topic_hint: str = "") -> bool:
    if not llm or llm.get("intent") != "policy":
        return False
    if not str(llm.get("part") or topic_hint or "").strip():
        return False
    text = str(q or "")
    return bool(DEVICE_BEHAVIOUR_RE.search(text)) and not ROCHESTER_POLICY_WORD_RE.search(text)


def is_device_behaviour_misread_as_commerce(llm, q: str = "", topic_hint: str = "") -> bool:
    """"At power-up the bulk cap draws 2 A for 5 ms. OK?" on a part thread is a rating question, not an order:
    no commerce / replacement word, and it names device behaviour or an electrical value."""
    if not llm or llm.get("intent") != "commerce":
        return False
    if not str(llm.get("part") or topic_hint or "").strip():
        return False
    text = str(q or "")
    if ROCHESTER_POLICY_WORD_RE.search(text) or test(r"\b(?:replace\w*|cross|equivalent|alternative|substitut\w*|buy|cost|quantity|qty|pcs|units?|available|availability)\b|\$", text, "i"):
        return False
    return bool(DEVICE_BEHAVIOUR_RE.search(text) or test(r"\d\s*(?:[mµuk]?[AVW]|m?s|[kM]?Hz|°C)\b", text))


def requires_site_info(intent, user_query: str = "") -> bool:
    if not (intent or {}).get("needsSiteInfo"):
        return False
    if intent.get("intent") in ("commerce", "parametric"):
        return bool(SITE_INFO_CUES.search(str(user_query or "")))
    return True


def parse_intent_json(text: str = "", groups=None):
    groups = groups or []
    m = search(r"\{[\s\S]*\}", str(text or "").strip())
    if not m:
        return None
    try:
        obj = json.loads(m.group(0))
        if not isinstance(obj, dict):
            return None
        intent = str(obj.get("intent") or "").strip().lower()
        if intent not in ROCHESTER_LLM_INTENTS:
            task = str(obj.get("task") or intent).strip().lower()
            if test(r"replace|cross|equivalent|alternative|substitut", task):
                intent = "commerce"
                if not obj.get("task"):
                    obj["task"] = "replacement"
            elif test(r"find|recommend|search|parametric", task):
                intent = "parametric"
            else:
                return None
        nsi = _true(obj.get("needs_site_info"))
        return {"intent": intent, "part": str(obj.get("part") or "").strip()[:64], "reason": str(obj.get("reason") or "").strip()[:160],
                "needsSiteInfo": nsi, "siteQuery": str(obj.get("site_query") or "").strip()[:300] if nsi else "",
                "resolution": parse_resolution(obj, groups)}
    except Exception:
        return None


async def classify_rochester_turn_with_llm(user_query: str = "", messages=None, call_chat=None):
    q = str(user_query or "").strip()
    if not q or not callable(call_chat):
        return None
    cached = get_rochester_llm_intent(q, messages)
    if cached:
        return cached
    groups = [] if os.environ.get("ROCHESTER_QUERY_RESOLUTION") == "0" else catalogue_groups()
    conv = [m for m in (messages if isinstance(messages, list) else []) if m and m.get("role") in ("user", "assistant")][-9:-1]
    conversation = [{"role": m["role"], "content": str(m.get("content") or "")[:700 if m["role"] == "assistant" else 400]} for m in conv]
    try:
        text = await call_chat({"temperature": 0, "max_tokens": 1400 if groups else 220, "messages": [
            {"role": "system", "content": SYSTEM_PROMPT + resolution_prompt(groups)},
            {"role": "user", "content": json.dumps({"conversation": conversation, "latest_message": q}, ensure_ascii=False)}]})
        parsed = parse_intent_json(text, groups)
        if not parsed:
            return None
        if groups and not parsed["resolution"] and parsed["intent"] in ("parametric", "commerce", "general_theory") and PART_SEARCH_RE.search(q) and len(q) >= 40:
            try:
                retry_text = await call_chat({"temperature": 0, "max_tokens": 1400, "messages": [
                    {"role": "system", "content": SYSTEM_PROMPT + resolution_prompt(groups)},
                    {"role": "user", "content": json.dumps({"conversation": [], "latest_message": q}, ensure_ascii=False)},
                    {"role": "system", "content": 'Return ONE JSON object with the intent keys AND "task" plus every catalogue-query key listed above (task, device_type, technology_groups, must_terms, spec_requirements, datasheet_features, other_requirements, package, manufacturer, in_stock_required, quantity, replacement_for, exclude_shown_parts, different_manufacturer).'}]})
            except Exception:
                retry_text = ""
            retry = parse_intent_json(retry_text, groups) if retry_text else None
            if retry and retry.get("resolution"):
                parsed = {**parsed, "resolution": retry["resolution"], "resolutionRetried": True}
        if is_part_listing_field_question(parsed, q):
            parsed = {**parsed, "intent": "part_technical", "needsSiteInfo": False, "siteQuery": "", "listingFieldOverride": True}
        if is_device_behaviour_misread_as_policy(parsed, q):
            parsed = {**parsed, "intent": "part_technical", "needsSiteInfo": False, "siteQuery": "", "deviceBehaviourOverride": True}
        if parsed["needsSiteInfo"] and not requires_site_info(parsed, q):
            parsed.update(needsSiteInfo=False, siteQuery="", siteInfoDropped=True)
        intent = {**parsed, "source": "llm"}
        remember_rochester_llm_intent(q, messages, intent)
        return intent
    except Exception:
        return None

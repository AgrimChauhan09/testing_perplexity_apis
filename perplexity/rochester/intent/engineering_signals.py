"""Engineering-vs-commerce signal helpers (port of server/intent/rochesterEngineeringSignals.js)."""
from __future__ import annotations

from ..util.jsre import match_all, replace, rx, test

ENGINEERING_HOW_MANY_OBJECT_RE = rx(r"\b(?:timers?|peripherals?|pins?|gpio|uart|spi|i2c|iic|adc|dac|channels?|ports?|cores?|cpus?|interrupts?|pwm|dma|buses|can|usb|ethernet|serial|memory|banks?|registers?|comparators?|op[- ]?amps?|mosfets?|transistors?|gates?|flip[- ]?flops?|bits?|levels?|stages?|filters?|coefficients?|lsbs?|codes?|counts?|steps?|taps?|years?|hours?|days?|cycles?|writes?|erases?|bytes?|pages?|seconds?)\b", "i")


def is_engineering_how_many_question(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q or not test(r"\bhow many\b", q, "i"):
        return False
    # "how many LSBs / ppm / codes does that cost" counts a technical quantity, even with the verb "cost".
    if test(r"\bhow many\s+(?:more\s+|extra\s+)?(?:lsbs?|bits?|codes?|counts?|steps?|taps?|ppm|db|degrees?|ohms?|ns|µs|us|ms|cycles?|pulses?|samples?|turns?|nodes?|devices?\s+(?:can|on)|loads?)\b", q, "i"):
        return True
    if test(r"\b(?:units?|pieces?|pcs|qty|quantity|in\s+stock|available|inventory|on\s+hand)\b", q, "i"):
        return False
    if test(r"\b(?:stock|price|pricing|cost|inventory|availability)\b", q, "i"):
        return False
    if test(r"\bhow many\s+\d", q, "i"):
        return False
    if ENGINEERING_HOW_MANY_OBJECT_RE.search(q):
        return True
    return test(r"\bhow many\s+(?:does|do)\s+(?:it|this|that|the)\s+have\b", q, "i")


ENGINEERING_HOW_MUCH_OBJECT_RE = rx(r"\b(?:power|current|hysteresis|capacitor|resistor|inductor|bias|quiescent|voltage|heat|energy|charge|gain|noise|time|margin|headroom|error|drift|ripple|dissipat\w*|load|memory|flash|ram|sram|eeprom|storage|bandwidth|resistance|capacitance|inductance|offset|leakage|temperature|rise|drop|junction|differential|isolation|attenuation|loss|swing|delay|jitter|frequency|signal|output|input|change|shift|variation|torque|force|pressure|watts?|amps?|volts?|improv\w*|reduc\w*|increas\w*|decreas\w*|lower\w*|rais\w*|affect\w*|degrad\w*|rejection|accuracy|precision|efficiency|speed|range|esd|surge|transient|overvoltage|avalanche|stress|abuse|shock|take|takes|handle|withstand|survive|tolerate|sink|source|absorb|deliver|draw|draws|consume|require|need)\b", "i")
HOW_MUCH_COMMERCE_RE = rx(r"\b(?:price|pricing|priced|cost|costs|stock|inventory|order|buy|purchase|pay|quote|rfq|moq|units?|pieces?|pcs|usd|dollars?|lead\s+time)\b|\$", "i")


def is_engineering_how_much_question(text: str = "") -> bool:
    q = str(text or "")
    if not test(r"\bhow\s+much\b", q, "i") or HOW_MUCH_COMMERCE_RE.search(q):
        return False
    return any(ENGINEERING_HOW_MUCH_OBJECT_RE.search(m.group(1)) for m in match_all(r"\bhow\s+much\b((?:\s+[^\s?.!,;:]+){1,10})", q, "gi"))


def mask_engineering_how_much(text: str = "") -> str:
    q = str(text or "")
    return replace(q, r"\bhow\s+much\b", "what amount of", "gi") if is_engineering_how_much_question(q) else q


def is_engineering_spec_numeric_turn(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q:
        return False
    if test(r"[°º]\s*[cf]\b|[°º][cf]\b", q, "i") or test(r"\b(?:celsius|fahrenheit|kelvin)\b", q, "i"):
        return True
    if test(r"\b(?:operat(?:e|ing|ion)|storage|ambient|junction|extended|industrial|military)\b", q, "i") and test(r"\b(?:temp|temperature)\b", q, "i"):
        return True
    if test(r"\b(?:must|should|needs?\s+to|has\s+to)\s+(?:operate|work|run|function|survive)\s+(?:at|down\s+to|from|over|up\s+to|between)\b", q, "i"):
        return True
    if test(r"\b(?:operate|operating)\s+at\b", q, "i"):
        return True
    return (test(r"\b[-−]?\d+(?:\.\d+)?\s*(?:mv|v|kv|ma|ua|µa|na|a|w|mw|hz|khz|mhz|ghz|pf|nf|uf|µf|mf|uh|mh|ppm|db|dbm|ohm|Ω|kohm|mohm|bits?|kb|mb|ns|µs|us|ms|nc)(?:rms|pk|pp|p-p|dc|ac)?\b", q, "i")
            or test(r"\b\d+(?:\.\d+)?\s*[kmµun]?Ω", q, "i"))


def _is_part_technical_deep_dive_wording(q: str = "") -> bool:
    return test(r"\b(tell me more|more details?|full details?|give me more|deep dive|technical overview)\b", q, "i") and not test(r"\b(price|stock|cost|pieces?|units?)\b", q, "i")


def is_procurement_keyword_in_technical_context(text: str = "") -> bool:
    q = mask_engineering_how_much(str(text or "").strip())
    if not q:
        return False
    if test(r"\b(stock|in stock|price|pricing|cost|moq|quote|rfq|availability|inventory|pieces?|pcs|qty|quantity needed|how much|unit price|for\s+\d[\d,]*\s*(?:units?|pieces?|pcs))\b", q, "i"):
        return False
    if test(r"\bneed\s+[\d,]+\b", q, "i"):
        return False
    if test(r"\bcan\s+you\s+supply\b", q, "i") and test(r"\b\d[\d,]*", q):
        return False
    if test(r"\b(full|complete|all)\s+(?:spec|detail|technical|datasheet|overview|information|specification)", q, "i"):
        return True
    if test(r"\b(power\s+supply|supply\s+voltage|supply\s+current|input\s+supply|supply\s+range|supply\s+rail|voltage\s+supply)\b", q, "i"):
        return True
    return _is_part_technical_deep_dive_wording(q)


def has_loose_procurement_keyword(text: str = "") -> bool:
    q = str(text or "").strip()
    if not q:
        return False
    return test(r"\b(units?|quantity|qty|supply|fulfill|whole|full|pieces?|pcs)\b", q, "i") and not is_procurement_keyword_in_technical_context(q)

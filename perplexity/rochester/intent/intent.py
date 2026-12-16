"""General intent classification for Rochester grounded chat (port of server/intent/rochesterIntent.js)."""
from __future__ import annotations

from ..util.js import truthy
from ..util.jsre import rx, test
from .engineering_signals import is_engineering_how_many_question, is_engineering_spec_numeric_turn
from .information_need import is_document_cited_as_evidence

INTENTS = {k: k for k in ("SOURCING_DOCUMENTATION_FOLLOWUP", "EXACT_PART_LOOKUP", "COMMERCIAL", "ENGINEERING_DISCOVERY", "REPLACEMENT_LIFECYCLE",
                          "DATASHEET_DOCS", "SHIPPING_DELIVERY", "BOM_PORTAL_WORKFLOW", "COMPARISON", "COMPANY_SUPPORT", "AMBIGUOUS", "OUT_OF_SCOPE")}


def _has_any(text: str, patterns) -> bool:
    return any(test(p, text) if isinstance(p, str) else p.search(text) for p in patterns)


def _result(primary, secondary, hints):
    return {"primary": primary, "secondary": list(dict.fromkeys(secondary)), "promptHints": hints}


def classify_rochester_intent(question: str = "", conversation_state=None) -> dict:
    q = str(question or "").strip()
    lower = q.lower()
    cs = conversation_state or {}
    secondary: list[str] = []
    hints: list[str] = []
    if not q:
        return {"primary": "AMBIGUOUS", "secondary": secondary, "promptHints": ["Ask one focused clarifying question."]}
    if (cs.get("lastClaimType") == "SOURCING_AUTHENTICITY"
            and test(r"\b(document(?:ation|s)?|proof|evidence|certificate|coc|traceability|lot(?:\s+code)?|date code|packing|reel)\b", q, "i")
            and test(r"\b(that|this|it|previous|above|claim|sourc|broker|oem|authorized|original manufacturer)\b", q, "i")):
        return {"primary": "SOURCING_DOCUMENTATION_FOLLOWUP", "secondary": secondary, "promptHints": [
            "Intent: SOURCING_DOCUMENTATION_FOLLOWUP. Resolve the reference to the prior sourcing/authenticity claim, not to product specifications.",
            "Answer only with CoC, lot/date-code traceability, packaging/reel records, and authorized-sourcing policy. Do not include datasheet specs, stock, price, package, ECCN, or HTS."]}
    if (_has_any(lower, [r"\b(weather|recipe|movie|sport|football|crypto|bitcoin|stock market)\b", r"\b(write (me )?a (poem|story|essay))\b"])
            and not _has_any(lower, [rx(r"rocelec|rochester|semiconductor|mpn|part number", "i")])):
        return {"primary": "OUT_OF_SCOPE", "secondary": secondary, "promptHints": [
            "Intent: OUT_OF_SCOPE. Politely redirect to Rochester products, sourcing, engineering search, documentation, and support on rocelec.com."]}
    if _has_any(lower, [r"\bcompare\b", r"\bversus\b", r"\bvs\.?\b", r"\bbetter for\b"]):
        secondary.append("COMPARISON")
        hints.append("Intent: COMPARISON. Use a comparison table under equivalent operating conditions; cite source per important spec.")
    if is_document_cited_as_evidence(q):
        hints.append("Intent: PART_TECHNICAL_QUESTION (datasheet-cited). Answer the technical question directly from datasheet evidence, then cite the verified PDF. Never reply with only a datasheet link.")
    elif _has_any(lower, [r"\bdatasheet\b", r"\bpdf\b", r"\bcompliance\b", r"\bcertificate\b", r"\brohs\b", r"\breach\b", r"\beccn\b", r"\bitar\b", r"\bear\b"]):
        secondary.append("DATASHEET_DOCS")
        hints.append("Intent: DATASHEET_DOCS / COMPLIANCE. Prefer OFFICIAL DATASHEET PDF and product-page fields; mark unknown specs explicitly.")
    eng_numeric = is_engineering_spec_numeric_turn(q) or is_engineering_how_many_question(q)
    if not eng_numeric and _has_any(lower, [r"\b(stock|in stock|availability|price|pricing|moq|quote|rfq|cost|quantity|qty|units?)\b"]):
        secondary.append("COMMERCIAL")
        hints.append("Intent: STOCK_PRICE_AVAILABILITY. User asked for commerce — report only catalogue stock/price in plain prose (no markdown tables); no sales pitch; separate listed stock from supply guarantees.")
    if _has_any(lower, [r"\b(ship|shipping|delivery|lead time|carrier|tracking|order status|when will|arrive)\b"]):
        secondary.append("SHIPPING_DELIVERY")
        hints.append("Intent: SHIPPING_DELIVERY. Do not guarantee dates; ask for quantity, destination, and required date when feasibility is implied.")
    if _has_any(lower, [r"\b(bom|bill of materials|product list|portal|upload|account|login|cart)\b"]):
        secondary.append("BOM_PORTAL_WORKFLOW")
        hints.append("Intent: WORKFLOW. Describe only documented Rochester portal/help workflows; do not invent upload formats or cart automation.")
    if _has_any(lower, [r"\b(obsolete|obsolescence|discontinued|eol|legacy|lifecycle|replacement|substitute|drop[- ]in|pin[- ]compatible|long[- ]term supply)\b"]):
        secondary.append("REPLACEMENT_LIFECYCLE")
        hints.append("Intent: REPLACEMENT_LIFECYCLE. Verify package, pinout, electrical fit, and firmware where relevant; no drop-in claims without evidence.")
    if (_has_any(lower, [r"\b(find|recommend|suggest|need)\b.*\b(mcu|microcontroller|ldo|regulator|mosfet|transistor|op[- ]?amp|sensor|driver|converter)\b",
                         r"\b(at least|minimum|≥|>=)\s*\d+", r"\b(sot|soic|msop|qfn|tqfp|surface[- ]?mount|smd|package)\b"])
            or (conversation_state and any(truthy(cs.get(k)) for k in ("flashMinKb", "temperatureNote", "supplyVoltageV", "gateDriveV")))):
        secondary.append("ENGINEERING_DISCOVERY")
        hints.append("Intent: PRODUCT_SEARCH (parametric). Apply all active constraints as hard filters; recommend only verified matches. Structure: restate the user's goal in prose, then ## Technical overview bullet specs — no **Verdict:** opener and no Attribute | Value tables unless the user asked for stock/price.")
    if _has_any(lower, [r"\b(contact|password|help center|knowledge base|support|sales|warranty|return policy|locations?)\b", r"\btls\s*360\b", r"\bauthorized distribution\b"]):
        secondary.append("COMPANY_SUPPORT")
        hints.append("Intent: SUPPORT_POLICY or COMPANY_INFORMATION. Actionable steps from help/kb snippets only.")
    named_part = bool(cs.get("partNumbers")) or test(r"\b[A-Za-z]{2,}\d{2,}[A-Za-z0-9-]*\b", q)
    if named_part and _has_any(lower, [r"\bdo you (have|stock|carry)\b", r"\blookup\b", r"\bpart number\b", r"\bwhat is\b.*\bmpn\b"]) and "ENGINEERING_DISCOVERY" not in secondary:
        return _result("EXACT_PART_LOOKUP", secondary, hints)
    for k in ("COMPARISON", "REPLACEMENT_LIFECYCLE", "ENGINEERING_DISCOVERY", "DATASHEET_DOCS", "COMMERCIAL", "BOM_PORTAL_WORKFLOW", "SHIPPING_DELIVERY", "COMPANY_SUPPORT"):
        if k in secondary:
            return _result(k, secondary, hints)
    if len(q) < 12 or test(r"^(yes|no|ok|thanks)\b", q, "i"):
        return {"primary": "AMBIGUOUS", "secondary": secondary, "promptHints": [
            "Intent: AMBIGUOUS_QUERY. One short clarifying question OR answer the most likely intent using retrieved context only."]}
    return {"primary": "EXACT_PART_LOOKUP", "secondary": secondary, "promptHints": hints}

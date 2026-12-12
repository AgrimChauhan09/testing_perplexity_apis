"""Claim-level context for follow-ups (port of server/intent/rochesterClaimContext.js)."""
from __future__ import annotations

from ..util.jsre import rx, test

SOURCING_CLAIM_RE = rx(r"\b(not a broker|broker[- ]sourced|authorized(?:\s+source|\s+sourcing|\s+distribution)?|original manufacturer|oem|traceab(?:le|ility)|authentic(?:ity)?|chain of custody)\b", "i")
DOCUMENTATION_RE = rx(r"\b(what|which|show|provide|need|want|can i get|is there).{0,80}\b(document(?:ation|s)?|proof|evidence|certificate|coc|certificate of conformance|traceability|lot(?:\s+code)?|date code|packing|reel)\b", "i")
REFERENCE_RE = rx(r"\b(that|this|it|the (?:previous|above|claim|statement|sourcing))\b", "i")


def extract_last_rochester_claim(messages=None) -> dict:
    lst = messages if isinstance(messages, list) else []
    for msg in reversed(lst):
        if (msg or {}).get("role") != "assistant":
            continue
        text = str(msg.get("content") or "").strip()
        if not text:
            continue
        if SOURCING_CLAIM_RE.search(text):
            return {"type": "SOURCING_AUTHENTICITY", "text": text[:1200]}
        return {"type": "OTHER", "text": text[:1200]}
    return {"type": None, "text": ""}


def is_sourcing_documentation_follow_up(query: str = "", messages=None, claim=None) -> bool:
    q = str(query or "").strip()
    if not q or not DOCUMENTATION_RE.search(q):
        return False
    prior = claim or extract_last_rochester_claim(messages)
    return (prior or {}).get("type") == "SOURCING_AUTHENTICITY" and bool(
        REFERENCE_RE.search(q) or test(r"\b(sourc|broker|oem|original manufacturer|authorized|authentic)", q, "i"))


def sourcing_documentation_contract() -> str:
    return "\n\n".join([
        "For that sourcing/authenticity claim, the relevant evidence is order- and lot-specific—not the component datasheet.",
        "Ask Rochester to confirm the documentation available for the quoted line item: Certificate of Conformance (CoC), manufacturer/lot traceability, date/lot-code identification, and the applicable packaging or reel/label records.",
        "Rochester's authorized-sourcing policy supports the general model, but it does not by itself prove a particular shipment. The CoC and traceability records for the actual lot are the evidence that can support that order.",
    ])

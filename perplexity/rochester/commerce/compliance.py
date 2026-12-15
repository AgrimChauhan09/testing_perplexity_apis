"""Policy / compliance questions (port of server/commerce/rochesterCompliance.js)."""
from __future__ import annotations

from ..util.jsre import test


def is_rochester_compliance_policy_query(query: str = "") -> bool:
    q = str(query or "").strip()
    if not q:
        return False
    if test(r"\baec[- ]?q100\b", q, "i") and test(r"\b(?:all|every|your|rochester|catalog(?:ue)?|products|do you (?:sell|carry|stock|offer))\b", q, "i"):
        return True  # a catalogue-wide question; "AEC-Q100 if possible" inside a product request is a requirement, not policy
    if test(r"\bautomotive[- ]?grade\b", q, "i") and test(r"\b(qualified|qualification|all products?)\b", q, "i"):
        return True
    if test(r"\bare all\b", q, "i") and test(r"\brochester\b", q, "i") and test(r"\b(qualified|automotive|aec|rohs)\b", q, "i"):
        return True
    if test(r"\b(warranty|export control|itar)\b", q, "i") and test(r"\brochester\b", q, "i"):
        return True
    return False


def build_rochester_compliance_policy_answer(query: str = "") -> str:
    q = str(query or "")
    lines = [
        "Qualification and grade (for example **AEC-Q100**, automotive-grade, or RoHS) are **product-specific** on Rochester Electronics — they are not blanket statements for the entire catalogue.",
        "",
        "Check each part’s Rochester product page and official datasheet for lifecycle, compliance, and grade markings. Rochester does not state that all products are automotive-qualified or AEC-Q100 on a single policy page.",
        "",
        "For order-specific or programme qualification questions, contact [Rochester Electronics](https://www.rocelec.com/contact-us).",
    ]
    if test(r"\baec[- ]?q100\b", q, "i"):
        lines.insert(0, "No — **not all** Rochester Electronics products are AEC-Q100 qualified. AEC-Q100 applies only where the manufacturer documents that grade for a specific part number.")
    return "\n".join(lines)

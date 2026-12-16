"""Official non-product evidence for service / policy questions (port of server/rag/rochesterPolicyEvidence.js)."""
from __future__ import annotations

from ..util.jsre import rx, test

POLICY_SOURCES = {
    "lifecycle": {"title": "Rochester lifecycle solutions", "url": "https://www.rocelec.com/solutions",
                  "snippet": "Rochester supports lifecycle continuity through authorized distribution, design and replication services, licensed manufacturing, and manufacturing services. The appropriate path depends on the exact device and program requirements."},
    "manufacturing": {"title": "Rochester manufacturing services", "url": "https://www.rocelec.com/solutions/manufacturing-services",
                      "snippet": "Rochester describes manufacturing capabilities including wafer processing and storage, assembly, test, reliability, and IP archiving for lifecycle-extension programs."},
    "tls360": {"title": "Through Life Support 360™", "url": "https://www.rocelec.com/products/tls360",
               "snippet": "TLS360™ is Rochester's program-level lifecycle assurance for selected mission-critical semiconductor families. Availability and lifecycle horizons must be assessed for the specific program and part family."},
    "quality": {"title": "Rochester quality", "url": "https://www.rocelec.com/quality",
                "snippet": "Rochester publishes its quality policy, certifications, standards, and quality-system resources. Item- and shipment-specific documentation still requires confirmation for the requested part and order."},
    "industrial": {"title": "Rochester industrial lifecycle support", "url": "https://www.rocelec.com/markets/industrial",
                   "snippet": "For long-lifecycle industrial programs, Rochester describes authorized stock support, discontinuation-cycle inventory, and licensed manufacturing where applicable after inventory is depleted."},
    "replication": {"title": "Rochester design and authorized replication", "url": "https://www.rocelec.com/solutions/design-and-authorized-replication",
                    "snippet": "Rochester describes design and authorized replication services for appropriate lifecycle programs. A capability statement is not confirmation that an unspecified device is compatible or can be replicated."},
    "authorized": {"title": "Rochester Electronics is not a broker", "url": "https://www.rocelec.com/news/rochester-electronics-is-not-a-broker",
                   "snippet": "Rochester describes its authorized sourcing model. General sourcing information does not by itself establish item-, lot-, shipment-, or aerospace-specific documentation."},
    "terms": {"title": "Rochester terms and conditions", "url": "https://www.rocelec.com/about/corporate-policies/governance/terms-and-conditions",
              "snippet": "Order-specific allocation, delivery timing, reservation, pricing, and future supply commitments require confirmation through the applicable commercial process."},
    "support": {"title": "Rochester knowledge center", "url": "https://knowledge.rocelec.com/knowledge",
                "snippet": "Rochester's knowledge center is the appropriate starting point for support workflows. Do not promise upload formats, automatic shortfall handling, or document availability unless confirmed for the request."},
}

POLICY_INTENT_RE = rx(r"\b(obsolete|obsolescence|discontinued|eol|end[- ]of[- ]life|legacy|lifecycle|long[- ]term supply|licensed manufacturing|replicat(?:e|ion)|authorized(?:\s+source|\s+distribution|\s+sourcing)?|traceability|traceable|certificate of conformance|\bcoc\b|aerospace[- ]qualified|quality policy|bom|bill of materials|product list|upload|portal workflow|help center|knowledge base|customer support|return policy|warranty|not a broker|broker[- ]sourced|original manufacturer(?:\s+parts?)?|shortfalls?|cannot be (?:filled|fulfilled)|(?:units?|pieces?|pcs)\s+(?:a|per)\s+year|annual(?:ly)?\s+(?:demand|volume|usage|requirement)|for (?:another |the next )?(?:\d+|two|three|four|five|six|seven|eight|nine|ten|several|many) years|years? of supply|supply continuity)\b", "i")
TECHNICAL_DOCUMENT_RE = rx(r"\b(datasheet|data sheet|\bpdf\b|pinout|package|operating voltage|supply voltage|dropout|rds\(?on\)?|electrical characteristics|timing|temperature rating|specification)\b", "i")


def is_rochester_policy_only_turn(query: str = "", topic_hint: str = "", messages=None, conversation_state=None) -> bool:
    q = str(query or "").strip()
    doc_follow_up = ((conversation_state or {}).get("intentPrimary") == "SOURCING_DOCUMENTATION_FOLLOWUP" or (
        test(r"\b(document(?:ation|s)?|proof|evidence|certificate|coc|traceability|lot(?:\s+code)?|date code|packing|reel)\b", q, "i")
        and test(r"\b(that|this|it|previous|above|claim|sourc|broker|oem|authorized|original manufacturer)\b", q, "i")))
    if not q or (not POLICY_INTENT_RE.search(q) and not doc_follow_up):
        return False
    return doc_follow_up or not TECHNICAL_DOCUMENT_RE.search(q)


def policy_evidence_for_rochester_query(query: str = "") -> list[dict]:
    q = str(query or "").lower()
    keys = ["lifecycle"]

    def add(k):
        if k not in keys:
            keys.append(k)

    if test(r"manufactur|replicat|obsolete|discontinu|eol|legacy", q):
        add("manufacturing")
    if test(r"replicat|drop[- ]in|pin[- ]compatible|redesign", q):
        add("replication")
    if test(r"long[- ]term|tls\s*360|program|\byears?\b|annual", q):
        add("tls360")
    if test(r"industrial", q):
        add("industrial")
    if test(r"traceab|certificate|\bcoc\b|quality|aerospace|document|proof|evidence|lot code|date code|packing|reel", q):
        add("authorized")
        add("quality")
    if test(r"guarantee|ship|shipping|delivery|allocation|reservation|future supply", q):
        add("terms")
    if test(r"bom|bill of materials|product list|upload|portal|shortfall|cannot be (?:filled|fulfilled)", q):
        add("support")
    return [{**POLICY_SOURCES[k], "sourceType": "policy", "officialPolicyPage": True} for k in keys[:3]]

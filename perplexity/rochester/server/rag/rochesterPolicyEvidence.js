/**
 * Official, non-product evidence for Rochester service and policy questions.
 * These turns must not fall through to a semantically-near component PDF.
 */

const POLICY_SOURCES = {
  lifecycle: {
    title: "Rochester lifecycle solutions",
    url: "https://www.rocelec.com/solutions",
    snippet:
      "Rochester supports lifecycle continuity through authorized distribution, design and replication services, licensed manufacturing, and manufacturing services. The appropriate path depends on the exact device and program requirements.",
  },
  manufacturing: {
    title: "Rochester manufacturing services",
    url: "https://www.rocelec.com/solutions/manufacturing-services",
    snippet:
      "Rochester describes manufacturing capabilities including wafer processing and storage, assembly, test, reliability, and IP archiving for lifecycle-extension programs.",
  },
  tls360: {
    title: "Through Life Support 360™",
    url: "https://www.rocelec.com/products/tls360",
    snippet:
      "TLS360™ is Rochester's program-level lifecycle assurance for selected mission-critical semiconductor families. Availability and lifecycle horizons must be assessed for the specific program and part family.",
  },
  quality: {
    title: "Rochester quality",
    url: "https://www.rocelec.com/quality",
    snippet:
      "Rochester publishes its quality policy, certifications, standards, and quality-system resources. Item- and shipment-specific documentation still requires confirmation for the requested part and order.",
  },
  industrial: {
    title: "Rochester industrial lifecycle support",
    url: "https://www.rocelec.com/markets/industrial",
    snippet:
      "For long-lifecycle industrial programs, Rochester describes authorized stock support, discontinuation-cycle inventory, and licensed manufacturing where applicable after inventory is depleted.",
  },
  replication: {
    title: "Rochester design and authorized replication",
    url: "https://www.rocelec.com/solutions/design-and-authorized-replication",
    snippet:
      "Rochester describes design and authorized replication services for appropriate lifecycle programs. A capability statement is not confirmation that an unspecified device is compatible or can be replicated.",
  },
  authorized: {
    title: "Rochester Electronics is not a broker",
    url: "https://www.rocelec.com/news/rochester-electronics-is-not-a-broker",
    snippet:
      "Rochester describes its authorized sourcing model. General sourcing information does not by itself establish item-, lot-, shipment-, or aerospace-specific documentation.",
  },
  terms: {
    title: "Rochester terms and conditions",
    url: "https://www.rocelec.com/about/corporate-policies/governance/terms-and-conditions",
    snippet:
      "Order-specific allocation, delivery timing, reservation, pricing, and future supply commitments require confirmation through the applicable commercial process.",
  },
  support: {
    title: "Rochester knowledge center",
    url: "https://knowledge.rocelec.com/knowledge",
    snippet:
      "Rochester's knowledge center is the appropriate starting point for support workflows. Do not promise upload formats, automatic shortfall handling, or document availability unless confirmed for the request.",
  },
};

const POLICY_INTENT_RE =
  /\b(obsolete|obsolescence|discontinued|eol|end[- ]of[- ]life|legacy|lifecycle|long[- ]term supply|licensed manufacturing|replicat(?:e|ion)|authorized(?:\s+source|\s+distribution|\s+sourcing)?|traceability|traceable|certificate of conformance|\bcoc\b|aerospace[- ]qualified|quality policy|bom|bill of materials|product list|upload|portal workflow|help center|knowledge base|customer support|return policy|warranty|not a broker|broker[- ]sourced|original manufacturer(?:\s+parts?)?|shortfalls?|cannot be (?:filled|fulfilled)|(?:units?|pieces?|pcs)\s+(?:a|per)\s+year|annual(?:ly)?\s+(?:demand|volume|usage|requirement)|for (?:another |the next )?(?:\d+|two|three|four|five|six|seven|eight|nine|ten|several|many) years|years? of supply|supply continuity)\b/i;
const TECHNICAL_DOCUMENT_RE =
  /\b(datasheet|data sheet|\bpdf\b|pinout|package|operating voltage|supply voltage|dropout|rds\(?on\)?|electrical characteristics|timing|temperature rating|specification)\b/i;

/**
 * Company/service questions cannot be grounded by a random product PDF. An
 * explicit technical-document request keeps the normal product RAG path.
 */
export function isRochesterPolicyOnlyTurn(query = "", topicHint = "", messages = [], conversationState = null) {
  const q = String(query || "").trim();
  const documentationFollowUp =
    conversationState?.intentPrimary === "SOURCING_DOCUMENTATION_FOLLOWUP" ||
    (/\b(document(?:ation|s)?|proof|evidence|certificate|coc|traceability|lot(?:\s+code)?|date code|packing|reel)\b/i.test(q) &&
      /\b(that|this|it|previous|above|claim|sourc|broker|oem|authorized|original manufacturer)\b/i.test(q));
  if (!q || (!POLICY_INTENT_RE.test(q) && !documentationFollowUp)) return false;
  // A prior chat topic must not make a policy question inherit an unrelated
  // datasheet. An explicit document/spec request below remains technical.
  return documentationFollowUp || !TECHNICAL_DOCUMENT_RE.test(q);
}

/** Return only official first-party pages relevant to the service question. */
export function policyEvidenceForRochesterQuery(query = "") {
  const q = String(query || "").toLowerCase();
  const keys = new Set(["lifecycle"]);
  if (/manufactur|replicat|obsolete|discontinu|eol|legacy/.test(q)) keys.add("manufacturing");
  if (/replicat|drop[- ]in|pin[- ]compatible|redesign/.test(q)) keys.add("replication");
  if (/long[- ]term|tls\s*360|program|\byears?\b|annual/.test(q)) keys.add("tls360");
  if (/industrial/.test(q)) keys.add("industrial");
  if (/traceab|certificate|\bcoc\b|quality|aerospace|document|proof|evidence|lot code|date code|packing|reel/.test(q)) {
    keys.add("authorized");
    keys.add("quality");
  }
  if (/guarantee|ship|shipping|delivery|allocation|reservation|future supply/.test(q)) keys.add("terms");
  if (/bom|bill of materials|product list|upload|portal|shortfall|cannot be (?:filled|fulfilled)/.test(q)) {
    keys.add("support");
  }
  return [...keys].slice(0, 3).map((key) => ({
    ...POLICY_SOURCES[key],
    sourceType: "policy",
    officialPolicyPage: true,
  }));
}

/**
 * Claim-level context for follow-ups such as "what documentation supports
 * that?". Product identity is not enough: "that" can refer to a sourcing,
 * availability, compliance, or price claim made in the preceding answer.
 */

const SOURCING_CLAIM_RE =
  /\b(not a broker|broker[- ]sourced|authorized(?:\s+source|\s+sourcing|\s+distribution)?|original manufacturer|oem|traceab(?:le|ility)|authentic(?:ity)?|chain of custody)\b/i;
const DOCUMENTATION_RE =
  /\b(what|which|show|provide|need|want|can i get|is there).{0,80}\b(document(?:ation|s)?|proof|evidence|certificate|coc|certificate of conformance|traceability|lot(?:\s+code)?|date code|packing|reel)\b/i;
const REFERENCE_RE = /\b(that|this|it|the (?:previous|above|claim|statement|sourcing))\b/i;

export function extractLastRochesterClaim(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (msg?.role !== "assistant") continue;
    const text = String(msg.content || "").trim();
    if (!text) continue;
    if (SOURCING_CLAIM_RE.test(text)) {
      return { type: "SOURCING_AUTHENTICITY", text: text.slice(0, 1200) };
    }
    return { type: "OTHER", text: text.slice(0, 1200) };
  }
  return { type: null, text: "" };
}

export function isSourcingDocumentationFollowUp(query = "", messages = [], claim = null) {
  const q = String(query || "").trim();
  if (!q || !DOCUMENTATION_RE.test(q)) return false;
  const prior = claim || extractLastRochesterClaim(messages);
  return prior?.type === "SOURCING_AUTHENTICITY" &&
    (REFERENCE_RE.test(q) || /\b(sourc|broker|oem|original manufacturer|authorized|authentic)/i.test(q));
}

export function sourcingDocumentationContract() {
  return [
    "For that sourcing/authenticity claim, the relevant evidence is order- and lot-specific—not the component datasheet.",
    "Ask Rochester to confirm the documentation available for the quoted line item: Certificate of Conformance (CoC), manufacturer/lot traceability, date/lot-code identification, and the applicable packaging or reel/label records.",
    "Rochester's authorized-sourcing policy supports the general model, but it does not by itself prove a particular shipment. The CoC and traceability records for the actual lot are the evidence that can support that order.",
  ].join("\n\n");
}

/** Policy / compliance questions — not product-list retrieval. */

export function isRochesterCompliancePolicyQuery(query = "") {
  const q = String(query || "").trim();
  if (!q) return false;
  if (/\baec[- ]?q100\b/i.test(q)) return true;
  if (/\bautomotive[- ]?grade\b/i.test(q) && /\b(qualified|qualification|all products?)\b/i.test(q)) return true;
  if (/\bare all\b/i.test(q) && /\brochester\b/i.test(q) && /\b(qualified|automotive|aec|rohs)\b/i.test(q)) {
    return true;
  }
  if (/\b(warranty|export control|itar)\b/i.test(q) && /\brochester\b/i.test(q)) return true;
  return false;
}

export function buildRochesterCompliancePolicyAnswer(query = "") {
  const q = String(query || "");
  const lines = [
    "Qualification and grade (for example **AEC-Q100**, automotive-grade, or RoHS) are **product-specific** on Rochester Electronics — they are not blanket statements for the entire catalogue.",
    "",
    "Check each part’s Rochester product page and official datasheet for lifecycle, compliance, and grade markings. Rochester does not state that all products are automotive-qualified or AEC-Q100 on a single policy page.",
    "",
    "For order-specific or programme qualification questions, contact [Rochester Electronics](https://www.rocelec.com/contact-us).",
  ];
  if (/\baec[- ]?q100\b/i.test(q)) {
    lines.unshift(
      "No — **not all** Rochester Electronics products are AEC-Q100 qualified. AEC-Q100 applies only where the manufacturer documents that grade for a specific part number."
    );
  }
  return lines.join("\n");
}

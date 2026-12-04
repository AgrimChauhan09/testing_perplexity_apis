/**
 * Mandatory per-turn evidence notes for Rochester datasheet answers.
 * Composed into the conversation-constraints block, which every turn directive
 * keeps (see finalizeRochesterTurnInstructions), so no route can drop them.
 */

import { buildPinLookupNote } from "../rag/rochesterPinLookup.js";

/** D — documented base / orderable relationship (never a typo, never a silent substitution). */
export function buildMpnRelationshipNote(familyMatch = null) {
  if (familyMatch?.kind === "family" && familyMatch.requestedPart) {
    const listed = (familyMatch.catalogMatches || []).slice(0, 8);
    return [
      "MPN RELATIONSHIP (family designation):",
      `- **${familyMatch.requestedPart}** is a manufacturer family designation ("x" = variant placeholder such as package or pin count), not a single orderable part. It is NOT a typo.`,
      familyMatch.documentedInDatasheet
        ? "- The retrieved datasheet documents this family — answer the user's question (features, specs) directly from it."
        : "",
      listed.length
        ? `- Rochester catalogue lines in this family: ${listed.map((p) => `**${p}**`).join(", ")}. Name them after answering; do not pick one as "the" match.`
        : "",
      "- Where specs differ by variant (package, pins, memory, temperature grade), say which variants the value applies to.",
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (!familyMatch?.requestedPart || !familyMatch?.listedPart) return "";
  const { requestedPart, listedPart, documentParts = [], kind } = familyMatch;
  const variants = documentParts.filter((p) => p !== requestedPart).slice(0, 8);
  const relation =
    kind === "base"
      ? `- **${requestedPart}** is the base part number of the datasheet retrieved for Rochester catalogue line **${listedPart}**.`
      : kind === "documented"
        ? `- **${requestedPart}** is printed in the datasheet retrieved for Rochester catalogue line **${listedPart}**, so that datasheet documents it. Rochester's catalogue does not list **${requestedPart}** under that exact part number.`
        : `- **${requestedPart}** is an orderable variant printed in the datasheet retrieved for Rochester catalogue line **${listedPart}**.`;
  const lines = [
    kind === "documented"
      ? "MPN RELATIONSHIP (verified from the retrieved datasheet text):"
      : "MPN RELATIONSHIP (verified from the datasheet's part list / ordering information):",
    relation,
    variants.length ? `- Part numbers covered by this datasheet: ${variants.join(", ")}.` : "",
    `- Answer the user's technical question directly from this datasheet — it documents **${requestedPart}**. Do NOT say the part is unavailable or that it is a typo.`,
    kind === "documented"
      ? `- Where a table gives separate columns or rows per device, quote only the values for **${requestedPart}**.`
      : "",
    `- In one sentence, state that Rochester lists **${listedPart}**. Do not present **${listedPart}** as a confirmed substitute for **${requestedPart}**; mention package/suffix differences only when the ordering information shows them.`,
  ];
  return lines.filter(Boolean).join("\n");
}

/** F — what the retrieved datasheet evidence does and does not contain. */
export function buildEvidenceCoverageNote(coverage = null) {
  if (!coverage || !Array.isArray(coverage.needTerms) || !coverage.needTerms.length) return "";
  const base = [
    "EVIDENCE CHECK (datasheet excerpts):",
    "- State numeric specifications only as they appear in the excerpts, with unit and conditions (min/typ/max).",
    "- When excerpts give both an operating/recommended range and an absolute-maximum rating for the same quantity, report them separately and label which is which.",
  ];
  if (!coverage.covered && coverage.missing?.length) {
    base.push(
      `- The retrieved excerpts do not mention: ${coverage.missing.join(", ")}. For these, say the available datasheet excerpts do not show it — do not infer from general knowledge or similar parts.`
    );
  }
  return base.join("\n");
}

export function composeEvidenceNotes({ familyMatch = null, coverage = null, userQuery = "", searchResults = [] } = {}) {
  return [
    buildMpnRelationshipNote(familyMatch),
    // Pin-number turns: the exact pin-table row(s), never a neighbouring row.
    buildPinLookupNote(userQuery, searchResults),
    buildEvidenceCoverageNote(coverage),
  ]
    .filter(Boolean)
    .join("\n\n");
}

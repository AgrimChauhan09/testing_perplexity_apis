/**
 * Mandatory per-turn evidence notes for Rochester datasheet answers.
 * Composed into the conversation-constraints block, which every turn directive
 * keeps (see finalizeRochesterTurnInstructions), so no route can drop them.
 */

/** D — documented base / orderable relationship (never a typo, never a silent substitution). */
export function buildMpnRelationshipNote(familyMatch = null) {
  if (!familyMatch?.requestedPart || !familyMatch?.listedPart) return "";
  const { requestedPart, listedPart, documentParts = [], kind } = familyMatch;
  const variants = documentParts.filter((p) => p !== requestedPart).slice(0, 8);
  const lines = [
    "MPN RELATIONSHIP (verified from the datasheet's part list / ordering information):",
    kind === "base"
      ? `- **${requestedPart}** is the base part number of the datasheet retrieved for Rochester catalogue line **${listedPart}**.`
      : `- **${requestedPart}** is an orderable variant printed in the datasheet retrieved for Rochester catalogue line **${listedPart}**.`,
    variants.length ? `- Part numbers covered by this datasheet: ${variants.join(", ")}.` : "",
    `- Answer the user's technical question directly from this datasheet — it documents **${requestedPart}**. Do NOT say the part is unavailable or that it is a typo.`,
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

export function composeEvidenceNotes({ familyMatch = null, coverage = null } = {}) {
  return [buildMpnRelationshipNote(familyMatch), buildEvidenceCoverageNote(coverage)].filter(Boolean).join("\n\n");
}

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
export function buildEvidenceCoverageNote(coverage = null, userQuery = "") {
  if (!coverage || !Array.isArray(coverage.needTerms) || !coverage.needTerms.length) return "";
  const base = [
    "EVIDENCE CHECK (datasheet excerpts):",
    "- State numeric specifications only as they appear in the excerpts, with unit and conditions (min/typ/max).",
    "- When excerpts give both an operating/recommended range and an absolute-maximum rating for the same quantity, report them separately and label which is which.",
  ];
  // Only words of the user's own question that NO excerpt contains. The old list used
  // single-chunk co-occurrence and the retrieval keyword bag ("recommended", "compare",
  // "technical"), so it told the writer "flatness is not shown" while the RFLAT rows
  // were in the excerpts, and the writer then refused those values.
  const asked = String(userQuery || "").toLowerCase();
  const gaps = (Array.isArray(coverage.absent) ? coverage.absent : coverage.missing || []).filter(
    (t) => !asked || asked.includes(String(t).toLowerCase())
  );
  if (!coverage.covered && gaps.length) {
    base.push(
      `- The retrieved excerpts do not mention: ${gaps.join(", ")}. For these, say the available datasheet excerpts do not show it — do not infer from general knowledge or similar parts.`
    );
  }
  return base.join("\n");
}

export function composeEvidenceNotes({ familyMatch = null, coverage = null, userQuery = "", searchResults = [], part = "" } = {}) {
  return [
    buildMpnRelationshipNote(familyMatch),
    buildOtherGradeNote(part, userQuery),
    // Pin-number turns: the exact pin-table row(s), never a neighbouring row.
    buildPinLookupNote(userQuery, searchResults),
    buildEvidenceCoverageNote(coverage, userQuery),
    buildCalculationNote(userQuery),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The user asks for another speed grade's column of the same datasheet ("Then what are
 * the -20 values?" about CY7C199-35PC). The writer said the -35PC "corresponds to the
 * -20 grade" — the numbers belong to the -20 grade only.
 */
export function buildOtherGradeNote(part = "", userQuery = "") {
  const own = String(part || "").trim().match(/-(\d{1,3})(?=[A-Z/]*$)/i);
  if (!own) return "";
  const asked = [...String(userQuery || "").matchAll(/(?:^|[\s(,])-(\d{1,3})\b/g)].map((m) => m[1]);
  const other = [...new Set(asked.filter((g) => g !== own[1]))];
  if (!other.length) return "";
  const grades = other.map((g) => `-${g}`).join(", ");
  return [
    "SPEED-GRADE CHECK:",
    `- **${part}** is the -${own[1]} grade. The user asked for the ${grades} column(s): quote them as the ${grades} grade's values.`,
    `- Say plainly that these values do NOT apply to **${part}**. Never write that ${part} corresponds to, matches or has the ${grades} values, and do not use them as its design limits.`,
  ].join("\n");
}

const CALC_RE =
  /\b(?:calculat\w*|compute|work\s+out|how\s+(?:long|much|many|fast)|minimum\s+time|maximum\s+time|worst[-\s]?case|what(?:'s|\s+is)\s+the\s+(?:total|time)|percentage|as\s+a\s+%|total|whole\s+(?:[\w#-]+\s+)?package|per\s+(?:side|channel|amplifier|amp|gate)|dissipat\w*|junction\s+temperature|cascad\w*|guaranteed|reliabl\w*|at\s+[-−]?\d+\s*°\s*C)\b|\bat\s+[-−]?\d+\s*°\s*C/i;

/**
 * Derived-value turns: the writer picked the wrong governing parameter (74HC595:
 * time to shift 24 bits = 24 x 35 ns propagation delay instead of 24 / fmax).
 */
export function buildCalculationNote(userQuery = "") {
  if (!CALC_RE.test(String(userQuery || ""))) return "";
  return [
    "CALCULATION CHECK:",
    "- First name the datasheet parameter that physically limits the asked quantity, then compute. Show the formula and the table row / condition each input comes from.",
    "- Repeated clocked operations (shifting N bits, N bus cycles, N conversions): time = N x clock period = N / fmax (or N x the minimum cycle time). A propagation delay is a one-time latency added once at the end, never multiplied per bit or cycle.",
    "- Use the limit at the user's stated conditions (supply voltage, temperature column, speed grade); worst case uses MIN for frequencies and MAX for delays / offsets / currents.",
    "- Worst case also applies every stated tolerance: a rate / frequency with a ±x % variation is evaluated at its slow end (time grows by 1/(1 - x)); give the nominal and the worst-case result.",
    "- A per-channel / per-amplifier / per-gate limit times the number of channels in the package gives the package total; total power includes the current of every supply pin (control, bias, logic) times its own voltage drop.",
    "- Cascaded stages: gains in dB add; the input that drives the last stage to its output P1dB is P1dB(out) - total gain + 1 dB.",
    "- A value asked \"at 125 °C\" (or any temperature / supply) comes from the row or column with that condition; when only the other condition is printed, say so instead of quoting it as the asked one.",
    "- If a needed value is not in the excerpts, say so instead of substituting a different parameter.",
  ].join("\n");
}

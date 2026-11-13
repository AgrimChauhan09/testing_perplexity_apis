/**
 * Part-number helpers for parametric discovery — GENERIC (no vendor tables).
 *
 * The previous version hard-coded TI families ("TPS775 = 500 mA",
 * "TPS775 + 3.3 V → TPS77533", "TPS77 is ambiguous"). Ratings are now taken
 * from the datasheet text by requirement validation; these helpers only use
 * what a part number itself encodes generically, and the datasheet's own list
 * of documented orderables.
 */

export function normalizePartKey(part = "") {
  return String(part || "")
    .trim()
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
}

/**
 * Output-current class cannot be inferred from an arbitrary vendor's MPN, so
 * this returns null; the requirement validator reads the current rating from
 * the datasheet evidence instead. Kept for API compatibility.
 * @returns {number|null}
 */
export function inferRatedOutputCurrentMa(_partNumber = "") {
  return null;
}

/** True when an MPN-implied rating is below the user's minimum (never inferred → false). */
export function partNumberFailsMinOutputCurrent(partNumber = "", needMa = null) {
  if (needMa == null || !Number.isFinite(Number(needMa))) return false;
  const rated = inferRatedOutputCurrentMa(partNumber);
  if (rated == null) return false;
  return rated < Number(needMa);
}

/** Voltage encodings an orderable may carry for V volts: 3.3 → "33", "3.3", "3V3", "330". */
function voltageCodes(v) {
  const s = String(v);
  const digits = s.replace(".", "");
  const codes = new Set([digits, s.replace(".", "V")]);
  if (/^\d\.\d$/.test(s)) codes.add(`${digits}0`);
  if (/^\d+$/.test(s)) {
    codes.add(`${s}0`);
    codes.add(`${s}V`);
  }
  return [...codes].map((c) => c.toUpperCase());
}

/**
 * Fixed-voltage orderable for a family / base part, chosen from the datasheet's
 * documented part list: the orderable that starts with the base part and
 * encodes the requested voltage. Without such a list (or no match) the base
 * part is returned unchanged.
 *
 * @param {string} basePart
 * @param {number|null} outputVoltageV
 * @param {string[]} [documentedParts] orderables printed in / catalogued for the datasheet
 */
export function resolveFixedVoltageSku(basePart = "", outputVoltageV = null, documentedParts = []) {
  const p = String(basePart || "").trim();
  if (outputVoltageV == null || !Number.isFinite(outputVoltageV) || !documentedParts?.length) return p;
  const base = normalizePartKey(p).replace(/X+$/, "");
  if (!base) return p;
  const codes = voltageCodes(outputVoltageV);
  const match = documentedParts.find((dp) => {
    const k = normalizePartKey(dp);
    if (!k.startsWith(base) || k === base) return false;
    const suffix = k.slice(base.length);
    return codes.some((c) => suffix.startsWith(c) || suffix.includes(c));
  });
  return match || p;
}

/** Family designation with placeholder letters (TPS775xx, LM317X, 74HCxx). */
export function isAmbiguousFamilyToken(partNumber = "") {
  const raw = String(partNumber || "").trim();
  const p = normalizePartKey(raw);
  return /\dX{2,}/.test(p) || /X{2,}$/.test(p) || /\dx+\b/.test(raw);
}

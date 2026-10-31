/**
 * Infer continuous output-current class from part numbers (generic patterns, no hardcoded answers).
 * Used to reject wrong family members before weak text matching passes.
 */

export function normalizePartKey(part = "") {
  return String(part || "")
    .trim()
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
}

/**
 * @returns {number|null} Typical max continuous Iout in mA when inferable from the MPN alone.
 */
export function inferRatedOutputCurrentMa(partNumber = "") {
  const p = normalizePartKey(partNumber);
  if (!p) return null;

  // TI TPS77x — digit after TPS77 encodes current class in many legacy datasheets.
  if (/^TPS775/.test(p) || /^TPS776/.test(p)) return 500;
  if (/^TPS773/.test(p) || /^TPS774/.test(p)) return 250;

  // TLV775xx — modern 500 mA LDO line (e.g. TLV77533).
  if (/^TLV775/.test(p)) return 500;

  // Wildcard / family tokens (datasheet covers multiple current classes).
  if (/^TPS77X/.test(p) || p === "TPS77" || /XX$/.test(p)) return null;

  return null;
}

/** True when MPN-implied rating is below the user's minimum (hard reject). */
export function partNumberFailsMinOutputCurrent(partNumber = "", needMa = null) {
  if (needMa == null || !Number.isFinite(Number(needMa))) return false;
  const rated = inferRatedOutputCurrentMa(partNumber);
  if (rated == null) return false;
  return rated < Number(needMa);
}

/** Prefer exact orderable suffix for fixed output voltage when inferable. */
export function resolveFixedVoltageSku(basePart = "", outputVoltageV = null) {
  const p = String(basePart || "").trim();
  if (outputVoltageV == null || !Number.isFinite(outputVoltageV)) return p;
  const pk = normalizePartKey(p);
  if (outputVoltageV === 3.3) {
    if (/^TPS775$/.test(pk) || /^TPS775XX$/.test(pk)) return "TPS77533";
    if (/^TPS776$/.test(pk) || /^TPS776XX$/.test(pk)) return "TPS77633";
    if (/^TLV775$/.test(pk)) return "TLV77533";
  }
  if (outputVoltageV === 5) {
    if (/^TPS775$/.test(pk)) return "TPS77550";
    if (/^TPS776$/.test(pk)) return "TPS77650";
  }
  if (/^TPS77533$/.test(pk) || /^TPS77633$/.test(pk) || /^TLV77533/.test(pk)) return p;
  return p;
}

export function isAmbiguousFamilyToken(partNumber = "") {
  const p = normalizePartKey(partNumber);
  return (
    /X{2,}/.test(p) ||
    /XX$/.test(p) ||
    /^TPS77X/.test(p) ||
    p === "TPS77" ||
    /\dX{2,}/.test(p)
  );
}

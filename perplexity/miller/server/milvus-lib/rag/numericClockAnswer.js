

export function formatNumericClockHint(computed) {
  if (!computed) return null;
  const part = computed.requestedPart ? ` for ${computed.requestedPart}` : "";
  const period =
    computed.minPeriodNs != null ? ` (min CLKIN period ${computed.minPeriodNs} ns)` : "";
  return `Numeric datasheet evidence${part}: maximum clock ≈ ${computed.maxClockMhz} MHz${period}.`;
}

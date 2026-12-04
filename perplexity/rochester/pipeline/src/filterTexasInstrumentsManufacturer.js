/** Rochester catalogue manufacturer field for Texas Instruments (keep raw label — do not rewrite). */
export function isTexasInstrumentsManufacturer(manufacturer = "") {
  const m = String(manufacturer || "").trim();
  if (!m) return false;
  if (m === "TIS" || /^TIS;|;TIS$|;TIS;/i.test(m)) return true;
  if (/texas\s*instruments/i.test(m)) return true;
  return false;
}

export function filterTexasInstrumentsProducts(products = []) {
  return (Array.isArray(products) ? products : []).filter((p) =>
    isTexasInstrumentsManufacturer(p.manufacturer)
  );
}

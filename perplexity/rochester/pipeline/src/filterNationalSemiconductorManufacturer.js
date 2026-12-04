/** Rochester catalogue codes for National Semiconductor (preserve raw manufacturer field). */
export function isNationalSemiconductorManufacturer(manufacturer = "") {
  const m = String(manufacturer || "").trim();
  if (!m) return false;
  if (/^(NSC|NS|NATL|NATLS)(;|$)|;NSC;|;NATL;/i.test(m)) return true;
  if (m === "NSC" || m === "NATL" || m === "NATLS") return true;
  if (/national\s*semiconductor/i.test(m)) return true;
  return false;
}

export function filterNationalSemiconductorProducts(products = []) {
  return (Array.isArray(products) ? products : []).filter((p) =>
    isNationalSemiconductorManufacturer(p.manufacturer)
  );
}

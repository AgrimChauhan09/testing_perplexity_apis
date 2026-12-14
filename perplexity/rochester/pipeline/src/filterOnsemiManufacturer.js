/** Rochester catalogue codes for onsemi (preserve raw manufacturer field). */
const CATALOG_CODES = ["ONSEMI", "ONS", "OSC", "FAIRCHILD", "ON"];

export function isOnsemiManufacturer(manufacturer = "") {
  const m = String(manufacturer || "").trim();
  if (!m) return false;
  if (/on\s*semi|onsemi/i.test(m)) return true;
  const upper = m.toUpperCase();
  for (const code of CATALOG_CODES) {
    const c = code.toUpperCase();
    if (upper === c) return true;
    if (upper.includes(`;${c};`) || upper.startsWith(`${c};`) || upper.endsWith(`;${c}`)) {
      return true;
    }
  }
  return false;
}

export function filterOnsemiProducts(products = []) {
  return (Array.isArray(products) ? products : []).filter((p) =>
    isOnsemiManufacturer(p.manufacturer)
  );
}

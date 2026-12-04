/**
 * Matches rocelec.com filter: Manufacturer = Rochester Electronics (catalog code REI).
 */
export function isRochesterElectronicsManufacturer(manufacturer = "") {
  const m = String(manufacturer || "").trim();
  if (!m) return false;
  if (m === "REI") return true;
  if (/^REI;|;REI$|;REI;/i.test(m)) return true;
  if (/rochester\s*electronics/i.test(m)) return true;
  return false;
}

export function filterRochesterElectronicsProducts(products = []) {
  return products.filter((p) => isRochesterElectronicsManufacturer(p.manufacturer));
}

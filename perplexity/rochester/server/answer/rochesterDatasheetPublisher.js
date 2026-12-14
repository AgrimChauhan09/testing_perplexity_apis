/**
 * Who published the indexed datasheet, compared with who Rochester's catalogue says makes
 * the part. The catalogue links some ordering codes to another maker's family sheet:
 * NE555PWG4 (Texas Instruments) → a Fairchild NE555 datasheet. The writer then quoted
 * Fairchild limits (RA + RB ≤ 6.7 / 20 MΩ) as the TI part's guaranteed values, where TI's
 * own sheet gives 3.4 / 10 MΩ. Acquired companies count as their buyer (Fairchild →
 * onsemi, National → TI, Linear / Maxim → ADI …) so a legacy part on its successor's
 * sheet is not flagged.
 */

const VENDOR_GROUPS = [
  { name: "Texas Instruments", re: /texas instruments|www\.ti\.com|national semiconductor|www\.national\.com|burr[- ]brown|unitrode/gi },
  { name: "onsemi", re: /on semiconductor|\bonsemi\b|www\.onsemi\.com|semiconductor components industries|fairchild|www\.fairchildsemi\.com/gi },
  { name: "Analog Devices", re: /analog devices|www\.analog\.com|linear technology|www\.linear\.com|maxim integrated|www\.maximintegrated\.com|maxim-ic/gi },
  { name: "STMicroelectronics", re: /stmicroelectronics|www\.st\.com/gi },
  { name: "NXP", re: /\bnxp\b|www\.nxp\.com|freescale|philips semiconductors|nexperia|www\.nexperia\.com/gi },
  { name: "Infineon", re: /infineon|www\.infineon\.com|international rectifier|www\.irf\.com|cypress semiconductor|www\.cypress\.com/gi },
  { name: "Microchip", re: /microchip technology|www\.microchip\.com|\batmel\b|www\.atmel\.com|microsemi|supertex/gi },
  { name: "Renesas", re: /renesas|www\.renesas\.com|intersil|www\.intersil\.com|integrated device technology|dialog semiconductor/gi },
  { name: "Toshiba", re: /toshiba/gi },
  { name: "Vishay", re: /vishay|siliconix/gi },
  { name: "Diodes", re: /diodes incorporated|www\.diodes\.com|zetex/gi },
  { name: "ROHM", re: /\brohm\b|www\.rohm\.com/gi },
  { name: "Broadcom", re: /broadcom|avago/gi },
  { name: "Allegro", re: /allegro microsystems/gi },
  { name: "Littelfuse", re: /littelfuse/gi },
  { name: "Panasonic", re: /panasonic/gi },
];

/** Vendor group a catalogue manufacturer name belongs to ("Texas Instruments", "TI", "Fairchild"). */
export function vendorGroupOf(name = "") {
  const s = String(name || "").trim();
  if (!s) return "";
  if (/^(?:ti|tis)$/i.test(s)) return "Texas Instruments";
  if (/^(?:adi)$/i.test(s)) return "Analog Devices";
  if (/^(?:st)$/i.test(s)) return "STMicroelectronics";
  for (const g of VENDOR_GROUPS) {
    g.re.lastIndex = 0;
    if (g.re.test(s)) return g.name;
  }
  return "";
}

/**
 * The publisher of a datasheet from its own text (logos, footers, copyright lines):
 * the group with at least two mentions and more than twice the next group's count.
 */
export function datasheetPublisherOf(text = "") {
  const s = String(text || "");
  const counts = VENDOR_GROUPS.map((g) => ({ name: g.name, n: (s.match(g.re) || []).length })).sort((a, b) => b.n - a.n);
  const [top, next] = counts;
  if (!top || top.n < 2 || top.n <= 2 * (next?.n || 0)) return "";
  return top.name;
}

/**
 * Note for the writer when the asked part's catalogue manufacturer and the publisher of
 * the datasheet in the evidence are different companies; "" otherwise.
 */
export function datasheetPublisherNote(part = "", catalogueManufacturer = "", datasheetText = "") {
  const want = vendorGroupOf(catalogueManufacturer);
  const have = datasheetPublisherOf(datasheetText);
  if (!part || !want || !have || want === have) return "";
  return (
    `DATASHEET IDENTITY: Rochester's catalogue lists ${part} as a ${catalogueManufacturer} part, but the indexed datasheet in the excerpts was published by ${have} (or a company it acquired) for the same generic device. ` +
    `Say this once near the top: the values below come from the ${have} datasheet of that family, and ${catalogueManufacturer}'s own datasheet for ${part} can differ (limits, packages, test conditions). ` +
    `Do not present the ${have} limits as guaranteed for the ${catalogueManufacturer} part, and do not attribute this datasheet to ${catalogueManufacturer}.`
  );
}

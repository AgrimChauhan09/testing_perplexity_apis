const CLOCK_QUERY =
  /\b(?:max(?:imum)?|highest|top|peak)\s+(?:clock\s+)?(?:freq(?:uency)?|speed|rate)\b|\bclock\s+freq(?:uency)?\b|\binstruction\s+cycle\s+time\b|\bCLKIN\b/i;

const CLOCK_SECTION_TERMS = [
  "clock signals",
  "speed grades",
  "instruction cycle time",
  "timing parameters",
  "clkin",
  "clkout",
  "reset",
  "electrical characteristics",
];

export function isMaxClockFrequencyQuery(query = "") {
  return CLOCK_QUERY.test(String(query || ""));
}

export function clockIntentLexicalScore(section = "", text = "") {
  const blob = `${section}\n${text}`.toLowerCase();
  let score = 0;
  for (const term of CLOCK_SECTION_TERMS) {
    if (blob.includes(term)) score += term.includes("clkin") || term.includes("speed") ? 0.18 : 0.1;
  }
  if (/\b\d+(?:\.\d+)?\s*mhz\b/i.test(blob)) score += 0.15;
  if (/\b\d+(?:\.\d+)?\s*ns\b/i.test(blob) && /period|cycle|clkin/i.test(blob)) score += 0.12;
  return Math.min(score, 1);
}

export function generalParametricTerms(query = "") {
  const q = String(query || "").toLowerCase();
  const terms = [];
  if (/voltage|supply|vcc|vdd/i.test(q)) terms.push("voltage", "supply", "vcc", "recommended operating");
  if (/temperature|thermal|°c/i.test(q)) terms.push("temperature", "thermal", "operating conditions");
  if (/package|pin|lead|plcc|pqfp/i.test(q)) terms.push("package", "pin", "ordering");
  if (isMaxClockFrequencyQuery(q)) terms.push(...CLOCK_SECTION_TERMS);
  return terms;
}

export function parametricLexicalScore(query = "", section = "", text = "") {
  const terms = generalParametricTerms(query);
  if (!terms.length) return 0;
  const blob = `${section}\n${text}`.toLowerCase();
  let hits = 0;
  for (const t of terms) {
    if (blob.includes(t)) hits += 1;
  }
  return Math.min(hits / Math.max(terms.length, 1), 1);
}

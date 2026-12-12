/**
 * Heuristic section headings common in IC datasheets (Rochester REI included).
 */
const SECTION_PATTERNS = [
  { name: "Features", re: /^(?:\d+\.?\s*)?(?:key\s+)?features\b/i },
  { name: "Description", re: /^(?:\d+\.?\s*)?(?:general\s+)?description\b/i },
  { name: "Applications", re: /^(?:\d+\.?\s*)?(?:typical\s+)?applications?\b/i },
  // RF / MMIC datasheets (Miller MMIC …)
  { name: "Electrical Specifications", re: /^(?:\d+\.?\s*)?electrical (?:specifications?|performance)\b/i },
  { name: "Measurement Plots", re: /^(?:\d+\.?\s*)?(?:measurement|measured|typical performance) (?:plots?|data|curves)\b/i },
  { name: "Outline Drawing", re: /^(?:\d+\.?\s*)?(?:outline|mechanical|die) (?:drawing|outline|dimensions?)\b/i },
  { name: "Pad Description", re: /^(?:\d+\.?\s*)?(?:pad|bond(?:ing)? pad|port) (?:description|configuration|assignments?)\b/i },
  { name: "Assembly Diagram", re: /^(?:\d+\.?\s*)?(?:assembly (?:diagram|drawing)|application circuit|biasing (?:procedure|sequence))\b/i },
  { name: "Truth Table", re: /^(?:\d+\.?\s*)?(?:truth table|control (?:voltage|logic|truth) table)\b/i },
  { name: "Mounting & Bonding", re: /^(?:\d+\.?\s*)?(?:mounting|die attach|wire bonding|handling)\b.*\b(?:techniques?|precautions?|guidelines?|bonding)\b/i },
  { name: "Absolute Maximum Ratings", re: /^(?:\d+\.?\s*)?absolute maximum ratings/i },
  { name: "Recommended Operating Conditions", re: /^(?:\d+\.?\s*)?recommended operating conditions/i },
  { name: "Electrical Characteristics", re: /^(?:\d+\.?\s*)?electrical characteristics/i },
  { name: "Switching Characteristics", re: /^(?:\d+\.?\s*)?switching characteristics/i },
  { name: "Thermal Characteristics", re: /^(?:\d+\.?\s*)?thermal (?:characteristics|information|data)/i },
  { name: "Pin Configuration", re: /^(?:\d+\.?\s*)?pin(?:\s+configuration|\s+description|\s+assignment)/i },
  { name: "Functional Block Diagram", re: /^(?:\d+\.?\s*)?(?:functional\s+)?block diagram/i },
  { name: "Typical Performance", re: /^(?:\d+\.?\s*)?typical (?:performance|operating|application)/i },
  { name: "Package Information", re: /^(?:\d+\.?\s*)?package (?:information|outline|dimensions)/i },
  { name: "Mechanical Dimensions", re: /^(?:\d+\.?\s*)?(?:mechanical\s+)?(?:dimensions|dimension drawings)/i },
  { name: "Ordering Information", re: /^(?:\d+\.?\s*)?ordering information/i },
  { name: "Clock Signals & Reset", re: /^(?:\d+\.?\s*)?clock signals?(?:\s*&\s*reset)?/i },
  { name: "Speed Grades", re: /^(?:\d+\.?\s*)?speed grades?(?:\s*\(instruction cycle time\))?/i },
  { name: "Timing Parameters", re: /^(?:\d+\.?\s*)?timing parameters?(?:\s*\([^)]+\))?/i },
  { name: "Instruction Cycle Time", re: /^(?:\d+\.?\s*)?instruction cycle time/i },
  { name: "Revision History", re: /^(?:\d+\.?\s*)?revision history/i },
  { name: "Legal / Disclaimer", re: /^(?:important notice|disclaimer|legal information|document feedback)/i },
];

function isHeadingLine(line = "") {
  const t = line.trim();
  if (!t || t.length > 120) return null;
  if (t.length < 4) return null;
  // TOC entries ("2.2 | Pin Configuration . . . . 10") are not headings.
  if (/(?:\.\s?){5,}\s*\|?\s*\d{1,4}\s*$/.test(t)) return null;
  // Multi-level numbered headings, incl. the table-layout " | " join: "2.2.1 | Pin Configuration".
  const s = t.replace(/^\d+(?:\.\d+)*\.?\s*(?:\|\s*)?(?=[A-Za-z])/, "");
  for (const row of SECTION_PATTERNS) {
    if (row.re.test(s)) return row.name;
  }
  if (
    t.length <= 80 &&
    /^[A-Z0-9][A-Za-z0-9\s\/\-–—,&().]+$/.test(t) &&
    (t === t.toUpperCase() || /^[\d.]+\s+[A-Z]/.test(t))
  ) {
    if (/\b(rating|characteristic|information|configuration|diagram|application|feature)\b/i.test(t)) {
      return t.replace(/^\d+\.?\s*/, "").trim();
    }
  }
  return null;
}

/**
 * @param {{ page: number, text: string }[]} pages
 */
export function detectSectionsFromPages(pages = []) {
  const sections = [];
  let current = { section: "Document", startPage: pages[0]?.page || 1, lines: [] };

  for (const page of pages) {
    const lines = String(page.text || "").split("\n");
    for (const line of lines) {
      const heading = isHeadingLine(line);
      if (heading && line.trim().length < 100) {
        if (current.lines.some((l) => l.text.trim()) || current.section !== "Document") {
          sections.push(finishSection(current));
        }
        current = { section: heading, startPage: page.page, lines: [] };
        // Keep the heading text itself — it is context for the chunk ("ORDERING INFORMATION").
        current.lines.push({ text: line, page: page.page });
        continue;
      }
      current.lines.push({ text: line, page: page.page });
    }
    // Page break = soft paragraph boundary.
    current.lines.push({ text: "", page: page.page });
  }
  sections.push(finishSection(current));
  return sections.filter((s) => s.text.trim().length > 0);
}

function finishSection(block) {
  return {
    section: block.section,
    startPage: block.startPage,
    /** Per-line page numbers so chunks spanning pages report their real page. */
    lines: block.lines,
    text: block.lines
      .map((l) => l.text)
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  };
}

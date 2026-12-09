/**
 * Spec values in a datasheet answer must come from the evidence. CA3080AF: the
 * indexed copy is a scan whose OCR lost every number of the "Forward Transconductance"
 * row, and the writer filled MIN / TYP / MAX with invented values (70 / 100 / 130 mS)
 * citing "the Electrical Characteristics table". When most of an answer's
 * unit-bearing values appear nowhere in the evidence (or the user's own messages),
 * the answer is replaced by a plain statement that the values could not be read,
 * with the datasheet link so the user can check the table.
 */

const UNIT =
  "(?:V\\/[µu]s|mS|[µu]mhos?|mhos?|[kMG]?Hz|[npµu]s|ms|[pnµu]?A|mA|[mµu]?V|kV|[pnµu]F|°C|[mk]?W|[kM]?Ω|ohms?|dB|ppm|K?words?|bits?|bytes?)";
// Not inside a part number ("CA3080A" is not 3080 A).
const VALUE_RE = new RegExp(`(?<![A-Za-z0-9.\\-/])([-−+]?\\d+(?:[.,]\\d+)?)\\s*${UNIT}(?![A-Za-z0-9])`, "g");

function numberKey(raw = "") {
  const n = Number(String(raw).replace(/[−]/g, "-").replace(/,(?=\d{3}\b)/g, "").replace(",", "."));
  return Number.isFinite(n) ? String(Math.abs(n)) : "";
}

function numbersIn(text = "") {
  const out = new Set();
  for (const m of String(text || "").matchAll(/\d+(?:[.,]\d+)*/g)) {
    const k = numberKey(m[0]);
    if (k) out.add(k);
  }
  return out;
}

/**
 * A unit conversion, or one product / quotient / sum / difference of two numbers the
 * evidence or the answer already holds (72 mW = 3.6 V × 20 mA, 0.072 W, 4.96 °C =
 * 0.072 × 68.85). Matched to 1%, so a value invented outright still fails.
 */
function isArithmeticResult(value, operands = []) {
  if (!(value > 0)) return false;
  const close = (x) => x > 0 && Math.abs(x - value) <= value * 0.01 + 1e-12;
  for (const a of operands) {
    for (const s of [1e-6, 1e-3, 1e3, 1e6]) if (close(a * s)) return true;
    for (const b of operands) {
      for (const x of [a * b, a / b, a + b, Math.abs(a - b)]) {
        for (const s of [1, 1e-3, 1e3]) if (close(x * s)) return true;
      }
    }
  }
  return false;
}

/** Unit-bearing values of the answer, minus those found in the evidence or the conversation. */
export function ungroundedSpecValues(answer = "", evidenceTexts = []) {
  const known = numbersIn(evidenceTexts.join("\n"));
  const text = String(answer || "");
  const derived = new Set();
  const values = [];
  for (const m of text.matchAll(VALUE_RE)) {
    const k = numberKey(m[1]);
    if (!k) continue;
    // Values inside a worked calculation ("P = 3.6 V × 20 mA = 72 mW", "≈ 4.96 °C",
    // "about 5 °C") are derived, not read from a table: the guard replaced a correct
    // junction-rise calculation with "values are not legible". The same result quoted
    // again later ("- Junction rise: 4.96 °C") is still derived.
    const before = text.slice(Math.max(0, m.index - 48), m.index);
    if (/(?:=|≈|→|~)[^.;:\n]*$/.test(before) || /\b(?:about|approximately|roughly|around|so)\s*\(?$/i.test(before)) {
      derived.add(k);
      continue;
    }
    values.push({ text: m[0].trim(), key: k });
  }
  const unique = [...new Map(values.map((v) => [v.key, v])).values()].filter((v) => !derived.has(v.key));
  // Operands: only numbers the answer quotes from the evidence / conversation (68.85,
  // 20, 3.6), then results built from them step by step (72 → 0.072 → 4.96). An answer
  // whose numbers are all invented has no operands, so the guard still catches it.
  const answerNumbers = [...numbersIn(text)];
  const operands = new Set(answerNumbers.filter((k) => known.has(k)).map(Number).filter((n) => n > 0));
  for (let pass = 0; pass < 3; pass++) {
    let grew = false;
    for (const k of answerNumbers) {
      const n = Number(k);
      if (n > 0 && !operands.has(n) && isArithmeticResult(n, [...operands])) {
        operands.add(n);
        grew = true;
      }
    }
    if (!grew) break;
  }
  return {
    total: unique.length,
    ungrounded: unique.filter((v) => !known.has(v.key) && !operands.has(Number(v.key))),
  };
}

function datasheetLink(searchResults = []) {
  const row = (searchResults || []).find(
    (r) => r?.url && (r.officialTechnicalPdf || r.sourceType === "datasheet" || /\.pdf(?:[?#]|$)/i.test(r.url))
  );
  if (!row) return "";
  const page = Number(row.pdfPage || row.page || 0);
  return `${row.url}${page > 0 && !row.url.includes("#") ? `#page=${page}` : ""}`;
}

/**
 * @param {string} text writer answer
 * @param {{ searchResults?: object[], messages?: object[], userQuery?: string, part?: string }} ctx
 * @returns {{ text: string, replaced: boolean, ungrounded: string[] }}
 */
export function guardUngroundedSpecValues(text = "", ctx = {}) {
  if (process.env.ROCHESTER_SPEC_GROUNDING === "0") return { text, replaced: false, ungrounded: [] };
  const evidence = [
    ...(ctx.searchResults || []).map((r) => `${r?.title || ""}\n${r?.snippet || r?.text || ""}`),
    ...(ctx.messages || []).map((m) => (typeof m?.content === "string" ? m.content : "")),
    String(ctx.userQuery || ""),
  ];
  const { total, ungrounded } = ungroundedSpecValues(text, evidence);
  // Most of the values invented, not one derived result (a sum, a spare-word count).
  if (total < 4 || ungrounded.length < 3 || ungrounded.length / total < 0.5) {
    return { text, replaced: false, ungrounded: ungrounded.map((v) => v.text) };
  }
  const link = datasheetLink(ctx.searchResults);
  const part = String(ctx.part || "").trim();
  const safe = [
    `I couldn't read the requested values${part ? ` for **${part}**` : ""} in the indexed datasheet text, so I won't quote numbers for them.`,
    "The table rows were found, but their values are not legible in the indexed copy (this usually means a scanned datasheet page).",
    link ? `Please check the table directly in the [datasheet PDF](${link}).` : "Please check the table directly in the official datasheet PDF.",
  ].join(" ");
  return { text: safe, replaced: true, ungrounded: ungrounded.map((v) => v.text) };
}

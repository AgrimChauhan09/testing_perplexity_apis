/**
 * Deterministic pin-number lookup over retrieved datasheet pin-function rows.
 *
 * Why: "what does pin 42 do?" was answered "pin 42 is RESET" — the model took
 * SCLK's description ("...when RESET is low...LOW SPEED MODE...") and a pin
 * name from neighbouring text. In the old extraction a pin table's multi-line
 * description sat ABOVE and BELOW its "29 SCLK I" line, so number, name and
 * function drifted apart across lines/chunks. Ingest now emits one line per
 * row ("29 | SCLK | I | ..."); this module reads those rows (and legacy
 * "29 SCLK I ..." lines) and hands the model only the row whose number matches.
 */

const PIN_LIST = /^\d{1,3}(?:\s*(?:,|and|\/)\s*\d{1,3})*$/;
const PIN_NAME = /^[A-Za-z][A-Za-z0-9_/#()+.\-]{0,23}$/;
const LEGACY_ROW =
  /^(\d{1,3}(?:\s*,\s*\d{1,3})*)\s+([A-Z][A-Z0-9_/#()+\-]{0,23})\s+(I\/O|I|O|P|PWR|GND|AI|AO|DI|DO|—|-)(?:\s+(.*))?$/;
const PIN_TABLE_TITLE = /\bpin\s*(?:functions?|descriptions?|assignments?|configuration|definitions?)\b/i;

function pinsOf(cell = "") {
  return String(cell)
    .split(/\s*(?:,|and|\/)\s*/)
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n > 0 && n < 1000);
}

/**
 * Pin-function rows printed in one chunk.
 * @returns {{ pins: number[], name: string, description: string, table: string }[]}
 */
export function extractPinRowsFromText(text = "", max = 80) {
  const rows = [];
  let table = "";
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (PIN_TABLE_TITLE.test(line) && line.length < 120 && !/ \| .* \| /.test(line)) {
      table = line.replace(/\s*\|\s*/g, " ").trim();
      continue;
    }
    let row = null;
    if (line.includes(" | ")) {
      const cells = line.split(/\s*\|\s*/);
      if (cells.length >= 2) {
        if (PIN_LIST.test(cells[0]) && PIN_NAME.test(cells[1])) {
          row = { pins: pinsOf(cells[0]), name: cells[1], rest: cells.slice(2) };
        } else if (PIN_NAME.test(cells[0]) && PIN_LIST.test(cells[1]) && /[A-Za-z]/.test(cells[0])) {
          row = { pins: pinsOf(cells[1]), name: cells[0], rest: cells.slice(2) };
        }
      }
    } else {
      const m = line.match(LEGACY_ROW);
      if (m) row = { pins: pinsOf(m[1]), name: m[2], rest: [m[3], m[4] || ""] };
    }
    if (!row || !row.pins.length || !/[A-Za-z]/.test(row.name)) continue;
    rows.push({
      pins: row.pins,
      name: row.name,
      description: row.rest.filter(Boolean).join(" | ").slice(0, 320),
      table,
    });
    if (rows.length >= max) break;
  }
  return rows;
}

/** Pin number the user asks about ("pin 42", "pin number 42", "42nd pin"), or null. */
export function requestedPinNumber(query = "") {
  const q = String(query || "");
  const m =
    q.match(/\bpin\s*(?:number|no\.?|num|#)?\s*(\d{1,3})\b/i) ||
    q.match(/\b(\d{1,3})(?:st|nd|rd|th)?\s+pin\b/i);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Evidence note for a pin-number question: the exact rows for that pin, or an
 * explicit "no row retrieved" so the model does not infer from neighbours.
 */
export function buildPinLookupNote(userQuery = "", searchResults = []) {
  const pin = requestedPinNumber(userQuery);
  if (pin == null) return "";
  const matches = [];
  const seen = new Set();
  let sawPinTable = false;
  for (const row of Array.isArray(searchResults) ? searchResults : []) {
    if (row?.sourceType && row.sourceType !== "datasheet") continue;
    const pinRows = Array.isArray(row.pinRows) ? row.pinRows : extractPinRowsFromText(row.snippet || "");
    if (pinRows.length) sawPinTable = true;
    for (const r of pinRows) {
      if (!r.pins.includes(pin)) continue;
      const key = `${r.name}|${r.table}|${r.description.slice(0, 60)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const where = [r.table, row.pdfPage != null ? `page ${row.pdfPage}` : ""].filter(Boolean).join(", ");
      matches.push(`- Pin ${pin} = **${r.name}**${r.description ? ` — ${r.description}` : ""}${where ? ` (${where})` : ""}`);
    }
  }
  if (matches.length) {
    return [
      `PIN LOOKUP (exact pin-function table rows for pin ${pin} in the retrieved excerpts):`,
      ...matches.slice(0, 6),
      `- Answer from these rows only. A pin's name and function come from the SAME row as its number; never take a name or description from a neighbouring row (e.g. another pin's text that mentions RESET).`,
      matches.length > 1
        ? `- The rows differ by table (e.g. output mode); state each one with its table/mode.`
        : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return [
    `PIN LOOKUP: no pin-function table row for pin ${pin} is present in the retrieved excerpts${sawPinTable ? " (other pins' rows are)" : ""}.`,
    `- Do not infer pin ${pin}'s name or function from neighbouring rows, pinout drawings or other pins' descriptions. Say the retrieved excerpts do not show pin ${pin} and point to the datasheet's pin-function table.`,
  ].join("\n");
}

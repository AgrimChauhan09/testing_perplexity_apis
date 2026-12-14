const COLUMN_NAMES = {
  min: /^min(?:imum)?\.?$/i,
  typ: /^typ(?:ical)?\.?$/i,
  max: /^max(?:imum)?\.?$/i,
  unit: /^units?$/i,
  temp: /^(?:t\s*a|temp(?:erature)?)(?:\s*[†‡*])?$/i,
};

function displayCondition(condition, supply) {
  const clean = condition
    .replace(/\bV(VDD)\s*=\s*(\d+(?:\.\d+)?\s*V),\s*DD\s*=\s*\2\b/g, "$1 = $2")
    .replace(/\bRRS\s*=\s*(\d+(?:\.\d+)?)\s*=\s*\1(?=\s*Ω)/g, "RS = $1")
    .replace(/(\bVO\s*=\s*\d+(?:\.\d+)?\s*V),O(?=\s+RS\b)/g, "$1,");
  const repeatedSupply = /^VDD\s*=\s*(\d+(?:\.\d+)?)\s*V,\s*/i.exec(clean);
  return (repeatedSupply?.[1] === supply ? clean.slice(repeatedSupply[0].length) : clean)
    .replace(/,\s*$/, "");
}

function matchingVariant(row, part) {
  const variant = /\b([A-Z]+\d+)x([A-Z])\b/i.exec(row.condition);
  return variant && part.toUpperCase().startsWith(variant[1].toUpperCase()) &&
    part.toUpperCase().endsWith(variant[2].toUpperCase());
}

function tableRow(cells) {
  return `| ${cells.map((cell) => String(cell ?? "").replace(/\|/g, "&#124;")).join(" | ")} |`;
}

function renderSupplyTable(supply, records) {
  const pages = [...new Set(records.map(({ page }) => page).filter(Number.isFinite))].sort((a, b) => a - b);
  const sourcePages = pages.length ? ` (PDF ${pages.length === 1 ? "p." : "pp."} ${pages.join(", ")})` : "";
  const heading = supply ? `VDD = ${supply} V` : "Electrical characteristics";
  const seen = new Set();
  let previous;
  const rows = [];
  for (const record of records) {
    const condition = displayCondition(record.condition, supply);
    const cells = [record.symbol, condition, record.temp || "—", ...record.limits.map((value) => value || "—"), record.unit];
    const key = JSON.stringify(cells);
    if (seen.has(key)) continue;
    seen.add(key);
    const sameParameter = previous?.symbol === record.symbol;
    cells[0] = sameParameter ? "" : `**${record.symbol}**`;
    cells[1] = sameParameter && previous.condition === condition ? "" : condition || "—";
    rows.push(tableRow(cells));
    previous = { symbol: record.symbol, condition };
  }
  return [
    `### ${heading}${sourcePages}`,
    "",
    "| Parameter | Test conditions | Temperature | MIN | TYP | MAX | Unit |",
    "| --- | --- | --- | ---: | ---: | ---: | --- |",
    ...rows,
  ].join("\n");
}

/** Format symbol-by-symbol comparisons directly from rows with explicit headers. */
export function formatRochesterSpecComparison(query, part, evidence) {
  if (!/\b(?:compare|comparison)\b/i.test(query)) return "";
  const symbols = [...new Set(query.match(/\b[A-Z][A-Z_]{1,8}\b/g) || [])]
    .filter((symbol) => !["MIN", "TYP", "MAX", "PDF"].includes(symbol));
  if (symbols.length < 2) return "";
  const matched = new Map(symbols.map((symbol) => [symbol, []]));
  for (const hit of evidence) {
    let columns = null;
    let supply = /\bV\s*DD\s*=\s*([\d.]+)\s*V\b/i.exec(hit.section || "")?.[1];
    for (const line of hit.text.split("\n")) {
      const headingSupply = /electrical characteristics.*?\bV\s*DD\s*=\s*([\d.]+)\s*V\b/i.exec(line);
      if (headingSupply) supply = headingSupply[1];
      if (!line.includes(" | ")) continue;
      const cells = line.split(/\s*\|\s*/);
      const header = Object.fromEntries(Object.entries(COLUMN_NAMES).map(([key, pattern]) =>
        [key, cells.findIndex((cell) => pattern.test(cell))]));
      if (header.typ >= 0 && (header.min >= 0 || header.max >= 0) && header.unit >= 0) {
        columns = { ...header, count: cells.length };
        continue;
      }
      if (!columns || cells.length !== columns.count) continue;
      const symbol = symbols.find((token) => new RegExp(`(?<![\\p{L}\\p{N}])${token}(?![\\p{L}\\p{N}])`, "u").test(cells[0]));
      if (!symbol) continue;
      const limits = ["min", "typ", "max"].map((type) => cells[columns[type]] || "");
      if (!limits.some((value) => /\d/.test(value))) continue;
      const condition = cells.slice(1, Math.min(...[columns.temp, columns.min, columns.typ, columns.max]
        .filter((index) => index > 0))).filter(Boolean).join(" ");
      matched.get(symbol).push({
        limits, condition, supply, page: hit.page, temp: cells[columns.temp], unit: cells[columns.unit],
      });
    }
  }
  // Leave mixed natural-language questions to synthesis unless all named
  // symbols have actual values with identifiable columns.
  if ([...matched.values()].some((rows) => !rows.length)) return "";
  const footnotes = [...new Set(evidence.flatMap((hit) => hit.text.split("\n")).filter((line) =>
    /^[†‡*]?\s*full range is\b/i.test(line)))];
  const groups = new Map();
  const classifications = { both: [], typical: [], limits: [] };
  for (const [symbol, rows] of matched) {
    const specific = rows.filter((row) => matchingVariant(row, part));
    const effective = rows.filter((row) => matchingVariant(row, part) ||
      !specific.some((variant) => variant.supply === row.supply && variant.temp === row.temp));
    const typical = effective.some((row) => row.limits[1]);
    const bounded = effective.some((row) => row.limits[0] || row.limits[2]);
    classifications[typical && bounded ? "both" : typical ? "typical" : "limits"].push(symbol);
    // Group repeated test conditions together and show 25°C before full range,
    // regardless of the order in which the individual chunks were retrieved.
    const byCondition = new Map();
    for (const row of effective) {
      const key = JSON.stringify([row.supply, displayCondition(row.condition, row.supply)]);
      if (!byCondition.has(key)) byCondition.set(key, []);
      byCondition.get(key).push(row);
    }
    for (const rowsWithCondition of byCondition.values()) {
      rowsWithCondition.sort((a, b) => Number(/^full range$/i.test(a.temp)) - Number(/^full range$/i.test(b.temp)));
      for (const row of rowsWithCondition) {
        if (!groups.has(row.supply)) groups.set(row.supply, []);
        groups.get(row.supply).push({ ...row, symbol });
      }
    }
  }
  const summaries = [
    ["Both typical and specified limits", classifications.both],
    ["Typical only", classifications.typical],
    ["Specified limits only", classifications.limits],
  ].filter(([, names]) => names.length)
    .map(([label, names]) => `- **${label}** — ${names.join(", ")}.`);
  const tables = [...groups].sort(([a], [b]) => Number(a) - Number(b))
    .map(([supply, records]) => renderSupplyTable(supply, records));
  const notes = [
    "1. **Limits and typical values.** Use MIN or MAX for worst-case calculations. TYP is the nominal value. A dash means the datasheet leaves that cell unspecified.",
    "2. **Test conditions.** Apply each row at its stated supply, load or current, and bias conditions. A blank condition carries down from the preceding row for the same parameter.",
    `3. **Temperature.** A 25°C entry applies at 25°C. ${footnotes.length
      ? footnotes.map((line) => line.replace(/^[†‡*]\s*/, "")).join(" ")
      : "A full-range limit applies across the specified temperature range for the applicable part grade."}`,
  ];
  return [`**${part} specification comparison**\n\n${summaries.join("\n")}`, ...tables,
    `### How to read the limits\n\n${notes.join("\n")}`].join("\n\n");
}

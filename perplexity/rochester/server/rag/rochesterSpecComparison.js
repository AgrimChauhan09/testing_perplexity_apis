const COLUMN_NAMES = {
  min: /^min(?:imum)?\.?$/i,
  typ: /^typ(?:ical)?\.?$/i,
  max: /^max(?:imum)?\.?$/i,
  unit: /^units?$/i,
  temp: /^(?:t\s*a|temp(?:erature)?)(?:\s*[†‡*])?$/i,
};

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
  const bullets = [...matched].map(([symbol, rows]) => {
    const isVariant = (row) => {
      const variant = /\b([A-Z]+\d+)x([A-Z])\b/i.exec(row.condition);
      return variant && part.toUpperCase().startsWith(variant[1].toUpperCase()) &&
        part.toUpperCase().endsWith(variant[2].toUpperCase());
    };
    const specific = rows.filter(isVariant);
    const effective = specific.length ? rows.filter((row) =>
      isVariant(row) || !specific.some((variant) => variant.supply === row.supply && variant.temp === row.temp)) : rows;
    const typical = effective.some((row) => row.limits[1]);
    const bounded = effective.some((row) => row.limits[0] || row.limits[2]);
    const type = typical && bounded ? "typical and specified limits" : typical ? "typical only" : "specified limits only";
    const groups = groupBySupply(effective);
    const entries = [...groups].sort(([a], [b]) => Number(a) - Number(b)).map(([supply, records]) => {
      const readings = [...new Set(records.map((row) => {
        const values = row.limits.map((value, i) => value && `${value} ${row.unit} ${["min", "typ", "max"][i]}`)
          .filter(Boolean).join(", ");
        return `[${[row.temp, row.condition].filter(Boolean).join(", ")}] ${values}`;
      }))];
      return `${supply ? `${supply} V (` : "("}p. ${[...new Set(records.map(({ page }) => page))].join(", ")}) — ${readings.join(" · ")}`;
    });
    return `- **${symbol}** — ${type}. ${entries.join("  \n  ")}.`;
  });
  return `**${part} specification comparison**\n\n${bullets.join("\n")}\n\n` +
    "Use each limit at the supply voltage, load, and temperature listed on its row. Typical values describe nominal behavior. " +
    "Use the applicable MIN or MAX for a worst-case comparison. " +
    footnotes.map((line) => line.replace(/^[†‡*]\s*/, "")).join(" ");
}

function groupBySupply(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.supply)) groups.set(row.supply, []);
    groups.get(row.supply).push(row);
  }
  return groups;
}

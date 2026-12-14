/**
 * Datasheet table test conditions ("VS = 5 V, VCM = 0 V, TA = 25°C, unless otherwise
 * noted") for indexed table chunks.
 *
 * A datasheet prints the same parameter rows in several tables — OP492 at VS = 5 V and at
 * VS = ±15 V, LTC2050 at 3 V / 5 V / ±5 V, ADG5401 at ±15 V / ±20 V / 12 V / 36 V — and the
 * chunker keeps the condition sentence in one chunk only (or after the rows, where a page
 * header was extracted). A table chunk without it reads exactly like the other table, so the
 * writer quoted ±15 V limits for a 5 V question. This module finds, for each spec-table
 * chunk of a document, the condition its table was printed under.
 */

const UNLESS_RE = /unless\s+otherwise\s+(?:noted|specified|stated|indicated)|unless\s+noted\s+otherwise/gi;
// A condition names a symbol = value ("TA =", "VS =", "±VS =", "VDD =") or a range phrase.
const CONDITION_SYMBOL_RE =
  /(?:\b[TV]\s?[A-Z]{1,6}\s*=|±\s*V\s?S\s*=|\bV\s?(?:CC|DD|S|IN|EE)\b\s*=|over\s+(?:the\s+)?(?:junction|operating|recommended|full))/i;
// Upper-case section headings only: "all minimum and maximum specifications are guaranteed"
// is part of the AD534 condition, not a heading.
const HEADING_RE = /^.*(?:ELECTRICAL CHARACTERISTICS|SPECIFICATIONS|RECOMMENDED OPERATING CONDITIONS)(?:\s*\(continued\))?\s*/;
// Where the condition itself starts ("VS =", "TA =", "over junction temperature …"): drops
// page furniture before it ("www.ti.com SLUS618I – AUGUST 2004 …", "AD534", "UNIT").
const CONDITION_START_RE =
  /over\s+(?:the\s+)?(?:junction|operating|recommended|full)|±\s*V\s?S\s*=|\b[TV]\s?[A-Z]{1,6}\s*=|\bV\s?(?:CC|DD|S|IN|EE)\b\s*=/i;
// Graph conditions ("TYPICAL CHARACTERISTICS TJ = 25°C unless otherwise noted") never apply to a table.
const GRAPH_HEADING_RE = /typical\s+(?:performance\s+|operating\s+)?characteristics(?:\s*\(continued\))?\W*$/i;
const GRAPH_ANYWHERE_RE = /\btypical\s+(?:performance\s+|operating\s+)?characteristics\b/i;
const MIN_TYP_MAX_RE = /\|\s*(?:min|typ|max)\b|\b(?:min|typ|max)\s*\|/i;
const UNIT_CELL_RE =
  /\|\s*(?:mV|µV|μV|V|kV|mA|µA|μA|nA|pA|A|mW|W|dB|dBm|GHz|MHz|kHz|Hz|ns|µs|μs|ms|s|°C|°C\/W|Ω|kΩ|MΩ|pF|nF|%|ppm|V\/µs|V\/μs|V\/mV|bits?|LSB)\s*(?=\||\s|$)/;

/** Chunk text without its "[Part datasheet | MFR | Section | p. 3]" header. */
function chunkBody(text = "") {
  return String(text || "").replace(/\s+/g, " ").replace(/^\[[^\]]*\]\s*/, "");
}

function isSpecTable(body = "", isTable = false) {
  return MIN_TYP_MAX_RE.test(body) || (isTable && UNIT_CELL_RE.test(body));
}

/** Condition sentences in a chunk body, with their position. */
export function tableConditionSentences(text = "") {
  const flat = String(text || "").replace(/\s+/g, " ");
  const out = [];
  for (const m of flat.matchAll(UNLESS_RE)) {
    const before = flat.slice(Math.max(0, m.index - 360), m.index);
    // Start at the last sentence / table-cell boundary before "unless otherwise noted".
    const cuts = [before.lastIndexOf(". "), before.lastIndexOf("] "), before.lastIndexOf(" | "), before.lastIndexOf("Table ")]
      .filter((i) => i >= 0);
    let s = before.slice(cuts.length ? Math.max(...cuts) : 0).replace(/^(?:\.|\]|\||Table\s+\d+\.?)\s*/, "");
    s = s.replace(HEADING_RE, "");
    const startAt = s.search(CONDITION_START_RE);
    if (startAt < 0) continue;
    if (GRAPH_HEADING_RE.test(s.slice(0, startAt)) || GRAPH_ANYWHERE_RE.test(s)) continue;
    s = `${s.slice(startAt)}${m[0]}`.trim();
    if (!CONDITION_SYMBOL_RE.test(s)) continue;
    out.push({ index: m.index, text: s.slice(-260) });
  }
  return out;
}

/**
 * @param {Array<{chunk_id: string, text: string, metadata: {chunkIndex?: number, page?: number, pageEnd?: number, isTable?: boolean}}>} rows
 *   every chunk of ONE document (loadDocumentRowsMilvus shape)
 * @returns {Map<string, string>} chunk_id → condition text, for spec-table chunks
 *
 * A spec-table chunk takes the condition printed before its first row; otherwise the single
 * condition printed on its page (a condition printed after a chunk's last row heads the next
 * page's table; a multi-page chunk's conditions map onto its pages in order); otherwise the
 * condition of the table chunk it continues. No condition is better than a wrong one: a page
 * whose condition was not indexed stays unlabelled.
 */
export function tableConditionsByChunk(rows = []) {
  const sorted = [...rows].sort((a, b) => (a.metadata?.chunkIndex ?? 0) - (b.metadata?.chunkIndex ?? 0));
  const info = sorted.map((r) => {
    const body = chunkBody(r.text);
    const conditions = tableConditionSentences(body);
    const page = Number(r.metadata?.page) || 0;
    const pageEnd = Math.max(page, Number(r.metadata?.pageEnd) || page);
    const tableAt = body.search(/\bTable\s+\d+[.:]/);
    const start = tableAt >= 0 ? tableAt : body.indexOf("|");
    const own = conditions.filter((c) => start < 0 || c.index < start + 40);
    return { r, body, conditions, page, pageEnd, own, tableAt, spec: isSpecTable(body, Boolean(r.metadata?.isTable)) };
  });

  const byPage = new Map();
  const add = (pg, text) => {
    if (!byPage.has(pg)) byPage.set(pg, new Set());
    byPage.get(pg).add(text);
  };
  // A condition printed after a page's last table row usually heads the next page's table -
  // unless that page already names its own: a table extractor (Docling) can emit the table
  // before its own heading (LTC2050 p.4 "VS = 3V unless otherwise noted" came after the
  // rows and was given to p.5, which has its own 5 V heading - p.4 was left unconditioned).
  const trailing = [];
  for (const x of info) {
    if (!x.conditions.length) continue;
    const pages = x.pageEnd - x.page + 1;
    const lastRow = x.body.lastIndexOf("|");
    if (pages > 1 && x.conditions.length === pages) {
      x.conditions.forEach((c, k) => add(x.page + k, c.text));
    } else if (pages > 1) {
      for (const c of x.conditions) add(c.index > lastRow ? x.pageEnd : x.page, c.text);
    } else {
      for (const c of x.conditions) {
        if (lastRow >= 0 && c.index > lastRow) trailing.push({ page: x.page, text: c.text });
        else add(x.page, c.text);
      }
    }
  }
  const ownBefore = new Map([...byPage].map(([pg, set]) => [pg, set.size]));
  for (const t of trailing) add(ownBefore.get(t.page + 1) && !ownBefore.get(t.page) ? t.page : t.page + 1, t.text);
  const pageCondition = (pg) => (byPage.get(pg)?.size === 1 ? [...byPage.get(pg)][0] : null);

  const out = new Map();
  let prev = null;
  // The latest condition heading met in reading order (printed before any table row of
  // its chunk). On a page with two headings (MAX9705 p.3: "3.3 V (continued)" then
  // "5 V") a table takes the heading right above it, not the earlier table's condition.
  let heading = null;
  const headingsBeforeRows = (x) => {
    const firstRow = x.body.indexOf("|");
    return x.conditions.filter((c) => firstRow < 0 || c.index < firstRow);
  };
  // Pages whose headings sit in two or more chunks (one chunk with "VS = …, TA = …" plus
  // "Typical values at TA = +25°C" is one heading, not two tables).
  const headingChunksByPage = new Map();
  for (const x of info) {
    if (!headingsBeforeRows(x).length) continue;
    headingChunksByPage.set(x.pageEnd, (headingChunksByPage.get(x.pageEnd) || 0) + 1);
  }
  const noteHeading = (x) => {
    const before = headingsBeforeRows(x);
    if (before.length) heading = { text: [...new Set(before.map((c) => c.text))].join("; "), page: x.pageEnd };
  };
  for (const x of info) {
    if (!x.spec) {
      noteHeading(x);
      if (prev && x.page > prev.page + 1) prev = null;
      continue;
    }
    noteHeading(x);
    let cond = x.own.length ? x.own[x.own.length - 1].text : null;
    if (!cond && x.pageEnd > x.page && pageCondition(x.page)) {
      const list = [];
      for (let pg = x.page; pg <= x.pageEnd; pg++) {
        const c = pageCondition(pg);
        if (c) list.push({ pg, c });
      }
      cond = new Set(list.map((l) => l.c)).size === 1 ? list[0].c : list.map((l) => `p.${l.pg}: ${l.c}`).join("; ");
    }
    if (!cond) cond = pageCondition(x.page);
    if (!cond && (headingChunksByPage.get(x.page) || 0) > 1 && heading && heading.page === x.page) cond = heading.text;
    if (!cond && prev && x.tableAt < 0 && x.page - prev.page <= 1) cond = prev.text;
    if (cond) {
      out.set(x.r.chunk_id, cond);
      prev = { text: cond, page: x.pageEnd };
    } else {
      prev = null;
    }
  }
  return out;
}

/** Put the table condition right after the chunk header, unless the chunk already opens with it. */
export function withTableConditionText(text = "", condition = "") {
  const t = String(text || "");
  const cond = String(condition || "").trim();
  if (!cond) return t;
  if (chunkBody(t).slice(0, 400).includes(cond.slice(0, 40))) return t;
  const header = t.match(/^\s*\[[^\]]*\]\s*/);
  const label = `(Table conditions: ${cond}.) `;
  return header ? `${header[0]}${label}${t.slice(header[0].length)}` : `${label}${t}`;
}

const COLUMN_NAME_RE = /^(min|typ|max)(?:imum|ical)?\.?$/i;
const GROUP_SKIP_RE = /^(?:parameter|symbol|conditions?|units?|test conditions?|description|\d.*)$/i;
const splitCells = (line) => line.split("|").map((c) => c.trim());

/**
 * Spell out which column each number of a pipe-table row sits in. A row such as
 * "IL | latching current | VD = 12 V … | | | | 10 | 40 | mA" under
 * "Symbol | Parameter | Conditions | | | Min | Typ | Max | Unit" was read by the writer
 * as min 10 / typ 40 (BT151); OP492 VOL and LTC2050 shutdown current were mislabelled
 * the same way. Rows whose cell count matches the header get "[Min —, Typ 10, Max 40 mA]";
 * a header with two Min/Typ/Max sets (C/I vs H grade columns) names each set.
 */
export function labelTableColumns(text = "") {
  const lines = String(text || "").split("\n");
  if (lines.length < 2 || !/\b(?:min|typ|max)/i.test(text)) return String(text || "");
  let header = null;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes("|")) {
      out.push(line);
      continue;
    }
    let cells = splitCells(line);
    // Docling flattens a two-level header into "H SUFFIX - MAX" / "AD534J - Min"
    const named = cells
      .map((c, k) => {
        const grouped = c.match(/^(.+?)\s+-\s+(min|typ|max)(?:imum|ical)?\.?$/i);
        const bare = grouped ? grouped[2] : COLUMN_NAME_RE.test(c) ? c.replace(COLUMN_NAME_RE, "$1") : null;
        if (!bare) return null;
        return { k, name: bare[0].toUpperCase() + bare.slice(1).toLowerCase(), group: grouped ? grouped[1].trim() : "" };
      })
      .filter(Boolean);
    // A header cell naming two columns ("AD534K - Min Typ") means the extractor shifted the
    // columns: naming values by position would be wrong, so this table is left unlabelled.
    if (cells.some((c) => c.length <= 30 && /(?:^|-\s*)(?:min|typ|max)\w*\.?\s+(?:min|typ|max)\w*\.?$/i.test(c))) {
      header = null;
      out.push(line);
      continue;
    }
    if (named.length >= 2) {
      const unit = cells.findIndex((c) => /^units?$/i.test(c));
      const sets = [];
      for (const n of named) {
        const last = sets[sets.length - 1];
        if (!last || last.some((s) => s.name === n.name) || (n.group && last[0].group && n.group !== last[0].group)) sets.push([]);
        sets[sets.length - 1].push(n);
      }
      let groups = [];
      if (sets.length > 1 && sets.every((s) => s[0].group)) {
        groups = sets.map((s) => s[0].group);
      } else if (sets.length > 1) {
        const prev = splitCells(lines[i - 1] || "").filter((c) => c && !GROUP_SKIP_RE.test(c) && !COLUMN_NAME_RE.test(c));
        groups = prev.length === sets.length ? prev : sets.map((_, s) => `set ${s + 1}`);
      }
      header = { count: cells.length, sets, unit, groups };
      out.push(line);
      continue;
    }
    if (header && cells.length >= 3 && cells.length < header.count && header.unit === header.count - 1) {
      const lastCell = cells[cells.length - 1];
      if (/^[^\d\s|=;]{1,6}$/.test(lastCell) && !/^[-−–—]+$/.test(lastCell)) {
        // continuation row ("resistance | VGS=4.5V… | - | - | 18 | mΩ") lost its leading Symbol / Parameter
        // cells: the values sit right-aligned under Min / Typ / Max / Unit
        cells = [...Array(header.count - cells.length).fill(""), ...cells];
      } else if (cells.length === header.count - 1) {
        cells = [...cells, ""]; // the row dropped its trailing (empty) unit cell
      } else if (cells.length >= header.count - 3 && /^[-+±]?\d[\d.,]*$/.test(lastCell) && !/^[-+±]?\d/.test(cells[0])) {
        // "Total Gate Charge | QG(TOT) | | | | 8.4": its trailing empty Max / Unit cells were trimmed,
        // so the cells stay left-aligned under the header
        cells = [...cells, ...Array(header.count - cells.length).fill("")];
      }
    }
    if (!header || cells.length !== header.count) {
      out.push(line);
      continue;
    }
    const valueCells = header.sets.flat().map((n) => cells[n.k]);
    // One value copied into every column ("200 | 200 | 200", MAX1080 "60 | 60 | 60") is
    // a merged cell the extractor spread out: its column is unknown, so do not label it.
    const spread = header.sets.some((set) => {
      const vals = set.map((n) => cells[n.k]).filter(Boolean);
      return vals.length >= 2 && new Set(vals).size === 1;
    });
    if (spread || !valueCells.some((v) => /\d/.test(v))) {
      out.push(line);
      continue;
    }
    const unit = header.unit >= 0 ? cells[header.unit] : "";
    const label = header.sets
      .map((set, s) => {
        const body = set.map((n) => `${n.name} ${cells[n.k] || "—"}`).join(", ");
        return header.groups.length ? `${header.groups[s]}: ${body}` : body;
      })
      .join("; ");
    // "ISET Source Current | 7.0 | 13 | 18 | A", "Quiescent Current | 0.5 | 0.9 | A": the PDF text lost the µ sign
    const lostMu = unit === "A"
      && /\b(?:quiescent|bias|leakage|standby|shutdown|ground|supply|pull[\s-]?(?:up|down)|set|source|sink|input|operating)\s+current\b|\bI\s?SET\b/i.test(line)
      && !/\b(?:short|output|drain|forward|surge|peak|pulsed|continuous|load|limit|driver|collector)\b/i.test(line);
    out.push(`${line} [${label}${lostMu ? " µA - the µ sign is lost in the PDF text, read A as µA" : unit ? ` ${unit}` : ""}]`);
  }
  return out.join("\n");
}

const SUPPLY_VALUE_RE = /(±\s*)?(\d+(?:\.\d+)?)\s*V\b/g;

function parseSupplyValues(segment = "") {
  const s = String(segment || "");
  const range = s.match(/(\d+(?:\.\d+)?)\s*V?\s*(?:to|–|-|…)\s*(\d+(?:\.\d+)?)\s*V\b/i);
  if (range) return [{ pm: false, lo: Number(range[1]), hi: Number(range[2]) }];
  return [...s.matchAll(SUPPLY_VALUE_RE)].map((m) => ({ pm: Boolean(m[1]), value: Number(m[2]) }));
}

/**
 * Supply voltages a question asks about: "on a single 5 V supply", "On 3 V", "±15 V",
 * "VDD = 3.3 V", "at 3.6 V with …". Logic / gate / signal voltages are not supplies.
 */
export function questionSupplyVoltages(question = "") {
  const q = String(question || "").replace(/\s+/g, " ");
  const out = [];
  const push = (pm, v) => {
    const value = Number(v);
    if (Number.isFinite(value) && value > 0 && value <= 100 && !out.some((o) => o.pm === Boolean(pm) && o.value === value)) {
      out.push({ pm: Boolean(pm), value });
    }
  };
  const patterns = [
    /\b(?:single|dual|split)\s+(±\s*)?(\d+(?:\.\d+)?)\s*V\b/gi,
    /(±\s*)?(\d+(?:\.\d+)?)\s*V\s+(?:single[-\s]|dual[-\s]|split[-\s])?(?:supply|supplies|rails?|operation)\b/gi,
    /\b(?:V\s?S|V\s?CC|V\s?DD|V\+|supply(?:\s+voltage)?)\s*(?:=|of|is)\s*(±\s*)?(\d+(?:\.\d+)?)\s*V\b/gi,
    /\b(?:on|from|at)\s+(?:a\s+|the\s+)?(±\s*)?(\d+(?:\.\d+)?)\s*V\b(?!\s*(?:logic|input|output|signal|pin|gate|drive|swing|step|across|on\s+the))/gi,
  ];
  for (const re of patterns) for (const m of q.matchAll(re)) push(m[1], m[2]);
  return out;
}

/** Supply values a table condition names ("VS = ±15 V", "V+ = 5 V", "VDD = 2.7 V to 5.5 V"). */
export function conditionSupplyValues(condition = "") {
  const c = String(condition || "").replace(/\s+/g, " ");
  const out = [];
  for (const m of c.matchAll(/(±\s*)?\bV\s?(?:S|CC|DD|\+)(?![A-Za-z])\s*=\s*([^,;]{1,40})/g)) {
    for (const v of parseSupplyValues(m[2])) out.push(m[1] && v.value != null ? { ...v, pm: true } : v);
  }
  return out;
}

/**
 * "match" when the table's supply is one the question asks about, "mismatch" when the
 * table names a supply and the question asks about a different one, "" otherwise.
 */
export function tableSupplyMatch(condition = "", questionSupplies = [], rowsText = "") {
  if (!questionSupplies.length) return "";
  const table = conditionSupplyValues(condition);
  if (!table.length) return "";
  // A single positive supply cannot have rows with limits a volt or more below ground: the
  // condition text lost its "±" (Symbol font: an OP492 ±15 V table read "VS = 5 V").
  if (table.every((t) => !t.pm) && singleSupplyRowsContradict(rowsText)) return "mismatch";
  const hit = questionSupplies.some((q) =>
    table.some((t) =>
      t.lo != null
        ? !q.pm && q.value >= t.lo - 1e-6 && q.value <= t.hi + 1e-6
        : t.pm === q.pm && Math.abs(t.value - q.value) < 0.051
    )
  );
  return hit ? "match" : "mismatch";
}

/** Tell the writer, inside the chunk, that a table is for another supply than the one asked. */
export function withSupplyMismatchNote(text = "", condition = "", questionSupplies = []) {
  const asked = questionSupplies.map((s) => `${s.pm ? "±" : ""}${s.value} V`).join(" / ");
  // The heading reads like the asked supply but its rows contradict it (a "±" lost to the
  // symbol font): saying "for 5 V, NOT the 5 V asked" made the writer quote it anyway.
  const named = conditionSupplyValues(condition);
  const sameAsAsked = named.length && named.every((t) => questionSupplies.some((q) => t.value != null && Math.abs(t.value - q.value) < 0.051));
  if (sameAsAsked) {
    const t0 = String(text || "");
    const at0 = t0.indexOf("(Table conditions:");
    const end0 = at0 < 0 ? -1 : t0.indexOf(".) ", at0);
    const warn = `(Despite its heading, this table is a split ± supply table - its rows have limits below ground, so the PDF text lost a "±". It is NOT the single ${asked} supply asked about - do not quote these limits for it; use the single-supply table.) `;
    return end0 < 0 ? t0 : `${t0.slice(0, end0 + 3)}${warn}${t0.slice(end0 + 3)}`;
  }
  const note = `(These limits are for ${String(condition).match(/(±\s*)?\bV\s?(?:S|CC|DD|\+)(?![A-Za-z])\s*=\s*[^,;]{1,40}/)?.[0]?.trim() || "another supply"}, NOT the ${asked} supply asked about - do not quote them for it.) `;
  const t = String(text || "");
  const at = t.indexOf("(Table conditions:");
  if (at < 0) return t;
  const end = t.indexOf(".) ", at);
  return end < 0 ? t : `${t.slice(0, end + 3)}${note}${t.slice(end + 3)}`;
}

/**
 * Units the PDF text layer got wrong. Symbol-font glyphs come out as "∞C" (°C), "£" (≤)
 * and "m" for µ, so an OP492 continuation row read "0.5 | 1 | mA" under an "nA" bias
 * current - the writer reported a 1 mA input bias current. A continuation row of the same
 * parameter never jumps from nA / pA to mA (a factor of 10^6), so that "m" is a µ.
 */
// Symbol-font glyphs the PDF text layer left in the Private Use Area (U+F0xx = the
// Symbol font's own code). LPC1758 IBAT "1.1 | A" reached the writer as an
// invisible character + "A" and was read as 1.1 A, so it took the 530 nA row instead.
const SYMBOL_FONT_PUA = {
  "": "µ", "": "°", "": "±", "": "Ω", "": "≤", "": "≥",
  "": "−", "": "×", "": "÷", "": "Δ", "": "θ", "": "α",
  "": "β", "": "π", "": "σ", "": "τ", "": "η", "": "λ",
  "": "φ", "": "ρ", "": "ε", "": "→", "": "≈", "": "≠",
  "": " ",
};
export function fixSymbolFontGlyphs(text = "") {
  const t = String(text || "");
  return /[-]/.test(t) ? t.replace(/[-]/g, (c) => SYMBOL_FONT_PUA[c] ?? "") : t;
}

export function fixTableUnits(text = "") {
  let t = fixSymbolFontGlyphs(text);
  if (/\d\s*∞\s*C|∞C\s*£|£\s*T[AJ]/.test(t)) t = t.replace(/∞\s*C/g, "°C").replace(/\s£\s/g, " ≤ ");
  if (!t.includes("|")) return t;
  let parentPrefix = null;
  let parentBase = null;
  return t
    .split("\n")
    .map((line) => {
      if (!line.includes("|")) return line;
      const cells = splitCells(line);
      const lastIdx = cells.map((c, i) => (c ? i : -1)).filter((i) => i >= 0).pop();
      if (lastIdx == null) return line;
      const unit = cells[lastIdx].match(/^([pnµμm]?)([AVWs])$/);
      if (cells[0]) {
        parentPrefix = unit ? unit[1] : null;
        parentBase = unit ? unit[2] : null;
        return line;
      }
      if (unit && unit[1] === "m" && unit[2] === parentBase && (parentPrefix === "n" || parentPrefix === "p")) {
        const at = line.lastIndexOf(cells[lastIdx]);
        return `${line.slice(0, at)}µ${unit[2]}${line.slice(at + cells[lastIdx].length)}`;
      }
      return line;
    })
    .join("\n");
}

/** Table rows with a voltage limit of -1 V or lower ("Input Voltage Range | | –11 | | 11 | V"). */
export function singleSupplyRowsContradict(rowsText = "") {
  for (const line of String(rowsText || "").split("\n")) {
    if (!line.includes("|")) continue;
    const cells = splitCells(line).filter(Boolean);
    if (cells[cells.length - 1] !== "V") continue;
    if (/abs|maximum\s+rating/i.test(line)) continue;
    if (cells.some((c) => /^[-–−]\s?\d+(?:\.\d+)?$/.test(c) && Number(c.replace(/^[-–−]\s?/, "")) >= 1)) return true;
  }
  return false;
}

const partKeyOf = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const looksLikePartCell = (c) => {
  const s = String(c || "").trim().replace(/\s*\d\)$/, "");
  return /^[A-Z0-9][A-Z0-9-]{4,}$/i.test(s) && /\d/.test(s) && /[A-Z]/i.test(s);
};

/**
 * Ordering / selector tables print a value once for a group of rows (a vertically merged
 * cell), so the PDF text gives the asked part an empty row:
 *   2EDF7275F | | | 4 V
 *   2EDF8275F | NB-DSO16 | 4 A/8 A | 8 V
 *   2EDF9275F | 10mm x 6mm | | 13 V | Functional | V = 1.5 kV
 * and the writer took 5 A / 9 A from another document's fully printed row. For the asked
 * part's row, name the values its blank cells carry in the adjacent rows of its group.
 */
export function annotateMergedPartRows(text = "", part = "") {
  const key = partKeyOf(part);
  const t = String(text || "");
  if (key.length < 5 || !t.includes("|")) return t;
  const lines = t.split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const cells = splitCells(lines[i]);
    const first = partKeyOf(cells[0].replace(/\s*\d\)$/, ""));
    if (first.length < 5 || !key.startsWith(first) || !looksLikePartCell(cells[0])) continue;
    // Header: nearest earlier pipe line whose first cell is not a part number.
    let header = null;
    for (let h = i - 1; h >= 0 && h >= i - 6; h--) {
      const hc = splitCells(lines[h]);
      if (lines[h].includes("|") && !looksLikePartCell(hc[0]) && hc.length >= 3) {
        header = hc;
        break;
      }
    }
    if (!header) continue;
    const width = header.length;
    const filled = [];
    const nearest = (j, step) => {
      for (let k = i + step, n = 0; k >= 0 && k < lines.length && n < 3; k += step, n++) {
        if (!lines[k].includes("|")) return "";
        const kc = splitCells(lines[k]);
        if (!looksLikePartCell(kc[0])) return "";
        if ((kc[j] || "").trim()) return kc[j].trim();
      }
      return "";
    };
    for (let j = 1; j < width; j++) {
      if ((cells[j] || "").trim()) continue;
      const below = nearest(j, 1);
      const above = nearest(j, -1);
      const name = header[j] || `column ${j + 1}`;
      if (below && above && below !== above) filled.push(`${name}: ${above} (row above) or ${below} (row below)`);
      else if (below || above) filled.push(`${name}: ${below || above}`);
    }
    if (filled.length) {
      lines[i] += `\n(${cells[0]} row has merged cells; its group prints them in adjacent rows - ${filled.join("; ")})`;
      changed = true;
    }
  }
  return changed ? lines.join("\n") : t;
}

/**
 * Stacked table rows. A table extractor (Docling, merged PDF cells) can put several
 * printed sub-rows into one row, each cell holding one value per sub-row:
 *   "DC Current Gain (IC = 15 Adc, …) (IC = 10 Adc, …) (IC = 30 Adc, …) (IC = 20 Adc, …) |
 *    2N3771 2N3772 2N3771 2N3772 | hFE | 15 15 5.0 5.0 | 60 60 - - | -"
 *   "Supply Current | VSHDN = VIH, No Load VSHDN = VIL | l l | | 0.75 | 1.1 10 | mA µA"
 * The writer then paired the wrong value with the wrong part / condition (2N3772 hFE
 * "min 5.0", LTC2050 shutdown current). Such a row is split back into its sub-rows when at
 * least two cells - one of them numeric - hold the same number N ≥ 2 of single values:
 * those cells give value i to sub-row i; a text cell is split at its N "(…)" groups or N
 * repeats of its leading "SYMBOL =" condition, else repeated on every sub-row; a single
 * number belongs to the first sub-row only (a typ printed once at 25 °C), a single word
 * or unit is repeated.
 */
const STACK_NUM = /^(?:[-–−+±]?\(?[-–−+±]?\d[\d.,]*\)?%?|[-–—])$/;
const STACK_UNIT = /^[pnµμumkMG]?(?:V|A|W|Ω|Hz|s|F|H|dB|dBm|°C|%|V\/V|V\/µs|V\/mV|A\/µs|°C\/W)(?:ac|dc|rms|p-p)?$/i;
const STACK_PART = /^(?=[A-Z0-9-]*[A-Z])(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{2,}$/;
const tokenClass = (t) => (STACK_NUM.test(t) ? "num" : STACK_UNIT.test(t) ? "unit" : STACK_PART.test(t) ? "part" : t === "l" ? "mark" : "");
/** Single values of a cell, one class per cell ("40 60", "- -", "Vdc Vdc", "2N3771 2N3772"); a number keeps its unit ("4 W"). */
const atomicTokens = (cell) => {
  const raw = String(cell || "").trim().split(/\s+/).filter(Boolean);
  const toks = [];
  for (const t of raw) {
    if (toks.length && tokenClass(t) === "unit" && tokenClass(toks[toks.length - 1].v) === "num" && !/^[-–—]$/.test(toks[toks.length - 1].v)) toks[toks.length - 1].v += ` ${t}`, (toks[toks.length - 1].c = "num");
    else toks.push({ v: t, c: tokenClass(t) });
  }
  if (!toks.length || toks.some((t) => !t.c) || new Set(toks.map((t) => t.c)).size > 1) return null;
  return toks.map((t) => t.v);
};
const isNumberToken = (v) => STACK_NUM.test(String(v).split(" ")[0]) && /\d/.test(v);
function splitTextCell(cell, n) {
  const c = String(cell || "").trim();
  const groups = [...c.matchAll(/\([^()]*\)/g)].filter((g) => !/^\(\s*notes?\b/i.test(g[0]));
  // "(IC = 15 Adc, …) (IC = 10 Adc, …)": adjacent condition groups, one per sub-row
  if (groups.length === n && groups.every((g, i) => i === 0 || !c.slice(groups[i - 1].index + groups[i - 1][0].length, g.index).trim())) {
    const head = c.slice(0, groups[0].index).trim();
    return groups.map((g) => `${head ? `${head} ` : ""}${g[0]}`);
  }
  const lead = c.match(/^([A-Za-z][A-Za-z0-9()+,-]{0,12})\s*=/);
  if (lead) {
    const re = new RegExp(String.raw`(?:^|\s)${lead[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\s*=`, "g");
    const starts = [...c.matchAll(re)].map((m) => m.index);
    if (starts.length === n) return starts.map((s, i) => c.slice(s, starts[i + 1] ?? c.length).trim().replace(/,$/, ""));
  }
  return null;
}
export function unstackTableRows(text = "") {
  const t = String(text || "");
  if (!t.includes("|")) return t;
  let changed = false;
  const out = [];
  for (const line of t.split("\n")) {
    if (!line.includes("|")) {
      out.push(line);
      continue;
    }
    const cells = splitCells(line);
    const toks = cells.map(atomicTokens);
    const counts = new Map();
    for (const tk of toks) if (tk && tk.length >= 2) counts.set(tk.length, (counts.get(tk.length) || 0) + 1);
    const n = [...counts.entries()].filter(([, k]) => k >= 2).sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
    const stacked = toks.filter((tk) => tk?.length === n);
    const numericStack = n && stacked.some((tk) => tk.some(isNumberToken));
    // "±30 2": a value plus its footnote mark, not two sub-rows
    const footnotes = n && stacked.some((tk) => tk.slice(1).every((v) => /^\d$/.test(v)) && !/^\d$/.test(tk[0]));
    // a row needs a text label (parameter name) - a row of bare numbers is a graph axis
    const first = cells.find((c) => c);
    const labelled = first && !atomicTokens(first) && /[A-Za-z]{3,}/.test(first);
    // every other atomic cell must be a single value, else the row is not a clean stack
    if (!n || n > 8 || !numericStack || footnotes || !labelled || toks.some((tk) => tk && tk.length !== n && tk.length !== 1)) {
      out.push(line);
      continue;
    }
    const rows = Array.from({ length: n }, () => []);
    cells.forEach((c, k) => {
      const tk = toks[k];
      let parts;
      if (tk && tk.length === n) parts = tk;
      else if (tk) parts = isNumberToken(tk[0]) ? [tk[0], ...Array(n - 1).fill("")] : Array(n).fill(tk[0]);
      else parts = (c && splitTextCell(c, n)) || Array(n).fill(c);
      parts.forEach((p, i) => rows[i].push(p));
    });
    for (const r of rows) out.push(r.join(" | ").replace(/^ \| /, "| ").trim());
    changed = true;
  }
  return changed ? out.join("\n") : t;
}

/**
 * A table row split across chunks: the second chunk opens with the row's continuation
 * line, which has values but no parameter name ("| | … | ––– | 35 | | | TJ = 125°C IF =
 * 75A" under IRFB3306 trr). The writer could not tell that 35 ns is trr at 125 °C and
 * quoted the 25 °C value. For every chunk whose first table row has no label, take the
 * label of the last labelled data row of the chunk before it in the same document.
 * @returns {Map<string, string>} chunk_id → label ("trr Reverse Recovery Time")
 */
const isValueCell = (c) => /^[-–−+±<>≤≥]?\s*\d/.test(c) || /^[-–—]{2,}$/.test(c);
function rowLabel(line = "") {
  const cells = splitCells(line);
  const at = cells.findIndex(isValueCell);
  if (at <= 0) return "";
  return cells.slice(0, at).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}
export function continuationLabels(rows = []) {
  const sorted = [...rows].sort((a, b) => (a.metadata?.chunkIndex ?? 0) - (b.metadata?.chunkIndex ?? 0));
  const out = new Map();
  for (let i = 1; i < sorted.length; i++) {
    // line structure matters here, so only the "[Part datasheet | … | p. 3]" header is dropped
    const body = String(sorted[i].text || "").replace(/^\s*\[[^\]\n]*\]\s*/, "");
    // first data row of the chunk (pipe line with a value), skipping value-less junk lines
    const first = body.split("\n").find((l) => l.includes("|") && splitCells(l).some(isValueCell));
    if (!first || rowLabel(first) || !/^\s*\|/.test(first)) continue;
    // a number (not only dashes), and the chunk before ends on the row being continued:
    // its LAST line is a labelled data row of about the same width, on the same / previous page
    if (!splitCells(first).some((c) => /^[-–−+±<>≤≥]?\s*\d/.test(c))) continue;
    const prev = sorted[i - 1];
    if ((Number(sorted[i].metadata?.page) || 0) - (Number(prev.metadata?.pageEnd || prev.metadata?.page) || 0) > 1) continue;
    const last = String(prev.text || "").trimEnd().split("\n").pop() || "";
    const label = last.includes("|") ? rowLabel(last) : "";
    if (!label || label.startsWith("[") || !/[A-Za-z]{2,}/.test(label)) continue;
    if (Math.abs(splitCells(last).length - splitCells(first).length) > 2) continue;
    out.set(sorted[i].chunk_id, label.slice(0, 80));
  }
  return out;
}

/** Put the carried-over parameter name into the chunk's first, unlabelled row. */
export function withContinuationLabel(text = "", label = "") {
  if (!label) return String(text || "");
  const lines = String(text || "").split("\n");
  const i = lines.findIndex((l) => /^\s*\|/.test(l) && splitCells(l).some(isValueCell));
  if (i < 0) return lines.join("\n");
  lines[i] = `${label} (continued from the row before)${lines[i].replace(/^\s*/, " ")}`;
  return lines.join("\n");
}

// Supply / temperature keys a sub-row silently inherits from the row above it.
const CARRIED_KEY_RE = /^(?:V(?:CC|DD|S|IN|DRIVE|\+)|AVCC|DVDD|T[AJ])$/i;
const ASSIGN_RE = /\b([A-Z][A-Za-z0-9+]*(?:\([A-Za-z0-9]+\))?)\s*=\s*([-−+±]?\d[\d.,]*\s*[a-zA-Zµμ°]*)/g;
const assignments = (cell = "") => [...String(cell).matchAll(ASSIGN_RE)].map((m) => ({ key: m[1].replace(/[()]/g, ""), text: m[0].trim() }));

/**
 * A spec-table sub-row often prints only the condition that changed:
 *   Low Output Voltage | VOL | VCC = 15V ISINK = 10mA | … | 0.25 | V
 *   Low Output Voltage | VOL | ISINK = 50mA           | … | 0.75 | V   ← still VCC = 15 V
 *    |  | VCC = 5V ISINK = 5mA                         | … | 0.35 | V
 * The writer read the 50 mA row as a 5 V value (NE555 VOL). When a row of the same
 * parameter drops a supply / temperature key that the row above stated, append
 * "[condition carried from row above: VCC = 15V]" so the row is self-contained.
 */
export function carryRowConditions(text = "") {
  const lines = String(text || "").split("\n");
  let prev = null;
  const out = lines.map((line) => {
    if (!line.includes("|")) {
      prev = null;
      return line;
    }
    const cells = splitCells(line);
    const col = cells.findIndex((c) => assignments(c).length);
    if (col < 0) {
      prev = null;
      return line;
    }
    const own = assignments(cells[col]);
    const param = cells.slice(0, col).find((c) => c) || "";
    let result = line;
    if (prev && prev.col === col && (!param || param === prev.param)) {
      const ownKeys = new Set(own.map((a) => a.key.toUpperCase()));
      const missing = prev.carried.filter((a) => !ownKeys.has(a.key.toUpperCase()));
      if (missing.length) result = `${line} [condition carried from row above: ${missing.map((a) => a.text).join(", ")}]`;
      const keep = [...own, ...missing].filter((a) => CARRIED_KEY_RE.test(a.key));
      prev = { col, param: param || prev.param, carried: keep };
      return result;
    }
    prev = { col, param, carried: own.filter((a) => CARRIED_KEY_RE.test(a.key)) };
    return result;
  });
  return out.join("\n");
}

const NUMBER_CELL_RE = /^[-−+±]?\d[\d.,]*%?$/;
const hasNumberCell = (cells) => cells.some((c) => NUMBER_CELL_RE.test(c.replace(/\s+/g, "")));
// Wider than CARRIED_KEY_RE: input / common-mode pins ("VIN+ = 0 V") and en-dash ranges ("TA = –40°C").
const DEFAULT_KEY_RE = /^(?:V(?:CC|DD|S|IN[+-]?|CM|DRIVE|IO|\+)|AVCC|DVDD|T[AJ])$/i;
const DEFAULT_ASSIGN_RE = /\b([A-Z][A-Za-z0-9+-]*?(?:\([A-Za-z0-9]+\))?)\s*=\s*([-−–+±]?\d[\d.,]*\s*[a-zA-Zµμ°]*(?:\s*to\s*[-−–+]?\d[\d.,]*\s*°?C)?)/g;
const carriedKeys = (cells) =>
  cells
    .flatMap((c) => [...String(c).matchAll(DEFAULT_ASSIGN_RE)].map((m) => ({ key: m[1].replace(/[()]/g, ""), text: m[0].trim() })))
    .filter((a) => DEFAULT_KEY_RE.test(a.key));
const rowParam = (cells) => cells.find((c) => c && !NUMBER_CELL_RE.test(c.replace(/\s+/g, ""))) || "";

/**
 * A parameter printed as two rows, one with a condition and one without:
 *   V  | Offset voltage, RTI | | VIN+ = 0 V | | ±25  | ±150 | μV
 *   OS | ±100 | ±500 | μV                                   ← table default (VIN+ = 12 V)
 *   ISD | Shutdown current | EN=Low | | | 1.5 | 25 | μA      ← table default (full TJ range)
 *       |  |  | TA = -40°C to +85°C | | 1.5 | 4
 * The row without a condition is specified at the table's default conditions ("unless
 * otherwise noted"), not at its neighbour's. The writer read the ±150 µV row for a 12 V rail
 * (INA180) and the 25 µA row for −40…85 °C (TPS62130). Mark such rows. Rows that state some
 * condition of their own are left to carryRowConditions.
 */
export function markDefaultConditionRows(text = "", tableCondition = "") {
  const defaults = String(tableCondition || "").replace(/\s+/g, " ").replace(/\s*\(?unless otherwise noted\)?\.?\s*$/i, "").trim().slice(0, 200);
  const lines = String(text || "").split("\n");
  const info = lines.map((line) => {
    if (!line.includes("|")) return null;
    const cells = splitCells(line);
    const keys = carriedKeys(cells);
    return { cells, keys, any: keys.length > 0 || cells.some((c) => assignments(c).length), num: hasNumberCell(cells) };
  });
  return lines
    .map((line, i) => {
      const me = info[i];
      if (!me || me.any || !me.num || /\[(?:condition carried|row states no condition)/.test(line)) return line;
      const param = rowParam(me.cells);
      for (const j of [i - 1, i + 1]) {
        const nb = info[j];
        if (!nb || !nb.keys.length || !nb.num) continue;
        const nbParam = rowParam(nb.cells);
        // Same parameter: the row has no name, a short symbol fragment ("OS"), or the neighbour has none.
        const same = !param || param.length <= 4 || !nbParam || nbParam === param;
        if (!same) continue;
        const shown = nb.keys.map((a) => a.text).join(", ");
        const at = defaults ? `the table conditions apply (${defaults})` : "the table's default conditions apply";
        return `${line} [row states no condition of its own: ${at}, not ${shown} of the adjacent row]`;
      }
      return line;
    })
    .join("\n");
}

/**
 * The asked ordering code's package, read from a package-option / orderable-device table row
 * in the evidence ("DRV8833PW | ACTIVE | TSSOP | PW | 16 | …"). The writer gave a DRV8833PW
 * the 1.5 A rating the datasheet states only for the PWP / RTY packages. Returns a note that
 * names the asked package and the other package codes on the same table, or "".
 */
export function orderablePackageNote(part = "", evidenceText = "") {
  const mpn = String(part || "").trim();
  if (!mpn || mpn.length < 4) return "";
  const esc = mpn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = String(evidenceText || "").split("\n");
  const rowRe = new RegExp(`^\\s*${esc}(?:\\s*\\(\\d\\))?\\s*\\|`, "i");
  // Type tables often list the base type without the ordering suffix ("TLE4254GA | PG-DSO-8"
  // for TLE4254GAXUMA1): fall back to the longest first cell the ordering code starts with.
  const flat = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9-]/g, "");
  const prefixRow = () =>
    lines
      .filter((l) => l.includes("|"))
      .map((l) => ({ l, label: flat(l.split("|")[0]) }))
      .filter(({ label }) => label.length >= 6 && flat(mpn).startsWith(label))
      .sort((a, b) => b.label.length - a.label.length)
      .find(({ l }) => packageOf(l.split("|").map((c) => c.trim())))?.l;
  const PKG_TYPE_RE =
    /^(?:[A-Z]*(?:SOIC|SOP|SSOP|TSSOP|HTSSOP|MSOP|QFN|VQFN|WQFN|DFN|SON|WSON|VSON|PDIP|DIP|SOT-?\d*|TO-?\d+\w*|BGA|LGA|LQFP|TQFP|QFP|PLCC|DPAK|D2PAK|SC-?\d+|CDIP|CFP|LCCC|CSP|WCSP|DSBGA))$/i;
  // Vendor package names: "PG-DSO-8 exposed pad", "PG-TO263-3", "PG-TSDSO-14", "SOT363", "SC74".
  const VENDOR_PKG_RE =
    /^(?:P-|PG-)?(?:DSO|TSDSO|SSOP|TSSOP|TSNP|TSON|VQFN|TDSON|SOT|SC|TO|DIP|LQFP|TQFP|QFN|DFN|HSOF|SON)[A-Z0-9-]*(?:\s+exposed\s+pad)?$/i;
  const isPackageCell = (c) => PKG_TYPE_RE.test(c) || VENDOR_PKG_RE.test(c);
  // "TSSOP | PW | 16": package type, then the vendor package code, then the pin count.
  const packageOf = (rowCells) => {
    const i = rowCells.findIndex((c, k) => k > 0 && isPackageCell(c));
    if (i < 0) return null;
    return {
      type: rowCells[i],
      code: /^[A-Z]{1,4}$/.test(rowCells[i + 1] || "") ? rowCells[i + 1] : "",
      pins: /^\d{1,3}$/.test(rowCells[i + 2] || "") ? rowCells[i + 2] : "",
    };
  };
  const row = lines.find((l) => rowRe.test(l)) || prefixRow();
  if (!row) return "";
  const own = packageOf(row.split("|").map((c) => c.trim()));
  if (!own) return "";
  const { type: pkgType, code: drawing, pins } = own;
  const others = new Set();
  const stem = mpn.slice(0, 4).toUpperCase();
  for (const l of lines) {
    if (l === row || !l.includes("|")) continue;
    const c = l.split("|").map((x) => x.trim());
    if (c[0].slice(0, 4).toUpperCase() !== stem) continue;
    const p = packageOf(c);
    // Package code when the table has one (PW vs PWP), else the package name (PG-DSO-8 vs exposed pad).
    if (drawing ? p?.code && p.code !== drawing : p?.type && p.type.toUpperCase() !== pkgType.toUpperCase()) others.add(drawing ? p.code : p.type);
  }
  const pkg = `${pkgType}${drawing ? ` (package code ${drawing})` : ""}${pins ? `, ${pins} pins` : ""}`;
  const otherNote = others.size
    ? ` Ratings, currents or thermal values the datasheet labels for the other package${drawing ? " codes" : "s"} (${[...others].join(", ")}) do NOT apply to ${mpn}; use the figure stated for ${drawing || pkgType}.`
    : ` When the datasheet states different ratings per package, use only the figure for ${drawing || pkgType}.`;
  return `ASKED PART PACKAGE (from the datasheet's orderable-device table): ${mpn} = ${pkg}.${otherNote}`;
}

/**
 * Feature differences between ordering variants, from a device-comparison / variant table in
 * the evidence ("TLV62569DRL | - | 19D" vs "TLV62569PDRL | Power Good | 19E"). The writer
 * described the power-good pin and its thresholds for a TLV62569DRLR, whose row has "-" and
 * whose pin 6 is NC. The asked part's row is the longest table label the ordering code starts
 * with; a column where that row is empty / "-" but sibling rows name a feature means the
 * asked part lacks it. Returns a note naming the missing features and the variants that have
 * them, or "".
 */
export function variantFeatureNote(part = "", evidenceText = "") {
  const mpn = String(part || "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
  const stem = (mpn.match(/^[A-Z]{1,5}\d{2,6}/) || [])[0];
  if (!stem || stem.length < 4) return "";
  const EMPTY = /^(?:-|–|—|n\/?a|no|none|)$/i;
  const missing = new Map();
  let mine = "";
  // One table = a run of consecutive "|" lines.
  const blocks = String(evidenceText || "").split(/\n(?![^\n]*\|)/);
  const FEATURE_TABLE_RE =
    /\b(?:functions?|features?|options?|comparison|variants?|device\s+family|power[\s-]good|enable|output\s+type)\b/i;
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b];
    // Only a feature / comparison table: an orderable-status table ("Full | production")
    // has the same shape and a column that is empty on some rows.
    const header = (block.split("\n").find((l) => l.includes("|")) || "") + " " + String(blocks[b - 1] || "").slice(-200);
    if (!FEATURE_TABLE_RE.test(header)) continue;
    const rows = block
      .split("\n")
      .filter((l) => l.includes("|"))
      .map((l) => l.split("|").map((c) => c.trim()))
      .filter((c) => c.length >= 2 && c[0].toUpperCase().replace(/[^A-Z0-9-]/g, "").startsWith(stem));
    if (rows.length < 2) continue;
    const label = (c) => c[0].toUpperCase().replace(/\(\d\)$/, "").replace(/[^A-Z0-9-]/g, "");
    const own = rows
      .filter((c) => mpn.startsWith(label(c)) && label(c).length > stem.length)
      .sort((a, b) => label(b).length - label(a).length)[0];
    if (!own) continue;
    const width = own.length;
    for (let k = 1; k < width; k++) {
      if (!EMPTY.test(own[k])) continue;
      for (const c of rows) {
        if (c === own || c.length !== width) continue;
        const v = c[k];
        // A feature name: words, not a number / marking code / package code.
        if (EMPTY.test(v) || !/[a-z]{3,}/.test(v) || /\d/.test(v)) continue;
        if (!missing.has(v)) missing.set(v, new Set());
        missing.get(v).add(c[0]);
      }
    }
    if (missing.size) {
      mine = own[0];
      break;
    }
  }
  if (!missing.size) return "";
  const lines = [...missing].map(
    ([feature, owners]) =>
      `"${feature}" is listed only for ${[...owners].join(", ")}; the ${mine} row shows "-" → ${part} does NOT have ${feature}. Do not describe that feature, its pin, thresholds or pull-up as available on ${part}; say it lacks it, give what that pin is on ${part} if the pin table says, and name the variants that have it.`
  );
  return `ASKED PART VARIANT (from the datasheet's device-comparison table): ${part} = ${mine}. ${lines.join(" ")}`;
}

/**
 * Grade / suffix siblings in the evidence: datasheets that cover several grades print
 * them as column groups ("PARAMETER | INA219A | INA219B") or row labels ("TMP117M |
 * 0°C to 70 °C"). Names the sibling labels that apply to the asked part and those that
 * do not, so the writer does not quote the A-grade column for a B-grade part.
 */
export function gradeSiblingNote(part = "", evidenceText = "") {
  const mpn = String(part || "").trim().toUpperCase();
  const stem = (mpn.match(/^[A-Z]{1,5}\d{2,5}/) || [])[0];
  if (!stem || stem.length < 4) return "";
  // The stem is letters + digits only: no regex metacharacters to escape.
  const labelRe = new RegExp(`(?<![A-Z0-9])${stem}[A-Z]{1,2}\\d?(?:-Q1)?(?![A-Z0-9])`, "g");
  const labels = new Set();
  for (const line of String(evidenceText || "").split("\n")) {
    if (!line.includes("|")) continue;
    // Orderable / package tables list ordering codes, not grades.
    if (/\b(?:SOIC|SOP|SSOP|TSSOP|MSOP|PDIP|DIP|QFN|SON|SOT|TUBE|REEL|ACTIVE|OBSOLETE|NRND|NIPDAU)\b/i.test(line)) continue;
    const found = [...new Set((line.toUpperCase().match(labelRe) || []))];
    // A grade column header names two grades; a grade row carries a condition or spec.
    if (found.length < 2 && !/\b(?:PARAMETER|TEST CONDITIONS?)\b|°\s?C|\d\s*(?:[pnuµμmk]?[VAW]|%|ppm)\b/i.test(line)) continue;
    // A grade label is a short cell of its own: a header group or the first cells of a row.
    const cells = line.toUpperCase().split("|").flatMap((c) => c.replace(/,/g, "/").split("/")).map((c) => c.trim());
    for (const f of found) if (cells.includes(f)) labels.add(f);
  }
  if (!labels.size) return "";
  // "REF5025A-Q1" names REF5025AQDRQ1: the grade before -Q1, the Q1 at the end.
  const isMine = (l) => (l.endsWith("-Q1") ? mpn.startsWith(l.slice(0, -3)) && /Q1$/.test(mpn) : mpn.startsWith(l));
  const mine = [...labels].filter(isMine).sort((a, b) => b.length - a.length)[0] || "";
  const others = [...labels].filter((l) => l !== mine && !(mine && mine.startsWith(l)));
  if (!others.length) return "";
  if (mine) {
    return `ASKED PART GRADE: ${part} is the ${mine} grade. In tables that give separate columns or rows for ${[mine, ...others].join(" / ")}, quote ONLY the ${mine} values; the ${others.join(" / ")} values belong to a different grade and must not be given for ${part}.`;
  }
  const gm = mpn.match(new RegExp(`^${stem}([A-Z])`));
  const own = gm ? ` Its ordering code makes it the ${gm[1]} grade (${stem}${gm[1]}): rows marked "${gm[1]}-grade" or "${gm[1]} Grade" are its own.` : "";
  return `ASKED PART GRADE: ${part} is none of ${others.join(" / ")}: rows or columns labelled with those grade names do NOT apply to ${part}; use the unlabelled / base rows.${own}`;
}

/**
 * Before labelTableColumns: a header word printed 2-4 times in one cell
 * ("Min.Min.Min.Min.", overlaid text layers in some vendor PDFs) is collapsed, so the
 * columns can be named.
 */
export function collapseRepeatedHeaderWords(text = "") {
  return String(text || "")
    .split("\n")
    .map((line) =>
      line.includes("|") ? line.replace(/(?<![A-Za-z])((?=[A-Za-z.()]{0,15}[a-z.])[A-Za-z][A-Za-z.()]{2,14}?)\1{1,3}(?![a-z])/g, "$1") : line
    )
    .join("\n");
}

/**
 * After labelTableColumns: a labelled row whose Min is above its own Typ (VOH "Min 12.75,
 * Typ 12.5") carries a cell pulled from the row below; flag it so the writer does not
 * quote it as that row's guaranteed minimum.
 */
export function flagMinAboveTyp(text = "") {
  return String(text || "")
    .split("\n")
    .map((line) => {
      const m = line.match(/\[Min (-?\d+(?:\.\d+)?), Typ (-?\d+(?:\.\d+)?)(?:, Max [^\]]*?)?\s*([A-Za-zµΩ°%]{0,4})\]/);
      if (!m || Number(m[2]) <= 0 || Number(m[1]) <= Number(m[2])) return line;
      return `${line} [extraction check: Min ${m[1]} is above the typical ${m[2]} - a cell misplaced from another row; this row has no readable minimum]`;
    })
    .join("\n");
}


/**
 * A recommended-operating table that lists a wide "IN voltage range" row AND a narrower
 * "IN operating voltage range" row (chargers, protected inputs): the wide row is what the
 * pin tolerates, the device only works inside the operating row. The writer kept taking
 * the wide row ("12 V is within 4.35–26 V, so charging from 12 V is fine").
 */
export function operatingRangeNote(part, evidenceText = "") {
  const text = String(evidenceText || "");
  const ROW = /\|\s*([A-Za-z][\w+\-/ ]{0,24}?)\s+(operating\s+)?(?:supply\s+|input\s+)?voltage(?:\s+range)?\s*\|[^[\n]{0,120}?\[Min\s+(-?[\d.]+),\s*(?:Typ\s+[^,\]]+,\s*)?Max\s+([\d.]+)\s*V\]/gi;
  const rows = [...text.matchAll(ROW)].map((m) => ({
    name: m[1].trim().replace(/\s+/g, " "),
    operating: Boolean(m[2]),
    min: Number(m[3]),
    max: Number(m[4]),
  }));
  const notes = [];
  const seen = new Set();
  for (const op of rows.filter((r) => r.operating)) {
    const wide = rows.find(
      (r) => !r.operating && r.name.toLowerCase() === op.name.toLowerCase() && r.max > op.max
    );
    const key = `${op.name}|${op.max}`;
    if (!wide || seen.has(key)) continue;
    seen.add(key);
    notes.push(
      `OPERATING RANGE${part ? ` (${part})` : ""}: ${op.name} operating voltage range ${op.min}–${op.max} V. ` +
        `The wider "${op.name} voltage range" row (${wide.min}–${wide.max} V) is only what the pin tolerates: ` +
        `the device works (charges, regulates, converts) only inside ${op.min}–${op.max} V; between ${op.max} V and ${wide.max} V ` +
        `it does not operate normally (input protection acts) but is not damaged. Judge "can I run it at X V" against ${op.min}–${op.max} V.`
    );
  }
  return notes.join("\n");
}

/**
 * Min / Typ / Max labels in a datasheet answer must match the labelled evidence row.
 *
 * Evidence rows carry their column names ("IL | latching current | … | | 10 | 40 | mA
 * [Min —, Typ 10, Max 40 mA]", see labelTableColumns), yet the writer still printed
 * "minimum 10 mA, typical 40 mA, maximum 40 mA" (BT151 IL / IH). When a run of
 * labelled values in the answer uses only numbers of exactly one labelled row and
 * the labels disagree with that row, the run is rewritten from the row. Runs whose
 * numbers fit several rows, or no row, are left alone.
 */

const LABEL_SET_RE = /\[([^[\]]*\b(?:Min|Typ|Max) [^[\]]*)\]/g;
const EMPTY_RE = /^(?:—|–|-|−|)$/;

function numKey(raw = "") {
  const t = String(raw).replace(/[−–]/g, "-").replace(/^[±+]\s*/, "").trim();
  const n = Number(t);
  return Number.isFinite(n) ? String(n) : "";
}

/** Every Min/Typ/Max set named in the evidence, e.g. { min: "", typ: "10", max: "40" }. */
export function labelledSetsFromEvidence(evidence = []) {
  const sets = [];
  const seen = new Set();
  for (const blob of evidence) {
    const text = String(blob || "");
    for (const m of text.matchAll(LABEL_SET_RE)) {
      const rowLine = text.slice(text.lastIndexOf("\n", m.index) + 1, m.index);
      for (const part of m[1].split(";")) {
        const body = part.replace(/^[^:]*:\s*/, (g) => (/\b(?:Min|Typ|Max) /.test(g) ? g : ""));
        const set = { min: "", typ: "", max: "" };
        let ok = false;
        for (const cell of body.split(",")) {
          const c = cell.trim().match(/^(Min|Typ|Max)\s+(\S*)/);
          if (!c) continue;
          ok = true;
          const v = EMPTY_RE.test(c[2]) ? "" : numKey(c[2]);
          set[c[1].toLowerCase()] = v;
        }
        const values = [set.min, set.typ, set.max].filter(Boolean);
        if (!ok || values.length < 2) continue;
        const key = `${set.min}|${set.typ}|${set.max}|${rowLine}`;
        if (seen.has(key)) continue;
        seen.add(key);
        sets.push({ ...set, words: rowWords(rowLine) });
      }
    }
  }
  return sets;
}

const PAIR_RE =
  /\b(min(?:imum)?|typ(?:ical)?|max(?:imum)?)\b\.?(?:\s+(?:of|is|=))?\s*[:=]?\s*(\*{0,2})([±+]?\s?[−-]?\d+(?:\.\d+)?)(\*{0,2})(\s*(?:[µμunpmkM]?[AVWΩ]|[kM]?Hz|[µμunpm]?s|%|°C|dB|V\/[µμ]s|kV\/[µμ]s|mΩ)\b)?/gi;
// What may sit between two pairs of one run: ", ", " and ", " / ", "; ".
const GAP_RE = /^\s*(?:,|;|\/|and|,\s*and|to)?\s*$/i;

const STOP = new Set(
  "the and for with from over at of to in on is are its it this that per max min typ maximum minimum typical value values datasheet supply current voltage temperature full range".split(" ")
);
/** Parameter words / symbols of a row or an answer line ("latching current", "IL"). */
function rowWords(text = "") {
  const out = new Set();
  for (const w of String(text).toLowerCase().match(/[a-zµμ][a-z0-9µμ_()]*/g) || []) {
    const t = w.replace(/[()]/g, "");
    if (t.length >= 2 && !STOP.has(t) && !/^(?:[munpkµμ]?[avwsω]|hz|khz|mhz|db|°c|ns|us|ms)$/.test(t)) out.add(t);
  }
  return out;
}

function labelOf(word = "") {
  return word.toLowerCase().slice(0, 3);
}

function writeLabel(label, long, capital) {
  const word = long ? { min: "minimum", typ: "typical", max: "maximum" }[label] : { min: "min", typ: "typ", max: "max" }[label];
  return capital ? word[0].toUpperCase() + word.slice(1) : word;
}

/**
 * @param {string} text writer answer
 * @param {string[]} evidence search-result texts (with their [Min …, Typ …, Max …] labels)
 * @returns {{ text: string, repaired: number }}
 */
export function repairMinTypMaxLabels(text = "", evidence = []) {
  if (process.env.ROCHESTER_MINTYPMAX_REPAIR === "0") return { text, repaired: 0 };
  const sets = labelledSetsFromEvidence(evidence);
  if (!sets.length || !/\b(?:min|typ|max)/i.test(text)) return { text, repaired: 0 };

  const lines = String(text).split("\n");
  let repaired = 0;
  const out = lines.map((line) => {
    const pairs = [...line.matchAll(PAIR_RE)].map((m) => ({
      start: m.index,
      // "**40 mA**": the closing bold sits after the unit.
      end: m.index + m[0].length + (m[2] && !m[4] && line.startsWith("**", m.index + m[0].length) ? 2 : 0),
      word: m[1],
      label: labelOf(m[1]),
      raw: m[3],
      value: numKey(m[3]),
      unit: (m[5] || "").trim(),
      bold: Boolean(m[2]),
    }));
    if (pairs.length < 2) return line;
    // Group adjacent pairs into runs.
    const runs = [];
    for (const p of pairs) {
      const last = runs[runs.length - 1];
      const prev = last?.[last.length - 1];
      if (prev && GAP_RE.test(line.slice(prev.end, p.start)) && !last.some((q) => q.label === p.label)) last.push(p);
      else runs.push([p]);
    }
    let result = line;
    // Right to left so earlier offsets stay valid.
    for (const run of runs.reverse()) {
      if (run.length < 2 || run.some((p) => !p.value)) continue;
      const nums = new Set(run.map((p) => p.value));
      // The row must be about what this answer line names ("Latching current (IL):"),
      // not just hold the same numbers.
      const lineWords = rowWords(line.slice(0, run[0].start));
      const fits = sets.filter((s) => {
        const vals = new Set([s.min, s.typ, s.max].filter(Boolean));
        return [...nums].every((n) => vals.has(n)) && [...lineWords].some((w) => s.words.has(w));
      });
      if (fits.length !== 1) continue;
      const row = fits[0];
      if (run.every((p) => row[p.label] === p.value)) continue;
      const long = run[0].word.length > 3 && !/\.$/.test(run[0].word);
      const capital = /^[A-Z]/.test(run[0].word);
      const unit = run.find((p) => p.unit)?.unit || "";
      const bold = run.some((p) => p.bold);
      const pm = run.some((p) => /±/.test(p.raw)) ? "±" : "";
      const parts = ["min", "typ", "max"]
        .filter((l) => row[l])
        .map((l, i) => {
          const body = `${pm}${row[l]}${unit ? ` ${unit}` : ""}`;
          const v = bold ? `**${body}**` : body;
          return `${writeLabel(l, long, capital && i === 0)} ${v}`;
        });
      result = result.slice(0, run[0].start) + parts.join(", ") + result.slice(run[run.length - 1].end);
      repaired++;
    }
    return result;
  });
  return { text: out.join("\n"), repaired };
}

/**
 * Single labelled values that contradict their evidence row: "Load regulation typical:
 * 30 ppm/mA" when the only row about load regulation holding 30 is [Typ 20, Max 30]
 * (REF5025). repairMinTypMaxLabels only rewrites runs of two or more labels, and a fix
 * of the label alone would leave the calculations built on the wrong value, so these
 * are returned for a correction pass instead.
 * A finding needs: the answer line names the row's parameter, every row that both names
 * that parameter and holds the value disagrees with the label in the same way, and no
 * such row has the value under that label.
 * @returns {{ line: string, label: string, value: string, correct: string, row: object }[]}
 */
const LEADING_LABEL_RE =
  /\b(min(?:imum)?|typ(?:ical)?|max(?:imum)?)\b\.?\s+([A-Za-z][^:\n|]{2,60}?)\s*:\s*\**\s*(\*{0,2})([±+]?\s?[−-]?\d+(?:\.\d+)?)/gi;

export function findMinTypMaxContradictions(text = "", evidence = []) {
  if (process.env.ROCHESTER_MINTYPMAX_CHECK === "0") return [];
  const sets = labelledSetsFromEvidence(evidence);
  if (!sets.length || !/\b(?:min|typ|max)/i.test(text)) return [];
  const out = [];
  const seen = new Set();
  for (const line of String(text).split("\n")) {
    // "Load regulation typical: 30" (label after the parameter) and
    // "Typical load regulation: 30" (label first, parameter between label and value).
    const found = [
      ...[...line.matchAll(PAIR_RE)].map((m) => ({ word: m[1], raw: m[3], words: rowWords(line.slice(0, m.index)) })),
      ...[...line.matchAll(LEADING_LABEL_RE)].map((m) => ({ word: m[1], raw: m[4], words: rowWords(`${line.slice(0, m.index)} ${m[2]}`) })),
    ];
    for (const m of found) {
      const label = labelOf(m.word);
      const value = numKey(m.raw);
      if (!value) continue;
      const lineWords = m.words;
      if (!lineWords.size) continue;
      const named = sets.filter((s) => [...lineWords].some((w) => s.words.has(w)));
      const holding = named.filter((s) => [s.min, s.typ, s.max].includes(value));
      if (!holding.length || holding.some((s) => s[label] === value)) continue;
      const correct = new Set(holding.map((s) => s[label]));
      if (correct.size !== 1) continue;
      const fix = [...correct][0];
      if (!fix) continue;
      const key = `${label}|${value}|${fix}|${[...lineWords].sort().join(",")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ line: line.trim().slice(0, 240), label, value, correct: fix, row: holding[0] });
    }
  }
  return out.slice(0, 6);
}

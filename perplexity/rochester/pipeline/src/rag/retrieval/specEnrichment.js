import { isChunkCorpusAvailable, loadChunkCorpus } from "./chunkCorpus.js";
import { chunkScopeIncludesPart } from "../productScope.js";
import { textMentionsPart } from "../partNumbers.js";
import { chunkConflictsWithRequestedPart } from "./productContextFilter.js";

const SPEC_SECTION_RE =
  /electrical|operating|rating|characteristic|timing|absolute maximum|recommended|switching|thermal|package information|ordering/i;
const NUMERIC_LINE =
  /[+-]?\d+(?:\.\d+)?\s*(?:v|mv|ma|ua|a|mhz|khz|ghz|°c|c\b|ns|ms|us|w|mw|pf|nf|µf|uf|uh|Ω|kΩ|kb|mb|bit)|\b\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*v/i;

export function lineHasSpecValue(line = "") {
  return NUMERIC_LINE.test(line) || SPEC_SECTION_RE.test(line);
}

/** Put numeric / spec lines first so truncation keeps volts, °C, MHz, etc. */
export function buildSpecRichSnippet(text = "", maxChars = 2800) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  if (raw.length <= maxChars) return raw;

  const lines = raw.split("\n");
  const priority = [];
  const rest = [];
  for (const line of lines) {
    if (lineHasSpecValue(line)) priority.push(line);
    else rest.push(line);
  }
  const merged = [...priority, ...rest].join("\n");
  if (merged.length <= maxChars) return merged;
  let out = "";
  for (const line of [...priority, ...rest]) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > maxChars) break;
    out = next;
  }
  return out || merged.slice(0, maxChars);
}

export function expandQueryForSpecs(query = "") {
  const q = String(query || "").trim();
  if (!q) return q;
  const parametric =
    /\b(find|recommend|suggest|need|looking for)\b/i.test(q) &&
    /\b(\d+(?:\.\d+)?)\s*v\b/i.test(q);
  if (parametric) {
    return `${q} electrical characteristics recommended operating conditions output current input voltage linear regulator table min typ max`;
  }
  const specCue =
    /\b(voltage|vcc|vdd|temperature|°c|package|access time|mhz|clock|rating|spec|operating|product|parts?|rochester)\b/i.test(
      q
    );
  if (!specCue && !/\b[A-Za-z0-9]+[-/][A-Za-z0-9]+\b/.test(q)) return q;
  return `${q} recommended operating conditions electrical characteristics supply voltage temperature package MHz V`;
}

export async function enrichHitsWithDocumentSpecs(
  hits = [],
  chunksPath,
  { maxExtraPerDoc = 5, requestedPart = "" } = {}
) {
  if (!(await isChunkCorpusAvailable(chunksPath))) return hits;
  const { rows } = await loadChunkCorpus(chunksPath);
  const seen = new Set(hits.map((h) => h.chunkId));

  for (const hit of hits) {
    const docId = hit.documentId || hit.metadata?.documentId;
    if (!docId) continue;
    const extras = [];
    for (const row of rows) {
      if (row.metadata?.documentId !== docId) continue;
      if (row.chunk_id === hit.chunkId || seen.has(row.chunk_id)) continue;
      const sec = row.metadata?.section || "";
      if (!SPEC_SECTION_RE.test(sec) && !NUMERIC_LINE.test(row.text || "")) continue;
      if (requestedPart) {
        const pseudo = {
          text: row.text,
          section: sec,
          metadata: row.metadata || {},
          product: row.metadata?.productName,
        };
        if (chunkConflictsWithRequestedPart(pseudo, requestedPart)) continue;
        if (
          requestedPart &&
          !chunkScopeIncludesPart(row.metadata || {}, row.text, requestedPart) &&
          !textMentionsPart(row.text || "", requestedPart)
        ) {
          continue;
        }
      }
      extras.push(row);
      seen.add(row.chunk_id);
      if (extras.length >= maxExtraPerDoc) break;
    }
    if (extras.length) {
      const blocks = extras.map(
        (e) =>
          `[${e.metadata?.section || "Spec"} · p.${e.metadata?.page ?? "?"}]\n${String(e.text || "").trim()}`
      );
      hit.text = `${hit.text}\n\n--- Additional spec excerpts (same datasheet) ---\n${blocks.join("\n\n")}`;
      hit.specEnriched = extras.length;
    }
  }
  return hits;
}

export function numericSpecScore(text = "", section = "") {
  const blob = `${section}\n${text}`;
  let score = 0;
  for (const line of blob.split("\n")) {
    if (NUMERIC_LINE.test(line)) score += 0.04;
  }
  if (SPEC_SECTION_RE.test(section)) score += 0.15;
  return Math.min(score, 0.6);
}

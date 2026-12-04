/**
 * Deterministic answers for engineering constraint follow-ups (e.g. "must operate at −40°C")
 * on the active recommended part — uses merged conversation constraints + RAG/catalog text.
 */
import { sliceMessagesForActiveTopicWindow, stripRelatedQuestionsSection } from "../../../server/conversationContext.js";
import { mergeConversationConstraints, parseOperatingTempMinCFromQuery } from "../intent/rochesterQueryConstraints.js";
import { isEngineeringSpecNumericTurn } from "../intent/rochesterProductMemory.js";
import { textMentionsPart, sanitizeDisplayMpn } from "../../../server/partNumbers.js";
import { validateRequirementsAgainstEvidence } from "../../pipeline/src/rag/retrieval/parametricValidation.js";

function normalizeMinus(text = "") {
  return String(text || "").replace(/\u2212/g, "-");
}

export function extractOperatingTemperatureRangeC(blob = "") {
  const text = normalizeMinus(blob);
  const patterns = [
    /operating(?:\s+free-air|\s+junction)?\s+temperature[^.\n]{0,120}?(-?\d+)\s*(?:°?\s*C|C)\s*(?:to|–|-)\s*(\+?\d+)\s*(?:°?\s*C|C)/i,
    /(-?\d+)\s*(?:°?\s*C|C)\s*(?:to|–|-)\s*(\+?\d+)\s*(?:°?\s*C|C)[^.\n]{0,80}operating/i,
    /T\s*[A_J]\s[=:]\s*(-?\d+)\s*(?:°?\s*C|C)\s*(?:to|–|-)\s*(\+?\d+)\s*(?:°?\s*C|C)/i,
    /(?:minimum|min\.?)\s+operating[^.\n]{0,60}?(-?\d+)\s*(?:°?\s*C|C)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    if (m.length >= 3) {
      const lo = Number(m[1]);
      const hi = Number(String(m[2]).replace(/^\+/, ""));
      if (Number.isFinite(lo) && Number.isFinite(hi)) {
        return { minC: Math.min(lo, hi), maxC: Math.max(lo, hi) };
      }
    }
    if (m.length === 2) {
      const lo = Number(m[1]);
      if (Number.isFinite(lo)) return { minC: lo, maxC: null };
    }
  }
  return null;
}

function formatTempC(n) {
  if (!Number.isFinite(n)) return "";
  return n > 0 ? `+${n}` : String(n);
}

function collectEvidenceBlob(part = "", messages = [], searchResults = []) {
  const chunks = [];
  for (const row of searchResults || []) {
    chunks.push(
      [row.title, row.snippet, row.content, row.text].filter(Boolean).join("\n")
    );
  }
  const scoped = sliceMessagesForActiveTopicWindow(messages);
  for (const msg of scoped) {
    if (msg?.role !== "assistant") continue;
    const body = stripRelatedQuestionsSection(String(msg.content || ""));
    if (textMentionsPart(body, part) || /\boperating temperature\b/i.test(body)) {
      chunks.push(body);
    }
  }
  return chunks.filter(Boolean).join("\n\n");
}

/**
 * Answer narrow thermal/electrical constraint follow-ups on the active part when evidence supports it.
 */
export function tryAnswerEngineeringConstraintFollowUp(
  userQuery = "",
  part = "",
  messages = [],
  searchResults = []
) {
  const mpn = sanitizeDisplayMpn(part);
  if (!mpn || !isEngineeringSpecNumericTurn(userQuery)) return null;

  const merged = mergeConversationConstraints(messages, userQuery);
  const tempMin =
    merged.tempMinC != null
      ? merged.tempMinC
      : parseOperatingTempMinCFromQuery(userQuery);
  if (tempMin == null) return null;

  const blob = collectEvidenceBlob(mpn, messages, searchResults);
  if (!blob.trim()) return null;

  const range = extractOperatingTemperatureRangeC(blob);
  const check = validateRequirementsAgainstEvidence(
    { tempMinC: tempMin, temperature_min_c: tempMin },
    blob,
    mpn
  );
  const tempPass = (check.passes || []).some((p) => /Tmin/i.test(p));
  const tempFail = (check.failures || []).some((f) => /temperature/i.test(f));

  if (range && range.minC <= tempMin && (range.maxC == null || range.maxC >= tempMin)) {
    const rangePhrase =
      range.maxC != null
        ? `**${formatTempC(range.minC)}°C to ${formatTempC(range.maxC)}°C**`
        : `down to **${formatTempC(range.minC)}°C**`;
    return (
      `Yes — **${mpn}** meets your **${formatTempC(tempMin)}°C** operating requirement. Its documented operating temperature range is **${rangePhrase}**, so ambient down to **${formatTempC(tempMin)}°C** is within spec.\n\n` +
      `For board-level margin, still review the full manufacturer datasheet for grade (commercial vs industrial), test conditions, and any derating above the rated maximum junction temperature.`
    );
  }

  if (tempPass) {
    return (
      `Yes — **${mpn}** supports operation down to **${formatTempC(tempMin)}°C**, matching the **${formatTempC(tempMin)}°C** limit you added on this part.\n\n` +
      `That rating comes from the datasheet excerpts retrieved for **${mpn}**. Use the official PDF for guaranteed limits and any conditions tied to that temperature range.`
    );
  }

  if (tempFail) {
    return (
      `No — the evidence we have for **${mpn}** does not show an operating range that reaches **${formatTempC(tempMin)}°C**.\n\n` +
      `If **${formatTempC(tempMin)}°C** is a hard requirement, consider an industrial-grade alternative or name another MPN to compare.`
    );
  }

  return null;
}

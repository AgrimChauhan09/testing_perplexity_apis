import { isMaxClockFrequencyQuery } from "./queryIntent.js";
import { chunkScopeIncludesPart, resolveQueryPart } from "./productScope.js";
import { metadataMatchesPart, textMentionsPart } from "./partNumbers.js";

const PERIOD_NS =
  /(?:CLKIN\s*)?(?:Period|period)[^\d]{0,40}(\d+(?:\.\d+)?)\s*ns|(\d+(?:\.\d+)?)\s*ns[^\n]{0,30}(?:CLKIN|period)/gi;
const MHZ_PAIR = /(\d+(?:\.\d+)?)\s*MHz[^\n]{0,40}\((\d+(?:\.\d+)?)\s*ns\)/gi;
const SPEED_GRADE_LINE =
  /(\d+(?:\.\d+)?)\s*MHz[^\n]{0,20}\((\d+(?:\.\d+)?)\s*ns\)/gi;
const MHZ_LITERAL = /(\d+(?:\.\d+)?)\s*MHz/gi;

function timingScopedText(text = "", section = "") {
  const blob = `${section}\n${text}`;
  return /clock signals|clkin|speed grades|instruction cycle|timing parameters/i.test(blob);
}

function nsToMhz(ns) {
  const n = Number(ns);
  if (!Number.isFinite(n) || n <= 0) return null;
  return 1000 / n;
}

function extractClockCandidates(text = "", section = "") {
  const src = String(text || "");
  if (!timingScopedText(src, section)) return [];
  const out = [];
  for (const m of src.matchAll(MHZ_PAIR)) {
    out.push({ mhz: Number(m[1]), ns: Number(m[2]), source: "mhz_ns_pair" });
  }
  for (const m of src.matchAll(SPEED_GRADE_LINE)) {
    out.push({ mhz: Number(m[1]), ns: Number(m[2]), source: "speed_grade" });
  }
  for (const m of src.matchAll(PERIOD_NS)) {
    const ns = Number(m[1] || m[2]);
    const mhz = nsToMhz(ns);
    if (mhz) out.push({ mhz, ns, source: "clkin_period" });
  }
  for (const m of src.matchAll(MHZ_LITERAL)) {
    const mhz = Number(m[1]);
    if (mhz >= 1 && mhz <= 200) out.push({ mhz, source: "mhz_literal" });
  }
  return out.filter((c) => Number.isFinite(c.mhz) && c.mhz > 0 && c.mhz < 10_000);
}

/**
 * Derive max clock from scoped chunks (min CLKIN period → highest MHz).
 */
export function computeMaxClockFromHits(hits = [], query = "") {
  if (!isMaxClockFrequencyQuery(query)) return null;
  const requested = resolveQueryPart(query);
  const scoped = hits.filter((h) => {
    const meta = h.metadata || {};
    if (requested && !metadataMatchesPart(meta, requested)) return false;
    if (!chunkScopeIncludesPart(meta, h.text, requested)) return false;
    if (requested && !textMentionsPart(h.text, requested) && !/speed grades|clkin|instruction cycle/i.test(h.text)) {
      return /speed grades|clkin|instruction cycle|timing parameters/i.test(
        `${h.section}\n${h.text}`
      );
    }
    return true;
  });

  const candidates = [];
  for (const h of scoped) {
    for (const c of extractClockCandidates(h.text, h.section)) {
      candidates.push({ ...c, chunkId: h.chunkId, page: h.page, section: h.section });
    }
  }
  if (!candidates.length) return null;

  candidates.sort((a, b) => b.mhz - a.mhz);
  const best = candidates[0];
  const altNs = candidates.filter((c) => c.source === "clkin_period").sort((a, b) => a.ns - b.ns)[0];
  const fromPeriod = altNs ? nsToMhz(altNs.ns) : null;
  const mhz = fromPeriod && fromPeriod > best.mhz ? fromPeriod : best.mhz;

  return {
    requestedPart: requested || null,
    maxClockMhz: Math.round(mhz * 1000) / 1000,
    minPeriodNs: altNs?.ns ?? best.ns ?? null,
    evidence: {
      chunkId: best.chunkId,
      section: best.section,
      page: best.page,
      method: altNs ? "clkin_min_period" : best.source,
    },
    candidateCount: candidates.length,
  };
}

export function formatNumericClockHint(computed) {
  if (!computed) return null;
  const part = computed.requestedPart ? ` for ${computed.requestedPart}` : "";
  const period =
    computed.minPeriodNs != null ? ` (min CLKIN period ${computed.minPeriodNs} ns)` : "";
  return `Numeric datasheet evidence${part}: maximum clock ≈ ${computed.maxClockMhz} MHz${period}.`;
}

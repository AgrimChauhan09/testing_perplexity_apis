/**
 * Multi-product thread memory for comparisons and ambiguous pronouns.
 */
import { extractPartCandidates, isPackageCodeInText, normalizePartKey } from "./partNumbers.js";
function stripRelatedQuestionsSection(content = "") {
  return String(content).replace(/\n##\s*Related questions[\s\S]*$/i, "").trim();
}

/** Short deterministic compare prompts that still need live search + Groq. */
export function isMemoryClarifyOnlyAnswer(text = "") {
  const t = String(text || "").trim();
  if (!t || t.length > 320) return false;
  return (
    /Ask which two parts or records to compare/i.test(t) ||
    /Ask which two orderable part numbers to compare/i.test(t) ||
    /Ask which second orderable MPN to compare/i.test(t) ||
    /Ask one short clarification: which two parts to compare/i.test(t)
  );
}

/** "mV/1000", "100-QFP", "3.3V", "25A" — values / packages, not orderable MPNs. */
function looksLikeMeasurement(token = "") {
  const t = String(token || "").trim();
  if (/^[munpµk]?(?:v|a|w|hz|ohm|Ω)\s*\/\s*\d/i.test(t)) return true;
  if (/^\d+(?:\.\d+)?\s*(?:[munpµk]?(?:v|a|w|hz|f|h|s|b)|kb|mb|°c|c|ppm)$/i.test(t)) return true;
  if (/^\d{1,3}-?(?:qfp|lqfp|tqfp|soic|ssop|tssop|qfn|dfn|bga|fbga|dip|pdip|sot|son|lcc|plcc)$/i.test(t)) return true;
  return false;
}

/** MPNs the assistant recommended (**bold** or list/table), in thread order. */
export function collectRecommendedMpnsFromThread(messages = [], max = 8) {
  const list = Array.isArray(messages) ? messages : [];
  const ordered = [];
  const seen = new Set();
  const pushPart = (part) => {
    const key = normalizePartKey(part);
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push(part);
  };
  for (const msg of list) {
    if (msg?.role !== "assistant") continue;
    const body = stripRelatedQuestionsSection(String(msg.content || ""));
    for (const m of body.matchAll(/\*\*([A-Z0-9][A-Z0-9._\-/]{4,})\*\*/g)) {
      const [part] = extractPartCandidates(m[1], { max: 1 });
      // "**DBQ-16** (16-pin SSOP package)": the bold span alone hides that it is a package.
      if (part && !looksLikeMeasurement(part) && !isPackageCodeInText(part, body)) pushPart(part);
    }
    for (const part of parseOrderedProductsFromAssistantBody(body)) {
      pushPart(part);
      if (ordered.length >= max) return ordered;
    }
  }
  return ordered.slice(0, max);
}

export function isCompareClosestMatchesQuery(text = "") {
  const q = String(text || "").trim();
  if (!/\bcompare\b/i.test(q)) return false;
  return /\b(closest|three|3|matches|alternatives|options)\b/i.test(q);
}

export function collectUserIntroducedParts(messages = [], max = 8) {
  const list = Array.isArray(messages) ? messages : [];
  const seen = new Set();
  const ordered = [];
  for (const msg of list) {
    if (msg?.role !== "user") continue;
    for (const part of extractPartCandidates(String(msg.content || ""), { max: 3 })) {
      const key = normalizePartKey(part);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      ordered.push(part);
      if (ordered.length >= max) return ordered;
    }
  }
  return ordered;
}

/**
 * Ordered MPNs from a numbered/bulleted/table product list in one assistant turn.
 * Preserves list order (1, 2, 3…), not lexical sort by part length.
 */
export function parseOrderedProductsFromAssistantBody(text = "") {
  const body = stripRelatedQuestionsSection(String(text || ""));
  const ordered = [];
  const seen = new Set();

  const pushPart = (part) => {
    const key = normalizePartKey(part);
    if (!key || seen.has(key) || isPackageCodeInText(part, body)) return;
    seen.add(key);
    ordered.push(part);
  };

  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const numbered = /^(\d+)[.)]\s+(.+)$/.exec(trimmed);
    const bullet = /^(?:[-*•]|\u2022)\s+(.+)$/.exec(trimmed);
    const segment = numbered ? numbered[2] : bullet ? bullet[1] : "";

    if (segment) {
      // "- **Offset drift:** 1.5 mV/1000 h" is a spec bullet, not a product row.
      // (Label must contain lowercase — "- MIC5310-OFYML: dual LDO" is a product row.)
      const label = /^\*\*([^*]{1,60}):\*\*/.exec(segment)?.[1] || /^([A-Za-z][\w ()/-]{1,40}):\s/.exec(segment)?.[1] || "";
      if (label && /[a-z]/.test(label)) continue;
      const [part] = extractPartCandidates(segment, { max: 1 });
      if (part && !looksLikeMeasurement(part)) pushPart(part);
      continue;
    }

    // "### MIC5330-OFYML TR" / "**LM317T** (TI)" — heading led by an MPN,
    // optionally followed by a short packaging suffix or note.
    const mpnLead = /^#{1,4}\s+\**([A-Z0-9][A-Z0-9._\-/]{4,})\**(?:\s+[A-Z]{1,4})?(?:\s*[(—–-].*)?\s*$/.exec(trimmed);
    if (mpnLead) {
      const [part] = extractPartCandidates(mpnLead[1], { max: 1 });
      if (part) pushPart(part);
      continue;
    }

    const dashList = /^([A-Z0-9][A-Z0-9._\-/]{4,})\s*[—–-]\s+/.exec(trimmed);
    if (dashList) {
      const [part] = extractPartCandidates(dashList[1], { max: 1 });
      if (part) pushPart(part);
      continue;
    }

    if (/^[A-Z0-9][A-Z0-9._\-/]{5,}(?:\s+[A-Z]{1,4})?\s*$/.test(trimmed)) {
      const [part] = extractPartCandidates(trimmed, { max: 1 });
      if (part) pushPart(part);
      continue;
    }

    if (!trimmed.includes("|")) continue;
    const cells = trimmed
      .split("|")
      .map((c) => c.trim())
      .filter(Boolean);
    if (cells.length < 2 || cells.every((c) => /^:?-{3,}:?$/.test(c))) continue;
    if (/^#?\s*part\b|^opn\b|^mpn\b/i.test(cells[0])) continue;
    if (/^(attribute|spec|parameter|field|property)\b/i.test(cells[0])) {
      for (const cell of cells.slice(1)) {
        const [headerPart] = extractPartCandidates(cell, { max: 1 });
        if (headerPart) pushPart(headerPart);
      }
      continue;
    }
    if (/^\d+$/.test(cells[0])) {
      const [part] = extractPartCandidates(cells[1] || cells.join(" "), { max: 1 });
      if (part) pushPart(part);
      continue;
    }
    const [part] = extractPartCandidates(cells.join(" "), { max: 1 });
    if (part) pushPart(part);
  }

  return ordered;
}

/** Column indices for Rochester-style product listing tables (| # | Part Number | …). */
export function parseProductListingTableHeader(cells = []) {
  const idx = {
    part: -1,
    manufacturer: -1,
    package: -1,
    category: -1,
    description: -1,
    stock: -1,
    price: -1,
  };
  cells.forEach((cell, i) => {
    const c = cell.replace(/\*+/g, "").trim().toLowerCase();
    if (/part\s*number|^opn$|^mpn$/.test(c)) idx.part = i;
    else if (/^manufacturer$/.test(c)) idx.manufacturer = i;
    else if (/^package$/.test(c)) idx.package = i;
    else if (/^category$|^technology/.test(c)) idx.category = i;
    else if (/^description$/.test(c)) idx.description = i;
    else if (/^stock$|availability/.test(c)) idx.stock = i;
    else if (/^price$|pricing/.test(c)) idx.price = i;
  });
  if (idx.part < 0 && cells.length >= 2) idx.part = 1;
  return idx;
}

/** Most recent assistant message that listed multiple products in order. */
export function collectRecentAssistantProductOrder(messages = [], max = 8) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== "assistant") continue;
    const order = parseOrderedProductsFromAssistantBody(String(list[i].content || ""));
    if (order.length) return order.slice(0, max);
  }
  return [];
}

/**
 * Longest numbered product table in the active topic — stable across later short replies
 * (compare prose, RoHS, etc.) that would otherwise replace "last assistant" order.
 */
const ORDINAL_INDEX = {
  first: 0,
  second: 1,
  third: 2,
  fourth: 3,
  fifth: 4,
};

/** Resolve "second product", "3rd part", "manufacturer of 2 product", etc. */
export function resolveOrdinalProductIndex(userQuery = "") {
  const q = String(userQuery || "").toLowerCase();
  if (!/\b(one|part|product|item)\b/.test(q)) return -1;
  for (const [word, idx] of Object.entries(ORDINAL_INDEX)) {
    if (new RegExp(`\\b${word}\\b`).test(q)) return idx;
  }
  const m = /\b(\d+)(?:st|nd|rd|th)\b/.exec(q);
  if (m) return Math.max(0, parseInt(m[1], 10) - 1);
  const digitProduct = /\b(\d{1,2})\s+(?:product|part|item|one)\b/.exec(q);
  if (digitProduct) return Math.max(0, parseInt(digitProduct[1], 10) - 1);
  const productDigit = /\b(?:product|part|item)\s+(\d{1,2})\b/.exec(q);
  if (productDigit) return Math.max(0, parseInt(productDigit[1], 10) - 1);
  const ofDigit = /\bof\s+(?:the\s+)?(\d{1,2})\s+(?:product|part|item|one)\b/.exec(q);
  if (ofDigit) return Math.max(0, parseInt(ofDigit[1], 10) - 1);
  return -1;
}

export function isOrdinalProductReferenceQuery(userQuery = "") {
  return resolveOrdinalProductIndex(userQuery) >= 0;
}

/** Parts the assistant clearly discussed (for "both" when user only named one). */
export function collectAssistantNamedParts(messages = [], max = 8) {
  const list = Array.isArray(messages) ? messages : [];
  const seen = new Set();
  const ordered = [];
  for (const msg of list) {
    if (msg?.role !== "assistant") continue;
    const body = stripRelatedQuestionsSection(String(msg.content || "")).slice(0, 2_000);
    for (const part of extractPartCandidates(body, { max: 4 })) {
      const key = normalizePartKey(part);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      ordered.push(part);
      if (ordered.length >= max) return ordered;
    }
  }
  return ordered;
}

export function isComparisonOrPluralReferenceQuery(text = "") {
  const q = String(text || "").trim();
  if (!q) return false;
  return (
    /\b(both|them|they|these two|those two|the two|compare|comparison|difference between|diff between|versus|vs\.?)\b/i.test(
      q
    ) || /\bwhat(?:'s| is) the difference\b/i.test(q)
  );
}

export function isComparisonSummaryRequest(text = "") {
  const q = String(text || "").trim();
  if (!q) return false;
  if (
    /\b(summar(?:y|ise|ize)|conclusion|takeaway|wrap(?:ping)?\s*up|bottom\s*line|overall)\b/i.test(q)
  ) {
    return (
      /\b(comparison|compare|versus|vs\.?|difference|table|these|them|both)\b/i.test(q) ||
      /^(?:summar(?:ise|ize)|conclusion|takeaway|wrap it up)[\s!.?]*$/i.test(q)
    );
  }
  return /\b(what(?:'s| is)\s+the\s+conclusion|which\s+(?:should|would)\s+i\s+(?:pick|choose|use))\b/i.test(
    q
  );
}

/** Last assistant ## Summary body from a comparison turn, if it is real prose. */
export function extractLastComparisonSummary(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role !== "assistant") continue;
    const body = String(list[i].content || "");
    const match = body.match(/#{1,3}\s*Summary\s*\n+([\s\S]*?)(?=\n#{1,3}\s|\s*$)/i);
    const prose = String(match?.[1] || "")
      .replace(/\[[^\]]+\]\([^)]+\)/g, "")
      .replace(/For order-specific confirmation[\s\S]*/i, "")
      .trim();
    if (prose.length >= 60 && !/^\|/.test(prose) && !/^\s*\|/.test(prose)) {
      return `## Summary\n\n${String(match[1]).trim()}`;
    }
  }
  return "";
}

export function parseLastComparisonPairFromThread(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== "assistant") continue;
    const body = stripRelatedQuestionsSection(String(list[i].content || ""));
    const header = body.match(
      /\|\s*Attribute\s*\|\s*([A-Za-z0-9][A-Za-z0-9._\-/]{3,})\s*\|\s*([A-Za-z0-9][A-Za-z0-9._\-/]{3,})\s*\|/i
    );
    if (header) {
      const a = extractPartCandidates(header[1], { max: 1 })[0];
      const b = extractPartCandidates(header[2], { max: 1 })[0];
      if (a && b && a.toUpperCase() !== b.toUpperCase()) return [a, b];
    }
    const vs = body.match(
      /\*\*([A-Za-z0-9][A-Za-z0-9._\-/]{3,})\*\*\s+(?:vs\.?|versus)\s+\*\*([A-Za-z0-9][A-Za-z0-9._\-/]{3,})\*\*/i
    );
    if (vs) {
      const a = extractPartCandidates(vs[1], { max: 1 })[0];
      const b = extractPartCandidates(vs[2], { max: 1 })[0];
      if (a && b) return [a, b];
    }
  }
  return [];
}

export function parseRequestedUnitCount(text = "") {
  const raw = String(text || "");
  if (
    /[°º]|celsius|fahrenheit|\b(?:mhz|khz|ghz|mv|mA|uA|µa)\b/i.test(raw) &&
    !/\b(?:units?|pcs|pieces?|qty|quantity)\b/i.test(raw)
  ) {
    return null;
  }
  const q = raw.replace(/,/g, "");
  let m = q.match(/\b(\d{1,9})\s*(?:units?|pcs|pieces?|qty)\b/i);
  if (m) return parseInt(m[1], 10);
  m = q.match(
    /\b(?:need|order|buy|want|purchase|require)\s+(?!to\b)(?:about|around|approximately\s+)?(\d{1,9})\b/i
  );
  if (m) return parseInt(m[1], 10);
  m = q.match(/\b(\d{1,9})\s*[- ]?\s*(?:unit|units)\s*build\b/i);
  if (m) return parseInt(m[1], 10);
  m = q.match(/\b(?:and\s+)?for\s+(\d{1,9})\b/i);
  if (m) return parseInt(m[1], 10);
  m = q.match(/\b(?:what|how)\s+about\s+(\d{1,9})\b/i);
  if (m) return parseInt(m[1], 10);
  return null;
}

export function pendingCommerceQuantityAwaitingMpn(messages = [], userQuery = "") {
  if (!extractPartCandidates(userQuery, { max: 1 }).length) return null;
  const list = Array.isArray(messages) ? messages : [];
  let lastAssistant = "";
  let priorUser = "";
  let seenCurrentUser = false;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m) continue;
    if (m.role === "user" && !seenCurrentUser) {
      seenCurrentUser = true;
      continue;
    }
    if (m.role === "assistant" && seenCurrentUser && !lastAssistant) {
      lastAssistant = String(m.content || "");
      continue;
    }
    if (m.role === "user" && seenCurrentUser && lastAssistant && !priorUser) {
      priorUser = String(m.content || "");
      break;
    }
  }
  if (
    !/which.{0,120}(part(?:\s+number)?|mpn|sku|orderable)/i.test(lastAssistant) &&
    !/orderable part number should i use/i.test(lastAssistant)
  ) {
    return null;
  }
  return parseRequestedUnitCount(priorUser);
}

export function isSamePartEquivalenceQuestion(text = "") {
  return /\b(same part|same sku|same as|equivalent|alternate sku|rosfgd|duplicate)\b/i.test(
    String(text || "")
  );
}

/**
 * @returns {{ pair: string[], needsClarification: boolean, clarifyPrompt: string }}
 */
function longestAssistantProductOrderInThread(messages = [], max = 12) {
  const list = Array.isArray(messages) ? messages : [];
  let best = [];
  for (const msg of list) {
    if (msg?.role !== "assistant") continue;
    const order = parseOrderedProductsFromAssistantBody(String(msg.content || ""));
    if (order.length > best.length) best = order;
  }
  return best.slice(0, max);
}

const PACKAGE_CODE_RE =
  /^(?:TO|SOT|SOD|SOIC|SO|DIP|PDIP|CDIP|CERDIP|QFN|VQFN|DFN|TDFN|UDFN|WSON|SON|LQFP|TQFP|QFP|BGA|FBGA|LGA|TSSOP|SSOP|MSOP|TSOP|SC|DO|SMA|SMB|SMC|TSOT|WLCSP|PLCC|LCC|DPAK|D2PAK|HSOP|PSOP|SIP|ZIP)[-\s]?\d/i;

/** A package designation ("TO-243AA-4", "SOT-89", "14-CDIP") is never a part to compare against. */
export function isPackageDesignation(token = "") {
  const s = String(token || "").trim();
  return PACKAGE_CODE_RE.test(s) || /^\d{1,3}-(?:CDIP|DIP|SOIC|QFN|DFN|TSSOP|SSOP|LQFP|TQFP|BGA|LGA|LCC|PLCC)\b/i.test(s);
}

/**
 * Not a comparison of two parts: several units of the same part ("cascade two of them",
 * "how many of these can share one bus") or grades / versions of the active part
 * ("how do the J, K and L grades compare").
 */
export function isSamePartPluralQuestion(userQuery = "") {
  const q = String(userQuery || "");
  const names = extractPartCandidates(q, { max: 2 });
  if (names.length >= 2) return false;
  if (/\b(?:another|other|alternative|second|different)\s+(?:part|mpn|opn|device|chip|ic|model|manufacturer)s?\b|\b(?:vs\.?|versus)\s/i.test(q)) return false;
  if (/\b(?:two|three|four|\d+|several|multiple|many)\s+of\s+(?:them|these|those|it)\b|\bcascad\w*|\bin\s+(?:series|parallel)\b|\bshare\s+(?:one|a|the|same)\b/i.test(q)) return true;
  return /\b(?:grades?|versions?|variants?|suffix(?:es)?|speed\s+grades?|temperature\s+grades?|ordering\s+codes?)\b/i.test(q);
}

export function resolveComparisonPairFromThread(messages = [], userQuery = "") {
  if (isSamePartPluralQuestion(userQuery)) return { pair: [], needsClarification: false, clarifyPrompt: "" };
  const out = resolveComparisonPairFromThreadInner(messages, userQuery);
  if (out?.pair?.some((p) => isPackageDesignation(p))) {
    return { pair: [], needsClarification: false, clarifyPrompt: "" };
  }
  // Siblings of one datasheet ("SN65HVD230D … versus the HVD231", "ADP1712 vs ADP1713")
  // are answered from that datasheet's own tables, not by a two-column catalogue
  // comparison that invents the sibling's values.
  if (out?.pair?.length === 2 && sameDatasheetFamily(out.pair[0], out.pair[1])) {
    return { pair: [], needsClarification: false, clarifyPrompt: "" };
  }
  return out;
}

function resolveComparisonPairFromThreadInner(messages = [], userQuery = "") {
  const userParts = collectUserIntroducedParts(messages);
  // "At 5 V on both sides", "both channels", "both supply rails": "both" here is
  // about one part's sides/conditions, not two parts. Dropped before any of the
  // plural-reference tests below.
  const q = String(userQuery || "")
    .trim()
    .replace(
      /\bboth\s+(?:the\s+)?(?:sides?|ends?|channels?|supplies|supply\s+rails?|rails?|directions?|edges?|inputs?|outputs?|modes?|polarities|voltages?|temperatures?|conditions?|loads?|pins?)\b/gi,
      " "
    );
  const order = longestAssistantProductOrderInThread(messages);

  if (/\bcompare\b/i.test(q) && order.length >= 2) {
    if (
      /\bfirst\s+(two|2)\b/i.test(q) ||
      /\bfirst\s+and\s+second\b/i.test(q) ||
      (/\bfirst\b/i.test(q) && /\btwo\b/i.test(q) && !/\bthird\b/i.test(q)) ||
      /\bearly\s+5\b/i.test(q)
    ) {
      return { pair: order.slice(0, 2), needsClarification: false, clarifyPrompt: "" };
    }
  }

  const namedInQuestion = extractPartCandidates(q, { max: 2 });
  const comparisonIntent =
    /\bcompare\b|\bversus\b|\bvs\.?\b|\bdifference between\b/i.test(q) ||
    isComparisonOrPluralReferenceQuery(q);
  if (namedInQuestion.length >= 2 && comparisonIntent) {
    return { pair: namedInQuestion.slice(0, 2), needsClarification: false, clarifyPrompt: "" };
  }

  if (isComparisonSummaryRequest(q)) {
    const prior = parseLastComparisonPairFromThread(messages);
    if (prior.length === 2) {
      return {
        pair: prior,
        needsClarification: false,
        summaryOnly: true,
        clarifyPrompt: `Summarize the comparison of **${prior[0]}** vs **${prior[1]}** only.`,
      };
    }
  }

  // "What switching frequency does it run at in fixed-frequency mode versus
  // spread-spectrum mode?" — the subject is one part ("it"); "versus" compares two
  // conditions of that part, not two parts from earlier in the thread.
  const singlePartSubject =
    /\b(it|its|it's|this (?:part|device|chip|ic|one))\b/i.test(q) &&
    !/\b(both|them|they|their|these|those|the two|each|either|other)\b/i.test(q);
  if (singlePartSubject && namedInQuestion.length === 0) {
    return { pair: [], needsClarification: false, clarifyPrompt: "" };
  }

  if (
    userParts.length >= 2 &&
    /\b(both|them|they|these two|those two|the two)\b/i.test(q) &&
    (isComparisonOrPluralReferenceQuery(q) || /\bcompare\b/i.test(q))
  ) {
    const pair = userParts.slice(-2);
    return {
      pair,
      needsClarification: false,
      clarifyPrompt: `Compare only **${pair[0]}** and **${pair[1]}** — the two parts the user has been discussing. Do not introduce other SKUs.`,
    };
  }

  if (userParts.length === 2 && (isComparisonOrPluralReferenceQuery(q) || /\bcompare\b/i.test(q))) {
    const pair = userParts.slice(-2);
    return {
      pair,
      needsClarification: false,
      clarifyPrompt: `Compare only **${pair[0]}** and **${pair[1]}** — do not introduce other SKUs.`,
    };
  }

  if (isComparisonSummaryRequest(q) && namedInQuestion.length < 2) {
    return {
      pair: [],
      needsClarification: true,
      clarifyPrompt:
        "Ask which two orderable MPNs the summary should cover — a prior comparison table was not found.",
    };
  }

  if (isComparisonOrPluralReferenceQuery(q) || /\bcompare\b/i.test(q)) {
    // "compare the both parts you recommended" / "compare them" / "compare the
    // closest matches": the parts the assistant itself put forward in this
    // thread are the referent when the user named none of their own.
    // "Compare the closest matches" is a fresh requirement search (parametric
    // route), not a pair taken from earlier answers.
    if (isCompareClosestMatchesQuery(q) && namedInQuestion.length < 2) {
      return { pair: [], needsClarification: false, clarifyPrompt: "" };
    }
    const recommended = collectRecommendedMpnsFromThread(messages, 6);
    const refersToPriorAnswer =
      /\b(both|them|they|these|those|the\s+two|you\s+(?:recommended|suggested|listed|mentioned|gave|showed)|above|previous|earlier)\b/i.test(q);
    if (namedInQuestion.length < 2 && recommended.length >= 2 && (refersToPriorAnswer || userParts.length < 2)) {
      const extra = namedInQuestion.filter(
        (p) => !recommended.some((r) => normalizePartKey(r) === normalizePartKey(p))
      );
      const pair = [...extra, ...recommended].slice(0, 2);
      return {
        pair,
        needsClarification: false,
        clarifyPrompt: `Compare **${pair[0]}** and **${pair[1]}** — the parts recommended earlier in this conversation.`,
      };
    }
    // "For AD2S80A, compare the signal input and reference input …": parameters of ONE
    // named part, not two parts. Asking for a second MPN replaced the answer.
    if (namedInQuestion.length === 1 && !/\b(?:another|other|alternative|second|different|similar)\s+(?:part|mpn|opn|device|chip|ic|model)s?\b|\b(?:vs\.?|versus)\s|\bwith\s+(?:another|other|a\s+different)\b/i.test(q)) {
      return { pair: [], needsClarification: false, clarifyPrompt: "" };
    }
    // Grades / versions / suffixes / temperature grades of the active part ("how do the J,
    // K and L grades compare", "C/I versus H grade") are columns of its own datasheet, not
    // a second part to ask for.
    if (
      namedInQuestion.length <= 1 &&
      /\b(?:grades?|versions?|variants?|suffix(?:es)?|options?|speed\s+grades?|temperature\s+grades?|ordering\s+codes?)\b/i.test(q) &&
      !/\b(?:another|other|alternative|second|different)\s+(?:part|mpn|opn|device|chip|ic|model|manufacturer)s?\b/i.test(q)
    ) {
      return { pair: [], needsClarification: false, clarifyPrompt: "" };
    }
    const known =
      namedInQuestion[0] || userParts[userParts.length - 1] || "";
    return {
      pair: [],
      needsClarification: true,
      clarifyPrompt: known
        ? `Ask which second orderable MPN to compare with **${known}**. Do not invent a second SKU and do not treat a package code as a part number.`
        : "Ask which two orderable part numbers to compare. Do not guess SKUs or package codes that were not named by the user.",
    };
  }

  return { pair: [], needsClarification: false, clarifyPrompt: "" };
}

export function buildUnderspecifiedComparisonReply(knownPart = "") {
  const known = String(knownPart || "").trim();
  if (known) {
    return `I can run a comparison, but I need two orderable part numbers. You were looking at **${known}**. What is the second MPN you want to compare it with?`;
  }
  return "I can compare two Rochester parts side by side — which two orderable MPNs should I use?";
}

/** Two ordering codes of one device family: they share a stem of 5+ characters with digits ("HVD23", "ADP171"). */
export function sameDatasheetFamily(a = "", b = "") {
  const x = normalizePartKey(a);
  const y = normalizePartKey(b);
  if (!x || !y || x === y) return false;
  for (let len = Math.min(x.length, y.length); len >= 5; len--) {
    for (let i = 0; i + len <= x.length; i++) {
      const sub = x.slice(i, i + len);
      if (/\d/.test(sub) && /[A-Z]/i.test(sub) && y.includes(sub)) return true;
    }
  }
  return false;
}

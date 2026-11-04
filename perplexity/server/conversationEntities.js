/**
 * Multi-product thread memory for comparisons and ambiguous pronouns.
 */
import { extractPartCandidates, normalizePartKey } from "./partNumbers.js";
function stripRelatedQuestionsSection(content = "") {
  return String(content).replace(/\n##\s*Related questions[\s\S]*$/i, "").trim();
}

/** Short deterministic compare prompts that still need live search + Groq. */
export function isMemoryClarifyOnlyAnswer(text = "") {
  const t = String(text || "").trim();
  if (!t || t.length > 320) return false;
  return (
    /Ask which two parts or records to compare/i.test(t) ||
    /Ask one short clarification: which two parts to compare/i.test(t)
  );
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
      if (part) pushPart(part);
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
    if (!key || seen.has(key)) return;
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
      const [part] = extractPartCandidates(segment, { max: 1 });
      if (part) pushPart(part);
      continue;
    }

    const mpnLead = /^#{1,3}\s+([A-Z0-9][A-Z0-9._\-/]{4,})\s*$/.exec(trimmed);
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

    if (/^[A-Z0-9][A-Z0-9._\-/]{5,}\s*$/.test(trimmed)) {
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

export function resolveComparisonPairFromThread(messages = [], userQuery = "") {
  const userParts = collectUserIntroducedParts(messages);
  const q = String(userQuery || "").trim();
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
  if (namedInQuestion.length >= 2) {
    return { pair: namedInQuestion.slice(0, 2), needsClarification: false, clarifyPrompt: "" };
  }

  if (userParts.length > 2 && /\b(both|them|they|the two)\b/i.test(q)) {
    const recent = userParts.slice(-4);
    return {
      pair: [],
      needsClarification: true,
      clarifyPrompt:
        `Ask one short clarification: which two parts to compare? Mention recent options: ${recent
          .map((p) => `**${p}**`)
          .join(", ")}.`,
    };
  }

  if (userParts.length >= 2 && isComparisonOrPluralReferenceQuery(q)) {
    const pair = userParts.slice(-2);
    return {
      pair,
      needsClarification: false,
      clarifyPrompt: `Compare only **${pair[0]}** and **${pair[1]}** — do not introduce other SKUs.`,
    };
  }

  if (userParts.length < 2 && isComparisonOrPluralReferenceQuery(q)) {
    if (isCompareClosestMatchesQuery(q)) {
      const recommended = collectRecommendedMpnsFromThread(messages, 6);
      if (recommended.length >= 2) {
        return { pair: recommended.slice(0, 2), needsClarification: false, clarifyPrompt: "" };
      }
    }
    if (order.length >= 2) {
      return { pair: order.slice(0, 2), needsClarification: false, clarifyPrompt: "" };
    }
    if (isCompareClosestMatchesQuery(q)) {
      return { pair: [], needsClarification: false, clarifyPrompt: "" };
    }
    return {
      pair: [],
      needsClarification: true,
      clarifyPrompt:
        "Ask which two parts or records to compare — do not guess SKUs that were not established in this conversation.",
    };
  }

  return { pair: [], needsClarification: false, clarifyPrompt: "" };
}

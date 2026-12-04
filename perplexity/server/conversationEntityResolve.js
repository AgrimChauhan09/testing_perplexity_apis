/**
 * Resolve which MPN a follow-up refers to (pronouns, ordinals, "the other one").
 */
import {
  collectUserIntroducedParts,
  resolveOrdinalProductIndex,
} from "./conversationEntities.js";
import {
  extractLastUserQuery,
  familySubjectOfAnswer,
  isCompanyFollowUp,
  pickMessageScopeForSearch,
  productOrderForFollowUp,
  resolveCompanyTopicFromMessages,
  stripRelatedQuestionsSection,
} from "./conversationContext.js";
import { extractPartCandidates, normalizePartKey } from "./partNumbers.js";
import { isRochesterCatalogDiscoveryTurn } from "../rochester/server/commerce/rochesterCommerceIntent.js";
import { isPriorProductListFollowUp, isProcurementQuantityFollowUp } from "../rochester/server/intent/rochesterProductMemory.js";

const PRONOUN_RE =
  /\b(it|its|it's|this|that|the same|same part|that part|what about it)\b/i;

function isBeforePartReferenceQuery(text = "") {
  return /\b(before|prior to|preceding)\b/i.test(String(text || ""));
}

function resolveProductBeforeAnchor(messages = [], userQuery = "", anchorPart = "") {
  const order = productOrderForFollowUp(messages);
  if (!order.length || !anchorPart) return "";
  const anchorKey = normalizePartKey(anchorPart);
  const idx = order.findIndex((p) => normalizePartKey(p) === anchorKey);
  if (idx > 0) return order[idx - 1];
  return "";
}

export function resolveActivePartForFollowUp(messages = [], userQuery = "") {
  const list = Array.isArray(messages) ? messages : [];
  const q = String(userQuery || extractLastUserQuery(list)).trim();
  if (!q) return "";
  if (isPriorProductListFollowUp(q)) return "";

  const order = productOrderForFollowUp(list);

  if (/\b(this|that)\s+product\b/i.test(q) && order.length) {
    const scope = pickMessageScopeForSearch(list, q);
    const scoped = resolveCompanyTopicFromMessages([...scope, { role: "user", content: q }]);
    if (scoped) return scoped;
    return order[order.length - 1];
  }

  if (isRochesterCatalogDiscoveryTurn(q)) return "";
  const userParts = collectUserIntroducedParts(list);

  if (isBeforePartReferenceQuery(q)) {
    const [anchor] = extractPartCandidates(q, { max: 1 });
    if (anchor) {
      const before = resolveProductBeforeAnchor(list, q, anchor);
      if (before) return before;
    }
  }

  const ordinalIdx = resolveOrdinalProductIndex(q);
  if (ordinalIdx >= 0 && order[ordinalIdx]) {
    return order[ordinalIdx];
  }

  if (
    isCompanyFollowUp(q) &&
    isProcurementQuantityFollowUp(q) &&
    !extractPartCandidates(q, { max: 1 }).length
  ) {
    const introduced = collectUserIntroducedParts(list);
    if (introduced.length) {
      return introduced.sort((a, b) => String(b).length - String(a).length)[0];
    }
  }

  if (/\b(that same|the same)\s+product\b/i.test(q)) {
    const priorMessages = list.slice(0, -1);
    const priorUsers = priorMessages.filter((m) => m?.role === "user");
    const prevQuestion = priorUsers.length
      ? String(priorUsers[priorUsers.length - 1].content || "")
      : "";
    if (prevQuestion) {
      const resolved = resolveActivePartForFollowUp(priorMessages, prevQuestion);
      if (resolved) return resolved;
    }
  }

  if (
    /\b(discussed earlier|we discussed|power[- ]management)\b/i.test(q) &&
    /\bsecond\b/i.test(q) &&
    order[1]
  ) {
    return order[1];
  }

  const [partInQuestion] = extractPartCandidates(q, { max: 1 });
  if (partInQuestion && !isBeforePartReferenceQuery(q)) return partInQuestion;

  if (/\b(other one|the other|other part)\b/i.test(q) && order.length >= 2) {
    const scope = pickMessageScopeForSearch(list, q);
    const current = resolveCompanyTopicFromMessages([
      ...scope,
      { role: "user", content: q },
    ]);
    const currentKey = normalizePartKey(current);
    const idx = order.findIndex((p) => normalizePartKey(p) === currentKey);
    if (idx >= 0) {
      return order[idx === 0 ? 1 : 0] || order[0];
    }
    return order[order.length - 2] || order[0];
  }

  if (/\bprevious\b/i.test(q) && /\b(one|part|product)\b/i.test(q) && order.length >= 2) {
    const scope = pickMessageScopeForSearch(list, q);
    const scopedPart = resolveCompanyTopicFromMessages([...scope, { role: "user", content: q }]);
    const idx = scopedPart
      ? order.findIndex((p) => normalizePartKey(p) === normalizePartKey(scopedPart))
      : -1;
    if (idx > 0) return order[idx - 1];
    return order[order.length - 2] || "";
  }

  const scope = pickMessageScopeForSearch(list, q);
  const scopedPart = resolveCompanyTopicFromMessages([...scope, { role: "user", content: q }]);
  if (scopedPart && !isBeforePartReferenceQuery(q) && !isRochesterCatalogDiscoveryTurn(q)) {
    return scopedPart;
  }

  const scopeUserParts = collectUserIntroducedParts(scope);
  if (scopeUserParts.length === 1) return scopeUserParts[0];

  if (
    isCompanyFollowUp(q) ||
    PRONOUN_RE.test(q) ||
    /\b(this|that|its?)\s+(part|product)\b/i.test(q)
  ) {
    for (let i = list.length - 2; i >= 0; i--) {
      if (list[i]?.role !== "assistant") continue;
      const body = stripRelatedQuestionsSection(String(list[i].content || ""));
      const candidates = extractPartCandidates(body, { max: 5 });
      // An answer about a family is about the family, not the longest variant listed under it.
      const familySubject = familySubjectOfAnswer(body);
      if (familySubject) return familySubject;
      if (candidates.length) {
        return candidates.sort(
          (a, b) => normalizePartKey(b).length - normalizePartKey(a).length
        )[0];
      }
    }
  }

  const pronounPartFollowUp =
    isCompanyFollowUp(q) ||
    PRONOUN_RE.test(q) ||
    /\b(this|that|its?)\s+(part|product)\b/i.test(q);
  if (pronounPartFollowUp && order.length) {
    return order[order.length - 1];
  }
  if (pronounPartFollowUp && userParts.length) {
    return userParts[userParts.length - 1];
  }
  return "";
}

/**
 * Multi-turn product-list pagination ("5 more") — keep taxonomy/package filters and skip prior rows.
 */
import { sliceMessagesForActiveTopic } from "../../../server/conversationContext.js";

function messagesForContinuationLookup(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const lastUser = [...list].reverse().find((m) => m?.role === "user");
  if (lastUser && isCatalogListMoreRequest(lastUser.content)) return list;
  return sliceMessagesForActiveTopic(list);
}
import { normalizePartKey } from "../../../server/partNumbers.js";
import { buildRochesterConversationState } from "../intent/rochesterConversationState.js";
import {
  isRochesterBrowseQuery,
  planRochesterCommerceSearch,
  productListCountFromQuery,
} from "../commerce/rochesterCommerceIntent.js";

const COUNT_WORDS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

function parseCountToken(token) {
  const raw = String(token || "").toLowerCase();
  if (/^\d+$/.test(raw)) return Math.min(20, Math.max(1, parseInt(raw, 10)));
  return Math.min(20, COUNT_WORDS[raw] || 5);
}

/** User wants another page of the same catalogue list (not "more memory" comparisons). */
export function isCatalogListMoreRequest(query = "") {
  const q = String(query || "").trim();
  if (!q || q.length > 160) return false;
  if (/\bmore\s+(memory|voltage|capacity|details|information|specs?)\b/i.test(q)) return false;
  if (/\b(which|compare|versus|vs\.?|larger|smaller|higher|lower)\b/i.test(q) && /\bmore\b/i.test(q)) {
    return false;
  }
  return (
    /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+more\b/i.test(q) ||
    /\b(?:another|next)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\b/i.test(q) ||
    /\b(?:give|show|get|find|list)\s+(?:me\s+)?(?:\d{1,2}\s+)?more\b/i.test(q) ||
    /\bmore\s+(?:products?|parts?|options?|items?|op[- ]?amps?|ics?)\b/i.test(q) ||
    /^\s*(?:can you\s+)?(?:give|show)\s+me\s+more\b/i.test(q)
  );
}

export function parseCatalogListMoreCount(query = "") {
  const q = String(query || "");
  const direct = q.match(
    /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+more\b/i
  );
  if (direct) return parseCountToken(direct[1]);
  const another = q.match(
    /\b(?:another|next)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\b/i
  );
  if (another) return parseCountToken(another[1]);
  const fromPlan = productListCountFromQuery(q);
  if (fromPlan?.explicit) return fromPlan.count;
  if (/\bmore\b/i.test(q)) return 5;
  return null;
}

function assistantListedProducts(content = "") {
  const text = String(content || "");
  return (
    /\|\s*#\s*\|.*part\s*number/i.test(text) ||
    (/verified Rochester product/i.test(text) && /\|\s*1\s*\|/.test(text))
  );
}

/** Last user turn that started a catalogue product list (before a "more" follow-up). */
export function findLastCatalogListUserQuery(messages = []) {
  const list = messagesForContinuationLookup(messages);
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i];
    if (msg?.role !== "user") continue;
    const q = String(msg.content || "").trim();
    if (!q || isCatalogListMoreRequest(q)) continue;

    const plan = planRochesterCommerceSearch(q);
    const listIntent = plan.explicitProductCount || plan.taxonomyId || isRochesterBrowseQuery(q);
    if (!listIntent) continue;

    const nextAssistant = list.slice(i + 1).find((m) => m?.role === "assistant");
    if (nextAssistant && assistantListedProducts(nextAssistant.content)) return q;
    if (plan.explicitProductCount || plan.taxonomyId) return q;
  }
  return "";
}

/**
 * @returns {{ baseUserQuery: string, count: number, excludeMpns: string[], excludePartKeys: string[] } | null}
 */
export function resolveCatalogListContinuation(messages = [], userQuery = "") {
  if (!isCatalogListMoreRequest(userQuery)) return null;
  const baseUserQuery = findLastCatalogListUserQuery(messages);
  if (!baseUserQuery) return null;

  const count = parseCatalogListMoreCount(userQuery) || 5;
  const state = buildRochesterConversationState(messagesForContinuationLookup(messages));
  const excludeMpns = [...(state.priorRecommendedMpns || [])];
  const excludePartKeys = [...new Set(excludeMpns.map((p) => normalizePartKey(p)).filter(Boolean))];

  return {
    baseUserQuery,
    count,
    excludeMpns,
    excludePartKeys,
  };
}

/**
 * Testable Rochester follow-up planner (entity → memory vs search).
 */
import { buildPartSearchQuery } from "../../../server/conversationContext.js";
import { resolveActivePartForFollowUp } from "../../../server/conversationEntityResolve.js";
import {
  buildRochesterProductMemory,
  requiresFreshCatalogSearch,
  tryMemoryDeterministicAnswer,
} from "./rochesterProductMemory.js";

export function planRochesterFollowUp(messages = [], userQuery = "", initialTopicHint = "") {
  const productMemory = buildRochesterProductMemory(messages);
  const resolvedMpn = resolveActivePartForFollowUp(messages, userQuery) || initialTopicHint || "";
  const requiresFreshSearch = requiresFreshCatalogSearch(userQuery);
  const memoryFirstAnswer = tryMemoryDeterministicAnswer(
    userQuery,
    resolvedMpn,
    productMemory,
    messages
  );
  const skipSiteSearch = Boolean(memoryFirstAnswer && !requiresFreshSearch);
  const searchQuery = resolvedMpn
    ? buildPartSearchQuery(userQuery, resolvedMpn)
    : String(userQuery || "").trim();

  return {
    resolvedMpn,
    memoryFirstAnswer,
    skipSiteSearch,
    requiresFreshSearch,
    searchQuery,
    wouldCallPerplexity: !skipSiteSearch,
  };
}

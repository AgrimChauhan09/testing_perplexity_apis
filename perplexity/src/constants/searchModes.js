import { planIncludesMax, planIncludesPro } from "./userPlan";

/** Client search tiers — keep in sync with server normalizeSearchMode. */

export function normalizeSearchMode(mode) {
  const value = String(mode || "standard").trim().toLowerCase();
  if (
    value === "agent" ||
    value === "premium" ||
    value === "deep" ||
    value === "deep_research"
  ) {
    return "agent";
  }
  if (value === "pro" || value === "sonar" || value === "basic") {
    return "pro";
  }
  return "standard";
}

export function searchModeRequiresPro(mode) {
  return normalizeSearchMode(mode) === "pro";
}

export function searchModeRequiresMax(mode) {
  return normalizeSearchMode(mode) === "agent";
}

/** @deprecated use searchModeRequiresPro / searchModeRequiresMax */
export function searchModeRequiresPremium(mode) {
  const normalized = normalizeSearchMode(mode);
  return normalized === "pro" || normalized === "agent";
}

export function canAccessSearchMode(mode, userPlan) {
  const normalized = normalizeSearchMode(mode);
  if (normalized === "standard") return true;
  if (normalized === "pro") return planIncludesPro(userPlan);
  if (normalized === "agent") return planIncludesMax(userPlan);
  return true;
}

/** @deprecated use canAccessSearchMode per tier */
export function canUsePaidSearchTiers(userPlan) {
  return planIncludesPro(userPlan) || planIncludesMax(userPlan);
}

export function searchModeDisplayLabel(mode) {
  const normalized = normalizeSearchMode(mode);
  if (normalized === "agent") return "Max";
  if (normalized === "pro") return "Pro";
  return "Standard";
}

/** Composer picker label (Standard is shown again in the menu). */
export function searchModePickerDisplayLabel(mode) {
  return searchModeDisplayLabel(mode);
}

export function isSearchModePickerOptionSelected(optionId, activeMode) {
  return optionId === normalizeSearchMode(activeMode);
}

export const SEARCH_TIER_OPTIONS = [
  {
    id: "standard",
    label: "Standard",
    subtitle: "Web search API (advancedenergy.com) + ChatGPT",
    minPlan: "free",
  },
  {
    id: "pro",
    label: "Pro",
    subtitle: "Milvus datasheet RAG + ChatGPT, web search fallback",
    minPlan: "pro",
  },
  {
    id: "agent",
    label: "Max",
    subtitle: "Deep Search — Perplexity Agent API, multi-step research",
    minPlan: "max",
  },
];
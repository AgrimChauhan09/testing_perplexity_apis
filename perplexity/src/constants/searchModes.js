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

/** Composer picker label while Standard is hidden from the menu. */
export function searchModePickerDisplayLabel(mode) {
  const normalized = normalizeSearchMode(mode);
  if (normalized === "standard") return "Pro";
  return searchModeDisplayLabel(mode);
}

export function isSearchModePickerOptionSelected(optionId, activeMode) {
  const normalized = normalizeSearchMode(activeMode);
  if (normalized === "standard" && optionId === "pro") return true;
  return optionId === normalized;
}

export const SEARCH_TIER_OPTIONS = [
  // Standard hidden from the mode picker UI for now. Uncomment to show it again.
  // {
  //   id: "standard",
  //   label: "Standard",
  //   subtitle: "Serper live search + Groq 120B synthesis",
  //   minPlan: "free",
  // },
  {
    id: "pro",
    label: "Pro",
    subtitle: "Search API + Groq — grounded structured answers",
    minPlan: "pro",
  },
  {
    id: "agent",
    label: "Max",
    subtitle: "Deep Search — expert multi-step research",
    minPlan: "max",
  },
];
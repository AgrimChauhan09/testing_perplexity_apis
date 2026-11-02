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

/** Picker label when Standard is commented out of SEARCH_TIER_OPTIONS */
export function searchModeForPicker(mode) {
  const normalized = normalizeSearchMode(mode);
  if (SEARCH_TIER_OPTIONS.some((opt) => opt.id === normalized)) return normalized;
  return "pro";
}

export const SEARCH_TIER_OPTIONS = [
  // Temporarily hidden from picker — Pro tier is the active dev focus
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
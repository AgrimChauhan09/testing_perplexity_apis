import { normalizeUserPlan } from "./userPlan";

export const PRICING_PLANS = [
  {
    key: "free",
    title: "Standard",
    price: "Free",
    priceSuffix: "",
    tagline: "Keep chatting with essential AE coverage",
    features: [
      "Serper live search on advancedenergy.com + Groq 120B",
      "Fewer sources per answer",
      "Shorter conversation memory",
      "Free for all users",
    ],
  },
  {
    key: "pro",
    title: "Pro",
    price: "$20",
    priceSuffix: "USD / month",
    tagline: "Unlock the full search experience",
    features: [
      "More sources from advancedenergy.com",
      "Longer memory across chats",
      "Smarter Pro Search + synthesis",
      "Standard and Pro search modes",
    ],
  },
  {
    key: "max",
    title: "Max",
    price: "$100",
    priceSuffix: "USD / month",
    tagline: "Maximize research depth and quality",
    features: [
      "Deep Search — multi-step Agent API",
      "Expert-level research quality",
      "Longer, richer answers",
      "Highest usage limits",
      "Priority access to new features",
      "Standard, Pro, and Deep Search (Max) modes",
    ],
  },
];

/** @returns {"current" | "included" | "upgrade" | "signin"} */
export function pricingCardAction(cardKey, userPlan, isGuest) {
  const plan = normalizeUserPlan(userPlan);

  if (cardKey === "free") {
    if (plan === "free") return "current";
    return "included";
  }

  if (cardKey === "pro") {
    if (plan === "pro") return "current";
    if (plan === "max") return "included";
    return isGuest ? "signin" : "upgrade";
  }

  if (cardKey === "max") {
    if (plan === "max") return "current";
    return isGuest ? "signin" : "upgrade";
  }

  return "upgrade";
}

export function pricingCardButtonLabel(action, cardKey) {
  if (action === "current") return "Your current plan";
  if (action === "included") return "Included in your plan";
  if (action === "unavailable") return "Separate Pro plan";
  if (action === "signin") return cardKey === "free" ? "Sign in" : `Upgrade to ${cardKey === "max" ? "Max" : "Pro"}`;
  if (cardKey === "max") return "Upgrade to Max";
  if (cardKey === "pro") return "Upgrade to Pro";
  return "Upgrade";
}

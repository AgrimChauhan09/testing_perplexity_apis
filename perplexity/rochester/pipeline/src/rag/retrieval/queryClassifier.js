/**
 * Production query intents (Phase 2) — maps onto existing routers + commerce layer.
 */
import { extractPartCandidates } from "../partNumbers.js";
import { classifyRetrievalQuery } from "./queryRouter.js";

export const QueryIntent = {
  EXACT_PRODUCT: "EXACT_PRODUCT",
  PRODUCT_SPECIFICATION: "PRODUCT_SPECIFICATION",
  PARAMETRIC_PRODUCT_SEARCH: "PARAMETRIC_PRODUCT_SEARCH",
  GENERAL_THEORY: "GENERAL_THEORY",
  COMPARISON: "COMPARISON",
  FOLLOW_UP: "FOLLOW_UP",
};

const COMPARISON_RE =
  /\bcompare\b|\bversus\b|\bvs\.?\b|\bdifference between\b|\bfirst two\b|\bsecond part\b|\bboth parts\b/i;
const FOLLOW_UP_RE =
  /\b(only show|now only|include other|remove.*filter|not only|same as before|previous recommendation|you recommended|those parts)\b/i;
const SPEC_OF_RE =
  /\b(operating voltage|supply voltage|frequency|dropout|threshold|rds\s*\(|package|pinout|absolute maximum|recommended operating|output current|input voltage|datasheet)\b/i;

/**
 * @param {string} query
 * @param {{ hasConversationState?: boolean, namedPart?: string|null }} [ctx]
 */
export function classifyProductionQueryIntent(query = "", ctx = {}) {
  const q = String(query || "").trim();
  const routing = classifyRetrievalQuery(q);
  const namedPartEarly =
    ctx.namedPart || routing.detectedPart || extractPartCandidates(q, { max: 1 })[0] || null;

  if (
    /^\s*what is\b/i.test(q) &&
    !namedPartEarly &&
    /\b(dropout voltage|op amp|operational amplifier|rds\s*\(|threshold voltage|mosfet|igbt|adc|dac|pll|ldo)\b/i.test(
      q
    )
  ) {
    return {
      intent: QueryIntent.GENERAL_THEORY,
      route: "theory",
      namedPart: null,
      useVectorSearch: false,
      useParametric: false,
      useTheoryLlm: true,
    };
  }

  const namedPart = ctx.namedPart || routing.detectedPart || null;

  if (COMPARISON_RE.test(q)) {
    return {
      intent: QueryIntent.COMPARISON,
      route: "comparison",
      namedPart,
      useVectorSearch: false,
      useParametric: false,
      useTheoryLlm: false,
    };
  }

  if (FOLLOW_UP_RE.test(q) || (ctx.hasConversationState && q.split(/\s+/).length <= 12)) {
    if (FOLLOW_UP_RE.test(q)) {
      return {
        intent: QueryIntent.FOLLOW_UP,
        route: "follow_up",
        namedPart,
        useVectorSearch: true,
        useParametric: false,
        useTheoryLlm: false,
      };
    }
  }

  if (routing.route === "parametric") {
    return {
      intent: QueryIntent.PARAMETRIC_PRODUCT_SEARCH,
      route: "parametric",
      namedPart: null,
      useVectorSearch: true,
      useParametric: true,
      useTheoryLlm: false,
    };
  }

  if (routing.route === "theory" && !namedPart) {
    return {
      intent: QueryIntent.GENERAL_THEORY,
      route: "theory",
      namedPart: null,
      useVectorSearch: false,
      useParametric: false,
      useTheoryLlm: true,
    };
  }

  if (routing.route === "mixed") {
    return {
      intent: QueryIntent.PRODUCT_SPECIFICATION,
      route: "mixed",
      namedPart,
      useVectorSearch: true,
      useParametric: false,
      useTheoryLlm: true,
    };
  }

  if (namedPart && SPEC_OF_RE.test(q)) {
    return {
      intent: QueryIntent.PRODUCT_SPECIFICATION,
      route: "product_spec",
      namedPart,
      useVectorSearch: true,
      useParametric: false,
      useTheoryLlm: false,
    };
  }

  if (namedPart) {
    return {
      intent: QueryIntent.EXACT_PRODUCT,
      route: "exact_product",
      namedPart,
      useVectorSearch: true,
      useParametric: false,
      useTheoryLlm: false,
    };
  }

  if (/\b(find|recommend|suggest|need|looking for)\b/i.test(q)) {
    return {
      intent: QueryIntent.PARAMETRIC_PRODUCT_SEARCH,
      route: "discovery",
      namedPart: null,
      useVectorSearch: true,
      useParametric: true,
      useTheoryLlm: false,
    };
  }

  if (routing.route === "theory") {
    return {
      intent: QueryIntent.GENERAL_THEORY,
      route: "theory",
      namedPart: null,
      useVectorSearch: false,
      useParametric: false,
      useTheoryLlm: true,
    };
  }

  return {
    intent: QueryIntent.PRODUCT_SPECIFICATION,
    route: routing.route,
    namedPart,
    useVectorSearch: true,
    useParametric: false,
    useTheoryLlm: false,
  };
}

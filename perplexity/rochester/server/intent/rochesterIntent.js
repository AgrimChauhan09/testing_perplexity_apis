/**
 * General intent classification for Rochester Electronics grounded chat.
 * Drives turn instructions and validation — not tied to specific test cases or MPNs.
 */

import { isEngineeringHowManyQuestion, isEngineeringSpecNumericTurn } from "./rochesterEngineeringSignals.js";
import { isDocumentCitedAsEvidence } from "./rochesterInformationNeed.js";

const INTENTS = {
  SOURCING_DOCUMENTATION_FOLLOWUP: "SOURCING_DOCUMENTATION_FOLLOWUP",
  EXACT_PART_LOOKUP: "EXACT_PART_LOOKUP",
  COMMERCIAL: "COMMERCIAL",
  ENGINEERING_DISCOVERY: "ENGINEERING_DISCOVERY",
  REPLACEMENT_LIFECYCLE: "REPLACEMENT_LIFECYCLE",
  DATASHEET_DOCS: "DATASHEET_DOCS",
  SHIPPING_DELIVERY: "SHIPPING_DELIVERY",
  BOM_PORTAL_WORKFLOW: "BOM_PORTAL_WORKFLOW",
  COMPARISON: "COMPARISON",
  COMPANY_SUPPORT: "COMPANY_SUPPORT",
  AMBIGUOUS: "AMBIGUOUS",
  OUT_OF_SCOPE: "OUT_OF_SCOPE",
};

function hasAny(text, patterns) {
  return patterns.some((re) => re.test(text));
}

/**
 * @returns {{ primary: string, secondary: string[], promptHints: string[] }}
 */
export function classifyRochesterIntent(question = "", conversationState = null) {
  const q = String(question || "").trim();
  const lower = q.toLowerCase();
  const secondary = [];
  const promptHints = [];

  if (!q) {
    return { primary: INTENTS.AMBIGUOUS, secondary, promptHints: ["Ask one focused clarifying question."] };
  }

  if (
    conversationState?.lastClaimType === "SOURCING_AUTHENTICITY" &&
    /\b(document(?:ation|s)?|proof|evidence|certificate|coc|traceability|lot(?:\s+code)?|date code|packing|reel)\b/i.test(q) &&
    /\b(that|this|it|previous|above|claim|sourc|broker|oem|authorized|original manufacturer)\b/i.test(q)
  ) {
    return {
      primary: INTENTS.SOURCING_DOCUMENTATION_FOLLOWUP,
      secondary,
      promptHints: [
        "Intent: SOURCING_DOCUMENTATION_FOLLOWUP. Resolve the reference to the prior sourcing/authenticity claim, not to product specifications.",
        "Answer only with CoC, lot/date-code traceability, packaging/reel records, and authorized-sourcing policy. Do not include datasheet specs, stock, price, package, ECCN, or HTS.",
      ],
    };
  }

  if (
    hasAny(lower, [
      /\b(weather|recipe|movie|sport|football|crypto|bitcoin|stock market)\b/,
      /\b(write (me )?a (poem|story|essay))\b/,
    ]) &&
    !hasAny(lower, [/rocelec|rochester|semiconductor|mpn|part number/i])
  ) {
    return {
      primary: INTENTS.OUT_OF_SCOPE,
      secondary,
      promptHints: [
        "Intent: OUT_OF_SCOPE. Politely redirect to Rochester products, sourcing, engineering search, documentation, and support on rocelec.com.",
      ],
    };
  }

  if (hasAny(lower, [/\bcompare\b/, /\bversus\b/, /\bvs\.?\b/, /\bbetter for\b/])) {
    secondary.push(INTENTS.COMPARISON);
    promptHints.push(
      "Intent: COMPARISON. Use a comparison table under equivalent operating conditions; cite source per important spec."
    );
  }

  if (isDocumentCitedAsEvidence(q)) {
    // Datasheet named only as the evidence source — this is a part technical question.
    promptHints.push(
      "Intent: PART_TECHNICAL_QUESTION (datasheet-cited). Answer the technical question directly from datasheet evidence, then cite the verified PDF. Never reply with only a datasheet link."
    );
  } else if (hasAny(lower, [/\bdatasheet\b/, /\bpdf\b/, /\bcompliance\b/, /\bcertificate\b/, /\brohs\b/, /\breach\b/, /\beccn\b/, /\bitar\b/, /\bear\b/])) {
    secondary.push(INTENTS.DATASHEET_DOCS);
    promptHints.push(
      "Intent: DATASHEET_DOCS / COMPLIANCE. Prefer OFFICIAL DATASHEET PDF and product-page fields; mark unknown specs explicitly."
    );
  }

  const engineeringNumeric = isEngineeringSpecNumericTurn(q) || isEngineeringHowManyQuestion(q);
  if (
    !engineeringNumeric &&
    hasAny(lower, [
      /\b(stock|in stock|availability|price|pricing|moq|quote|rfq|cost|quantity|qty|units?)\b/,
    ])
  ) {
    secondary.push(INTENTS.COMMERCIAL);
    promptHints.push(
      "Intent: STOCK_PRICE_AVAILABILITY. User asked for commerce — report only catalogue stock/price in plain prose (no markdown tables); no sales pitch; separate listed stock from supply guarantees."
    );
  }

  if (
    hasAny(lower, [
      /\b(ship|shipping|delivery|lead time|carrier|tracking|order status|when will|arrive)\b/,
    ])
  ) {
    secondary.push(INTENTS.SHIPPING_DELIVERY);
    promptHints.push(
      "Intent: SHIPPING_DELIVERY. Do not guarantee dates; ask for quantity, destination, and required date when feasibility is implied."
    );
  }

  if (hasAny(lower, [/\b(bom|bill of materials|product list|portal|upload|account|login|cart)\b/])) {
    secondary.push(INTENTS.BOM_PORTAL_WORKFLOW);
    promptHints.push(
      "Intent: WORKFLOW. Describe only documented Rochester portal/help workflows; do not invent upload formats or cart automation."
    );
  }

  if (
    hasAny(lower, [
      /\b(obsolete|obsolescence|discontinued|eol|legacy|lifecycle|replacement|substitute|drop[- ]in|pin[- ]compatible|long[- ]term supply)\b/,
    ])
  ) {
    secondary.push(INTENTS.REPLACEMENT_LIFECYCLE);
    promptHints.push(
      "Intent: REPLACEMENT_LIFECYCLE. Verify package, pinout, electrical fit, and firmware where relevant; no drop-in claims without evidence."
    );
  }

  if (
    hasAny(lower, [
      /\b(find|recommend|suggest|need)\b.*\b(mcu|microcontroller|ldo|regulator|mosfet|transistor|op[- ]?amp|sensor|driver|converter)\b/,
      /\b(at least|minimum|≥|>=)\s*\d+/,
      /\b(sot|soic|msop|qfn|tqfp|surface[- ]?mount|smd|package)\b/,
    ]) ||
    (conversationState &&
      (conversationState.flashMinKb ||
        conversationState.temperatureNote ||
        conversationState.supplyVoltageV ||
        conversationState.gateDriveV))
  ) {
    secondary.push(INTENTS.ENGINEERING_DISCOVERY);
    promptHints.push(
      "Intent: PRODUCT_SEARCH (parametric). Apply all active constraints as hard filters; recommend only verified matches. Structure: restate the user's goal in prose, then ## Technical overview bullet specs — no **Verdict:** opener and no Attribute | Value tables unless the user asked for stock/price."
    );
  }

  if (
    hasAny(lower, [
      /\b(contact|password|help center|knowledge base|support|sales|warranty|return policy|locations?)\b/,
      /\btls\s*360\b/,
      /\bauthorized distribution\b/,
    ])
  ) {
    secondary.push(INTENTS.COMPANY_SUPPORT);
    promptHints.push("Intent: SUPPORT_POLICY or COMPANY_INFORMATION. Actionable steps from help/kb snippets only.");
  }

  const namedPart =
    conversationState?.partNumbers?.length ||
    /\b[A-Za-z]{2,}\d{2,}[A-Za-z0-9-]*\b/.test(q);

  if (
    namedPart &&
    hasAny(lower, [/\bdo you (have|stock|carry)\b/, /\blookup\b/, /\bpart number\b/, /\bwhat is\b.*\bmpn\b/]) &&
    !secondary.includes(INTENTS.ENGINEERING_DISCOVERY)
  ) {
    return {
      primary: INTENTS.EXACT_PART_LOOKUP,
      secondary: [...new Set(secondary)],
      promptHints,
    };
  }

  if (secondary.includes(INTENTS.COMPARISON)) {
    return { primary: INTENTS.COMPARISON, secondary: [...new Set(secondary)], promptHints };
  }
  if (secondary.includes(INTENTS.REPLACEMENT_LIFECYCLE)) {
    return { primary: INTENTS.REPLACEMENT_LIFECYCLE, secondary: [...new Set(secondary)], promptHints };
  }
  if (secondary.includes(INTENTS.ENGINEERING_DISCOVERY)) {
    return { primary: INTENTS.ENGINEERING_DISCOVERY, secondary: [...new Set(secondary)], promptHints };
  }
  if (secondary.includes(INTENTS.DATASHEET_DOCS)) {
    return { primary: INTENTS.DATASHEET_DOCS, secondary: [...new Set(secondary)], promptHints };
  }
  if (secondary.includes(INTENTS.COMMERCIAL)) {
    return { primary: INTENTS.COMMERCIAL, secondary: [...new Set(secondary)], promptHints };
  }
  if (secondary.includes(INTENTS.BOM_PORTAL_WORKFLOW)) {
    return { primary: INTENTS.BOM_PORTAL_WORKFLOW, secondary: [...new Set(secondary)], promptHints };
  }
  if (secondary.includes(INTENTS.SHIPPING_DELIVERY)) {
    return { primary: INTENTS.SHIPPING_DELIVERY, secondary: [...new Set(secondary)], promptHints };
  }
  if (secondary.includes(INTENTS.COMPANY_SUPPORT)) {
    return { primary: INTENTS.COMPANY_SUPPORT, secondary: [...new Set(secondary)], promptHints };
  }

  if (q.length < 12 || /^(yes|no|ok|thanks)\b/i.test(q)) {
    return {
      primary: INTENTS.AMBIGUOUS,
      secondary,
      promptHints: [
        "Intent: AMBIGUOUS_QUERY. One short clarifying question OR answer the most likely intent using retrieved context only.",
      ],
    };
  }

  return { primary: INTENTS.EXACT_PART_LOOKUP, secondary, promptHints };
}

export { INTENTS };

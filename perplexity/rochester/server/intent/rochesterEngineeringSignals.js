/**
 * Lightweight engineering-vs-commerce signal helpers (no conversation imports).
 */

const ENGINEERING_HOW_MANY_OBJECT_RE =
  /\b(?:timers?|peripherals?|pins?|gpio|uart|spi|i2c|iic|adc|dac|channels?|ports?|cores?|cpus?|interrupts?|pwm|dma|buses|can|usb|ethernet|serial|memory|banks?|registers?|comparators?|op[- ]?amps?|mosfets?|transistors?|gates?|flip[- ]?flops?|bits?|levels?|stages?|filters?|coefficients?)\b/i;

/** "How many timers?" — technical enumeration, not stock/units commerce. */
export function isEngineeringHowManyQuestion(text = "") {
  const q = String(text || "").trim();
  if (!q || !/\bhow many\b/i.test(q)) return false;
  if (
    /\b(?:units?|pieces?|pcs|qty|quantity|in\s+stock|available|inventory|on\s+hand)\b/i.test(q)
  ) {
    return false;
  }
  if (/\b(?:stock|price|pricing|cost|inventory|availability)\b/i.test(q)) return false;
  if (/\bhow many\s+\d/i.test(q)) return false;
  if (ENGINEERING_HOW_MANY_OBJECT_RE.test(q)) return true;
  return /\bhow many\s+(?:does|do)\s+(?:it|this|that|the)\s+have\b/i.test(q);
}

/** Temperature/voltage/current/etc. — not a procurement quantity. */
export function isEngineeringSpecNumericTurn(text = "") {
  const q = String(text || "").trim();
  if (!q) return false;
  if (/[°º]\s*[cf]\b|[°º][cf]\b/i.test(q)) return true;
  if (/\b(?:celsius|fahrenheit|kelvin)\b/i.test(q)) return true;
  if (
    /\b(?:operat(?:e|ing|ion)|storage|ambient|junction|extended|industrial|military)\b/i.test(q) &&
    /\b(?:temp|temperature)\b/i.test(q)
  ) {
    return true;
  }
  if (/\b(?:must|should|needs?\s+to|has\s+to)\s+(?:operate|work|run|function|survive)\s+(?:at|down\s+to|from|over|up\s+to|between)\b/i.test(q)) {
    return true;
  }
  if (/\b(?:operate|operating)\s+at\b/i.test(q)) return true;
  if (
    /\b[-−]?\d+(?:\.\d+)?\s*(?:mv|v|kv|ma|ua|µa|a|hz|khz|mhz|ghz|pf|nf|uf|µf|mf|uh|mh|ppm|db|ohm|Ω|kohm|mohm|bits?|kb|mb)\b/i.test(q)
  ) {
    return true;
  }
  return false;
}

/**
 * Procurement-looking tokens used in an engineering sense (not stock/price intent).
 * Verified false positives: "full specifications", "power supply requirements".
 */
export function isProcurementKeywordInTechnicalContext(text = "") {
  const q = String(text || "").trim();
  if (!q) return false;
  if (
    /\b(stock|in stock|price|pricing|cost|moq|quote|rfq|availability|inventory|pieces?|pcs|qty|quantity needed|how much|unit price|for\s+\d[\d,]*\s*(?:units?|pieces?|pcs))\b/i.test(
      q
    )
  ) {
    return false;
  }
  if (/\bneed\s+[\d,]+\b/i.test(q)) return false;
  if (/\bcan\s+you\s+supply\b/i.test(q) && /\b\d[\d,]*/.test(q)) return false;
  if (
    /\b(full|complete|all)\s+(?:spec|detail|technical|datasheet|overview|information|specification)/i.test(
      q
    )
  ) {
    return true;
  }
  if (
    /\b(power\s+supply|supply\s+voltage|supply\s+current|input\s+supply|supply\s+range|supply\s+rail|voltage\s+supply)\b/i.test(
      q
    )
  ) {
    return true;
  }
  if (isPartTechnicalDeepDiveWording(q)) return true;
  return false;
}

function isPartTechnicalDeepDiveWording(q = "") {
  return (
    /\b(tell me more|more details?|full details?|give me more|deep dive|technical overview)\b/i.test(
      q
    ) && !/\b(price|stock|cost|pieces?|units?)\b/i.test(q)
  );
}

/** Loose procurement token without explicit commerce vocabulary — gate with technical-context check. */
export function hasLooseProcurementKeyword(text = "") {
  const q = String(text || "").trim();
  if (!q) return false;
  return (
    /\b(units?|quantity|qty|supply|fulfill|whole|full|pieces?|pcs)\b/i.test(q) &&
    !isProcurementKeywordInTechnicalContext(q)
  );
}

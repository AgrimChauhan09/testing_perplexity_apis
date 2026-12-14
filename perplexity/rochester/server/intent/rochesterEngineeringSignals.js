/**
 * Lightweight engineering-vs-commerce signal helpers (no conversation imports).
 */

const ENGINEERING_HOW_MANY_OBJECT_RE =
  /\b(?:timers?|peripherals?|pins?|gpio|uart|spi|i2c|iic|adc|dac|channels?|ports?|cores?|cpus?|interrupts?|pwm|dma|buses|can|usb|ethernet|serial|memory|banks?|registers?|comparators?|op[- ]?amps?|mosfets?|transistors?|gates?|flip[- ]?flops?|bits?|levels?|stages?|filters?|coefficients?|lsbs?|codes?|counts?|steps?|taps?|years?|hours?|days?|cycles?|writes?|erases?|bytes?|pages?|seconds?)\b/i;

/** "How many timers?" — technical enumeration, not stock/units commerce. */
export function isEngineeringHowManyQuestion(text = "") {
  const q = String(text || "").trim();
  if (!q || !/\bhow many\b/i.test(q)) return false;
  // "how many LSBs / ppm / codes does that cost" counts a technical quantity, even with the verb "cost".
  if (/\bhow many\s+(?:more\s+|extra\s+)?(?:lsbs?|bits?|codes?|counts?|steps?|taps?|ppm|db|degrees?|ohms?|ns|µs|us|ms|cycles?|pulses?|samples?|turns?|nodes?|devices?\s+(?:can|on)|loads?)\b/i.test(q)) return true;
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

// Engineering quantities a "how much …" question can ask about. "How much power does
// it dissipate", "how much total gate charge", "how much does gain change" were read as
// price asks ("how much") and answered by the commerce tools with invented specs.
const ENGINEERING_HOW_MUCH_OBJECT_RE =
  /\b(?:power|current|voltage|heat|energy|charge|gain|noise|time|margin|headroom|error|drift|ripple|dissipat\w*|load|memory|flash|ram|sram|eeprom|storage|bandwidth|resistance|capacitance|inductance|offset|leakage|temperature|rise|drop|junction|differential|isolation|attenuation|loss|swing|delay|jitter|frequency|signal|output|input|change|shift|variation|torque|force|pressure|watts?|amps?|volts?|copper|heatsink|heat\s*sink|pcb|board\s+area|area|draws?|drawing|consumes?|consumption|sinks?|sources?|esd|surge|transient|overvoltage|avalanche|stress|abuse|shock|take|takes|handle|withstand|survive|tolerate|absorb|deliver|consume|require|need)\b/i;
const HOW_MUCH_COMMERCE_RE =
  /\b(?:price|pricing|priced|cost|costs|stock|inventory|order|buy|purchase|pay|quote|rfq|moq|units?|pieces?|pcs|usd|dollars?|lead\s+time)\b|\$/i;

// Design-goal phrases that only contain the word "cost": "Cost-down: the board is now
// single-sided … how much heatsink copper?" was routed to live pricing and answered without
// the datasheet. Neutralised before any commerce keyword test.
const DESIGN_COST_RE = /\b(?:cost[-\s]?(?:down|reduc\w*|optimi[sz]\w*|sensitive|effective)|(?:low|lower)[-\s]cost)\b/gi;
// "What nominal load current does the datasheet quote?" — the datasheet states a value, not an RFQ.
const DATASHEET_QUOTE_RE = /\b((?:datasheet|data\s+sheet|spec(?:ification)?s?|table|manufacturer)\s+(?:\w+\s+){0,2})quot(?:e|es|ed|ing)\b|\bquoted\s+(?=(?:in|by)\s+the\s+(?:datasheet|data\s+sheet|spec))/gi;
const maskDesignCost = (text = "") =>
  String(text || "").replace(DESIGN_COST_RE, "design change").replace(DATASHEET_QUOTE_RE, (m, lead) => (lead ? `${lead}state` : "stated "));

/**
 * "How much <engineering quantity> …" — a datasheet question, not a price ask.
 * The quantity must follow "how much" within a few words, and the question must not
 * also name a commerce term ("how much does 500 units cost" stays commerce).
 */
export function isEngineeringHowMuchQuestion(text = "") {
  const q = maskDesignCost(text);
  if (!/\bhow\s+much\b/i.test(q)) return false;
  if (HOW_MUCH_COMMERCE_RE.test(q)) return false;
  // "Which package is better thermally, and by how much?" / "how much lower is …" compare specs.
  if (/\bby\s+how\s+much\b|\bhow\s+much\s+(?:better|worse|higher|lower|more|less|larger|smaller|faster|slower|cooler|hotter)\b/i.test(q)) return true;
  for (const m of q.matchAll(/\bhow\s+much\b((?:\s+[^\s?.!,;:]+){1,7})/gi)) {
    if (ENGINEERING_HOW_MUCH_OBJECT_RE.test(m[1])) return true;
  }
  return false;
}

/** Neutralise an engineering "how much" so commerce keyword tests do not fire on it. */
export function maskEngineeringHowMuch(text = "") {
  const q = maskDesignCost(text);
  return isEngineeringHowMuchQuestion(q) ? q.replace(/\bhow\s+much\b/gi, "what amount of") : q;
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
    /\b[-−]?\d+(?:\.\d+)?\s*(?:mv|v|kv|ma|ua|µa|na|a|w|mw|hz|khz|mhz|ghz|pf|nf|uf|µf|mf|uh|mh|ppm|db|dbm|ohm|Ω|kohm|mohm|bits?|kb|mb|ns|µs|us|ms|nc)(?:rms|pk|pp|p-p|dc|ac)?\b/i.test(q) ||
    /\b\d+(?:\.\d+)?\s*[kmµun]?Ω/i.test(q)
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
  const q = maskEngineeringHowMuch(String(text || "").trim());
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

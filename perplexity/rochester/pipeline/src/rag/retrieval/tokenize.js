/** Part-number friendly tokenization for BM25 (AM27C512-150JC, +85°C, 3.3V). */
export function tokenizeForSearch(text = "") {
  const raw = String(text || "").toLowerCase();
  const tokens = [];
  const re = /\b[a-z]{0,2}\d+[a-z0-9]*(?:[-/][a-z0-9]+)*\b|\b[a-z]{2,}[a-z0-9]*(?:[-/][a-z0-9]+)*\b/gi;
  for (const m of raw.matchAll(re)) {
    const t = m[0].toLowerCase().replace(/[^\w\-/]/g, "");
    if (t.length >= 2) tokens.push(t);
  }
  for (const m of raw.matchAll(/[+-]?\d+(?:\.\d+)?(?:\s*(?:mhz|khz|ghz|ma|ua|mv|v|°c|ns|ms|us))?/gi)) {
    tokens.push(m[0].replace(/\s+/g, ""));
  }
  return tokens;
}

export function queryTokens(query = "") {
  return [...new Set(tokenizeForSearch(query))];
}

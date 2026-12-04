/**
 * Cross-reference intelligence for parts Rochester does not list.
 *
 * A user gives a third-party MPN (UCS5801H883, a current Bourns / Vishay part …). When
 * neither the MPN nor its base part is in Rochester's catalogue, the replacement finder
 * had nothing to compare against and answered "No match". This layer:
 *   1. searches the web for the part (Perplexity Search API, no domain filter),
 *   2. extracts ONLY the specifications stated in those results (LLM, JSON, no guessing),
 *   3. turns them into a catalogue requirement ("256Kbit UV EPROM, 32K x 8, 55 ns, 28-pin
 *      DIP, 5 V") that the Rochester part finder searches with its hard constraints.
 * Candidates found this way are "Similar (by specs)" — never drop-in.
 */
import {
  buildSynthesisRequestHeaders,
  normalizeOpenAiChatCompletionsPayload,
  resolveLlmApiKey,
  resolveRochesterSynthesisConfig,
} from "../../../server/llmProviderConfig.js";

const CACHE_MS = 24 * 3600 * 1000;
const cache = new Map();
const readEnv = (k) => process.env[k];

async function searchPart(part, apiKey) {
  const res = await fetch(process.env.ROCHESTER_SPEC_SEARCH_URL || "https://api.perplexity.ai/search", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: `${part} datasheet specifications manufacturer`, max_results: 8 }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Perplexity Search API ${res.status}`);
  const data = await res.json();
  return (Array.isArray(data.results) ? data.results : []).map((r) => ({
    title: String(r.title || "").slice(0, 160),
    url: String(r.url || ""),
    snippet: String(r.snippet || r.content || "").replace(/\s+/g, " ").slice(0, 900),
  }));
}

const SYSTEM = `You read web search results about ONE electronic part number and extract its specifications.
Use ONLY facts stated in the results for exactly this part number (or its base part when the results clearly describe the same device with another suffix). Never guess, never use general knowledge.
Return ONLY JSON:
{"found": true|false,
 "manufacturer": "<original manufacturer or empty>",
 "device_type": "<short catalogue-style device type, e.g. UV EPROM, 8-bit microcontroller, RS-485 transceiver, high-side gate driver, voltage supervisor>",
 "summary": "<one sentence: what the part is, with its key numbers>",
 "technology_groups": [<0-3 names copied exactly from CATALOGUE_GROUPS>],
 "requirement": "<one line a buyer would type to find an equivalent: device type plus the defining specs WITH units as stated — memory organisation (e.g. 32K x 8) or density (256 Kbit), access time in ns, supply voltage, package with pin count (e.g. 28-pin DIP, 8-pin SOIC), bit width for MCUs, channel count, output type; only specs present in the results>",
 "specs": [{"name": "<parameter>", "value": "<value with unit as stated>"}],
 "source_urls": [<urls of the results the specs came from>]}
found is false when the results do not describe this part.`;

/**
 * @returns {Promise<null | { part, manufacturer, deviceType, summary, technologyGroups, requirement, specs, sources }>}
 */
export async function lookupSourcePartSpecs(part = "", { groups = [] } = {}) {
  const key = String(part || "").trim().toUpperCase();
  if (!key || process.env.ROCHESTER_SOURCE_SPEC_LOOKUP === "0") return null;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const t0 = Date.now();
  const pplxKey = resolveLlmApiKey(readEnv, {}, "perplexity");
  const cfg = resolveRochesterSynthesisConfig(readEnv, {});
  if (!pplxKey || !cfg.url || !cfg.apiKey) return null;
  let value = null;
  try {
    const results = await searchPart(part, pplxKey);
    if (results.length) {
      const payload = normalizeOpenAiChatCompletionsPayload(
        {
          model: cfg.model,
          temperature: 0,
          max_tokens: 700,
          messages: [
            { role: "system", content: `${SYSTEM}\n\nCATALOGUE_GROUPS: ${groups.join(" | ")}` },
            { role: "user", content: JSON.stringify({ part_number: part, results }) },
          ],
        },
        { chatUrl: cfg.url, model: cfg.model }
      );
      const res = await fetch(cfg.url, {
        method: "POST",
        headers: buildSynthesisRequestHeaders(cfg.apiKey, cfg.url),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      });
      const data = await res.json();
      const text = String(data?.choices?.[0]?.message?.content || "");
      const obj = JSON.parse((text.match(/\{[\s\S]*\}/) || ["{}"])[0]);
      if (obj.found && String(obj.requirement || "").trim()) {
        const known = new Map(groups.map((g) => [g.toLowerCase(), g]));
        const urls = new Set((Array.isArray(obj.source_urls) ? obj.source_urls : []).map(String));
        value = {
          part,
          manufacturer: String(obj.manufacturer || "").slice(0, 60),
          deviceType: String(obj.device_type || "").slice(0, 60),
          summary: String(obj.summary || "").slice(0, 300),
          technologyGroups: (Array.isArray(obj.technology_groups) ? obj.technology_groups : [])
            .map((g) => known.get(String(g).toLowerCase()))
            .filter(Boolean)
            .slice(0, 3),
          requirement: String(obj.requirement || "").slice(0, 300),
          specs: (Array.isArray(obj.specs) ? obj.specs : [])
            .map((s) => ({ name: String(s?.name || "").slice(0, 40), value: String(s?.value || "").slice(0, 60) }))
            .filter((s) => s.name && s.value)
            .slice(0, 10),
          // Only cite results the specs came from (fallback: the first results).
          sources: (urls.size ? results.filter((r) => urls.has(r.url)) : results.slice(0, 3)).slice(0, 4).map((r) => ({ title: r.title, url: r.url })),
        };
      }
    }
  } catch (err) {
    console.warn("[Rochester source-part specs] lookup failed:", err?.message || err);
  }
  console.info(`[Rochester source-part specs] ${part}: ${value ? `found (${value.deviceType}; "${value.requirement}")` : "not found"} (${Date.now() - t0} ms)`);
  cache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * The three Advanced Energy tool modes for the company sites (Advanced Energy, Advanced Energy,
 * AE Advanced Energy, Advanced Energy):
 *   - product_recommendation  "Get <brand> products matched to your requirements"
 *   - cross_reference         "Find <brand> equivalents for competitor parts"
 *   - market_pricing          cross references + live supplier pricing (widget →
 *                             /api/market-pricing/lookup, Mouser / DigiKey / own catalogue)
 *
 * AE runs every tool on Perplexity with an AE-only prompt. The company sites have their
 * own grounded pipelines, so:
 *   - Advanced Energy (distributor, 400k-part catalogue + part finder): all three go through
 *     the Pro RAG pipeline; the request is rephrased so the resolver picks find_parts /
 *     replacement.
 *   - Manufacturers (Advanced Energy / AE / Advanced Energy): product recommendation through their
 *     Pro RAG (their own datasheets); cross reference / market pricing need the competitor
 *     part's facts from the web → Perplexity with a brand-only candidate prompt (as AE).
 */
import { extractPartCandidates } from "../shared/partNumbers.js";

export const TOOL_MODES = ["product_recommendation", "cross_reference", "market_pricing"];

const brandOf = (clientConfig = {}) => String(clientConfig.defaultSource?.title || clientConfig.clientId || "the company").trim();

/** RAG request for a cross reference with the competitor part's specs filled in. */
export function crossReferenceRagQuery(part = "", facts = "", clientConfig = {}) {
  const brand = brandOf(clientConfig);
  return `Cross reference: find ${brand} products equivalent to the competitor part ${part}.${facts ? ` Its specifications: ${facts}` : ""} Recommend the ${brand} parts that best match these specifications, label each as drop-in, functional equivalent or similar, list the key specs side by side with the competitor part and state mismatches; if no ${brand} part matches, say so.`;
}

/** Most part-like token of a message ("Find an equivalent for LM358DR" → "LM358DR"), else "". */
export function toolPartNumber(text = "") {
  const t = String(text || "");
  const part = extractPartCandidates(t, { max: 3 })[0] || "";
  if (!part) return "";
  // NXP ordering codes carry a comma suffix ("P80C592FBA,512"); the extractor stops at the comma.
  const esc = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const withSuffix = t.match(new RegExp(`${esc},\\d{3}\\b`, "i"));
  return withSuffix ? withSuffix[0] : part;
}


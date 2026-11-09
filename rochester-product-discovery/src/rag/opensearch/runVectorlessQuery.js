#!/usr/bin/env node
/**
 * CLI smoke test for vectorless OpenSearch retrieval.
 * Usage: npm run vectorless:query -- "SN74HC00N operating voltage"
 */
import { orchestratedVectorlessRetrieve } from "../vectorlessOrchestrator.js";
import { waitForOpenSearch } from "./client.js";

const query = process.argv.slice(2).join(" ").trim();
if (!query) {
  console.error("Usage: node runVectorlessQuery.js <natural language query>");
  process.exit(1);
}

await waitForOpenSearch();
const pack = await orchestratedVectorlessRetrieve(query, { topK: 5, forceRag: true });
console.log(
  JSON.stringify(
    {
      query,
      route: pack.route,
      intent: pack.intent,
      requestedPart: pack.requestedPart,
      hitCount: pack.results?.length || 0,
      results: (pack.results || []).map((h) => ({
        product: h.product,
        section: h.section,
        page: h.page,
        score: h.hybridScore ?? h.bm25Score,
        textPreview: String(h.text || "").slice(0, 220),
      })),
    },
    null,
    2
  )
);

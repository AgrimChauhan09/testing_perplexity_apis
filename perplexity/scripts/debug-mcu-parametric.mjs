/**
 * Trace parametric MCU pipeline — run from perplexity/: node scripts/debug-mcu-parametric.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, "..", ".env");
for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
  const m = line.match(/^([^#=]+)=(.*)$/);
  if (m) process.env[m[1].trim()] = m[2].trim();
}

const userQuery =
  "I need a low-power microcontroller for a battery-powered industrial sensor.";

const { searchParametricDatasheetRag } = await import("../server/rochesterParametricRag.js");
const { discoverCandidatesFromRag, rankDiscoveredCandidates } = await import(
  "../../rochester-product-discovery/src/rag/retrieval/constrainedDiscovery.js"
);
const { extractStructuredRequirements } = await import(
  "../../rochester-product-discovery/src/rag/retrieval/requirementExtraction.js"
);
const { listParametricDiscoveryProfiles } = await import(
  "../../rochester-product-discovery/src/rag/manufacturerProfiles.js"
);
const { lookupTestpackPartByDocumentId } = await import("../server/testpackDatasheetRegistry.js");
const { getClientConfig } = await import("../server/clientConfig.js");

console.log("=== ENV ===");
console.log("ROCHESTER_RETRIEVAL_MODE", process.env.ROCHESTER_RETRIEVAL_MODE);
console.log("RAG_PARAMETRIC_PROFILES", process.env.RAG_PARAMETRIC_PROFILES);
console.log("CHROMA_DATABASE_ROCHESTER", process.env.CHROMA_DATABASE_ROCHESTER);
console.log("STM32 from mapping", lookupTestpackPartByDocumentId("en.DM00284211"));

const structured = extractStructuredRequirements(userQuery);
console.log("\n=== structured requirements ===", structured);

const profiles = listParametricDiscoveryProfiles();
console.log(
  "\n=== parametric profiles ===",
  profiles.map((p) => `${p.id}:${p.chromaCollection}`)
);

const { getEmbedding } = await import("../server/index.js");
const embedder = {
  embedQuery: (t) => getEmbedding(t),
};

console.log("\n=== discoverCandidatesFromRag (raw) ===");
const raw = await discoverCandidatesFromRag(userQuery, {
  embedder,
  skipHfReranker: true,
  requirements: structured,
  discoveryTopK: 10,
  parametricDiscovery: true,
  resolvePartFromDocumentId: (id) => lookupTestpackPartByDocumentId(id),
});

console.log("raw count", raw.length);
for (const entry of raw.slice(0, 12)) {
  const preview = (entry.hits || [])
    .map((h) => h.text || "")
    .join(" ")
    .slice(0, 120);
  console.log(`  part=${entry.part} hits=${entry.hits?.length ?? 0} preview=${JSON.stringify(preview)}`);
}

const ranked = rankDiscoveredCandidates(raw, structured);
console.log("\n=== ranked count ===", ranked.length);
for (const entry of ranked.slice(0, 8)) {
  console.log(`  part=${entry.part} score=${entry.parametricScore}`);
}

console.log("\n=== searchParametricDatasheetRag (full) ===");
const clientConfig = getClientConfig("rochester-electronics");
const out = await searchParametricDatasheetRag(userQuery, clientConfig, { messages: [] });
console.log("validationSummary", out.validationSummary);
console.log("searchResults count", out.searchResults.length);
for (const r of out.searchResults.slice(0, 6)) {
  console.log(`  title=${r.title} tier=${r.parametricValidation?.tier} url=${(r.url || "").slice(0, 60)}`);
}

process.exit(0);

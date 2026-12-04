/**
 * Smoke-test Rochester commerce retrieval across question archetypes.
 * Usage: node scripts/test-parametric-queries.mjs
 * Optional: node scripts/test-parametric-queries.mjs --file my-queries.txt
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planRochesterCommerceSearch, isRochesterCatalogDiscoveryTurn } from "../server/commerce/rochesterCommerceIntent.js";
import { fetchRochesterCommerceSearchResults, resetRochesterCatalogCache } from "../server/catalog/rochesterCatalog.js";
import { isRochesterProductListTurn } from "../server/answer/rochesterDeterministicAnswers.js";
import { getClientConfig } from "../../server/clientConfig.js";
import { snippetField } from "../server/catalog/rochesterCatalogFilters.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_QUERIES = [
  "Find a MOSFET for switching a 24 V load from a 3.3 V microcontroller.",
  "Find a 3.3 V linear regulator that can supply at least 500 mA from a 5 V input.",
  "Show 5 op-amps in SOIC package from Rochester.",
  "Find a low-power MCU with built-in BLE.",
  "NE555DR stock and package",
  "Find 3 in-stock battery management ICs under $8",
  "Find 5 voltage supervisors in stock",
  "Compare TLV1117-50 vs LP2985-50",
  "What is TLS 360?",
  "Find a 5 V LDO in SOT-23 surface mount",
  "Suggest an N-channel MOSFET for 12 V automotive load",
  "Find SRAM memory 512K x 8",
];

function loadQueries() {
  const fileArg = process.argv.indexOf("--file");
  if (fileArg >= 0 && process.argv[fileArg + 1]) {
    const p = path.resolve(process.argv[fileArg + 1]);
    return fs
      .readFileSync(p, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  }
  return DEFAULT_QUERIES;
}

const cfg = getClientConfig("rochester-electronics");
const queries = loadQueries();
const results = [];

for (const q of queries) {
  resetRochesterCatalogCache();
  const plan = planRochesterCommerceSearch(q);
  const t0 = Date.now();
  let rows = [];
  let err = "";
  try {
    rows = await fetchRochesterCommerceSearchResults({
      query: q,
      clientConfig: cfg,
      maxResults: 5,
    });
  } catch (e) {
    err = String(e.message || e);
  }
  const ms = Date.now() - t0;
  const cat = rows.filter((r) => r.sourceType === "catalog");
  const parts = cat
    .slice(0, 3)
    .map((r) => snippetField(r.snippet, "Manufacturer OPN") || r.title)
    .filter(Boolean);
  const row = {
    query: q,
    discovery: isRochesterCatalogDiscoveryTurn(q),
    deterministicTable: isRochesterProductListTurn(q),
    taxonomy: plan.taxonomyId || "",
    searchTerms: (plan.searchTerms || []).slice(0, 5),
    catalogRows: cat.length,
    ms,
    samples: parts,
    error: err,
  };
  results.push(row);
  const ok = cat.length > 0 ? "OK" : err ? "ERR" : "EMPTY";
  console.log(`[${ok}] ${ms}ms rows=${cat.length} | ${q.slice(0, 64)}${q.length > 64 ? "…" : ""}`);
  if (parts.length) console.log(`       → ${parts.join(", ")}`);
  if (err) console.log(`       ! ${err}`);
}

const empty = results.filter((r) => !r.catalogRows && !r.error);
console.log("\n--- Summary ---");
console.log(`Total: ${results.length} | With catalogue rows: ${results.length - empty.length} | Empty: ${empty.length}`);
if (empty.length) {
  console.log("Empty queries:");
  for (const r of empty) console.log(`  - ${r.query}`);
}

const outPath = path.join(__dirname, "..", "data", "parametric-query-smoke.json");
try {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  console.log(`Wrote ${outPath}`);
} catch {
  // data/ may be gitignored
}

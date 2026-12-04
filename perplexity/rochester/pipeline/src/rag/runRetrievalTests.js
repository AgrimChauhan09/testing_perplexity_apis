import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import "./loadEnv.js";
import { retrieveFormatted } from "./retrieve.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QUERIES_PATH = path.join(__dirname, "..", "..", "data", "rag_test_queries.json");
const OUT_PATH = path.join(__dirname, "..", "..", "output", "rag", "retrieval_test_results.json");

async function main() {
  const queries = JSON.parse(await fs.readFile(QUERIES_PATH, "utf8"));
  const topK = Number(process.env.RAG_TOP_K || 5);
  const report = {
    ranAt: new Date().toISOString(),
    topK,
    queries: [],
  };

  for (const q of queries) {
    const result = await retrieveFormatted(q.query, { topK });
    const top = result.results[0];
    const productHit =
      result.results.some(
        (r) =>
          r.product &&
          String(r.product).toUpperCase().includes(String(q.expectedProduct).toUpperCase().slice(0, 6))
      ) || false;

    report.queries.push({
      id: q.id,
      query: q.query,
      expectedProduct: q.expectedProduct,
      topProduct: top?.product || null,
      topSection: top?.section || null,
      topPage: top?.page || null,
      topSimilarity: top?.similarity ?? null,
      productInTopK: productHit,
      preview: top?.text?.slice(0, 240) || null,
    });
    console.log(`[${q.id}] sim=${top?.similarity?.toFixed(3) ?? "n/a"} product=${top?.product}`);
  }

  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  await fs.writeFile(OUT_PATH, JSON.stringify(report, null, 2));
  console.log("\nWrote", OUT_PATH);
}

main().catch((err) => {
  console.error("[rag:test-retrieval] failed", err);
  process.exitCode = 1;
});

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import "./loadEnv.js";
import { runRetrievalPipeline } from "./retrieval/pipeline.js";
import { buildRetrievalDebugReport } from "./retrieval/debugReport.js";
import { textMentionsPart } from "./partNumbers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const QUERIES_PATH = path.join(__dirname, "..", "..", "data", "rag_eval_queries.json");
const OUT_PATH = path.join(__dirname, "..", "..", "output", "rag", "eval_retrieval_report.json");

function relevanceLabel(query, hit, expectedProduct) {
  if (!hit) return "none";
  if (expectedProduct && hit.product && textMentionsPart(hit.product, expectedProduct)) {
    return "product_match";
  }
  if (expectedProduct && textMentionsPart(hit.text, expectedProduct)) return "text_match";
  if (!expectedProduct) return "n/a";
  return "weak";
}

async function main() {
  const queries = JSON.parse(await fs.readFile(QUERIES_PATH, "utf8"));
  const report = {
    ranAt: new Date().toISOString(),
    corpusNote: "7826 chunks / Chroma rochester_datasheets_poc — no re-ingest",
    queries: [],
  };

  for (const q of queries) {
    const queryText = q.contextQuery ? `${q.contextQuery} ${q.query}` : q.query;
    const pack = await runRetrievalPipeline(queryText, { debug: false });
    const top = pack.results[0];
    const debug = buildRetrievalDebugReport(pack);

    report.queries.push({
      id: q.id,
      category: q.category,
      query: q.query,
      contextQuery: q.contextQuery || null,
      expectedInformation: q.expectedInformation,
      route: pack.route,
      requestedPart: pack.requestedPart,
      retrievalRelevance: relevanceLabel(q.query, top, q.expectedProduct),
      topChunk: top
        ? {
            chunkId: top.chunkId,
            product: top.product,
            section: top.section,
            page: top.page,
            rerankScore: top.rerankScore,
          }
        : null,
      retrieved_chunks: pack.results.map((h) => h.chunkId),
      reranker_results: debug.rerankedResults,
      vector_top: debug.vectorResults.slice(0, 5),
      bm25_top: debug.bm25Results.slice(0, 5),
      rrf_top: debug.rrfResults.slice(0, 5),
      final_answer: null,
    });
    console.log(`[${q.id}] route=${pack.route} rel=${report.queries.at(-1).retrievalRelevance} top=${top?.product}`);
  }

  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  await fs.writeFile(OUT_PATH, JSON.stringify(report, null, 2));
  console.log("\nWrote", OUT_PATH);
}

main().catch((err) => {
  console.error("[rag:eval]", err);
  process.exitCode = 1;
});

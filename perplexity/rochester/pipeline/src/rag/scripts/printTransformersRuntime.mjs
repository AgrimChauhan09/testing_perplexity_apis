/**
 * Print Transformers.js + ORT resolution and smoke both pipelines via transformersShared.
 * cd rochester-product-discovery && node src/rag/scripts/printTransformersRuntime.mjs
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getTransformersPipeline, loadTransformersJs } from "../transformersShared.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const discoveryRoot = path.resolve(here, "../../..");
const require = createRequire(path.join(discoveryRoot, "package.json"));

function pkgVersion(name) {
  try {
    const p = require.resolve(`${name}/package.json`, { paths: [discoveryRoot] });
    return JSON.parse(require("fs").readFileSync(p, "utf8")).version;
  } catch {
    return "(not resolved)";
  }
}

console.log("=== npm resolution (from discovery node_modules) ===");
console.log("@huggingface/transformers", pkgVersion("@huggingface/transformers"));
console.log("onnxruntime-node", pkgVersion("onnxruntime-node"));
console.log("onnxruntime-common", pkgVersion("onnxruntime-common"));
console.log("Note: @xenova/transformers is NOT installed — use Xenova/* model IDs on @huggingface/transformers.\n");

await loadTransformersJs(process.env);
const embedModel = process.env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
const rerankModel = process.env.RAG_RERANKER_MODEL || "Xenova/bge-reranker-base";

const t0 = Date.now();
const embedPipe = await getTransformersPipeline("feature-extraction", embedModel, {}, process.env);
const v = await embedPipe("test", { pooling: "mean", normalize: true });
console.log(`MiniLM: dims=${v?.data?.length ?? 0} (expect 384), ms=${Date.now() - t0}`);

const useBge =
  ["1", "true", "yes"].includes(String(process.env.RAG_RERANKER_USE_BGE ?? "").toLowerCase()) ||
  ["1", "true", "yes"].includes(String(process.env.RAG_RERANKER_USE_HF ?? "").toLowerCase());

if (useBge) {
  const t1 = Date.now();
  const rerankPipe = await getTransformersPipeline(
    "text-classification",
    rerankModel,
    { quantized: true },
    process.env
  );
  const out = await rerankPipe("TPS77533 dropout", {
    text_pair: "TPS77533 dropout voltage table",
    top_k: 1,
  });
  const score = out?.score ?? out?.[0]?.score;
  console.log(`BGE: sample score=${score}, ms=${Date.now() - t1}`);
} else {
  console.log("BGE: skipped (RAG_RERANKER_USE_BGE not true)");
}

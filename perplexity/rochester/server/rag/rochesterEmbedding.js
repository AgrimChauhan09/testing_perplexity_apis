/**
 * Rochester query embeddings (MiniLM, 384-d) for the Chroma datasheet RAG and the
 * site index. The Transformers.js pipeline is cached in transformersShared.js, so the
 * main server and this module share ONE model instance.
 */
import { logProcessMemory } from "../../../server/memoryDiagnostics.js";
import { getTransformersPipeline } from "../../pipeline/src/rag/transformersShared.js";

let pipelinePromise = null;

function embeddingPipeline() {
  if (!pipelinePromise) {
    const model = process.env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
    pipelinePromise = (async () => {
      logProcessMemory("before MiniLM load (rochester)", { model });
      const pipe = await getTransformersPipeline(
        "feature-extraction",
        model,
        {
          session_options: {
            intraOpNumThreads: 1,
            interOpNumThreads: 1,
            enableCpuMemArena: false,
            enableMemPattern: false,
          },
        },
        process.env
      );
      logProcessMemory("after MiniLM load (rochester)", { model });
      return pipe;
    })().catch((err) => {
      pipelinePromise = null;
      throw err;
    });
  }
  return pipelinePromise;
}

export async function getEmbedding(text) {
  const safeText = (text || "").trim() || "empty query";
  const pipe = await embeddingPipeline();
  const output = await pipe(safeText, { pooling: "mean", normalize: true });
  const embedding = Array.from(output.data);
  if (embedding.length !== 384) {
    throw new Error(`[Rochester embedding] expected 384 dimensions, got ${embedding.length}`);
  }
  return embedding;
}

/**
 * SEI / Stackpole company module: the only entry point the platform (perplexity/server) uses.
 * Registered in server/companies.js for client_id "sei-electronics".
 */
import fs from "node:fs";
import { RAG_PROFILES } from "./config/ragProfile.js";

export const CLIENT_ID = "sei-electronics";
export { handleSeiChat as handleChat } from "./chat/seiChatHandler.js";

const off = (v) => /^(0|false|off|no)$/i.test(String(v ?? "").trim());

/**
 * Startup warm-up (called once by server/index.js after listen):
 * - document index from Milvus when the crawler mapping file is not deployed (or SEI_DOC_INDEX=milvus)
 * - one real Milvus search only when SEI_MILVUS_WARMUP=1 (loads bge-small; off on the 512MB host)
 */
export async function warmUp(env = process.env) {
  const profile = RAG_PROFILES.sei;
  try {
    const { warmSeiDocumentIndex } = await import("./intent/seiConversation.js");
    const force = /^milvus$/i.test(String(env.SEI_DOC_INDEX || "").trim());
    let hasMapping = false;
    try {
      hasMapping = fs.statSync(profile.mappingPath).isFile();
    } catch {}
    if (force || !hasMapping) await warmSeiDocumentIndex(profile);
  } catch (err) {
    console.warn("[SEI doc index] warm-up failed:", err?.message || err);
  }
  // bge-small on top of the in-memory document indexes OOM'd the 512MB Render instance.
  if (off(env.SEI_MILVUS_WARMUP ?? "0")) return;
  const t0 = Date.now();
  try {
    const { searchSeiDatasheetsMilvus } = await import("./rag/seiMilvusRag.js");
    const out = await searchSeiDatasheetsMilvus("RMCF0603 power rating", { topK: 2, timeoutMs: 120_000 });
    console.log(`[SEI RAG] warm-up done in ${Date.now() - t0} ms (${out?.rows?.length || 0} rows${out?.error ? `, ${out.error}` : ""})`);
  } catch (err) {
    console.warn("[SEI RAG] warm-up failed:", err?.message || err);
  }
}

/**
 * Littelfuse company module: the only entry point the platform (perplexity/server) uses.
 * Registered in server/companies.js for client_id "litt_0259c6c4".
 */
import fs from "node:fs";
import { RAG_PROFILES } from "./config/ragProfile.js";

export const CLIENT_ID = "litt_0259c6c4";
export { handleLittelfuseChat as handleChat } from "./chat/lfChatHandler.js";

/**
 * Startup warm-up (called once by server/index.js after listen):
 * - document index from Milvus when the crawler mapping file is not deployed (or LF_DOC_INDEX=milvus)
 */
export async function warmUp(env = process.env) {
  const profile = RAG_PROFILES.littelfuse;
  try {
    const { warmLfDocumentIndex } = await import("./intent/lfConversation.js");
    const force = /^milvus$/i.test(String(env.LITTELFUSE_DOC_INDEX || "").trim());
    let hasMapping = false;
    try {
      hasMapping = fs.statSync(profile.mappingPath).isFile();
    } catch {}
    if (force || !hasMapping) await warmLfDocumentIndex(profile);
  } catch (err) {
    console.warn("[Littelfuse doc index] warm-up failed:", err?.message || err);
  }
}

/**
 * Threads saved earlier still hold web.archive.org / dead littelfuse.com /media links:
 * show them with live littelfuse.com links only (as new answers are).
 */
export async function rewriteSessionMessages(sessions) {
  const { rewriteLittelfuseLinks, liveLittelfuseUrl } = await import("./rag/lfUrls.js");
  for (const s of sessions) {
    if (!Array.isArray(s?.messages)) continue;
    s.messages = s.messages.map((m) => {
      if (!m || typeof m !== "object") return m;
      const sources = Array.isArray(m.sources)
        ? m.sources
            .map((src) => (typeof src === "string" ? liveLittelfuseUrl(src) : src && src.url ? { ...src, url: liveLittelfuseUrl(src.url) } : src))
            .filter((src) => (typeof src === "string" ? src : src?.url))
        : m.sources;
      return { ...m, ...(typeof m.answer === "string" ? { answer: rewriteLittelfuseLinks(m.answer) } : {}), ...(sources ? { sources } : {}) };
    });
  }
  return sessions;
}

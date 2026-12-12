/**
 * Advanced Energy company module: the only entry point the platform (perplexity/server) uses.
 * Registered in server/companies.js for client_id "advanced-energy".
 */
import fs from "node:fs";
import { RAG_PROFILES } from "./config/ragProfile.js";

export const CLIENT_ID = "advanced-energy";
export { handleAdvancedEnergyChat as handleChat } from "./chat/aeChatHandler.js";
export { registerAeConversationHistoryRoutes as registerRoutes } from "./routes/aeConversationHistoryRoutes.js";

const off = (v) => /^(0|false|off|no)$/i.test(String(v ?? "").trim());

/**
 * Startup warm-up (called once by server/index.js after listen):
 * - document index from Milvus when the crawler mapping file is not deployed (or AE_DOC_INDEX=milvus)
 * - one real Milvus search only when AE_MILVUS_WARMUP=1 (loads bge-small; off on the 512MB host)
 */
export async function warmUp(env = process.env) {
  const profile = RAG_PROFILES.ae;
  try {
    const { warmAeDocumentIndex } = await import("./intent/aeConversation.js");
    const force = /^milvus$/i.test(String(env.AE_DOC_INDEX || "").trim());
    let hasMapping = false;
    try {
      hasMapping = fs.statSync(profile.mappingPath).isFile();
    } catch {}
    if (force || !hasMapping) await warmAeDocumentIndex(profile);
  } catch (err) {
    console.warn("[AE doc index] warm-up failed:", err?.message || err);
  }
  // bge-small on top of the in-memory document indexes OOM'd the 512MB Render instance.
  if (off(env.AE_MILVUS_WARMUP ?? "0")) return;
  const t0 = Date.now();
  try {
    const { searchAeDatasheetsMilvus } = await import("./rag/aeMilvusRag.js");
    const out = await searchAeDatasheetsMilvus("LCM300 output voltage", { topK: 2, timeoutMs: 120_000 });
    console.log(`[AE RAG] warm-up done in ${Date.now() - t0} ms (${out?.rows?.length || 0} rows${out?.error ? `, ${out.error}` : ""})`);
  } catch (err) {
    console.warn("[AE RAG] warm-up failed:", err?.message || err);
  }
}

/**
 * Market-pricing widget: AE's own stock (advancedenergy.com "Stock Check") is a robots.txt-disallowed
 * dynamic table — it is never scraped. Shown as its own row, "Not published" unless an approved AE stock
 * endpoint (AE_STOCK_ENDPOINT_TEMPLATE) returned a row. Returns a function that adds the row to the result.
 */
export async function prepareMarketRows(partNumber) {
  const { productPageFor } = await import("./rag/aeProductPages.js");
  const page = productPageFor(partNumber)?.page;
  return (result) => {
    const aeRow = (result.stock || []).find((s) => /advanced energy/i.test(s.distributor || ""));
    result.suppliers = [
      ...(result.suppliers || []),
      aeRow
        ? { supplier: "Advanced Energy (direct)", matchStatus: "Exact", mpn: aeRow.manufacturerPartNumber, stockText: aeRow.availability, unitPrice: "Not published", priceBreaks: "Not published", leadTime: "Not published", url: aeRow.url || page?.url || "" }
        : {
            supplier: "Advanced Energy (direct)",
            matchStatus: "Not published",
            note: "AE's own stock check on advancedenergy.com is not available to automated lookups — check it on the product page",
            url: page?.url || "https://www.advancedenergy.com/en-us/products/",
            variants: [],
          },
    ];
  };
}

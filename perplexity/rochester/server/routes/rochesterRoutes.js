/**
 * Rochester HTTP routes registered on the main Express app (server/index.js):
 *   GET  /api/admin/rochester/index/stats   smart-index stats (admin)
 *   POST /api/admin/rochester/index/sync    sitemap discovery + LWR refresh batch (admin)
 *   POST /api/rochester/datasheet-rag/search  datasheet RAG search (client secret)
 *   POST /api/rochester/datasheet-rag/ask     datasheet RAG answer (client secret)
 */
import { assertClientSecret, getClientConfig } from "../../../server/clientConfig.js";
import { getRochesterIndexStats, runRochesterIndexMaintenance } from "../catalog/rochesterIndexMaintenance.js";

/** @param {import("express").Express} app */
export function registerRochesterRoutes(app, { adminAuthMiddleware, usageTurnMiddleware }) {
  /** Rochester smart index: sitemap discovery (incremental) + optional LWR refresh batch. */
  app.get("/api/admin/rochester/index/stats", adminAuthMiddleware, async (req, res) => {
    try {
      return res.json(await getRochesterIndexStats());
    } catch (err) {
      console.error("Rochester index stats error:", err);
      return res.status(500).json({ error: "Failed to read Rochester index stats" });
    }
  });

  app.post("/api/admin/rochester/index/sync", adminAuthMiddleware, async (req, res) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const result = await runRochesterIndexMaintenance({
        maxSitemapUrls: Number(body.maxSitemapUrls) || 2500,
        refreshVolatilePages: Boolean(body.refreshVolatilePages),
        sampleProductIds: Array.isArray(body.sampleProductIds) ? body.sampleProductIds : [],
      });
      return res.json({ message: "Rochester index sync completed", result });
    } catch (err) {
      console.error("Rochester index sync error:", err);
      return res.status(500).json({ error: "Failed to sync Rochester index" });
    }
  });

  /** Rochester datasheet RAG — Postman / API testing (same Chroma DB + Xenova embeddings as ingest). */
  function rochesterClientSecretMiddleware(req, res, next) {
    try {
      const cfg = getClientConfig("rochester-electronics");
      const secret =
        req.headers["x-client-secret"] ||
        req.headers["x-rochester-client-secret"] ||
        req.body?.client_secret;
      assertClientSecret(cfg, secret);
      return next();
    } catch {
      return res.status(401).json({
        error: "Invalid client secret. Send header x-client-secret (ROCHESTER_CLIENT_SECRET from .env).",
      });
    }
  }

  app.post("/api/rochester/datasheet-rag/search", rochesterClientSecretMiddleware, async (req, res) => {
    try {
      const query = String(req.body?.query || "").trim();
      const topK = Number(req.body?.topK || req.body?.top_k || process.env.RAG_TOP_K || 8);
      if (!query) return res.status(400).json({ error: "query is required" });
      const { searchDatasheetRag } = await import("../rag/rochesterDatasheetRag.js");
      return res.json(await searchDatasheetRag(query, topK, { datasheet: req.body?.datasheet ?? req.body?.datasheetUrl }));
    } catch (err) {
      console.error("[rochester/datasheet-rag/search]", err);
      return res.status(500).json({ error: err.message || "Search failed" });
    }
  });

  app.post("/api/rochester/datasheet-rag/ask", rochesterClientSecretMiddleware, usageTurnMiddleware({ clientId: "rochester-electronics", app: "rochester" }), async (req, res) => {
    try {
      const query = String(req.body?.query || "").trim();
      const topK = Number(req.body?.topK || req.body?.top_k || process.env.RAG_TOP_K || 8);
      if (!query) return res.status(400).json({ error: "query is required" });
      const { answerDatasheetRagWithGroq } = await import("../rag/rochesterDatasheetRag.js");
      const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
      return res.json(
        await answerDatasheetRagWithGroq(query, topK, {
          datasheet: req.body?.datasheet ?? req.body?.datasheetUrl,
          messages,
          isFollowUp: Boolean(req.body?.isFollowUp),
          isNarrowFollowUp: Boolean(req.body?.isNarrowFollowUp),
          topicHint: req.body?.topicHint,
        })
      );
    } catch (err) {
      console.error("[rochester/datasheet-rag/ask]", err);
      return res.status(500).json({ error: err.message || "Ask failed" });
    }
  });
}

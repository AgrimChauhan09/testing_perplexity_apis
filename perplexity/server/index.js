import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { ChromaClient } from "chromadb";
import { createTicket, initTicketStore, listTickets, updateTicket } from "./ticketStore.js";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { createDirectLineMiddleware, sanitizeRelatedQuestions, CACHE_ENABLED } from "./directlineMiddleware.js";
import { vectorStore } from "./vectorStore.js";
import {
  getUserByEmail,
  getUserById,
  saveUser,
  initUserStore,
  bootstrapUserStore,
  publicUserFields,
  normalizeUserPlan,
} from "./userStore.js";
import {
  initProjectStore,
  getUserProjects,
  saveProject,
  deleteUserProject,
} from "./projectStore.js";
import { assertClientSecret, getClientChromaOptions, getClientConfig, getSeparateAdminCredentials } from "./clientConfig.js";
import {
  assembleSessionRows,
  deleteSessionDocuments,
  getAllSessionRows,
  upsertSessionDocuments,
  SESSION_PART_TYPE,
} from "./sessionDocCodec.js";
import {
  companyChromaUsersCollectionName,
  dedupeSessionTurns as dedupeCompanySessionTurns,
  deleteCompanySession,
  ensureCompanyUser,
  loadCompanySessionsFromChroma,
  normalizeCompanySessionId,
  saveCompanySession,
  verifyCompanyClientSecret,
} from "./companySessionStore.js";
import { configuredMarketProviders, getMarketAvailability } from "./marketPricingProviders.js";
import { registerDatasheetViewRoute } from "./datasheetViewRoute.js";
import {
  CompanyUserStoreUnavailable,
  companyUsersCollectionName,
  createCompanyUser,
  getCompanyUserByEmail,
  getCompanyUserById,
  deleteCompanySessionMongo,
  loadCompanySessionsMongo,
  saveCompanySessionMongo,
  touchCompanyUserLogin,
  updateCompanyUserPlan,
  usesCompanyMongoUsers,
} from "./companyUserStore.js";
import { logProcessMemory, startPeriodicMemoryLogs } from "./memoryDiagnostics.js";
import { installLlmUsageTracker } from "./usage/llmUsageTracker.js";
import { initUsageStore } from "./usage/usageStore.js";
import { usageTurnMiddleware } from "./usage/usageTurn.js";
import { registerUsageRoutes } from "./usage/usageRoutes.js";
import { registerSuperAdminRoutes } from "./usage/superAdminRoutes.js";

dotenv.config();
// Token + cost accounting for every OpenAI / Perplexity / Groq call (admin usage dashboard).
installLlmUsageTracker();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.resolve(__dirname, "../dist");
const companySitesPath = path.resolve(__dirname, "../company-sites");

const app = express();
registerDatasheetViewRoute(app);

const PORT = process.env.PORT || process.env.SERVER_PORT || 3001;

// Register health first so Render/uptime probes succeed before heavy init finishes.
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    chromaReady: Boolean(sessionsCollection),
    uptimeSeconds: process.uptime(),
  });
});

// Fail fast — never ship with hardcoded secrets
if (!process.env.JWT_SECRET || !process.env.JWT_SECRET.trim()) {
  throw new Error(
    "[Backend] JWT_SECRET is missing from .env. Set a strong secret before starting the server."
  );
}
if (!process.env.ADMIN_PASSWORD || !process.env.ADMIN_PASSWORD.trim()) {
  throw new Error(
    "[Backend] ADMIN_PASSWORD is missing from .env. Set a strong admin password before starting the server."
  );
}
if (!process.env.ADMIN_EMAIL || !process.env.ADMIN_EMAIL.trim()) {
  throw new Error(
    "[Backend] ADMIN_EMAIL is missing from .env. Set the admin email before starting the server."
  );
}

const JWT_SECRET = process.env.JWT_SECRET.trim();

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:5174", 
  "http://127.0.0.1:5174",
  "http://localhost:3001",
  "http://127.0.0.1:3001",
];
const allowedCorsOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
const corsOrigins = allowedCorsOrigins.length > 0 ? allowedCorsOrigins : DEFAULT_CORS_ORIGINS;

app.use(
  cors({
    origin(origin, callback) {
      // Allow same-origin / non-browser requests (no Origin header)
      if (!origin || corsOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "10mb" }));
app.use(createDirectLineMiddleware(process.env));
app.use("/company-sites", express.static(companySitesPath));
app.use(express.static(distPath));

// Supplier credentials never leave the server. This endpoint powers the live
// pricing/availability widget shown alongside the AI's AE cross-reference and
// the company-site "Check Stock" table (Littelfuse).
// Short cache: page clicks must not burn the DigiKey daily API quota.
const MARKET_CACHE_MS = Number(process.env.MARKET_PRICING_CACHE_MS || 5 * 60_000);
const marketCache = new Map();
/**
 * Rochester's own live catalogue line for a part (price + stock), shown next to the
 * distributor listings in the company-site market-pricing widget.
 */
async function rochesterOwnListing(partNumber) {
  const [{ fetchRochesterCatalogProducts, fetchRochesterCatalogRowsByIds }, { partKey, profileFromCatalogProduct }] = await Promise.all([
    import("../rochester/server/catalog/rochesterCatalog.js"),
    import("../rochester/server/catalog/rochesterPartIndex.js"),
  ]);
  const clientConfig = getClientConfig("rochester-electronics");
  const products = await fetchRochesterCatalogProducts({ query: partNumber, clientConfig }).catch(() => []);
  const want = partKey(partNumber);
  const exact = products.map(profileFromCatalogProduct).filter((p) => partKey(p.mpn) === want || partKey(p.mpn).startsWith(want)).slice(0, 3);
  if (!exact.length) return [];
  const { rows } = await fetchRochesterCatalogRowsByIds({ productIds: exact.map((p) => p.productId), clientConfig });
  const pick = (s, label) => (String(s || "").match(new RegExp(`^${label}:\\s*(.+)$`, "mi")) || [])[1]?.trim() || "";
  return rows
    .filter((r) => r.sourceType === "catalog")
    .map((r) => ({
      distributor: "Rochester Electronics",
      manufacturerPartNumber: pick(r.snippet, "Manufacturer OPN") || partNumber,
      availability: `${pick(r.snippet, "Total inventory on hand") || "0"} in stock`,
      unitPrice: pick(r.snippet, "Unit price"),
      priceTiers: pick(r.snippet, "Price tiers"),
      url: r.url,
      source: "rochester_catalog",
    }));
}

app.get("/api/market-pricing/lookup", async (req, res) => {
  // Company widgets send the whole question ("Find an equivalent for LM358DR"): use its part number.
  const { toolPartNumber } = await import("./companyTools.js");
  const rawPart = String(req.query.partNumber || req.query.query || "").trim();
  let partNumber = /\s/.test(rawPart) ? toolPartNumber(rawPart) || rawPart : rawPart;
  // A part number has letters and digits — an older widget sent "price" from
  // "show me price table of NGB250S12K" and the reply said "No live offer for price".
  if (!(/[A-Za-z]/.test(partNumber) && /\d/.test(partNumber))) {
    const fromQuery = toolPartNumber(String(req.query.query || ""));
    partNumber = fromQuery && /\d/.test(fromQuery) ? fromQuery : "";
  }
  const marketClientId = String(req.query.client_id || "").trim();
  if (!partNumber || partNumber.length > 120) {
    return res.status(400).json({ error: "A valid manufacturer part number is required." });
  }
  try {
    const key = `${marketClientId}|${partNumber.toUpperCase().replace(/\s+/g, "")}`;
    const hit = marketCache.get(key);
    if (hit && Date.now() - hit.at < MARKET_CACHE_MS) return res.json({ ...hit.result, cached: true });
    const [result, own] = await Promise.all([
      getMarketAvailability(partNumber, process.env),
      marketClientId === "rochester-electronics"
        ? rochesterOwnListing(partNumber).catch((err) => {
            console.warn("[Market pricing] Rochester catalogue lookup failed:", err?.message || err);
            return [];
          })
        : [],
    ]);
    if (marketClientId === "rochester-electronics") {
      // One Rochester row in the fixed supplier schema: the exact MPN first; a suffix variant
      // (MAX708SEUA+ next to MAX708SEUA) is labelled, never mixed in as a second unlabeled row.
      const { mpnMatch } = await import("./marketPricingProviders.js");
      const matched = own
        .map((r) => ({ ...r, matchStatus: mpnMatch(r.manufacturerPartNumber, partNumber) }))
        .filter((r) => r.matchStatus)
        .sort((a, b) => (a.matchStatus === "exact" ? 0 : 1) - (b.matchStatus === "exact" ? 0 : 1) || parseInt(b.availability) - parseInt(a.availability));
      // Main row: the EXACT requested MPN only; suffix variants (MAX708SEUA+, -G, V2.1) are
      // listed separately as "Variant — not exact requested MPN".
      const { suffixDifference } = await import("./marketPricingProviders.js");
      const toRow = (r) => ({
        supplier: "Rochester Electronics",
        mpn: r.manufacturerPartNumber,
        stock: parseInt(r.availability) || 0,
        stockText: r.availability || "Not available",
        unitPrice: r.unitPrice && !/not\s*shown/i.test(r.unitPrice) ? r.unitPrice : "Not available",
        priceBreaks: r.priceTiers || "Not available",
        leadTime: (parseInt(r.availability) || 0) > 0 ? "In stock" : "Not available",
        url: r.url,
      });
      const exactRow = matched.find((r) => r.matchStatus === "exact");
      const variantRows = matched
        .filter((r) => r.matchStatus !== "exact")
        .map((r) => ({ ...toRow(r), matchStatus: "Variant — not exact requested MPN", difference: suffixDifference(partNumber, r.manufacturerPartNumber).text }));
      const roch = exactRow
        ? { ...toRow(exactRow), matchStatus: "Exact", variants: variantRows }
        : { supplier: "Rochester Electronics", matchStatus: "No exact MPN match", variants: variantRows };
      result.suppliers = [roch, ...(result.suppliers || [])];
      result.stock = [...own, ...(result.stock || [])];
      result.enabledProviders = ["Rochester Electronics", ...(result.enabledProviders || [])];
    }
    if (marketClientId === "advanced-energy") {
      // AE's own stock (advancedenergy.com "Stock Check") is a robots.txt-disallowed
      // dynamic table — it is never scraped. Shown as its own row, "Not published" unless an
      // approved AE stock endpoint (AE_STOCK_ENDPOINT_TEMPLATE) returned a row.
      const { productPageFor } = await import("./aeProductPages.js");
      const page = productPageFor(partNumber)?.page;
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
    }
    if (!result.providerErrors?.length) {
      marketCache.set(key, { at: Date.now(), result });
      if (marketCache.size > 500) marketCache.delete(marketCache.keys().next().value);
    }
    return res.json(result);
  } catch (error) {
    console.error("[Market pricing] lookup failed:", error);
    return res.status(502).json({
      error: "Live supplier lookup could not be completed.",
      enabledProviders: configuredMarketProviders(process.env),
    });
  }
});

/** Internal routes — only callable from this machine (middleware → Express loopback). */
function localhostOnly(req, res, next) {
  const ip = req.ip || req.socket?.remoteAddress || "";
  if (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") {
    return next();
  }
  return res.status(403).json({ error: "Forbidden" });
}

let chromaClient = null;
let usersCollection = null;
let sessionsCollection = null;
let queryLogsCollection = null;

// Reusable single-instance embedding pipeline
let extractorPipeline = null;
let pipelineInitializingPromise = null;

async function getEmbeddingPipeline() {
  if (extractorPipeline) return extractorPipeline;
  if (pipelineInitializingPromise) return pipelineInitializingPromise;

  pipelineInitializingPromise = (async () => {
    const model = process.env.RAG_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
    console.log(`[Embedding] Initializing Transformers.js feature-extraction (${model})…`);
    logProcessMemory("before MiniLM load", { model });
    const { getTransformersPipeline } = await import(
      "../rochester/pipeline/src/rag/transformersShared.js"
    );
    extractorPipeline = await getTransformersPipeline("feature-extraction", model, {}, process.env);
    logProcessMemory("after MiniLM load", { model });
    console.log("[Embedding] Model pipeline initialized successfully.");
    return extractorPipeline;
  })();

  return pipelineInitializingPromise;
}

export async function getEmbedding(text) {
  const safeText = (text || "").trim() || "empty query";
  const pipe = await getEmbeddingPipeline();
  const output = await pipe(safeText, { pooling: "mean", normalize: true });
  const embedding = Array.from(output.data);

  if (!Array.isArray(embedding) || embedding.length !== 384) {
    const actualLength = Array.isArray(embedding) ? embedding.length : typeof embedding;
    throw new Error(`[ChromaDB Embedding Validation Error] Collection expecting embedding with dimension of 384, got ${actualLength}.`);
  }

  return embedding;
}

const miniLMEmbeddingFunction = {
  generate: async (texts) => {
    const results = [];
    for (const txt of texts) {
      const vec = await getEmbedding(txt);
      results.push(vec);
    }
    return results;
  },
};

async function initChroma() {
  await bootstrapUserStore();
  try {
    const apiKey = process.env.CHROMA_API_KEY;
    const tenant = process.env.CHROMA_TENANT;
    const database = process.env.CHROMA_DATABASE;

    const options = {};
    if (apiKey) {
      options.host = "api.trychroma.com";
      options.ssl = true;
      options.port = 443;
      options.headers = {
        Authorization: `Bearer ${apiKey}`,
        "x-chroma-token": apiKey,
      };
    }
    if (tenant) options.tenant = tenant;
    if (database) options.database = database;

    logProcessMemory("before Chroma AE init");
    chromaClient = new ChromaClient(options);

    usersCollection = await chromaClient.getOrCreateCollection({
      name: "ae_users",
      embeddingFunction: miniLMEmbeddingFunction,
    });
    initUserStore(usersCollection);
    sessionsCollection = await chromaClient.getOrCreateCollection({
      name: "ae_sessions",
      embeddingFunction: miniLMEmbeddingFunction,
    });
    queryLogsCollection = await chromaClient.getOrCreateCollection({
      name: "ae_query_logs",
      embeddingFunction: miniLMEmbeddingFunction,
    });
    const workspaceProjectsCollection = await chromaClient.getOrCreateCollection({
      name: "ae_projects",
      embeddingFunction: miniLMEmbeddingFunction,
    });
    initProjectStore(workspaceProjectsCollection);

    // Wire the interface layer — from this point on, searchSemanticContext
    // and indexTurnInChroma talk to Chroma through vectorStore, not directly.
    vectorStore.init(sessionsCollection);

    console.log("[Backend] Connected to ChromaDB Cloud successfully.");
    logProcessMemory("after Chroma AE init");
  } catch (err) {
    console.error("[Backend] Error initializing ChromaDB client (using memory fallback):", err.message);
    initUserStore(null);
    initProjectStore(null);
    // vectorStore stays in no-collection mode; memory fallback will handle searches.
    vectorStore.init(null);
  }
}

function queryLogFromChroma(id, metadata) {
  const meta = metadata || {};
  let sources = [];
  try { sources = meta.sourcesJson ? JSON.parse(meta.sourcesJson) : []; } catch (e) { }
  return {
    id,
    query: meta.query || "",
    sessionId: meta.sessionId || "guest_session",
    userId: meta.userId || "guest",
    fromCache: Boolean(meta.fromCache),
    similarityScore: meta.similarityScore != null ? Number(meta.similarityScore) : 0,
    responseTimeMs: meta.responseTimeMs != null ? Number(meta.responseTimeMs) : 0,
    timestamp: meta.timestamp != null ? Number(meta.timestamp) : Date.now(),
    sources,
    answer: meta.answer || "",
  };
}

// Clients with their own admin portal keep logs apart from Advanced Energy (own Chroma DB when configured).
const companyQueryLogStores = new Map();

function companyQueryLogStore(clientId) {
  if (!companyQueryLogStores.has(clientId)) {
    companyQueryLogStores.set(clientId, { logs: [], collection: null, sessions: null, users: null });
  }
  return companyQueryLogStores.get(clientId);
}

/**
 * Chroma options for a separate-admin client: its own DB (CHROMA_*_<SUFFIX>) when configured,
 * else the main Chroma DB (CHROMA_API_KEY/TENANT/DATABASE) with the client's own
 * chromaSessions / chromaQueryLogs collection names (Littelfuse, Miller, SEI).
 */
function companyChromaConfig(clientId) {
  const own = getClientChromaOptions(clientId);
  if (own) return { ...own, sharedDb: false };
  const apiKey = process.env.CHROMA_API_KEY;
  if (!apiKey) return null;
  let config;
  try {
    config = getClientConfig(clientId);
  } catch {
    return null;
  }
  if (!config.chromaSessions || !config.chromaQueryLogs) return null;
  return {
    host: "api.trychroma.com",
    apiKey,
    tenant: process.env.CHROMA_TENANT || undefined,
    database: process.env.CHROMA_DATABASE || undefined,
    queryLogsCollection: config.chromaQueryLogs,
    sessionsCollection: config.chromaSessions,
    sharedDb: true,
  };
}

async function initCompanyChroma(clientId) {
  const opts = companyChromaConfig(clientId);
  if (!opts) {
    console.warn(`[Backend] ${clientId} has no Chroma config — chat sessions will not be saved.`);
    return;
  }
  const store = companyQueryLogStore(clientId);
  try {
    const client = new ChromaClient({
      host: opts.host,
      ssl: true,
      port: 443,
      headers: { Authorization: `Bearer ${opts.apiKey}`, "x-chroma-token": opts.apiKey },
      ...(opts.tenant ? { tenant: opts.tenant } : {}),
      ...(opts.database ? { database: opts.database } : {}),
    });
    store.collection = await client.getOrCreateCollection({
      name: opts.queryLogsCollection,
      embeddingFunction: miniLMEmbeddingFunction,
    });
    store.sessions = await client.getOrCreateCollection({
      name: opts.sessionsCollection,
      embeddingFunction: miniLMEmbeddingFunction,
    });
    // Shared main DB: users stay on the shared store / Mongo, no <client>_users collection.
    const usersName = opts.sharedDb ? null : companyChromaUsersCollectionName(clientId);
    if (usersName) {
      store.users = await client.getOrCreateCollection({
        name: usersName,
        embeddingFunction: miniLMEmbeddingFunction,
      });
    }
    const res = await store.collection.get({ limit: 300 });
    const logs = (res?.ids || []).map((id, i) => queryLogFromChroma(id, res.metadatas?.[i]));
    logs.sort((a, b) => b.timestamp - a.timestamp);
    store.logs = logs.slice(0, 500);
    console.log(
      `[Backend] ${clientId} Chroma connected (${opts.database || "default db"}): ` +
      `${opts.queryLogsCollection} (${store.logs.length} logs), ${opts.sessionsCollection}` +
      `${store.users ? `, ${usersName}` : ""}.`
    );
    logProcessMemory(`after Chroma ${clientId} init`, { logs: store.logs.length });
  } catch (err) {
    store.collection = null;
    store.sessions = null;
    store.users = null;
    console.error(`[Backend] ${clientId} Chroma init failed (memory only):`, err.message);
  }
}

// Load persisted query logs and QA turns from ChromaDB Cloud into the in-memory
// caches so the admin portal and semantic cache survive Render restarts/sleeps.
async function hydrateFromChroma() {
  if (queryLogsCollection) {
    try {
      const res = await queryLogsCollection.get({ limit: 300 });
      if (res && res.ids && res.ids.length > 0) {
        const logs = res.ids.map((id, i) => queryLogFromChroma(id, res.metadatas[i]));
        logs.sort((a, b) => b.timestamp - a.timestamp);
        inMemoryQueryLogs.length = 0;
        inMemoryQueryLogs.push(...logs.slice(0, 500));
        console.log(`[Backend] Hydrated ${inMemoryQueryLogs.length} query logs from ChromaDB (ae_query_logs).`);
      }
    } catch (e) {
      console.warn("[Backend] Hydrate query logs warning:", e.message);
    }
  }

  if (sessionsCollection) {
    try {
      const res = await sessionsCollection.get({ where: { type: "qa_turn" } });
      if (res && res.ids && res.ids.length > 0) {
        const turns = res.ids.map((id, i) => {
          const meta = res.metadatas[i] || {};
          let sources = [];
          try { sources = meta.sourcesJson ? JSON.parse(meta.sourcesJson) : []; } catch (e) { }
          let relatedQuestions = [];
          try { relatedQuestions = meta.relatedQuestionsJson ? JSON.parse(meta.relatedQuestionsJson) : []; } catch (e) { }
          let entities = [];
          try { entities = meta.entitiesJson ? JSON.parse(meta.entitiesJson) : []; } catch (e) { }
          return {
            id,
            sessionId: meta.sessionId || "global",
            userId: meta.userId || "guest",
            query: meta.storedQuery || "",
            answer: meta.storedAnswer || "",
            sources,
            relatedQuestions: sanitizeRelatedQuestions(relatedQuestions),
            entities,
            createdAt: meta.createdAt ? Number(meta.createdAt) : Date.now(),
          };
        });
        turns.sort((a, b) => b.createdAt - a.createdAt);
        inMemoryQATurns.length = 0;
        inMemoryQATurns.push(...turns.slice(0, 100));
        console.log(`[Backend] Hydrated ${inMemoryQATurns.length} QA turns from ChromaDB (ae_sessions/qa_turn).`);
      }
    } catch (e) {
      console.warn("[Backend] Hydrate QA turns warning:", e.message);
    }
  }
  logProcessMemory("after hydrateFromChroma");
}

/** clientId is set for company accounts (Miller, SEI …) so a token only works on its own site. */
function signUserToken(user, clientId = "") {
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      firstName: user.firstName || "",
      lastName: user.lastName || "",
      plan: normalizeUserPlan(user.plan),
      ...(clientId ? { clientId } : {}),
    },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

function requestClientId(req) {
  return String(req.body?.client_id || req.body?.clientId || req.query?.client_id || req.query?.clientId || "").trim();
}

/**
 * Company sites with their own Mongo accounts only accept tokens issued for
 * that site (a Miller token cannot read / write SEI sessions and vice versa).
 */
function companyTokenMismatch(req, clientId) {
  if (!usesCompanyMongoUsers(clientId)) return false;
  return String(req.user?.clientId || "") !== clientId;
}

function companyAuthError(res, err, fallback) {
  if (err instanceof CompanyUserStoreUnavailable) return res.status(503).json({ error: err.message });
  console.error(fallback, err);
  return res.status(500).json({ error: fallback });
}

/**
 * First sign-in on a company site after the switch to per-company Mongo
 * accounts: an account created there earlier lives in the shared store. Move
 * it (same id, so its chat history stays) when the password matches AND the
 * company's Chroma users collection shows it belongs to this site.
 *
 * Littelfuse always signed in against the shared store (it had no users
 * collection of its own), so a matching shared account moves on password alone.
 */
const SHARED_STORE_ACCOUNT_CLIENTS = new Set(["litt_0259c6c4"]);

async function migrateLegacyCompanyUser(clientId, email, password) {
  const legacy = await getUserByEmail(email);
  if (!legacy?.passwordHash) return null;
  if (!(await bcrypt.compare(password, legacy.passwordHash))) return null;
  if (!SHARED_STORE_ACCOUNT_CLIENTS.has(clientId)) {
    const store = companyQueryLogStore(clientId);
    if (!store?.users) return null;
    try {
      const hit = await store.users.get({ ids: [legacy.id] });
      if (!hit?.ids?.length) return null;
    } catch {
      return null;
    }
  }
  const created = await createCompanyUser(clientId, { ...legacy, migratedFrom: "shared_user_store" });
  if (created.user) console.log(`[companyUsers] migrated ${legacy.id} into ${companyUsersCollectionName(clientId)}`);
  return created.user || (await getCompanyUserByEmail(clientId, email));
}

// Fallback in-memory storage if ChromaDB cloud credentials fail
const inMemorySessions = new Map();

export async function getUserSessions(userId) {
  if (sessionsCollection) {
    try {
      const res = await getAllSessionRows(sessionsCollection, { userId: userId });
      if (res && res.ids && res.ids.length > 0) {
        // Threads longer than one Chroma document are stored as a main row +
        // user_session_part rows (sessionDocCodec); join them back losslessly.
        const assembled = assembleSessionRows(res, {
          isMainRow: (meta) => meta.type !== "qa_turn" && meta.type !== SESSION_PART_TYPE,
        });
        const items = [...assembled.values()].map(({ id, meta, messages: rowMessages }) => {
          let messages = rowMessages;
          if (typeof meta.messagesJson === "string") {
            try {
              messages = JSON.parse(meta.messagesJson);
            } catch (e) {
              messages = rowMessages;
            }
          }
          const projectId = meta.projectId && meta.projectId !== "" ? meta.projectId : undefined;
          return {
            id,
            userId: meta.userId || userId,
            title: meta.title || "Untitled project",
            createdAt: meta.createdAt ? Number(meta.createdAt) : Date.now(),
            pinned: meta.pinned === true || meta.pinned === "true",
            ...(projectId ? { projectId } : {}),
            messages,
          };
        }).filter(Boolean);
        items.sort((a, b) => b.createdAt - a.createdAt);
        return items;
      }
    } catch (e) {
      console.warn("[Backend] Chroma query sessions warning:", e.message);
    }
  }
  const userMap = inMemorySessions.get(userId) || new Map();
  const items = Array.from(userMap.values());
  items.sort((a, b) => b.createdAt - a.createdAt);
  return items;
}

export async function saveSession(userId, sessionData) {
  const sessionId = sessionData.id || `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const title = sessionData.title || "Untitled project";
  const createdAt = sessionData.createdAt || Date.now();
  const messages = sessionData.messages || [];

  const pinned = Boolean(sessionData.pinned);
  const projectId = sessionData.projectId ? String(sessionData.projectId) : "";
  const formattedSession = {
    id: sessionId,
    userId,
    title,
    createdAt,
    pinned,
    messages,
    ...(projectId ? { projectId } : {}),
  };

  let userMap = inMemorySessions.get(userId);
  if (!userMap) {
    userMap = new Map();
    inMemorySessions.set(userId, userMap);
  }
  userMap.set(sessionId, formattedSession);

  if (sessionsCollection) {
    try {
      const sessionText = `${title}\n${JSON.stringify(messages).substring(0, 1000)}`;
      const sessionEmbedding = await getEmbedding(sessionText);
      if (!Array.isArray(sessionEmbedding) || sessionEmbedding.length !== 384) {
        throw new Error(`[ChromaDB Validation Error] Expected 384 dimensions, got ${sessionEmbedding ? sessionEmbedding.length : 0}`);
      }
      // Lossless: long threads span several rows instead of truncating answers.
      const { partCount } = await upsertSessionDocuments(sessionsCollection, {
        sessionId,
        userId,
        embedding: sessionEmbedding,
        messages,
        mainMetadata: {
          type: "user_session",
          userId: userId,
          title: title.substring(0, 200),
          createdAt: String(createdAt),
          pinned: pinned ? "true" : "false",
          projectId,
        },
      });
      console.log(`[Backend] Saved session ${sessionId} to ChromaDB successfully (${partCount} part${partCount === 1 ? "" : "s"}).`);
    } catch (e) {
      console.error("[Backend] Chroma upsert session error:", e.message);
    }
  }

  return formattedSession;
}

async function deleteUserSession(userId, sessionId) {
  const userMap = inMemorySessions.get(userId);
  if (userMap) {
    userMap.delete(sessionId);
  }
  if (sessionsCollection) {
    try {
      await deleteSessionDocuments(sessionsCollection, sessionId);
    } catch (e) {
      console.error("[Backend] Chroma delete session error:", e.message);
    }
  }
}

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized: Missing or invalid token" });
  }
  const token = authHeader.split(" ")[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: "Unauthorized: Invalid or expired token" });
  }
}

// Public support-chat sessions are deliberately short-lived and contain no
// credentials. A ticket itself is persisted in MongoDB only after the visitor
// provides an issue description plus a contact email.
const publicSupportSessions = new Map();
const SUPPORT_ESCALATION_PATTERN = /\b(order|delay|delayed|technical|support|help|complaint|complain|broken|fault|return|refund|ticket|human|agent)\b/i;

function sendSupportSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function cleanupPublicSupportSessions() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, session] of publicSupportSessions) {
    if (session.updatedAt < cutoff) publicSupportSessions.delete(id);
  }
}

function supportReply(session, text) {
  const message = String(text || "").trim();
  if (session.stage === "collecting_details") {
    const email = message.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] || "";
    const description = message.replace(email, "").replace(/^\s*[|,:-]\s*/, "").trim();
    return { email, description };
  }
  if (SUPPORT_ESCALATION_PATTERN.test(message)) {
    session.stage = "collecting_details";
    session.subject = message.slice(0, 160);
    return null;
  }
  return "I can help with Advanced Energy products, documentation, orders, and technical support. If you need a human agent, describe the issue and I will create a support ticket for you.";
}

app.post("/api/public/conversation/start", (req, res) => {
  cleanupPublicSupportSessions();
  const sessionId = `support_${crypto.randomUUID()}`;
  publicSupportSessions.set(sessionId, { stage: "ready", subject: "Support request", updatedAt: Date.now() });
  return res.json({
    session_id: sessionId,
    greeting: "Hi — I’m the Advanced Energy support assistant. Tell me what you need help with. If I can’t resolve it, I’ll create a ticket for our support team.",
  });
});

app.post("/api/public/conversation/ask", async (req, res) => {
  const sessionId = String(req.body?.session_id || "");
  const message = String(req.body?.message || "").trim();
  const session = publicSupportSessions.get(sessionId);
  if (!session || !message) return res.status(400).json({ error: "A valid support session and message are required." });

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  session.updatedAt = Date.now();

  try {
    const details = supportReply(session, message);
    if (details && session.stage === "collecting_details") {
      if (!details.email || details.description.length < 10) {
        sendSupportSse(res, { type: "message", text: "To raise the ticket, please reply with your email and a short issue description. Example: `name@company.com | Order SO-123 is delayed by two weeks`" });
      } else {
        const ticket = await createTicket({
          subject: session.subject,
          description: details.description,
          contactEmail: details.email,
          source: "chat_widget",
        });
        session.stage = "ready";
        sendSupportSse(res, { type: "message", text: `Your support ticket **${ticket.ticketId}** has been created with status **Open**. Our team will contact you at ${ticket.contactEmail}.` });
      }
    } else if (!details) {
      sendSupportSse(res, { type: "message", text: "I’ll raise this with our support team. Please reply with your email and a short issue description in this format: `name@company.com | describe the problem`." });
    } else {
      sendSupportSse(res, { type: "message", text: details });
    }
  } catch (err) {
    console.error("[support-chat] ticket workflow failed:", err);
    sendSupportSse(res, { type: "error", text: "I couldn’t create the ticket right now. Please try again shortly." });
  }
  res.write("data: [DONE]\n\n");
  return res.end();
});

app.delete("/api/public/conversation/:sessionId", (req, res) => {
  publicSupportSessions.delete(req.params.sessionId);
  return res.status(204).end();
});

app.post("/api/tickets", async (req, res) => {
  try {
    const ticket = await createTicket({ ...req.body, source: "public_api" });
    return res.status(201).json({ ticket });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.post("/api/auth/signup", async (req, res) => {
  try {
    const { email, password, firstName, lastName } = req.body || {};
    if (!email || !password || !firstName || !lastName) {
      return res.status(400).json({ error: "First name, last name, email and password are required" });
    }
    const normalizedEmail = email.toLowerCase().trim();
    if (password.length < 4) {
      return res.status(400).json({ error: "Password must be at least 4 characters long" });
    }

    const clientId = requestClientId(req);
    const companyAccounts = usesCompanyMongoUsers(clientId);

    const existingUser = companyAccounts
      ? await getCompanyUserByEmail(clientId, normalizedEmail)
      : await getUserByEmail(normalizedEmail);
    if (existingUser) {
      return res.status(400).json({ error: "User with this email already exists" });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const userId = `usr_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    let newUser = {
      id: userId,
      email: normalizedEmail,
      firstName: firstName.trim(),
      lastName: lastName.trim(),
      passwordHash,
      plan: "free",
      createdAt: Date.now(),
    };

    if (companyAccounts) {
      // Miller / SEI: own MongoDB collection (<client>_users), not the shared AE store.
      const created = await createCompanyUser(clientId, newUser);
      if (created.duplicate) {
        return res.status(400).json({ error: "User with this email already exists" });
      }
      newUser = { ...created.user, passwordHash };
    } else {
      await saveUser(newUser, getEmbedding);
    }

    if (clientId) {
      const companyStore = companyQueryLogStore(clientId);
      if (companyStore?.users) {
        await ensureCompanyUser({
          clientId,
          usersCollection: companyStore.users,
          userId: newUser.id,
          email: newUser.email,
          getEmbedding,
        });
      }
    }

    const token = signUserToken(newUser, companyAccounts ? clientId : "");

    return res.json({
      message: "Signup successful",
      token,
      user: publicUserFields(newUser),
    });
  } catch (err) {
    return companyAuthError(res, err, "Server error during signup");
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const normalizedEmail = email.toLowerCase().trim();
    const clientId = requestClientId(req);
    const companyAccounts = usesCompanyMongoUsers(clientId);
    let user = companyAccounts
      ? await getCompanyUserByEmail(clientId, normalizedEmail)
      : await getUserByEmail(normalizedEmail);
    if (!user && companyAccounts) {
      user = await migrateLegacyCompanyUser(clientId, normalizedEmail, password);
    }
    if (!user) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ error: "Invalid email or password" });
    }
    if (companyAccounts) touchCompanyUserLogin(clientId, user.id);

    if (clientId) {
      const companyStore = companyQueryLogStore(clientId);
      if (companyStore?.users) {
        await ensureCompanyUser({
          clientId,
          usersCollection: companyStore.users,
          userId: user.id,
          email: user.email,
          getEmbedding,
        });
      }
    }

    const token = signUserToken(user, companyAccounts ? clientId : "");

    return res.json({
      message: "Login successful",
      token,
      user: publicUserFields(user),
    });
  } catch (err) {
    return companyAuthError(res, err, "Server error during login");
  }
});

/** User for this request's token: the company Mongo store for company tokens, else the shared store. */
async function userForToken(reqUser) {
  const tokenClient = String(reqUser?.clientId || "");
  return usesCompanyMongoUsers(tokenClient)
    ? getCompanyUserById(tokenClient, reqUser.id)
    : getUserById(reqUser.id);
}

app.get("/api/auth/me", authMiddleware, async (req, res) => {
  try {
    // Company site asking (client_id): only its own accounts are valid there.
    const clientId = requestClientId(req);
    if (clientId && companyTokenMismatch(req, clientId)) {
      return res.status(401).json({ error: "Please sign in again for this site." });
    }
    const user = await userForToken(req.user);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }
    return res.json({ user: publicUserFields(user) });
  } catch (err) {
    return companyAuthError(res, err, "Failed to fetch user profile");
  }
});

/** Demo-only plan upgrade — no payment provider wired yet. Body: { plan: "pro" | "max" }. */
app.post("/api/billing/demo-upgrade", authMiddleware, async (req, res) => {
  try {
    const tokenClient = String(req.user?.clientId || "");
    if (usesCompanyMongoUsers(tokenClient)) {
      const requested = normalizeUserPlan(req.body?.plan);
      if (requested !== "pro" && requested !== "max") {
        return res.status(400).json({ error: 'plan must be "pro" or "max"' });
      }
      const current = await getCompanyUserById(tokenClient, req.user.id);
      if (!current) return res.status(404).json({ error: "User not found" });
      const nextPlan = normalizeUserPlan(current.plan) === "max" && requested === "pro" ? "max" : requested;
      const upgraded = await updateCompanyUserPlan(tokenClient, req.user.id, nextPlan);
      return res.json({
        message: `Upgraded to ${nextPlan === "max" ? "Max" : "Pro"} (demo mode)`,
        token: signUserToken(upgraded, tokenClient),
        user: publicUserFields(upgraded),
      });
    }
    const user = await getUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const requested = normalizeUserPlan(req.body?.plan);
    if (requested !== "pro" && requested !== "max") {
      return res.status(400).json({ error: 'plan must be "pro" or "max"' });
    }

    const current = normalizeUserPlan(user.plan);
    const nextPlan = current === "max" && requested === "pro" ? "max" : requested;

    const upgraded = await saveUser(
      {
        ...user,
        plan: nextPlan,
        planUpgradedAt: Date.now(),
      },
      getEmbedding
    );

    const token = signUserToken(upgraded);

    const label = nextPlan === "max" ? "Max" : "Pro";
    return res.json({
      message: `Upgraded to ${label} (demo mode)`,
      token,
      user: publicUserFields(upgraded),
    });
  } catch (err) {
    console.error("Demo upgrade error:", err);
    return res.status(500).json({ error: "Failed to upgrade account" });
  }
});

app.get("/api/sessions", authMiddleware, async (req, res) => {
  try {
    const sessions = await getUserSessions(req.user.id);
    return res.json({ sessions });
  } catch (err) {
    console.error("Fetch sessions error:", err);
    return res.status(500).json({ error: "Failed to fetch sessions" });
  }
});

app.post("/api/sessions/save", authMiddleware, async (req, res) => {
  try {
    const { session } = req.body || {};
    if (!session) {
      return res.status(400).json({ error: "Session data required" });
    }
    const saved = await saveSession(req.user.id, session);
    return res.json({ message: "Session saved successfully", session: saved });
  } catch (err) {
    console.error("Save session error:", err);
    return res.status(500).json({ error: "Failed to save session" });
  }
});

async function resolveCompanyStore(clientId) {
  const admin = getSeparateAdminCredentials(clientId);
  if (!admin) return null;
  return companyQueryLogStore(admin.clientId);
}

/** Rochester / white-label: one Chroma row per chat thread (messages[]), like ae_sessions. */
app.post("/api/company/sessions/save", authMiddleware, async (req, res) => {
  try {
    const clientId = String(req.body?.client_id || req.body?.clientId || "").trim();
    const { session } = req.body || {};
    if (!clientId || !session) {
      return res.status(400).json({ error: "client_id and session are required" });
    }
    if (companyTokenMismatch(req, clientId)) {
      return res.status(401).json({ error: "Please sign in again for this site." });
    }
    const store = await resolveCompanyStore(clientId);
    if (usesCompanyMongoUsers(clientId)) {
      // Miller / SEI / Littelfuse: threads live in Mongo next to the accounts,
      // so they survive restarts / deploys even when Chroma is unreachable.
      const sessionData = {
        ...session,
        id: normalizeCompanySessionId(session.id),
        messages: dedupeCompanySessionTurns(Array.isArray(session.messages) ? session.messages : []),
      };
      const saved = await saveCompanySessionMongo(clientId, req.user.id, sessionData);
      if (store?.sessions) {
        // Best-effort copy for the Chroma-based admin views; never blocks the save.
        saveCompanySession({
          clientId,
          sessionsCollection: store.sessions,
          userId: req.user.id,
          getEmbedding,
          sessionData,
        }).catch((e) => console.warn(`[${clientId}] Chroma session copy failed:`, e.message));
      }
      return res.json({ message: "Session saved", session: saved });
    }
    if (!store?.sessions) {
      return res.status(503).json({ error: "Company session storage is not configured" });
    }
    await ensureCompanyUser({
      clientId,
      usersCollection: store.users,
      userId: req.user.id,
      email: req.user.email,
      getEmbedding,
    });
    const saved = await saveCompanySession({
      clientId,
      sessionsCollection: store.sessions,
      userId: req.user.id,
      getEmbedding,
      sessionData: {
        ...session,
        id: normalizeCompanySessionId(session.id),
      },
    });
    return res.json({ message: "Session saved", session: saved });
  } catch (err) {
    if (err instanceof CompanyUserStoreUnavailable) return res.status(503).json({ error: err.message });
    console.error("Company session save error:", err);
    return res.status(500).json({ error: "Failed to save session" });
  }
});

app.delete("/api/company/sessions/:sessionId", authMiddleware, async (req, res) => {
  try {
    const clientId = String(req.query?.client_id || req.query?.clientId || "").trim();
    const sessionId = String(req.params.sessionId || "").trim();
    if (!clientId || !sessionId) {
      return res.status(400).json({ error: "client_id and sessionId are required" });
    }
    if (companyTokenMismatch(req, clientId)) {
      return res.status(401).json({ error: "Please sign in again for this site." });
    }
    const store = await resolveCompanyStore(clientId);
    if (usesCompanyMongoUsers(clientId)) {
      await deleteCompanySessionMongo(clientId, req.user.id, normalizeCompanySessionId(sessionId));
      if (store?.sessions) {
        deleteCompanySession({ clientId, sessionsCollection: store.sessions, userId: req.user.id, sessionId }).catch(() => {});
      }
      return res.json({ message: "Session deleted", id: sessionId });
    }
    if (!store?.sessions) {
      return res.status(503).json({ error: "Company session storage is not configured" });
    }
    await deleteCompanySession({
      clientId,
      sessionsCollection: store.sessions,
      userId: req.user.id,
      sessionId,
    });
    return res.json({ message: "Session deleted", id: sessionId });
  } catch (err) {
    console.error("Company session delete error:", err);
    return res.status(500).json({ error: "Failed to delete session" });
  }
});

app.get("/api/company/sessions", authMiddleware, async (req, res) => {
  try {
    const clientId = String(req.query?.client_id || req.query?.clientId || "").trim();
    if (!clientId) {
      return res.status(400).json({ error: "client_id is required" });
    }
    if (companyTokenMismatch(req, clientId)) {
      return res.status(401).json({ error: "Please sign in again for this site." });
    }
    const store = await resolveCompanyStore(clientId);
    if (usesCompanyMongoUsers(clientId)) {
      const sessions = await loadCompanySessionsMongo(clientId, req.user.id);
      if (store?.sessions) {
        // Threads saved before the Mongo switch (Chroma only) still come back.
        const have = new Set(sessions.map((s) => s.id));
        const older = await loadCompanySessionsFromChroma({
          clientId,
          sessionsCollection: store.sessions,
          userId: req.user.id,
        }).catch(() => []);
        for (const s of older) if (s?.id && !have.has(s.id)) sessions.push(s);
        sessions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      }
      // Littelfuse threads saved earlier still hold web.archive.org / dead littelfuse.com
      // /media links: show them with live littelfuse.com links only (as new answers are).
      try {
        const { ragProfileForClient } = await import("./ragProfile.js");
        if (ragProfileForClient(clientId)?.id === "littelfuse") {
          const { rewriteLittelfuseLinks, liveLittelfuseUrl } = await import("./lfUrls.js");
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
        }
      } catch (err) {
        console.warn("[company sessions] Littelfuse link cleanup skipped:", err?.message || err);
      }
      return res.json({ sessions });
    }
    if (!store?.sessions) {
      return res.json({ sessions: [] });
    }
    const sessions = await loadCompanySessionsFromChroma({
      clientId,
      sessionsCollection: store.sessions,
      userId: req.user.id,
    });
    return res.json({ sessions });
  } catch (err) {
    console.error("Company sessions fetch error:", err);
    return res.status(500).json({ error: "Failed to fetch sessions" });
  }
});

app.get("/api/workspace-projects", authMiddleware, async (req, res) => {
  try {
    const projects = await getUserProjects(req.user.id);
    return res.json({ projects });
  } catch (err) {
    console.error("Fetch workspace projects error:", err);
    return res.status(500).json({ error: "Failed to fetch projects" });
  }
});

app.post("/api/workspace-projects/save", authMiddleware, async (req, res) => {
  try {
    const { project } = req.body || {};
    if (!project) {
      return res.status(400).json({ error: "Project data required" });
    }
    const saved = await saveProject(req.user.id, project, getEmbedding);
    return res.json({ message: "Project saved successfully", project: saved });
  } catch (err) {
    console.error("Save workspace project error:", err);
    return res.status(500).json({ error: "Failed to save project" });
  }
});

app.delete("/api/workspace-projects/:id", authMiddleware, async (req, res) => {
  try {
    const projectId = req.params.id;
    await deleteUserProject(req.user.id, projectId);
    return res.json({ message: "Project deleted successfully" });
  } catch (err) {
    console.error("Delete workspace project error:", err);
    return res.status(500).json({ error: "Failed to delete project" });
  }
});

// --- Public GET: Search History by user_id ---
// Source: ae_sessions (type=user_session) → messages[] inside each session document.
// Each message has { query, answer, sources, fromCache, responseTimeMs, timestamp }.
// This works because sessions are always saved with the real userId (not "guest").
app.get("/api/search/history", async (req, res) => {
  try {
    const { user_id, limit } = req.query;
    if (!user_id || !user_id.trim()) {
      return res.status(400).json({ error: "user_id is required" });
    }

    const maxLimit = 100;
    const parsedLimit = parseInt(limit, 10);
    const take = (!isNaN(parsedLimit) && parsedLimit > 0)
      ? Math.min(parsedLimit, maxLimit)
      : 10;
 
    // Fetch all sessions for this user — messages are stored in the session document
    const sessions = await getUserSessions(user_id.trim());

    // Flatten all messages across all sessions into a single history list
    const allHistory = [];
    for (const session of sessions) {
      if (!Array.isArray(session.messages)) continue;
      for (const msg of session.messages) {
        if (!msg.query) continue;
        allHistory.push({
          id:               msg.id || `msg_${msg.timestamp || Date.now()}`,
          session_id:       session.id,
          session_title:    session.title || "Untitled project",
          query:            msg.query,
          answer:           msg.answer || "",
          from_cache:       Boolean(msg.fromCache),
          cache_layer:      msg.fromCache ? "L2_chroma" : "L3_llm",
          similarity_score: msg.similarityScore || 0,
          latency_ms:       msg.responseTimeMs || 0,
          sources:          Array.isArray(msg.sources) ? msg.sources : [],
          timestamp:        msg.timestamp || session.createdAt || 0,
        });
      }
    }

    // Sort newest first
    allHistory.sort((a, b) => b.timestamp - a.timestamp);

    return res.json({
      user_id: user_id.trim(),
      total:   allHistory.length,
      limit:   take,
      history: allHistory.slice(0, take),
    });
  } catch (err) {
    console.error("Search history error:", err);
    return res.status(500).json({ error: "Failed to fetch search history" });
  }
});

// --- Public GET: Projects (Sessions) by user_id ---
app.get("/api/projects", async (req, res) => {
  try {
    const { user_id, limit } = req.query;
    if (!user_id || !user_id.trim()) {
      return res.status(400).json({ error: "user_id is required" });
    }

    const maxLimit = 50;
    const parsedLimit = parseInt(limit, 10);
    const take = (!isNaN(parsedLimit) && parsedLimit > 0)
      ? Math.min(parsedLimit, maxLimit)
      : 5;

    const allSessions = await getUserSessions(user_id.trim());

    const projects = allSessions.slice(0, take).map((s) => ({
      id: s.id,
      title: s.title || "Untitled project",
      message_count: Array.isArray(s.messages) ? s.messages.length : 0,
      created_at: s.createdAt,
    }));

    return res.json({
      user_id: user_id.trim(),
      total: allSessions.length,
      limit: take,
      projects,
    });
  } catch (err) {
    console.error("Projects fetch error:", err);
    return res.status(500).json({ error: "Failed to fetch projects" });
  }
});

// --- Context Mining & Semantic Context Retrieval ---
// --- Query Telemetry & Admin Data Store ---
const inMemoryQueryLogs = [];

export async function logQueryMetric(data) {
  if (!data || !data.query) return;
  const entry = {
    id: `qlog_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    query: data.query.trim(),
    sessionId: data.sessionId || "guest_session",
    userId: data.userId || data.userEmail || "guest",
    fromCache: Boolean(data.fromCache),
    similarityScore: data.similarityScore ? Number(data.similarityScore) : (data.fromCache ? 0.95 : 0),
    responseTimeMs: Number(data.responseTimeMs) || (data.fromCache ? 85 : 2400),
    timestamp: data.timestamp || Date.now(),
    sources: data.sources || [],
    answer: data.answer ? data.answer.substring(0, 500) : "",
  };

  const separateAdmin = data.clientId ? getSeparateAdminCredentials(data.clientId) : null;
  const companyStore = separateAdmin ? companyQueryLogStore(separateAdmin.clientId) : null;
  const logs = companyStore ? companyStore.logs : inMemoryQueryLogs;
  const collection = companyStore ? companyStore.collection : queryLogsCollection;

  logs.unshift(entry);
  if (logs.length > 500) logs.pop();
  console.log(`[Telemetry Log]${companyStore ? ` [${separateAdmin.clientId}]` : ""} Q: "${entry.query.substring(0, 30)}" | Cache: ${entry.fromCache} | Sim: ${entry.similarityScore.toFixed(3)} | Time: ${entry.responseTimeMs}ms`);

  // Persist to ChromaDB Cloud so logs survive Render restarts/sleeps
  if (collection) {
    try {
      const logEmbedding = await getEmbedding(entry.query);
      if (!Array.isArray(logEmbedding) || logEmbedding.length !== 384) {
        throw new Error(`[ChromaDB Validation Error] Expected 384 dimensions, got ${logEmbedding ? logEmbedding.length : 0}`);
      }
      await collection.upsert({
        ids: [entry.id],
        embeddings: [logEmbedding],
        metadatas: [
          {
            type: "query_log",
            query: entry.query,
            sessionId: entry.sessionId,
            userId: entry.userId,
            fromCache: entry.fromCache,
            similarityScore: entry.similarityScore,
            responseTimeMs: entry.responseTimeMs,
            timestamp: entry.timestamp,
            sourcesJson: JSON.stringify(entry.sources),
            answer: entry.answer,
          },
        ],
        documents: [entry.query],
      });
      if (companyStore?.sessions && entry.sessionId && entry.sessionId !== "guest_session") {
        const fullAnswer = String(data.answer || "").slice(0, 12000);
        let sessionUserId = entry.userId || "guest";
        if (companyStore.users && sessionUserId !== "guest") {
          const userRecord = sessionUserId.includes("@")
            ? await getUserByEmail(sessionUserId)
            : await getUserById(sessionUserId);
          if (userRecord?.id && userRecord?.email) {
            sessionUserId = userRecord.id;
            await ensureCompanyUser({
              clientId: separateAdmin.clientId,
              usersCollection: companyStore.users,
              userId: userRecord.id,
              email: userRecord.email,
              getEmbedding,
            });
          }
        }
        // Widget / company UI already persist full threads via /api/company/sessions/save.
        // Appending the same turn from query logs duplicates sidebar history after refresh.
      }
    } catch (e) {
      console.error("[Backend] Chroma upsert query log error:", e.message);
    }
  }
}

export function getQueryLogs() {
  return inMemoryQueryLogs;
}

export function getInMemoryQATurns() {
  return inMemoryQATurns;
}

export function getSessionsCollection() {
  return sessionsCollection;
}

// --- Admin Authentication & Routes ---

function adminAuthMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized: Admin token required" });
  }
  const token = authHeader.split(" ")[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded.isAdmin) {
      return res.status(403).json({ error: "Forbidden: Admin privileges required" });
    }
    req.admin = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: "Unauthorized: Invalid admin token" });
  }
}

function aeAdminOnly(req, res, next) {
  if (req.admin?.clientId) {
    return res.status(403).json({ error: "Forbidden: Advanced Energy admin only" });
  }
  next();
}

function adminQueryLogs(req) {
  const clientId = req.admin?.clientId;
  return clientId ? companyQueryLogStore(clientId).logs : inMemoryQueryLogs;
}

app.post("/api/admin/login", async (req, res) => {
  try {
    const { email, password, clientId } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const companyAdmin = clientId ? getSeparateAdminCredentials(clientId) : null;
    const adminEmail = companyAdmin ? companyAdmin.email : process.env.ADMIN_EMAIL.trim().toLowerCase();
    const adminPassword = companyAdmin ? companyAdmin.password : process.env.ADMIN_PASSWORD;
    const normEmail = email.toLowerCase().trim();
    if (normEmail === adminEmail && password === adminPassword) {
      const claims = { email: adminEmail, isAdmin: true, role: "administrator" };
      if (companyAdmin) claims.clientId = companyAdmin.clientId;
      const token = jwt.sign(
        claims,
        JWT_SECRET,
        { expiresIn: "1d" }
      );
      return res.json({
        message: "Admin login successful",
        token,
        admin: { email: adminEmail, role: "administrator" },
      });
    }

    return res.status(401).json({ error: "Invalid admin credentials" });
  } catch (err) {
    console.error("Admin login error:", err);
    return res.status(500).json({ error: "Server error during admin login" });
  }
});

app.get("/api/admin/tickets", adminAuthMiddleware, aeAdminOnly, async (req, res) => {
  try {
    const tickets = await listTickets();
    return res.json({ tickets });
  } catch (err) {
    console.error("Fetch admin tickets error:", err);
    return res.status(500).json({ error: "Failed to fetch support tickets" });
  }
});

app.patch("/api/admin/tickets/:ticketId", adminAuthMiddleware, aeAdminOnly, async (req, res) => {
  try {
    const ticket = await updateTicket(req.params.ticketId, req.body || {}, req.admin.email);
    return res.json({ ticket });
  } catch (err) {
    const notFound = err.message === "Ticket not found.";
    return res.status(notFound ? 404 : 400).json({ error: err.message });
  }
});

app.get("/api/admin/queries", adminAuthMiddleware, async (req, res) => {
  try {
    // 1. Calculate query frequency counts across all logged queries
    const frequencyMap = new Map();
    const logs = adminQueryLogs(req);
    logs.forEach((log) => {
      const norm = (log.query || "").trim().toLowerCase();
      frequencyMap.set(norm, (frequencyMap.get(norm) || 0) + 1);
    });

    // 2. Enhance logs with repeat counts and highlight status
    const queries = logs.map((log) => {
      const norm = (log.query || "").trim().toLowerCase();
      const count = frequencyMap.get(norm) || 1;
      return {
        ...log,
        repeatCount: count,
        isRepeated: count > 1,
      };
    });

    return res.json({ queries });
  } catch (err) {
    console.error("Fetch admin queries error:", err);
    return res.status(500).json({ error: "Failed to fetch queries" });
  }
});

registerUsageRoutes(app, { adminAuthMiddleware });
// All companies in one dashboard (company-sites/super-admin.html).
registerSuperAdminRoutes(app, { jwtSecret: JWT_SECRET });

import { getCrawlerStatus, runCrawlerCycle, startPeriodicCrawler } from "./crawler.js";
import {
  getRochesterIndexStats,
  runRochesterIndexMaintenance,
} from "../rochester/server/catalog/rochesterIndexMaintenance.js";

app.get("/api/admin/stats", adminAuthMiddleware, async (req, res) => {
  try {
    const logs = adminQueryLogs(req);
    const totalQueries = logs.length;
    const cacheHits = logs.filter((q) => q.fromCache);
    const apiCalls = logs.filter((q) => !q.fromCache);

    const cacheHitCount = cacheHits.length;
    const cacheHitRate = totalQueries > 0 ? (cacheHitCount / totalQueries) * 100 : 0;

    const avgCacheTime =
      cacheHits.length > 0
        ? Math.round(cacheHits.reduce((acc, q) => acc + q.responseTimeMs, 0) / cacheHits.length)
        : 0;

    const avgApiTime =
      apiCalls.length > 0
        ? Math.round(apiCalls.reduce((acc, q) => acc + q.responseTimeMs, 0) / apiCalls.length)
        : 0;

    const speedupFactor = avgCacheTime > 0 && avgApiTime > 0 ? (avgApiTime / avgCacheTime).toFixed(1) : "N/A";

    const frequencyMap = new Map();
    logs.forEach((log) => {
      const norm = (log.query || "").trim().toLowerCase();
      frequencyMap.set(norm, (frequencyMap.get(norm) || 0) + 1);
    });
    const repeatedQueryCount = Array.from(frequencyMap.values()).filter((c) => c > 1).length;

    const crawlerStatus = getCrawlerStatus();

    return res.json({
      stats: {
        totalQueries,
        cacheHitCount,
        apiCallCount: apiCalls.length,
        cacheHitRate: Number(cacheHitRate.toFixed(1)),
        avgCacheTimeMs: avgCacheTime,
        avgApiTimeMs: avgApiTime,
        speedupFactor,
        repeatedQueryCount,
        crawlerStatus,
      },
    });
  } catch (err) {
    console.error("Fetch admin stats error:", err);
    return res.status(500).json({ error: "Failed to fetch stats" });
  }
});

app.post("/api/admin/crawler/run", adminAuthMiddleware, aeAdminOnly, async (req, res) => {
  try {
    const result = await runCrawlerCycle(inMemoryQueryLogs, inMemoryQATurns, sessionsCollection);
    return res.json({
      message: "Crawler triggered successfully",
      result,
      crawlerStatus: getCrawlerStatus(),
    });
  } catch (err) {
    console.error("Run crawler error:", err);
    return res.status(500).json({ error: "Failed to run crawler cycle" });
  }
});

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
    const { searchDatasheetRag } = await import("../rochester/server/rag/rochesterDatasheetRag.js");
    return res.json(await searchDatasheetRag(query, topK));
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
    const { answerDatasheetRagWithGroq } = await import("../rochester/server/rag/rochesterDatasheetRag.js");
    const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    return res.json(
      await answerDatasheetRagWithGroq(query, topK, {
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

app.post("/api/admin/clean-duplicates", adminAuthMiddleware, aeAdminOnly, async (req, res) => {
  try {
    let deletedCount = 0;
    if (sessionsCollection) {
      // Fetch ALL records in batches and filter client-side because ChromaDB
      // doesn't support ID prefix filtering via `where`. We target:
      //   - IDs starting with "crawler_turn_"  (old 5-min crawler dirty records)
      //   - IDs tagged with sessionId "crawler_updated" (old legacy marker)
      const batchSize = 500;
      let offset = 0;
      const toDelete = [];

      while (true) {
        const batch = await sessionsCollection.get({ limit: batchSize, offset });
        if (!batch?.ids?.length) break;

        batch.ids.forEach((id, i) => {
          const meta = batch.metadatas?.[i] || {};
          if (
            id.startsWith("crawler_turn_") ||
            meta.sessionId === "crawler_updated"
          ) {
            toDelete.push(id);
          }
        });

        if (batch.ids.length < batchSize) break;
        offset += batchSize;
      }

      if (toDelete.length > 0) {
        // ChromaDB delete accepts up to ~500 IDs at once
        for (let i = 0; i < toDelete.length; i += 500) {
          await sessionsCollection.delete({ ids: toDelete.slice(i, i + 500) });
        }
        deletedCount = toDelete.length;
      }
    }
    return res.json({
      message: `Cleaned up ${deletedCount} legacy dirty crawler records from ChromaDB.`,
      deletedCount,
    });
  } catch (err) {
    console.error("Clean duplicates error:", err);
    return res.status(500).json({ error: "Failed to clean duplicates: " + err.message });
  }
});

app.post("/api/telemetry/log-query", localhostOnly, async (req, res) => {
  try {
    const data = req.body || {};
    await logQueryMetric(data);
    return res.json({ message: "Telemetry logged successfully" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

const inMemoryQATurns = [];

export function extractEntities(text) {
  if (!text) return [];
  const normalized = (text || "").toLowerCase().trim();
  const matches = normalized.match(/\b([a-z]{1,6}\s*[-_]?\s*\d{2,5}[a-z]*|\d{3,5}[a-z]*)\b/gi) || [];
  const cleanSet = new Set();
  matches.forEach((m) => {
    const compact = m.replace(/[\s-_]+/g, "").toLowerCase();
    if (compact.length >= 3) {
      cleanSet.add(compact);
    }
  });
  return Array.from(cleanSet);
}

export function detectQueryIntent(text) {
  const norm = (text || "").toLowerCase().trim();
  if (/\b(price|cost|pricing|buy|quote|how much|dollar|\$)\b/i.test(norm)) return "price";
  if (/\b(spec|specs|specification|datasheet|schematic|pinout|voltage|watt|amp|dimension)\b/i.test(norm)) return "specs";
  return "general";
}

function computeTextSimilarity(str1, str2) {
  const words1 = new Set((str1 || "").toLowerCase().split(/\W+/).filter((w) => w.length > 2));
  const words2 = new Set((str2 || "").toLowerCase().split(/\W+/).filter((w) => w.length > 2));
  if (words1.size === 0 || words2.size === 0) return 0;
  let intersection = 0;
  words1.forEach((w) => {
    if (words2.has(w)) intersection++;
  });
  const union = new Set([...words1, ...words2]).size;
  return union > 0 ? intersection / union : 0;
}

export async function searchSemanticContext(queryText, userId = "guest", contextHistory = []) {
  // ===== DEMO MODE: CACHE DISABLED, SEE CACHE_ENABLED FLAG =====
  if (!CACHE_ENABLED) return null;

  const rawQuery = (queryText || "").trim();
  if (!rawQuery) return null;

  let expandedQuery = rawQuery;
  const currentEntities = extractEntities(rawQuery);
  if (currentEntities.length === 0 && Array.isArray(contextHistory) && contextHistory.length > 0) {
    const combinedHistoryText = contextHistory
      .slice()
      .reverse()
      .map((m) => (m && typeof m.content === "string" ? m.content : ""))
      .join(" ");
    const prevEntities = extractEntities(combinedHistoryText);
    if (prevEntities.length > 0) {
      expandedQuery = `${prevEntities[0]} ${rawQuery}`;
      console.log(`[Semantic Mining] Expanded follow-up query using history entity "${prevEntities[0]}": "${expandedQuery}"`);
    }
  }

  const queryEntities = extractEntities(expandedQuery);
  const queryIntent = detectQueryIntent(rawQuery);
  const maxDistance = parseFloat(process.env.SEMANTIC_MAX_DISTANCE || "0.35");

  // 1. Vector store search (Chroma)
  if (vectorStore.isReady) {
    const queryEmbedding = await getEmbedding(expandedQuery);
    if (!Array.isArray(queryEmbedding) || queryEmbedding.length !== 384) {
      throw new Error(`[Embedding Error] Expected 384 dimensions, got ${queryEmbedding?.length}`);
    }

    const hits = await vectorStore.search(queryEmbedding, 10);

    for (const { id, distance: dist, metadata: meta } of hits) {
      if (meta.type !== "qa_turn") continue;
      if (dist > maxDistance) continue;
      if (!meta.storedQuery || !meta.storedAnswer) continue;
      if (meta.isError || meta.storedAnswer.toLowerCase().includes("error")) continue;


      // Entity validation — prevent LCM 300 answer being returned for LCM 500 query
      const storedEntities = extractEntities(meta.storedQuery + " " + meta.storedAnswer);
      if (queryEntities.length > 0) {
        const hasEntityMatch = queryEntities.some((eq) =>
          storedEntities.some((se) => se === eq || se.includes(eq) || eq.includes(se))
        );
        if (!hasEntityMatch) {
          console.log(`[VectorStore] Rejected entity mismatch: Query=[${queryEntities}] Stored=[${storedEntities}]`);
          continue;
        }
      }

      // Intent validation — don't return a specs answer for a price query
      const storedIntent = detectQueryIntent(meta.storedQuery);
      if (queryIntent === "price" && storedIntent !== "price") {
        console.log(`[VectorStore] Rejected intent mismatch: Query=[${queryIntent}] Stored=[${storedIntent}]`);
        continue;
      }

      let sources = [];
      try { sources = meta.sourcesJson ? JSON.parse(meta.sourcesJson) : []; } catch (_) {}
      let relatedQuestions = [];
      try { relatedQuestions = meta.relatedQuestionsJson ? JSON.parse(meta.relatedQuestionsJson) : []; } catch (_) {}

      console.log(`[VectorStore] HIT for "${rawQuery}" (Distance=${dist.toFixed(4)})`);
      return {
        query: meta.storedQuery,
        answer: meta.storedAnswer,
        sources,
        relatedQuestions: sanitizeRelatedQuestions(relatedQuestions),
        distance: dist,
        similarity: 1 - dist,
        fromCache: true,
      };
    }
  }

  // 2. Memory Fallback Search (if ChromaDB Cloud is offline or empty)
  for (const turn of inMemoryQATurns) {
    const sim = computeTextSimilarity(expandedQuery, turn.query);
    if (sim < 0.35) continue;

    const storedEntities = extractEntities(turn.query + " " + turn.answer);
    if (queryEntities.length > 0) {
      const hasEntityMatch = queryEntities.some((eq) =>
        storedEntities.some((se) => se === eq || se.includes(eq) || eq.includes(se))
      );
      if (!hasEntityMatch) continue;
    }

    const storedIntent = detectQueryIntent(turn.query);
    if (queryIntent === "price" && storedIntent !== "price") continue;

    console.log(`[Semantic Mining] Memory Fallback HIT! Match found for "${rawQuery}" (Similarity=${sim.toFixed(2)})`);
    return {
      query: turn.query,
      answer: turn.answer,
      sources: turn.sources || [],
      relatedQuestions: sanitizeRelatedQuestions(turn.relatedQuestions || []),
      distance: 1 - sim,
      similarity: sim,
      fromCache: true,
    };
  }

  // 3. Session Messages Fallback — scan sess_xxx documents (messages JSON array).
  // Covers queries stored in session history but not yet indexed as turn_xxx records.
  if (sessionsCollection) {
    try {
      const sessionResult = await sessionsCollection.get({
        where: { type: "user_session" },
        limit: 100,
      });

      if (sessionResult?.ids?.length) {
        let bestMatch = null;
        let bestSim = 0;

        for (let i = 0; i < sessionResult.ids.length; i++) {
          const doc = sessionResult.documents?.[i];
          if (!doc) continue;

          let messages = [];
          try { messages = JSON.parse(doc); } catch (_) { continue; }
          if (!Array.isArray(messages)) continue;

          for (const msg of messages) {
            if (!msg.query || !msg.answer) continue;

            const sim = computeTextSimilarity(expandedQuery, msg.query);
            if (sim < 0.35 || sim <= bestSim) continue;

            const storedEntities = extractEntities(msg.query + " " + msg.answer);
            if (queryEntities.length > 0) {
              const hasEntityMatch = queryEntities.some((eq) =>
                storedEntities.some((se) => se === eq || se.includes(eq) || eq.includes(se))
              );
              if (!hasEntityMatch) continue;
            }

            const storedIntent = detectQueryIntent(msg.query);
            if (queryIntent === "price" && storedIntent !== "price") continue;

            bestSim = sim;
            bestMatch = msg;
          }
        }

        if (bestMatch) {
          console.log(`[Session Fallback] HIT in sess messages for "${rawQuery}" (Similarity=${bestSim.toFixed(2)})`);
          // Index this as a turn_xxx so future queries hit L2 directly
          indexTurnInChroma(
            bestMatch.sessionId || "global",
            userId,
            bestMatch.query,
            bestMatch.answer,
            Array.isArray(bestMatch.sources) ? bestMatch.sources : [],
            bestMatch.relatedQuestions || []
          ).catch(() => {});
          return {
            query:            bestMatch.query,
            answer:           bestMatch.answer,
            sources:          Array.isArray(bestMatch.sources) ? bestMatch.sources : [],
            relatedQuestions: sanitizeRelatedQuestions(bestMatch.relatedQuestions || []),
            distance:         1 - bestSim,
            similarity:       bestSim,
            fromCache:        true,
          };
        }
      }
    } catch (e) {
      console.warn("[Session Fallback] Error scanning session messages:", e.message);
    }
  }

  return null;
}

export async function indexTurnInChroma(sessionId, userId, queryText, answerText, sources = [], relatedQuestions = []) {
  // ===== DEMO MODE: CACHE DISABLED, SEE CACHE_ENABLED FLAG =====
  if (!CACHE_ENABLED) return;

  if (!queryText || !answerText || answerText.trim().length < 10) return;
  if (answerText.toLowerCase().includes("error")) return;

  const cleanRelated = sanitizeRelatedQuestions(relatedQuestions);
  const normQuery = queryText.trim().toLowerCase();
  const queryHash = crypto.createHash("md5").update(normQuery).digest("hex").substring(0, 12);
  const turnId = `turn_${queryHash}`;
  const entities = extractEntities(queryText + " " + answerText);

  // Store/update in memory fallback
  const turnObj = {
    id: turnId,
    sessionId: sessionId || "global",
    userId: userId || "guest",
    query: queryText,
    answer: answerText,
    sources,
    relatedQuestions: cleanRelated,
    entities,
    createdAt: Date.now(),
  };

  const existingMemoryIdx = inMemoryQATurns.findIndex(
    (t) => t.id === turnId || (t.query || "").trim().toLowerCase() === normQuery
  );

  if (existingMemoryIdx !== -1) {
    inMemoryQATurns[existingMemoryIdx] = turnObj;
  } else {
    inMemoryQATurns.unshift(turnObj);
    if (inMemoryQATurns.length > 100) inMemoryQATurns.pop();
  }

  // Persist to vector store (Chroma)
  if (vectorStore.isReady) {
    const turnEmbedding = await getEmbedding(queryText);
    if (!Array.isArray(turnEmbedding) || turnEmbedding.length !== 384) {
      throw new Error(`[Embedding Error] Expected 384 dimensions, got ${turnEmbedding?.length}`);
    }
    const ok = await vectorStore.upsert(
      turnId,
      turnEmbedding,
      {
        type: "qa_turn",
        sessionId: sessionId || "global",
        userId: userId || "guest",
        storedQuery: queryText,
        storedAnswer: answerText.substring(0, 8000),
        sourcesJson: JSON.stringify(sources),
        relatedQuestionsJson: JSON.stringify(cleanRelated),
        entitiesJson: JSON.stringify(entities),
        createdAt: String(Date.now()),
      },
      queryText
    );
    if (ok) {
      console.log(`[VectorStore] Upserted turn "${queryText.substring(0, 40)}" (ID: ${turnId})`);
    }
  }
}

app.post("/api/context/semantic-search", localhostOnly, async (req, res) => {
  try {
    const { query, userId, history } = req.body || {};
    const match = await searchSemanticContext(query, userId || "guest", history || []);
    return res.json({ match });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/context/index-turn", localhostOnly, async (req, res) => {
  try {
    const { sessionId, userId, query, answer, sources, relatedQuestions } = req.body || {};
    await indexTurnInChroma(sessionId, userId || "guest", query, answer, sources, relatedQuestions);
    return res.json({ message: "Turn indexed successfully" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete("/api/sessions/:id", authMiddleware, async (req, res) => {
  try {
    const sessionId = req.params.id;
    await deleteUserSession(req.user.id, sessionId);
    return res.json({ message: "Session deleted successfully" });
  } catch (err) {
    console.error("Delete session error:", err);
    return res.status(500).json({ error: "Failed to delete session" });
  }
});

// SPA fallback — must stay last
app.get("/{*splat}", (req, res) => {
  if (req.path.startsWith("/api")) {
    return res.status(404).json({ error: "API endpoint not found" });
  }
  const indexPath = path.resolve(distPath, "index.html");
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  return res.status(500).send("Built static index.html not found. Make sure to run 'npm run build' first.");
});
logProcessMemory("process start");
app.listen(PORT, "0.0.0.0", () => {
  console.log(`[Backend] Express server running on port ${PORT}`);
  console.log(`[Backend] AE React app       → http://localhost:${PORT}/`);
  console.log(`[Backend] Sir HTML (Miller)  → http://localhost:${PORT}/company-sites/miller.html`);
  console.log(`[Backend] Sir HTML (SEI)     → http://localhost:${PORT}/company-sites/sei.html`);
  console.log(`[Backend] Sir HTML (Littelfuse) → http://localhost:${PORT}/company-sites/littlefuse.html`);
  console.log(`[Backend] Sir HTML (Rochester) → http://localhost:${PORT}/company-sites/rocelec.html`);
  logProcessMemory("listen");
  const memPeriodicMs = Number(process.env.MEM_DIAG_PERIODIC_MS || 0);
  if (memPeriodicMs > 0) startPeriodicMemoryLogs(memPeriodicMs);

  if (process.env.SKIP_EMBEDDING_WARMUP !== "true") {
    getEmbeddingPipeline()
      .then(async () => {
        const bgeSetting = String(
          process.env.RAG_RERANKER_USE_BGE ?? process.env.RAG_RERANKER_USE_HF ?? ""
        ).trim().toLowerCase();
        // BGE is opt-in (see bgeReranker.isBgeRerankerRequested): only pre-load
        // it when explicitly enabled — it costs 1-2 GB RAM on small hosts.
        const useBge = ["1", "true", "yes"].includes(bgeSetting);
        if (!useBge) {
          logProcessMemory("warmup complete (MiniLM only, BGE skipped)");
          return;
        }
        const { getTransformersPipeline } = await import(
          "../rochester/pipeline/src/rag/transformersShared.js"
        );
        const rerankModel = process.env.RAG_RERANKER_MODEL || "Xenova/bge-reranker-base";
        console.log(`[rag:reranker] pre-warming BGE (${rerankModel})…`);
        logProcessMemory("before BGE load", { model: rerankModel });
        await getTransformersPipeline("text-classification", rerankModel, { quantized: true }, process.env);
        logProcessMemory("after BGE load", { model: rerankModel });
        console.log("[rag:reranker] BGE pre-warm complete.");
      })
      .catch((err) => {
        console.error("[Backend] Transformers.js pre-warm failed:", err.message);
        logProcessMemory("warmup failed");
      });
  }

  // Document index per datasheet-RAG profile: built from Milvus when the crawler
  // mapping file is not deployed (or AE_DOC_INDEX=milvus), so product-type scoping,
  // series detection and datasheet links work the same as locally.
  setTimeout(async () => {
    try {
      const fsMod = await import("node:fs");
      const { RAG_PROFILES } = await import("./ragProfile.js");
      const { warmAeDocumentIndex } = await import("./aeConversation.js");
      const force = /^milvus$/i.test(String(process.env.AE_DOC_INDEX || "").trim());
      for (const profile of Object.values(RAG_PROFILES)) {
        if (!profile?.milvusTarget) continue;
        const hasMapping = (() => {
          try {
            return fsMod.statSync(profile.mappingPath).isFile();
          } catch {
            return false;
          }
        })();
        if (force || !hasMapping) await warmAeDocumentIndex(profile);
      }
    } catch (err) {
      console.warn("[doc index] warm-up failed:", err?.message || err);
    }
  }, 1_000);

  // AE Pro warm-up: one real Milvus RAG search loads the exact models the first
  // user query needs (bge-small query embedder, fp32 BGE reranker, Zilliz
  // client). Without it the first AE question paid ~10 s of model loading on
  // top of retrieval. AE_MILVUS_WARMUP=0 disables.
  if (!/^(0|false|off|no)$/i.test(String(process.env.AE_MILVUS_WARMUP ?? "1").trim())) {
    setTimeout(async () => {
      const t0 = Date.now();
      try {
        const { searchAeDatasheetsMilvus } = await import("./aeMilvusRag.js");
        const out = await searchAeDatasheetsMilvus("LCM300 output voltage", { topK: 2, timeoutMs: 120_000 });
        console.log(`[AE RAG] warm-up done in ${Date.now() - t0} ms (${out?.rows?.length || 0} rows${out?.error ? `, ${out.error}` : ""})`);
      } catch (err) {
        console.warn("[AE RAG] warm-up failed:", err?.message || err);
      }
      // Miller MMIC collection lives on the same (AE) cluster; warm its client too.
      // MILLER_MILVUS_WARMUP=0 disables.
      if (!/^(0|false|off|no)$/i.test(String(process.env.MILLER_MILVUS_WARMUP ?? "1").trim())) {
        const t1 = Date.now();
        try {
          const { searchAeDatasheetsMilvus } = await import("./aeMilvusRag.js");
          const { runWithRagProfile, RAG_PROFILES } = await import("./ragProfile.js");
          const out = await runWithRagProfile(RAG_PROFILES.miller, () =>
            searchAeDatasheetsMilvus("MML011 noise figure", { topK: 2, timeoutMs: 120_000 })
          );
          console.log(`[Miller RAG] warm-up done in ${Date.now() - t1} ms (${out?.rows?.length || 0} rows${out?.error ? `, ${out.error}` : ""})`);
        } catch (err) {
          console.warn("[Miller RAG] warm-up failed:", err?.message || err);
        }
      }
      // SEI / Stackpole collection (same AE cluster). SEI_MILVUS_WARMUP=0 disables.
      if (!/^(0|false|off|no)$/i.test(String(process.env.SEI_MILVUS_WARMUP ?? "1").trim())) {
        const t2 = Date.now();
        try {
          const { searchAeDatasheetsMilvus } = await import("./aeMilvusRag.js");
          const { runWithRagProfile, RAG_PROFILES } = await import("./ragProfile.js");
          const out = await runWithRagProfile(RAG_PROFILES.sei, () =>
            searchAeDatasheetsMilvus("RMCF0603 power rating", { topK: 2, timeoutMs: 120_000 })
          );
          console.log(`[SEI RAG] warm-up done in ${Date.now() - t2} ms (${out?.rows?.length || 0} rows${out?.error ? `, ${out.error}` : ""})`);
        } catch (err) {
          console.warn("[SEI RAG] warm-up failed:", err?.message || err);
        }
      }
    }, 2_000);
  }

  initChroma()
    .then(() => hydrateFromChroma())
    .then(() => {
      // 7-day link health and validation crawler (checks HTTP 200 OK across documentation sources)
      startPeriodicCrawler(getQueryLogs, getInMemoryQATurns, getSessionsCollection, 7 * 24 * 60 * 60 * 1000);
    })
    .catch((err) => {
      console.error("[Backend] Background ChromaDB init failed:", err.message);
    });

  initCompanyChroma("rochester-electronics");
  // Sessions + query logs for the other separate-admin sites live in the main Chroma DB.
  for (const id of ["litt_0259c6c4", "miller-mmic", "sei-electronics"]) initCompanyChroma(id);

  initUsageStore();

  initTicketStore().catch((err) => {
    console.error("[tickets] MongoDB initialization failed; tickets will use memory until MongoDB is available:", err.message);
  });
});

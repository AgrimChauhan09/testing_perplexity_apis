/**
 * OpenSearch client for vectorless datasheet RAG (BM25 + keyword only).
 */
import "../loadEnv.js";

const DEFAULT_URL = "http://localhost:9200";

/** @type {import('@opensearch-project/opensearch').Client | null} */
let cachedClient = null;

export function resolveOpenSearchDatasheetUrl(env = process.env) {
  return (
    String(env.OPENSEARCH_DATASHEET_URL || env.OPENSEARCH_URL || DEFAULT_URL).trim() ||
    DEFAULT_URL
  );
}

/** @param {NodeJS.ProcessEnv} env */
export function buildOpenSearchClientOptions(url, env = process.env) {
  const opts = {
    node: url,
    ssl: url.startsWith("https") ? { rejectUnauthorized: false } : undefined,
  };
  const username = String(env.OPENSEARCH_USERNAME || env.OPENSEARCH_USER || "").trim();
  const password = String(env.OPENSEARCH_PASSWORD || "").trim();
  if (username && password) {
    opts.auth = { username, password };
  }
  return opts;
}

export async function getOpenSearchClient(env = process.env) {
  if (cachedClient) return cachedClient;
  const url = resolveOpenSearchDatasheetUrl(env);
  const { Client } = await import("@opensearch-project/opensearch");
  cachedClient = new Client(buildOpenSearchClientOptions(url, env));
  return cachedClient;
}

export async function waitForOpenSearch(env = process.env, { attempts = 40, delayMs = 1500 } = {}) {
  const client = await getOpenSearchClient(env);
  for (let i = 0; i < attempts; i++) {
    try {
      const health = await client.cluster.health();
      const status = health.body?.status;
      if (status && status !== "red") return health.body;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`OpenSearch not ready at ${resolveOpenSearchDatasheetUrl(env)}`);
}

export function resetOpenSearchClientCache() {
  cachedClient = null;
}

/**
 * Rochester Electronics client entry for the platform client registry (server/clientConfig.js).
 * Domains, live-catalogue settings, system prompt and app-data collection prefix.
 * Admin / widget credentials: ROCHESTER_ADMIN_EMAIL, ROCHESTER_ADMIN_PASSWORD,
 * ROCHESTER_CLIENT_SECRET in .env override the defaults below.
 */
import { ROCHESTER_SYSTEM_PROMPT } from "../prompts/rochesterPrompt.js";

export const ROCHESTER_CLIENT_CONFIG = {
  domains: ["rocelec.com"],
  // Part pages are client-rendered and link their PDFs on a Widen CDN, so
  // datasheets are only reachable by searching those hosts; scraping the
  // returned pages for PDF links just buys an empty app shell.
  documentDomains: ["rocelec.widen.net", "embed.widencdn.net", "widencdn.net"],
  /** Manufacturer PDFs from testpack / other_product_datasheets RAG (not scraped from rocelec). */
  manufacturerDatasheetDomains: [
    "st.com",
    "ti.com",
    "onsemi.com",
    "nxp.com",
    "microchip.com",
    "analog.com",
    "nexperia.com",
  ],
  crawlLinkedPdfs: false,
  catalog: {
    type: "salesforce-commerce",
    /** Guest API + optional LWR page enrichment (see rochesterDynamicCrawler.js). */
    crawler: true,
    origin: "https://www.rocelec.com",
    webstoreId: "0ZE4w0000008UotGAE",
    apiVersion: "v68.0",
    productPath: "/part/",
  },
  // Getter: rochesterPrompt.js and the client registry import each other.
  get systemPrompt() {
    return ROCHESTER_SYSTEM_PROMPT;
  },
  model: "sonar",
  maxTokens: 4096,
  searchContextSize: "high",
  defaultSource: {
    title: "Rochester Electronics",
    url: "https://www.rocelec.com/",
  },
  collection: "rochester-electronics",
  /** App data collections in Milvus: rochester_users, rochester_conversations, rochester_query_telemetry, rochester_usage_* … */
  appDataPrefix: "rochester",
  legacyCacheIds: false,
  clientSecret: "rochester_demo_secret_2026",
  adminEmail: "admin@rochester.com",
  adminPassword: "admin123",
  separateAdmin: true,
};

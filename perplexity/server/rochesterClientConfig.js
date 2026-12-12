/** Rochester Electronics entry for the platform client registry (clientConfig.js). No imports: clientConfig.js loads it first. */
export const ROCHESTER_CLIENT_CONFIG = {
  domains: ["rocelec.com"],
  documentDomains: ["rocelec.widen.net", "embed.widencdn.net", "widencdn.net"],
  manufacturerDatasheetDomains: ["st.com", "ti.com", "onsemi.com", "nxp.com", "microchip.com", "analog.com", "nexperia.com"],
  crawlLinkedPdfs: false,
  catalog: {
    type: "salesforce-commerce",
    crawler: true,
    origin: "https://www.rocelec.com",
    webstoreId: "0ZE4w0000008UotGAE",
    apiVersion: "v68.0",
    productPath: "/part/",
  },
  // The Rochester system prompt lives in the Python service (rochester/prompts).
  systemPrompt: "You are the Rochester Electronics assistant.",
  model: "sonar",
  maxTokens: 4096,
  searchContextSize: "high",
  defaultSource: { title: "Rochester Electronics", url: "https://www.rocelec.com/" },
  collection: "rochester-electronics",
  appDataPrefix: "rochester",
  legacyCacheIds: false,
  clientSecret: "rochester_demo_secret_2026",
  adminEmail: "admin@rochester.com",
  adminPassword: "admin123",
  separateAdmin: true,
};

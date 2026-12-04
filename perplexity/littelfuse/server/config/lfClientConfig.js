/** Littelfuse client registry entry (hardcoded Chroma collections — do not auto-generate littelfuse_* duplicates). Registered in server/clientConfig.js (CLIENTS). */

export const LITTELFUSE_CLIENT_CONFIG = {
  domains: ["littelfuse.com"],
  systemPrompt: null,
  model: "sonar",
  maxTokens: 8192,
  searchContextSize: "high",
  defaultSource: {
    title: "Littelfuse",
    url: "https://www.littelfuse.com/",
  },
  collection: "litt_0259c6c4",
  chromaSessions: "litt_0259c6c4_sessions",
  chromaQueryLogs: "litt_0259c6c4_query_logs",
  chromaSourceStatus: "litt_0259c6c4_source_status",
  legacyCacheIds: false,
  // Temporary default admin (LITTELFUSE_ADMIN_EMAIL / _PASSWORD in .env override).
  adminEmail: "admin@littelfuse.com",
  adminPassword: "littelfuse123",
  // Own admin login + Littelfuse-only telemetry and Usage & Cost in the Admin Portal.
  separateAdmin: true,
};

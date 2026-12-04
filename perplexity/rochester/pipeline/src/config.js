/** Aligns with perplexity/server/clientConfig.js rochester-electronics catalog block. */
export const DEFAULT_ORIGIN = "https://www.rocelec.com";
export const DEFAULT_WEBSTORE_ID = "0ZE4w0000008UotGAE";
export const DEFAULT_API_VERSION = "v68.0";
export const DEFAULT_PRODUCT_PATH = "/part/";

export const DEFAULT_TIMEOUT_MS = 12_000;
export const DEFAULT_PRODUCT_LIMIT = 40;
export const SEARCH_PAGE_SIZE = 20;

export function buildCatalogConfig(overrides = {}) {
  return {
    origin: String(overrides.origin || process.env.ROCHESTER_ORIGIN || DEFAULT_ORIGIN).replace(
      /\/+$/,
      ""
    ),
    webstoreId:
      process.env.ROCHESTER_WEBSTORE_ID || overrides.webstoreId || DEFAULT_WEBSTORE_ID,
    apiVersion: overrides.apiVersion || DEFAULT_API_VERSION,
    productPath: overrides.productPath || DEFAULT_PRODUCT_PATH,
  };
}

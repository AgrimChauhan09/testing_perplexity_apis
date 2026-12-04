import { logInfo, logWarn } from "./logger.js";

const DEFAULT_ORIGIN = "https://www.rocelec.com";
const FETCH_HEADERS = {
  "User-Agent": "RochesterProductDiscoveryPOC/1.0",
  Accept: "application/xml,text/xml,*/*",
};

/** Salesforce Commerce product id from /part/{id}-{opn} URLs. */
export function productIdFromPartUrl(url = "") {
  const slug = String(url).match(/\/part\/([^/?#]+)/i)?.[1];
  if (!slug) return "";
  const dash = slug.indexOf("-");
  if (slug.startsWith("01t") && dash > 0) return slug.slice(0, dash);
  const m = slug.match(/^(01t[a-zA-Z0-9]{15,17})/);
  return m ? m[1] : "";
}

export async function fetchProductSitemapUrls(origin = DEFAULT_ORIGIN, fetchImpl = fetch) {
  const indexUrl = `${origin.replace(/\/+$/, "")}/sitemap.xml`;
  const xml = await fetchImpl(indexUrl, { headers: FETCH_HEADERS }).then((r) => {
    if (!r.ok) throw new Error(`sitemap index HTTP ${r.status}`);
    return r.text();
  });
  const urls = [];
  for (const m of xml.matchAll(/<loc>([^<]+)/gi)) {
    const loc = m[1].trim();
    if (/sitemap-product/i.test(loc) && !/productcategory/i.test(loc)) urls.push(loc);
  }
  return urls;
}

export async function parsePartUrlsFromSitemap(sitemapUrl, fetchImpl = fetch) {
  const xml = await fetchImpl(sitemapUrl, { headers: FETCH_HEADERS }).then((r) => {
    if (!r.ok) throw new Error(`sitemap HTTP ${r.status} for ${sitemapUrl}`);
    return r.text();
  });
  const out = [];
  const re = /<url>[\s\S]*?<loc>([^<]+)[\s\S]*?<\/url>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const loc = m[1].trim();
    if (!/\/part\//i.test(loc)) continue;
    out.push(loc);
  }
  return out;
}

/**
 * Full-site product discovery via product sitemaps (A–Z catalogue coverage).
 */
export async function discoverAllProductsFromSitemaps({
  origin = DEFAULT_ORIGIN,
  fetchImpl = fetch,
  limit = Infinity,
} = {}) {
  const sitemapUrls = await fetchProductSitemapUrls(origin, fetchImpl);
  logInfo("Product sitemaps found", { count: sitemapUrls.length, urls: sitemapUrls });

  const byId = new Map();
  for (const sitemapUrl of sitemapUrls) {
    let partUrls = [];
    try {
      partUrls = await parsePartUrlsFromSitemap(sitemapUrl, fetchImpl);
    } catch (err) {
      logWarn("Skipping sitemap", { sitemapUrl, error: err.message });
      continue;
    }
    logInfo("Parsed sitemap", { sitemapUrl, partUrls: partUrls.length });
    for (const productUrl of partUrls) {
      const productId = productIdFromPartUrl(productUrl);
      if (!productId || byId.has(productId)) continue;
      byId.set(productId, { productId, productUrl });
      if (byId.size >= limit) break;
    }
    if (byId.size >= limit) break;
  }

  const products = [...byId.values()].sort((a, b) =>
    a.productId.localeCompare(b.productId)
  );

  logInfo("Sitemap discovery complete", { uniqueProductIds: products.length });
  return { mode: "sitemap", products, sitemapUrls };
}

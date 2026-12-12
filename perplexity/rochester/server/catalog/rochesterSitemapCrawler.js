/**
 * Stream Rochester product sitemaps (20k URLs per file) into the on-disk index.
 */

import {
  readSitemapState,
  registerSitemapUrl,
  writeSitemapState,
} from "./rochesterCrawlIndex.js";
import { TTL_SITEMAP_REGISTRY_MS } from "./rochesterCrawlPolicy.js";

const ORIGIN = "https://www.rocelec.com";

export async function fetchSitemapChildUrls() {
  const xml = await fetch(`${ORIGIN}/sitemap.xml`, {
    headers: { "User-Agent": "RochesterElectronicsCrawler/1.0" },
  }).then((r) => r.text());
  const urls = [];
  for (const m of xml.matchAll(/<loc>([^<]+)/g)) {
    const loc = m[1].trim();
    if (/sitemap-product/i.test(loc)) urls.push(loc);
  }
  return urls;
}

/**
 * @param {string} sitemapUrl
 * @param {{ maxUrls?: number }} options
 */
export async function streamProductUrlsFromSitemap(sitemapUrl, options = {}) {
  const maxUrls = options.maxUrls ?? 50_000;
  const xml = await fetch(sitemapUrl, {
    headers: { "User-Agent": "RochesterElectronicsCrawler/1.0" },
  }).then((r) => r.text());
  const out = [];
  const re = /<url>[\s\S]*?<loc>([^<]+)[\s\S]*?(?:<lastmod>([^<]+))?[\s\S]*?<\/url>/gi;
  let m;
  while ((m = re.exec(xml)) && out.length < maxUrls) {
    const loc = m[1].trim();
    if (!/\/part\//i.test(loc)) continue;
    out.push({ url: loc, lastmod: (m[2] || "").trim() });
  }
  return out;
}

/**
 * Incremental sitemap sync — registers URLs; full LWR crawl happens on demand.
 */
export async function syncRochesterSitemapDiscovery({ maxUrlsPerRun = 3000 } = {}) {
  const state = await readSitemapState();
  const childSitemaps = await fetchSitemapChildUrls();
  let registered = 0;
  let skipped = 0;

  for (const sitemapUrl of childSitemaps) {
    const prev = state.sitemaps?.[sitemapUrl];
    const now = Date.now();
    if (prev?.syncedAt && now - prev.syncedAt < TTL_SITEMAP_REGISTRY_MS && prev.complete) {
      skipped += 1;
      continue;
    }
    const offset = prev?.offset || 0;
    const batch = await streamProductUrlsFromSitemap(sitemapUrl, {
      maxUrls: offset + maxUrlsPerRun,
    });
    const slice = batch.slice(offset, offset + maxUrlsPerRun);
    for (const row of slice) {
      await registerSitemapUrl(row);
      registered += 1;
    }
    const nextOffset = offset + slice.length;
    state.sitemaps = state.sitemaps || {};
    state.sitemaps[sitemapUrl] = {
      syncedAt: now,
      offset: nextOffset,
      totalSeen: batch.length,
      complete: nextOffset >= batch.length,
    };
    if (registered >= maxUrlsPerRun) break;
  }

  state.lastRunAt = Date.now();
  await writeSitemapState(state);
  return { registered, skipped, sitemaps: state.sitemaps };
}

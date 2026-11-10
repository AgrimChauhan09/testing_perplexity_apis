/**
 * LWR /part/ page extraction — unit price, availability, spec blocks (Playwright).
 */

import crypto from "crypto";
import { normalizeRochesterPriceTiers } from "./rochesterCatalogFilters.js";

const PAGE_TIMEOUT_MS = 22_000;
/** Guest / LWR pages list unit prices with up to 4 decimal places ($0.9785). */
const USD_PRICE_CAPTURE_RE = /([0-9]+(?:\.[0-9]{1,6})?)/;

export function isLwrPageCrawlEnabled() {
  if (process.env.ROCHESTER_LWR_CRAWL === "0") return false;
  return (
    process.env.ROCHESTER_LWR_CRAWL === "1" ||
    process.env.ROCHESTER_CRAWL_PRICES === "1" ||
    process.env.ROCHESTER_PAGE_CRAWL === "1"
  );
}

/** @deprecated use isLwrPageCrawlEnabled */
export function isPlaywrightPriceCrawlEnabled() {
  return isLwrPageCrawlEnabled();
}

function hashText(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex").slice(0, 20);
}

async function evaluateDomProductPage(page) {
  const data = await page.evaluate(() => {
      const bodyText = document.body?.innerText || "";
      const lines = bodyText.split("\n").map((l) => l.trim()).filter(Boolean);

      const priceTiers = [];
      // Rochester's page renders tiers as alternating quantity/price lines
      // (e.g. 25-99, $42.98). Capture the complete ladder, not just the first
      // currency amount encountered on the page.
      for (let i = 0; i < lines.length - 1; i += 1) {
        const qty = /^(\d[\d,]*)(?:\s*[-–]\s*(\d[\d,]*))?\s*(\+)?$/.exec(lines[i]);
        const price = new RegExp(`^\\$\\s*(${USD_PRICE_CAPTURE_RE.source})\\b`).exec(lines[i + 1]);
        if (!qty || !price) continue;
        priceTiers.push({
          minimumQuantity: Number(qty[1].replace(/,/g, "")),
          maximumQuantity: qty[2] ? Number(qty[2].replace(/,/g, "")) : null,
          unitPrice: Number(price[1]),
        });
      }

      let unitPriceUsd = priceTiers[0]?.unitPrice ?? null;
      for (const line of lines) {
        if (!/\$/.test(line)) continue;
        if (!/price|unit|each|qty|quantity/i.test(line) && !/^\$/.test(line.trim())) continue;
        const m = line.match(new RegExp(`\\$\\s*(${USD_PRICE_CAPTURE_RE.source})`));
        if (m) {
          unitPriceUsd = parseFloat(m[1]);
          break;
        }
      }
      if (unitPriceUsd == null) {
        const m = bodyText.match(
          new RegExp(`(?:unit\\s+)?price[:\\s]*\\$?\\s*(${USD_PRICE_CAPTURE_RE.source})`, "i")
        );
        if (m) unitPriceUsd = parseFloat(m[1]);
      }

      let availabilityText = "";
      for (const line of lines) {
        if (/^(in stock|out of stock|available|not available|contact for quote)/i.test(line)) {
          availabilityText = line;
          break;
        }
      }

      const specBlocks = [];
      const headings = [
        "Product Details",
        "Specifications",
        "Technical Specifications",
        "Attributes",
        "Environmental",
        "Packaging",
      ];
      for (const h of headings) {
        const idx = lines.findIndex((l) => l.toLowerCase() === h.toLowerCase());
        if (idx < 0) continue;
        const chunk = lines.slice(idx + 1, idx + 18).filter((l) => l.length > 1 && l.length < 200);
        if (chunk.length) specBlocks.push({ title: h, text: chunk.join("\n") });
      }

      if (!specBlocks.length) {
        const kv = lines.filter((l) => /^[A-Za-z][^:]{1,40}:\s*.+/.test(l)).slice(0, 24);
        if (kv.length) specBlocks.push({ title: "Product attributes", text: kv.join("\n") });
      }

      const specText = specBlocks.map((b) => `${b.title}\n${b.text}`).join("\n\n");
      return { unitPriceUsd, priceTiers, availabilityText, specBlocks, specText, bodySample: bodyText.slice(0, 4000) };
  });
  return {
    unitPriceUsd: Number.isFinite(data.unitPriceUsd) && data.unitPriceUsd > 0 ? data.unitPriceUsd : null,
    priceTiers: normalizeRochesterPriceTiers(data.priceTiers || []),
    availabilityText: data.availabilityText || "",
    specBlocks: data.specBlocks || [],
    specText: data.specText || "",
    contentHash: hashText(data.bodySample || ""),
  };
}

/**
 * @param {string} pageUrl
 */
export async function fetchProductPageBundle(pageUrl) {
  const url = String(pageUrl || "").trim();
  const empty = {
    unitPriceUsd: null,
    priceTiers: [],
    availabilityText: "",
    specBlocks: [],
    specText: "",
    contentHash: "",
  };
  if (!/^https:\/\/www\.rocelec\.com\/part\//i.test(url)) return empty;

  let playwright;
  try {
    playwright = await import("playwright");
  } catch {
    return empty;
  }

  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
    await page.waitForTimeout(2800);
    return await evaluateDomProductPage(page);
  } catch (err) {
    console.warn("[Rochester LWR extract] " + (err?.message || err));
    return empty;
  } finally {
    await browser.close();
  }
}

/**
 * @param {object[]} products
 * @param {(product: object) => string} pageUrlFn
 * @param {{ skipIds?: Set<string> }} options
 */
export async function enrichProductsWithLivePageData(products = [], pageUrlFn, options = {}) {
  if (!isLwrPageCrawlEnabled()) return products;
  const skip = options.skipIds || new Set();
  const list = Array.isArray(products) ? products : [];

  let playwright;
  try {
    playwright = await import("playwright");
  } catch {
    return list;
  }

  const browser = await playwright.chromium.launch({ headless: true });
  const out = [];
  try {
    const page = await browser.newPage();
    for (const product of list) {
      if (skip.has(product.id)) {
        out.push(product);
        continue;
      }
      const url = pageUrlFn(product);
      if (!url) {
        out.push(product);
        continue;
      }
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
        await page.waitForTimeout(2200);
        const bundle = await evaluateDomProductPage(page);
        if (bundle?.unitPriceUsd != null) {
          product.fields = product.fields || {};
          product.fields.UnitPrice__c = { value: String(bundle.unitPriceUsd) };
          product._livePagePriceUsd = bundle.unitPriceUsd;
        }
        if (bundle?.priceTiers?.length) product._livePagePriceTiers = bundle.priceTiers;
        if (bundle?.availabilityText) product._liveAvailabilityText = bundle.availabilityText;
        if (bundle?.specBlocks?.length) product._pageSpecBlocks = bundle.specBlocks;
        if (bundle?.contentHash) product._pageContentHash = bundle.contentHash;
        product._pageExtract = bundle;
      } catch (err) {
        console.warn("[Rochester LWR extract] " + (err?.message || err));
      }
      out.push(product);
    }
  } finally {
    await browser.close();
  }
  return out;
}

/** Back-compat wrapper */
export async function enrichProductsWithLivePagePrices(products, pageUrlFn) {
  return enrichProductsWithLivePageData(products, pageUrlFn);
}

export async function fetchUnitPriceFromProductPage(pageUrl) {
  const b = await fetchProductPageBundle(pageUrl);
  return b.unitPriceUsd;
}

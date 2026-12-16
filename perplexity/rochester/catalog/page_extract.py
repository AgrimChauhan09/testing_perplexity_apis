"""LWR /part/ page extraction via Playwright (port of server/catalog/rochesterPageExtract.js).
Playwright is optional: without it these return empty bundles, like the JS dynamic import."""
from __future__ import annotations

import hashlib
import logging
import os

from ..util.js import is_finite
from ..util.jsre import test

log = logging.getLogger("rochester.lwr")
PAGE_TIMEOUT_MS = 22_000

# Same DOM evaluation as the JS (runs inside the browser).
_EVAL_JS = r"""() => {
  const USD = "([0-9]+(?:\\.[0-9]{1,6})?)";
  const bodyText = document.body?.innerText || "";
  const lines = bodyText.split("\n").map((l) => l.trim()).filter(Boolean);
  const priceTiers = [];
  for (let i = 0; i < lines.length - 1; i += 1) {
    const qty = /^(\d[\d,]*)(?:\s*[-–]\s*(\d[\d,]*))?\s*(\+)?$/.exec(lines[i]);
    const price = new RegExp(`^\\$\\s*(${USD})\\b`).exec(lines[i + 1]);
    if (!qty || !price) continue;
    priceTiers.push({ minimumQuantity: Number(qty[1].replace(/,/g, "")), maximumQuantity: qty[2] ? Number(qty[2].replace(/,/g, "")) : null, unitPrice: Number(price[1]) });
  }
  let unitPriceUsd = priceTiers[0]?.unitPrice ?? null;
  for (const line of lines) {
    if (!/\$/.test(line)) continue;
    if (!/price|unit|each|qty|quantity/i.test(line) && !/^\$/.test(line.trim())) continue;
    const m = line.match(new RegExp(`\\$\\s*(${USD})`));
    if (m) { unitPriceUsd = parseFloat(m[1]); break; }
  }
  if (unitPriceUsd == null) {
    const m = bodyText.match(new RegExp(`(?:unit\\s+)?price[:\\s]*\\$?\\s*(${USD})`, "i"));
    if (m) unitPriceUsd = parseFloat(m[1]);
  }
  let availabilityText = "";
  for (const line of lines) { if (/^(in stock|out of stock|available|not available|contact for quote)/i.test(line)) { availabilityText = line; break; } }
  const specBlocks = [];
  for (const h of ["Product Details", "Specifications", "Technical Specifications", "Attributes", "Environmental", "Packaging"]) {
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
}"""


def is_lwr_page_crawl_enabled() -> bool:
    e = os.environ.get
    if e("ROCHESTER_LWR_CRAWL") == "0":
        return False
    return e("ROCHESTER_LWR_CRAWL") == "1" or e("ROCHESTER_CRAWL_PRICES") == "1" or e("ROCHESTER_PAGE_CRAWL") == "1"


is_playwright_price_crawl_enabled = is_lwr_page_crawl_enabled


def _empty() -> dict:
    return {"unitPriceUsd": None, "priceTiers": [], "availabilityText": "", "specBlocks": [], "specText": "", "contentHash": ""}


async def _evaluate(page) -> dict:
    from .catalog_filters import normalize_rochester_price_tiers
    d = await page.evaluate(_EVAL_JS)
    up = d.get("unitPriceUsd")
    return {"unitPriceUsd": up if isinstance(up, (int, float)) and is_finite(up) and up > 0 else None,
            "priceTiers": normalize_rochester_price_tiers(d.get("priceTiers") or []), "availabilityText": d.get("availabilityText") or "",
            "specBlocks": d.get("specBlocks") or [], "specText": d.get("specText") or "",
            "contentHash": hashlib.sha256(str(d.get("bodySample") or "").encode()).hexdigest()[:20]}


def _playwright():
    try:
        from playwright.async_api import async_playwright
        return async_playwright
    except Exception:
        return None


async def fetch_product_page_bundle(page_url: str) -> dict:
    url = str(page_url or "").strip()
    if not test(r"^https:\/\/www\.rocelec\.com\/part\/", url, "i"):
        return _empty()
    ap = _playwright()
    if not ap:
        return _empty()
    async with ap() as p:
        browser = await p.chromium.launch(headless=True)
        try:
            page = await browser.new_page()
            await page.goto(url, wait_until="domcontentloaded", timeout=PAGE_TIMEOUT_MS)
            await page.wait_for_timeout(2800)
            return await _evaluate(page)
        except Exception as err:  # noqa: BLE001
            log.warning("[Rochester LWR extract] %s", err)
            return _empty()
        finally:
            await browser.close()


async def enrich_products_with_live_page_data(products=None, page_url_fn=None, skip_ids=None) -> list:
    lst = products if isinstance(products, list) else []
    if not is_lwr_page_crawl_enabled():
        return products
    ap = _playwright()
    if not ap:
        return lst
    skip = skip_ids or set()
    out = []
    async with ap() as p:
        browser = await p.chromium.launch(headless=True)
        try:
            page = await browser.new_page()
            for product in lst:
                if product.get("id") in skip:
                    out.append(product)
                    continue
                url = page_url_fn(product) if page_url_fn else ""
                if not url:
                    out.append(product)
                    continue
                try:
                    await page.goto(url, wait_until="domcontentloaded", timeout=PAGE_TIMEOUT_MS)
                    await page.wait_for_timeout(2200)
                    b = await _evaluate(page)
                    if b.get("unitPriceUsd") is not None:
                        product.setdefault("fields", {})["UnitPrice__c"] = {"value": str(b["unitPriceUsd"])}
                        product["_livePagePriceUsd"] = b["unitPriceUsd"]
                    if b.get("priceTiers"):
                        product["_livePagePriceTiers"] = b["priceTiers"]
                    if b.get("availabilityText"):
                        product["_liveAvailabilityText"] = b["availabilityText"]
                    if b.get("specBlocks"):
                        product["_pageSpecBlocks"] = b["specBlocks"]
                    if b.get("contentHash"):
                        product["_pageContentHash"] = b["contentHash"]
                    product["_pageExtract"] = b
                except Exception as err:  # noqa: BLE001
                    log.warning("[Rochester LWR extract] %s", err)
                out.append(product)
        finally:
            await browser.close()
    return out


async def enrich_products_with_live_page_prices(products, page_url_fn):
    return await enrich_products_with_live_page_data(products, page_url_fn)


async def fetch_unit_price_from_product_page(page_url):
    return (await fetch_product_page_bundle(page_url))["unitPriceUsd"]

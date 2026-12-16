"""Smart crawl orchestration (port of server/catalog/rochesterSmartCrawler.js)."""
from __future__ import annotations

from .crawl_index import merge_page_extract_into_index, read_indexed_product, upsert_index_from_commerce_product
from .crawl_policy import should_live_verify_stock, should_skip_page_crawl, should_use_indexed_specs
from .page_extract import enrich_products_with_live_page_data, is_lwr_page_crawl_enabled


async def index_commerce_product_batch(products=None, part_page_url_fn=None) -> list:
    return [upsert_index_from_commerce_product(p, part_page_url_fn(p) if part_page_url_fn else "") for p in products or []]


async def apply_smart_page_policy(products=None, retrieval_plan=None, part_page_url_fn=None, manifest=None) -> list:
    lst = list(products) if isinstance(products, list) else []
    if not lst:
        return lst
    skip, need = set(), []
    for product in lst:
        rec = read_indexed_product(product.get("id"))
        if rec and should_use_indexed_specs(rec, retrieval_plan):
            product["_pageSpecBlocks"] = rec.get("specBlocks")
            product["_indexedSpecs"] = True
        if rec and should_skip_page_crawl(rec, retrieval_plan):
            skip.add(product.get("id"))
            if rec.get("unitPriceUsd") is not None and product.get("fields"):
                product["fields"]["UnitPrice__c"] = {"value": str(rec["unitPriceUsd"])}
                product["_livePagePriceUsd"] = rec["unitPriceUsd"]
            if rec.get("priceTiers"):
                product["_livePagePriceTiers"] = rec["priceTiers"]
            continue
        need.append(product)
    if manifest is not None:
        manifest["smartCrawl"] = {"skipped": len(skip), "scheduled": len(need), "liveStock": should_live_verify_stock(retrieval_plan)}
    if not need or not is_lwr_page_crawl_enabled():
        return lst
    enriched = await enrich_products_with_live_page_data(lst, part_page_url_fn, skip_ids=skip)
    for p in enriched:
        if p.get("_pageExtract"):
            merge_page_extract_into_index(p.get("id"), p["_pageExtract"])
        elif p.get("_pageSpecBlocks") or p.get("_livePagePriceUsd"):
            merge_page_extract_into_index(p.get("id"), {
                "unitPriceUsd": p.get("_livePagePriceUsd"), "priceTiers": p.get("_livePagePriceTiers"),
                "availabilityText": p.get("_liveAvailabilityText"), "specBlocks": p.get("_pageSpecBlocks"),
                "contentHash": p.get("_pageContentHash"), "specText": "\n".join(b.get("text", "") for b in p.get("_pageSpecBlocks") or [])})
    return enriched

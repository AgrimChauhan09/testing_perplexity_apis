"""Planner → search hints → smart crawl (port of server/rag/rochesterRetrievalPipeline.js)."""
from __future__ import annotations

import json
import logging

from ..catalog.dynamic_crawler import get_rochester_crawl_manifest
from ..catalog.smart_crawler import apply_smart_page_policy, index_commerce_product_batch
from ..intent.query_planner import plan_rochester_retrieval, run_indexed_search_hints

log = logging.getLogger("rochester.pipeline")


async def begin_rochester_retrieval(query, commerce_plan=None, client_config=None) -> dict:
    rp = plan_rochester_retrieval(query, commerce_plan)
    hints = await run_indexed_search_hints(rp)
    m = get_rochester_crawl_manifest()
    if m is not None:
        m["retrievalPlan"] = {"strategies": rp["strategies"], "exactMpn": rp["exactMpn"] or None, "indexHits": len(hints.get("indexHits") or []),
                              "needsLiveStock": rp["needsLiveStock"], "needsLivePrice": rp["needsLivePrice"], "needsPageSpecs": rp["needsPageSpecs"]}
    log.info("[Rochester pipeline] %s", json.dumps({"strategies": rp["strategies"], "index": hints["strategy"], "liveStock": rp["needsLiveStock"],
                                                     "livePrice": rp["needsLivePrice"], "pageSpecs": rp["needsPageSpecs"]}))
    return {"retrievalPlan": rp, "indexHints": hints}


async def finalize_rochester_retrieval(products, retrieval_plan=None, part_page_url_fn=None) -> list:
    await index_commerce_product_batch(products, part_page_url_fn)
    return await apply_smart_page_policy(products, retrieval_plan, part_page_url_fn, get_rochester_crawl_manifest())

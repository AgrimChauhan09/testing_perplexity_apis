"""Link catalogue parts to their Milvus datasheets (port of the removed rochesterMarkExtraDocs.mjs).

Reads every document of the Rochester collection (chunk_index 0: related_products / product_url carry the catalogue
productIds) and marks those parts in MongoDB rochester_part_profiles (hasDocs, documentIds) and in
rochester/data/rochester_part_meta.json.gz (docs map), so the part finder and spec verification see them.
Run after every ingest. Links: the document's catalogue productIds, plus an exact orderable-MPN match from the
document's own part list when the manufacturer is the same (a sibling or another maker's part never links).

  python rochester/scripts/mark_milvus_docs.py [--dry-run]
  python rochester/scripts/mark_milvus_docs.py --check     # report only: links whose datasheet never names the part
Writes the ids it newly marks to rochester/data/mark_milvus_docs.rollback.<time>.json (unset hasDocs/documentIds to undo)
and the --check report to rochester/data/mark_milvus_docs.check.csv.
"""
from __future__ import annotations

import argparse
import asyncio
import gzip
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from rochester.env import DATA_DIR, load_env  # noqa: E402

load_env()
from pymongo import UpdateOne  # noqa: E402

from rochester.catalog.part_index import MANUFACTURER_FAMILY  # noqa: E402
from rochester.rag import part_source  # noqa: E402
from rochester.rag_lib import search_milvus as sm  # noqa: E402
from rochester.util.jsre import replace, search  # noqa: E402

FIELDS = ["chunk_id", "document_id", "related_products", "product_url", "mpns", "manufacturer", "product_generic"]


def _key(s) -> str:
    return replace(str(s or "").upper(), r"[^A-Z0-9]", "", "g")


def _families(codes) -> set:
    return {MANUFACTURER_FAMILY.get(c.strip().upper(), c.strip().upper()) for c in str(codes or "").split(";") if c.strip()}


def _products(rel) -> list:
    if isinstance(rel, str):
        try:
            rel = json.loads(rel)
        except ValueError:
            return []
    return rel if isinstance(rel, list) else []


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    cfg, client, _ = sm._deps("rochester")
    rows = await sm._query_all_sharded(client, sm._target_collections(None, cfg), "chunk_index == 0", FIELDS)
    by_pid: dict[str, set] = {}
    by_key: dict[str, set] = {}
    doc_keys: dict[str, set] = {}
    doc_fam: dict[str, set] = {}
    for r in rows:
        did = r.get("document_id")
        ids = [p.get("productId") for p in _products(r.get("related_products")) if isinstance(p, dict)]
        m = search(r"/part/([0-9A-Za-z]{18})-", str(r.get("product_url") or ""))
        ids += [m[1]] if m else []
        for pid in filter(None, ids):
            by_pid.setdefault(pid, set()).add(did)
        keys = {_key(x) for x in r.get("mpns") or [] if _key(x)} | {_key(r.get("product_generic"))}
        doc_keys.setdefault(did, set()).update(k for k in keys if k)
        doc_fam.setdefault(did, set()).update(_families(r.get("manufacturer")))
        for k in keys:
            if len(k) >= 5:
                by_key.setdefault(k, set()).add(did)
    print(f"[mark] {len(doc_keys)} Milvus documents → {len(by_pid)} catalogue parts by productId, {len(by_key)} part-number keys")

    col = await part_source.parts_collection()
    new_ids, ops, suspicious, n_mpn = [], [], [], 0
    async for d in col.find({}, {"_id": 1, "hasDocs": 1, "documentIds": 1, "keys": 1, "mpn": 1, "generic": 1, "manufacturer": 1}):
        fams = _families(d.get("manufacturer"))
        keys = {_key(k) for k in d.get("keys") or []} | {_key(d.get("mpn"))}
        docs = set(by_pid.get(d["_id"]) or set())
        by_mpn = {x for k in keys for x in by_key.get(k, set()) if doc_fam.get(x, set()) & fams}  # exact orderable, same maker
        n_mpn += bool(by_mpn - docs)
        docs |= by_mpn
        if a.check:
            gen = _key(d.get("generic"))
            for x in set(d.get("documentIds") or []) | docs:
                names = doc_keys.get(x, set())
                if names and not (keys & names) and not (gen and any(n.startswith(gen) or gen.startswith(n) for n in names if len(n) >= 4)):
                    suspicious.append((d["_id"], d.get("mpn"), x, " ".join(sorted(names)[:6])))
            continue
        if not docs:
            continue
        if d.get("hasDocs") is not True:
            new_ids.append(d["_id"])
        if d.get("hasDocs") is not True or not docs <= set(d.get("documentIds") or []):
            ops.append(UpdateOne({"_id": d["_id"]}, {"$set": {"hasDocs": True}, "$addToSet": {"documentIds": {"$each": sorted(docs)}}}))
    if a.check:
        out = DATA_DIR / "mark_milvus_docs.check.csv"
        out.write_text("productId,mpn,documentId,datasheet_parts\n" + "".join(f"{p},{m},{x},{n}\n" for p, m, x, n in suspicious), "utf-8")
        print(f"[check] {len(suspicious)} part→datasheet links whose datasheet never names the part or its family → {out}")
        return
    print(f"[mark] {len(ops)} parts to update, {len(new_ids)} newly linked ({n_mpn} parts gain a link by exact MPN + same manufacturer)")
    if a.dry_run:
        return
    (DATA_DIR / f"mark_milvus_docs.rollback.{int(time.time())}.json").write_text(json.dumps(new_ids), "utf-8")
    modified = 0
    for i in range(0, len(ops), 2000):
        modified += (await col.bulk_write(ops[i:i + 2000], ordered=False)).modified_count
    meta_file = DATA_DIR / "rochester_part_meta.json.gz"
    meta = json.loads(gzip.decompress(meta_file.read_bytes()).decode("utf-8"))
    async for d in col.find({"hasDocs": True}, {"_id": 1, "documentIds": 1}):
        meta["docs"][d["_id"]] = sorted(set(d.get("documentIds") or []))
    meta_file.write_bytes(gzip.compress(json.dumps(meta).encode("utf-8"), 9))
    print(f"[mark] mongo modified {modified}; meta now {len(meta['docs'])} parts with Milvus datasheets")


asyncio.run(main())

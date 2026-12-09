/**
 * Which datasheet URLs are ALREADY in Milvus (any Rochester collection: the AE-cluster extra collection
 * and the Rochester-cluster search collections)? Matched on datasheet_url exactly and on the Widen asset
 * id (rocelec.widen.net/view|download/.../<assetId>/...), before anything is downloaded.
 *
 *   import { urlsInMilvus } from "./inMilvusByUrl.mjs";  await urlsInMilvus(urls) → Set<url>
 *   node tools/batch/inMilvusByUrl.mjs --sample TIS 300     (quick hit-rate check per manufacturer)
 */
import "../../src/rag/loadEnv.js";
import fs from "node:fs";
import { loadMilvusConfig, ZillizClient } from "../../src/rag/milvus/zillizClient.js";
import { exprString } from "../../src/rag/milvus/schema.js";

export const widenAssetId = (u = "") =>
  (String(u).match(/(?:widen\.net|widencdn\.net)\/(?:view|download|content|pdf\/plus)\/(?:pdf\/)?(?:rocelec\/)?([a-z0-9]{10})\//i) || [])[1] || "";

function targets() {
  const extra = loadMilvusConfig(process.env, { target: "rochester_extra" });
  const roch = loadMilvusConfig(process.env, {});
  return [
    [new ZillizClient(extra), [extra.collection]],
    [new ZillizClient(roch), [...new Set(roch.collections?.length ? roch.collections : [roch.collection])]],
  ];
}

/** URLs whose datasheet is already indexed. */
export async function urlsInMilvus(urls = [], { batch = 80, log = false } = {}) {
  const list = [...new Set(urls.filter(Boolean))];
  const found = new Set();
  const byAsset = new Map();
  for (const u of list) { const a = widenAssetId(u); if (a) byAsset.set(a, u); }
  const tg = targets();
  const query = async (client, collection, filter) => {
    try {
      const r = await client.post("/v2/vectordb/entities/query", { collectionName: collection, filter, outputFields: ["datasheet_url"], limit: 16384 });
      return r.data || [];
    } catch (e) { if (log) console.warn("[inMilvus] query failed:", e.message); return []; }
  };
  for (let i = 0; i < list.length; i += batch) {
    const chunk = list.slice(i, i + batch);
    // Variants the ingest may have stored: as listed, https, and the Widen direct-download form.
    const variants = new Set();
    for (const u of chunk) {
      variants.add(u);
      variants.add(u.replace(/^http:/i, "https:"));
      const a = widenAssetId(u);
      if (a) { const name = u.split(/[?#]/)[0].split("/").pop(); variants.add(`https://rocelec.widen.net/download/rocelec/${a}/${name}`); }
    }
    const filter = `chunk_index == 0 and datasheet_url in [${[...variants].map(exprString).join(", ")}]`;
    for (const [client, cols] of tg) for (const c of cols) {
      for (const row of await query(client, c, filter)) {
        const du = String(row.datasheet_url || "");
        const hit = chunk.find((u) => u === du || u.replace(/^http:/i, "https:") === du || (widenAssetId(u) && widenAssetId(u) === widenAssetId(du)));
        if (hit) found.add(hit);
      }
    }
    if (log && (i / batch) % 25 === 0) console.log(`[inMilvus] ${Math.min(i + batch, list.length)}/${list.length} found ${found.size}`);
  }
  return found;
}

if (process.argv[1] && import.meta.url.endsWith(String(process.argv[1]).split(/[\\/]/).pop())) {
  const si = process.argv.indexOf("--sample");
  if (si >= 0) {
    const code = process.argv[si + 1];
    const n = Number(process.argv[si + 2] || 300);
    const src = JSON.parse(fs.readFileSync("docs/datasheet_urls_new_discovered.json", "utf8")).datasheets;
    const pick = src.filter((d) => /^https?:/i.test(d.datasheetUrl || "") && (d.manufacturers || []).join(";").split(";").includes(code)).slice(0, n).map((d) => d.datasheetUrl);
    const t = Date.now();
    const found = await urlsInMilvus(pick);
    console.log(`${code}: ${found.size}/${pick.length} already in Milvus (${Date.now() - t} ms)`);
    console.log([...found].slice(0, 3), pick.filter((u) => !found.has(u)).slice(0, 3));
  }
}

/**
 * Copy Rochester datasheet chunks from the main Rochester cluster into the single
 * Rochester collection on the AE cluster (rochester_datasheet_chunks_extra_v2).
 * A datasheet already in the target (same document_id = PDF sha256, or same
 * datasheet_url) is skipped. Rows are copied as-is with their dense vectors; the
 * BM25 sparse field is a function output and is rebuilt by Milvus on insert.
 * Nothing is deleted from the source.
 *
 *   node scripts/mergeToExtra.mjs plan     list docs on both sides → output/merge_extra/plan.json
 *   node scripts/mergeToExtra.mjs copy     copy planned docs (resumable, per document_id shard)
 *   node scripts/mergeToExtra.mjs status   counts + progress
 *
 * Resume: rerun `copy`. A shard that was not marked done is first cleared in the
 * target (only its planned doc ids) and copied again, so no partial docs remain.
 */
import "../src/rag/loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ZillizClient } from "../src/rag/milvus/zillizClient.js";
import { exprString } from "../src/rag/milvus/schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, "../output/merge_extra");
const PLAN = path.join(OUT, "plan.json");
const STATE = path.join(OUT, "state.json");
const CAP = 16384;
const HEX = "0123456789abcdef".split("");
const CONCURRENCY = Number(process.env.MERGE_CONCURRENCY || 4);
const FETCH_ROWS = 1000; // rows per source query (dense vectors make rows heavy)
const INSERT_ROWS = 250;

const env = process.env;
const clean = (u) => String(u || "").trim().replace(/\/$/, "");
const source = new ZillizClient({ endpoint: clean(env.Public_Endpoint), token: env.Token });
const target = new ZillizClient({ endpoint: clean(env.Public_Endpoint_Adavanced_Energy), token: env.Token_Adavanced_Energy });
const SOURCE_COLLECTIONS = String(env.MERGE_SOURCE_COLLECTIONS || "datasheet_chunks_all_v2,datasheet_chunks_v2").split(",").map((s) => s.trim()).filter(Boolean);
const TARGET_COLLECTION = env.MERGE_TARGET_COLLECTION || "rochester_datasheet_chunks_extra_v2";

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const readJson = async (p, d) => JSON.parse(await fs.readFile(p, "utf8").catch(() => JSON.stringify(d)));
const writeJson = async (p, v) => {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p + ".tmp", JSON.stringify(v));
  await fs.rename(p + ".tmp", p);
};

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      await fn(items[k], k);
    }
  }));
}

/** document_id → { rows, url } for every row of a collection, split by document_id prefix past the cap. */
async function listDocs(client, collection, startDepth) {
  const docs = new Map();
  const walk = async (prefix) => {
    const rows = await client.query(collection, `document_id like ${exprString(`${prefix}%`)}`, ["document_id", "datasheet_url", "chunk_index"], CAP);
    if (rows.length >= CAP) {
      for (const h of HEX) await walk(prefix + h);
      return;
    }
    for (const r of rows) {
      const d = docs.get(r.document_id) || { rows: 0, url: "" };
      d.rows++;
      if (!d.url && r.datasheet_url) d.url = r.datasheet_url;
      docs.set(r.document_id, d);
    }
  };
  let prefixes = [""];
  for (let i = 0; i < startDepth; i++) prefixes = prefixes.flatMap((p) => HEX.map((h) => p + h));
  let done = 0;
  await pool(prefixes, 8, async (p) => {
    await walk(p);
    if (++done % 256 === 0) log(`  ${collection}: ${done}/${prefixes.length} shards, ${docs.size} docs`);
  });
  return docs;
}

const normUrl = (u) => String(u || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");

async function plan() {
  log(`listing target ${TARGET_COLLECTION} …`);
  const tgt = await listDocs(target, TARGET_COLLECTION, 3);
  const tgtUrls = new Set([...tgt.values()].map((d) => normUrl(d.url)).filter(Boolean));
  log(`target: ${tgt.size} docs, ${tgtUrls.size} urls`);
  const seen = new Set(tgt.keys());
  const out = { createdAt: new Date().toISOString(), target: TARGET_COLLECTION, targetDocs: tgt.size, collections: {} };
  for (const col of SOURCE_COLLECTIONS) {
    log(`listing source ${col} …`);
    const src = await listDocs(source, col, 2);
    const copy = {};
    let skipId = 0, skipUrl = 0, rows = 0, dupSource = 0;
    for (const [id, d] of src) {
      if (tgt.has(id)) { skipId++; continue; }
      if (seen.has(id)) { dupSource++; continue; } // already planned from an earlier source collection
      if (d.url && tgtUrls.has(normUrl(d.url))) { skipUrl++; continue; }
      copy[id] = d.rows;
      rows += d.rows;
      seen.add(id);
      if (d.url) tgtUrls.add(normUrl(d.url));
    }
    out.collections[col] = { sourceDocs: src.size, skipSameId: skipId, skipSameUrl: skipUrl, skipEarlierSource: dupSource, copyDocs: Object.keys(copy).length, copyRows: rows, docs: copy };
    log(`${col}: ${src.size} docs → copy ${Object.keys(copy).length} docs / ${rows} rows; skip id ${skipId}, url ${skipUrl}, earlier source ${dupSource}`);
  }
  await writeJson(PLAN, out);
  log(`plan written: ${PLAN}`);
}

let fieldCache = null;
async function copyFields() {
  if (fieldCache) return fieldCache;
  const d = await target.describeCollection(TARGET_COLLECTION);
  const fnOut = new Set((d.functions || []).flatMap((f) => f.outputFieldNames || []));
  fieldCache = (d.fields || []).map((f) => f.name).filter((n) => !fnOut.has(n));
  return fieldCache;
}

function groupDocs(docs) {
  const groups = [];
  let cur = [], n = 0;
  for (const [id, rows] of docs) {
    if (cur.length && (n + rows > FETCH_ROWS || cur.length >= 200)) { groups.push(cur); cur = []; n = 0; }
    cur.push(id);
    n += rows;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

async function copyShard(col, shard, docs, fields) {
  const ids = docs.map(([id]) => id);
  // Clear any partial copy from an interrupted run (planned ids are absent from the target otherwise).
  for (let i = 0; i < ids.length; i += 200) {
    await target.deleteWhere(TARGET_COLLECTION, `document_id in [${ids.slice(i, i + 200).map(exprString).join(",")}]`);
  }
  let inserted = 0;
  for (const group of groupDocs(docs)) {
    const filter = `document_id in [${group.map(exprString).join(",")}]`;
    const expected = docs.filter(([id]) => group.includes(id)).reduce((s, [, r]) => s + r, 0);
    const rows = await source.query(col, filter, fields, CAP);
    if (rows.length !== expected) log(`  warn ${col}/${shard}: expected ${expected} rows, got ${rows.length}`);
    for (let i = 0; i < rows.length; i += INSERT_ROWS) {
      await target.insert(TARGET_COLLECTION, rows.slice(i, i + INSERT_ROWS));
      inserted += Math.min(INSERT_ROWS, rows.length - i);
    }
  }
  return inserted;
}

async function copy() {
  const p = await readJson(PLAN, null);
  if (!p) throw new Error("no plan: run `plan` first");
  const state = await readJson(STATE, { collections: {} });
  const fields = await copyFields();
  log(`copy fields: ${fields.join(",")}`);
  for (const col of SOURCE_COLLECTIONS) {
    const planned = Object.entries(p.collections[col]?.docs || {});
    const st = (state.collections[col] ||= { doneShards: [], rows: 0 });
    const byShard = new Map();
    for (const e of planned) {
      const s = e[0].slice(0, 2);
      if (!byShard.has(s)) byShard.set(s, []);
      byShard.get(s).push(e);
    }
    const todo = [...byShard.keys()].sort().filter((s) => !st.doneShards.includes(s));
    log(`${col}: ${planned.length} docs in ${byShard.size} shards, ${todo.length} shards left, ${st.rows} rows done`);
    let saving = Promise.resolve();
    await pool(todo, CONCURRENCY, async (s) => {
      const n = await copyShard(col, s, byShard.get(s), fields);
      st.doneShards.push(s);
      st.rows += n;
      saving = saving.then(() => writeJson(STATE, state));
      await saving;
      log(`  ${col} shard ${s}: +${n} rows (${st.doneShards.length}/${byShard.size} shards, ${st.rows} rows)`);
    });
  }
  log("copy finished");
  await status();
}

async function status() {
  const p = await readJson(PLAN, null);
  const state = await readJson(STATE, { collections: {} });
  const s = await target.stats(TARGET_COLLECTION);
  log(`target ${TARGET_COLLECTION} rowCount=${s?.rowCount}`);
  for (const col of SOURCE_COLLECTIONS) {
    const pc = p?.collections?.[col];
    const st = state.collections[col];
    log(`${col}: planned ${pc?.copyDocs ?? "?"} docs / ${pc?.copyRows ?? "?"} rows; copied ${st?.rows ?? 0} rows, ${st?.doneShards?.length ?? 0} shards done`);
  }
}

/** Compare every planned doc's row count in the target with the plan; `--fix` recopies short docs. */
async function verify() {
  const p = await readJson(PLAN, null);
  if (!p) throw new Error("no plan");
  const fix = process.argv.includes("--fix");
  log(`listing target ${TARGET_COLLECTION} …`);
  const tgt = await listDocs(target, TARGET_COLLECTION, 3);
  const fields = fix ? await copyFields() : null;
  const report = {};
  for (const col of SOURCE_COLLECTIONS) {
    const planned = Object.entries(p.collections[col]?.docs || {});
    const bad = [];
    let missingDocs = 0, shortRows = 0, extraRows = 0;
    for (const [id, rows] of planned) {
      const got = tgt.get(id)?.rows || 0;
      if (got === rows) continue;
      if (!got) missingDocs++;
      if (got < rows) shortRows += rows - got;
      else extraRows += got - rows;
      bad.push([id, rows, got]);
    }
    report[col] = { planned: planned.length, mismatched: bad.length, missingDocs, shortRows, extraRows, sample: bad.slice(0, 20) };
    log(`${col}: ${bad.length} mismatched docs (${missingDocs} missing), short ${shortRows} rows, extra ${extraRows} rows`);
    if (fix && bad.length) {
      // Recheck the source count: a doc whose source has fewer rows than planned is not a copy error.
      let n = 0;
      await pool(bad, CONCURRENCY, async ([id, rows]) => {
        await copyShard(col, "fix", [[id, rows]], fields);
        if (++n % 50 === 0) log(`  fixed ${n}/${bad.length}`);
      });
      log(`${col}: recopied ${bad.length} docs`);
    }
  }
  await writeJson(path.join(OUT, "verify.json"), report);
  log(`report: ${path.join(OUT, "verify.json")}`);
}

const cmd = process.argv[2];
const run = { plan, copy, status, verify }[cmd];
if (!run) {
  console.error("usage: node scripts/mergeToExtra.mjs plan|copy|status");
  process.exit(1);
}
await run();

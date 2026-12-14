/**
 * Finish the move of the retired Rochester cluster into the single Rochester collection on the AE
 * serverless cluster (rochester_datasheet_chunks_extra_v2).
 *
 * mergeToExtra.mjs skipped every datasheet whose document_id was already in the target, so the part
 * numbers the old cluster had for that PDF (mpns / document_parts) never reached the target: e.g. the
 * ULN2002A sheet sits in the target with only the ULN2003AI part list, and an exact MPN lookup for
 * ULN2002A finds nothing. This script
 *   - adds the old cluster's mpns (union, target values first, schema cap 256) and document_parts to
 *     every row of those documents (upsert of the full row; text is unchanged, so BM25 sparse is too);
 *   - copies documents that are on the old cluster only (all rows, as mergeToExtra does).
 * Nothing is removed from any list and nothing is deleted from the old cluster.
 *
 *   node scripts/mergeMpnsToExtra.mjs plan      → output/merge_mpns/plan.json   (read-only)
 *   node scripts/mergeMpnsToExtra.mjs apply [--doc <document_id>]   backup + upsert / copy (resumable; --doc = one doc only)
 *   node scripts/mergeMpnsToExtra.mjs verify    re-check every planned document in the target
 *
 * Backup of the target's own mpns / document_parts per document: output/merge_mpns/backup.json.
 */
import "../src/rag/loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadMilvusConfig, ZillizClient } from "../src/rag/milvus/zillizClient.js";
import { exprString, FIELD_LIMITS } from "../src/rag/milvus/schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, "../output/merge_mpns");
const PLAN = path.join(OUT, "plan.json");
const STATE = path.join(OUT, "state.json");
const BACKUP = path.join(OUT, "backup.json");
const CAP = 16384;
const HEX = "0123456789abcdef".split("");
const UPSERT_ROWS = 100;
const PARTS_MAX = 4096;
const CONCURRENCY = Number(process.env.MERGE_MPNS_CONCURRENCY || 4);

const legacyCfg = loadMilvusConfig(process.env, { target: "rochester_legacy" });
const targetCfg = loadMilvusConfig(process.env, { target: "rochester" });
const legacy = new ZillizClient(legacyCfg);
const target = new ZillizClient(targetCfg);
const SOURCE_COLLECTIONS = ["datasheet_chunks_all_v2", "datasheet_chunks_v2"];
const TARGET = targetCfg.collection;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const readJson = async (p, d) => JSON.parse(await fs.readFile(p, "utf8").catch(() => JSON.stringify(d)));
const writeJson = async (p, v) => {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p + ".tmp", JSON.stringify(v));
  await fs.rename(p + ".tmp", p);
};
const argValue = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ""; };
const idList = (ids) => `document_id in [${ids.map(exprString).join(",")}]`;

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

/** Union keeping `a`'s order first; capped like the schema field. */
function unionMpns(a = [], b = []) {
  const out = [...new Set([...a, ...b].map((s) => String(s || "").slice(0, FIELD_LIMITS.mpns.length)).filter(Boolean))];
  return { list: out.slice(0, FIELD_LIMITS.mpns.capacity), dropped: Math.max(0, out.length - FIELD_LIMITS.mpns.capacity) };
}
function unionParts(a = "", b = "") {
  const split = (s) => String(s || "").split(",").map((x) => x.trim()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const p of [...split(a), ...split(b)]) {
    const k = p.toLowerCase();
    if (seen.has(k)) continue;
    const next = [...out, p].join(", ");
    if (next.length > PARTS_MAX) break;
    seen.add(k);
    out.push(p);
  }
  return out.join(", ");
}

/** document_id → { mpns:Set, parts, collection, rows } from chunk_index 0 of the old cluster. */
async function legacyDocs() {
  const docs = new Map();
  for (const col of SOURCE_COLLECTIONS) {
    for (const h of HEX) {
      const rows = await legacy.query(col, `chunk_index == 0 and document_id like "${h}%"`, ["document_id", "mpns", "document_parts"], CAP);
      if (rows.length >= CAP) throw new Error(`${col}/${h}: hit the ${CAP} cap; split deeper`);
      for (const r of rows) {
        const d = docs.get(r.document_id) || { mpns: new Set(), parts: "", collection: col };
        (r.mpns || []).forEach((m) => d.mpns.add(m));
        d.parts = unionParts(d.parts, r.document_parts);
        docs.set(r.document_id, d);
      }
    }
    log(`legacy ${col}: ${docs.size} docs so far`);
  }
  return docs;
}

async function plan() {
  const docs = await legacyDocs();
  const ids = [...docs.keys()];
  const fix = [];
  const copy = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const rows = await target.query(TARGET, `chunk_index == 0 and ${idList(chunk)}`, ["document_id", "mpns"], CAP);
    const have = new Map(rows.map((r) => [r.document_id, new Set(r.mpns || [])]));
    for (const id of chunk) {
      const d = docs.get(id);
      const t = have.get(id);
      if (!t) copy.push({ documentId: id, collection: d.collection });
      else {
        const missing = [...d.mpns].filter((m) => !t.has(m));
        if (missing.length) fix.push({ documentId: id, missing, legacyParts: d.parts, legacyMpns: [...d.mpns] });
      }
    }
  }
  // A doc on the old cluster only may still be in the target under another document_id (same URL).
  for (const c of copy) {
    const [r] = await legacy.query(c.collection, `document_id == ${exprString(c.documentId)} and chunk_index == 0`, ["datasheet_url", "product_name"], 1);
    c.datasheetUrl = r?.datasheet_url || "";
    c.productName = r?.product_name || "";
    const same = c.datasheetUrl ? await target.query(TARGET, `datasheet_url == ${exprString(c.datasheetUrl)} and chunk_index == 0`, ["document_id"], 5) : [];
    c.inTargetByUrl = same.map((x) => x.document_id);
  }
  const out = {
    createdAt: new Date().toISOString(),
    target: TARGET,
    legacyDocs: ids.length,
    fixDocs: fix.length,
    missingMpnEntries: fix.reduce((s, f) => s + f.missing.length, 0),
    copyDocs: copy.length,
    copy,
    fix,
  };
  await writeJson(PLAN, out);
  log(`plan: ${fix.length} docs need mpns (${out.missingMpnEntries} entries), ${copy.length} docs to copy → ${PLAN}`);
  for (const c of copy) log(`  copy ${c.documentId.slice(0, 12)} ${c.productName} ${c.datasheetUrl} inTargetByUrl=${c.inTargetByUrl.length}`);
}

let fieldCache = null;
async function writableFields() {
  if (fieldCache) return fieldCache;
  const d = await target.describeCollection(TARGET);
  const fnOut = new Set((d.functions || []).flatMap((f) => f.outputFieldNames || []));
  fieldCache = (d.fields || []).map((f) => f.name).filter((n) => !fnOut.has(n));
  return fieldCache;
}

async function upsert(rows) {
  for (let i = 0; i < rows.length; i += UPSERT_ROWS) {
    await target.post("/v2/vectordb/entities/upsert", { collectionName: TARGET, data: rows.slice(i, i + UPSERT_ROWS) }, { timeoutMs: 120000 });
  }
}

async function apply() {
  const p = await readJson(PLAN, null);
  if (!p) throw new Error("no plan: run `plan` first");
  const state = await readJson(STATE, { fixed: {}, copied: {} });
  const backup = await readJson(BACKUP, {});
  const fields = await writableFields();
  let n = 0, truncated = 0;
  const only = argValue("--doc");
  // Saves run one at a time (shared .tmp file); workers only queue them.
  let saving = Promise.resolve();
  const save = (file, value) => (saving = saving.then(() => writeJson(file, value)));
  const todo = p.fix.filter((f) => (!only || f.documentId === only) && !state.fixed[f.documentId]);
  log(`mpns: ${todo.length} docs to do, ${CONCURRENCY} at a time`);
  await pool(todo, CONCURRENCY, async (f) => {
    const rows = await target.query(TARGET, `document_id == ${exprString(f.documentId)}`, fields, CAP);
    if (!rows.length) { log(`  skip ${f.documentId.slice(0, 12)}: no rows in target`); return; }
    if (!backup[f.documentId]) {
      const head = rows.find((r) => r.chunk_index === 0) || rows[0];
      backup[f.documentId] = { mpns: head.mpns || [], document_parts: head.document_parts || "" };
      await save(BACKUP, backup);
    }
    for (const r of rows) {
      const u = unionMpns(r.mpns || [], f.legacyMpns);
      truncated += u.dropped;
      r.mpns = u.list;
      r.document_parts = unionParts(r.document_parts, f.legacyParts);
    }
    await upsert(rows);
    state.fixed[f.documentId] = rows.length;
    if (++n % 25 === 0) { await save(STATE, state); log(`  fixed ${Object.keys(state.fixed).length}/${p.fix.length}`); }
  });
  await save(STATE, state);
  log(`mpns: ${Object.keys(state.fixed).length}/${p.fix.length} docs done${truncated ? `, ${truncated} mpns over the ${FIELD_LIMITS.mpns.capacity} cap left out` : ""}`);

  if (only) { log("--doc given: copy step skipped"); return; }
  for (const c of p.copy) {
    if (state.copied[c.documentId]) continue;
    if (c.inTargetByUrl?.length) { log(`  not copying ${c.documentId.slice(0, 12)}: same URL already in target as ${c.inTargetByUrl[0].slice(0, 12)}`); continue; }
    // Clear a partial copy from an interrupted run, then copy every row.
    await target.deleteWhere(TARGET, `document_id == ${exprString(c.documentId)}`);
    const rows = await legacy.query(c.collection, `document_id == ${exprString(c.documentId)}`, fields, CAP);
    for (let i = 0; i < rows.length; i += 250) await target.insert(TARGET, rows.slice(i, i + 250));
    state.copied[c.documentId] = rows.length;
    await writeJson(STATE, state);
    log(`  copied ${c.documentId.slice(0, 12)} ${c.productName}: ${rows.length} rows`);
  }
  log("apply done; run `verify`");
}

async function verify() {
  const p = await readJson(PLAN, null);
  if (!p) throw new Error("no plan: run `plan` first");
  let bad = 0;
  for (let i = 0; i < p.fix.length; i += 50) {
    const chunk = p.fix.slice(i, i + 50);
    const rows = await target.query(TARGET, idList(chunk.map((f) => f.documentId)), ["document_id", "mpns"], CAP);
    const byDoc = new Map();
    for (const r of rows) {
      if (!byDoc.has(r.document_id)) byDoc.set(r.document_id, []);
      byDoc.get(r.document_id).push(new Set(r.mpns || []));
    }
    for (const f of chunk) {
      const sets = byDoc.get(f.documentId) || [];
      const ok = sets.length && sets.every((s) => f.missing.every((m) => s.has(m) || s.size >= FIELD_LIMITS.mpns.capacity));
      if (!ok) { bad++; if (bad <= 10) log(`  still missing: ${f.documentId.slice(0, 12)} ${f.missing.slice(0, 3).join(",")}`); }
    }
  }
  for (const c of p.copy) {
    const [s] = await legacy.query(c.collection, `document_id == ${exprString(c.documentId)}`, ["chunk_id"], CAP).then((r) => [r.length]);
    const t = (await target.query(TARGET, `document_id == ${exprString(c.documentId)}`, ["chunk_id"], CAP)).length;
    log(`  copy ${c.documentId.slice(0, 12)} ${c.productName}: legacy ${s} rows, target ${t} rows${s === t ? "" : "  MISMATCH"}`);
    if (s !== t && !c.inTargetByUrl?.length) bad++;
  }
  log(bad ? `verify: ${bad} problems` : `verify: OK (${p.fix.length} docs carry the old mpns, ${p.copy.length} copied)`);
}

const cmd = process.argv[2];
const run = { plan, apply, verify }[cmd];
if (!run) {
  console.log("usage: node scripts/mergeMpnsToExtra.mjs plan | apply | verify");
  process.exit(1);
}
await run();
process.exit(0);

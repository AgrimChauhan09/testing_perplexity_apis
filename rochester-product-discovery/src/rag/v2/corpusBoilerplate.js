/**
 * Corpus-level boilerplate: a chunk whose exact body appears in at least
 * BOILERPLATE_MIN_DOCS different documents carries no part-specific
 * information (TI "IMPORTANT NOTICE AND DISCLAIMER" in 689 datasheets, RoHS /
 * marketing-status footnotes of the package addendum, copyright lines). Such
 * chunks are tagged content_type "boilerplate" (original kept in
 * content_type_base) and are skipped by the Milvus ingest, so they never take
 * top-k slots from real evidence.
 *
 * Idempotent: re-evaluated over the whole corpus on every run; a chunk that no
 * longer qualifies gets its original content type back.
 */
import fs from "node:fs/promises";
import path from "node:path";

import { BOILERPLATE_MIN_DOCS } from "./config.js";

/**
 * keepData: a repeated chunk that carries data — a table row or several numbers
 * (family selection tables, truth tables, assembly notes) — is NOT boilerplate.
 * Every part's datasheet repeats its family table; tagging all copies would
 * drop that table from the index entirely. Only data-free text (legal notices)
 * is tagged then.
 */
export function chunkCarriesData(text = "") {
  const body = String(text).replace(/^\[[^\]\n]*\]\s*/, "");
  return /\S \| \S/.test(body) || (body.match(/\d/g) || []).length >= 6;
}

export async function tagCorpusBoilerplate(outDir, { minDocs = BOILERPLATE_MIN_DOCS, keepData = false, log = console.log } = {}) {
  const docsDir = path.join(outDir, "docs");
  const metaFiles = (await fs.readdir(docsDir)).filter((f) => f.endsWith(".meta.json"));
  const live = [];
  const docsByHash = new Map();
  for (const f of metaFiles) {
    const meta = JSON.parse(await fs.readFile(path.join(docsDir, f), "utf8"));
    if (meta.status !== "done") continue;
    const shard = path.join(docsDir, f.replace(".meta.json", ".chunks.jsonl"));
    live.push(shard);
    const raw = await fs.readFile(shard, "utf8");
    for (const m of raw.matchAll(/"content_hash":"([0-9a-f]{64})"/g)) {
      const set = docsByHash.get(m[1]) || new Set();
      set.add(meta.documentId);
      docsByHash.set(m[1], set);
    }
  }
  const boiler = new Set([...docsByHash].filter(([, s]) => s.size >= minDocs).map(([h]) => h));
  let tagged = 0;
  let rewritten = 0;
  for (const shard of live) {
    const rows = (await fs.readFile(shard, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    let changed = false;
    for (const c of rows) {
      const isBoiler = boiler.has(c.content_hash) && !(keepData && chunkCarriesData(c.text));
      if (isBoiler && c.content_type !== "boilerplate") {
        c.content_type_base = c.content_type;
        c.content_type = "boilerplate";
        changed = true;
      } else if (!isBoiler && c.content_type === "boilerplate") {
        c.content_type = c.content_type_base || "body";
        delete c.content_type_base;
        changed = true;
      }
      if (c.content_type === "boilerplate") tagged += 1;
    }
    if (changed) {
      await fs.writeFile(shard, rows.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");
      rewritten += 1;
    }
  }
  log(`[v2:boilerplate] ${boiler.size} chunk texts repeated in ≥${minDocs} documents → ${tagged} chunks tagged (${rewritten} shards rewritten)`);
  return { boilerplateTexts: boiler.size, taggedChunks: tagged };
}

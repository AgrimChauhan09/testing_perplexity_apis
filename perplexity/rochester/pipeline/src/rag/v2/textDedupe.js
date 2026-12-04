/**
 * Near-duplicate documents by TEXT (byte-identical copies are already merged by
 * the inventory). Different files with the same datasheet text are common:
 * re-downloads with new metadata (NBSG53AMNG / NBSG53AMNR2G), one OCR text
 * shared by two catalogue PDFs (N80C186-12 / N80C186-20). Indexing both puts
 * two identical chunks in every top-k.
 *
 * Documents whose chunk-content sets have Jaccard ≥ threshold are grouped; the
 * canonical document (most chunks) keeps the chunks and gains the union of the
 * group's catalogue products, MPNs and source file ids; the others are marked
 * `status: "duplicate", duplicateOf` and are not ingested.
 */
import fs from "node:fs/promises";
import path from "node:path";

async function readJson(p) {
  return JSON.parse(await fs.readFile(p, "utf8"));
}

export async function dedupeByText(outDir, { threshold = 0.9, log = console.log } = {}) {
  const docsDir = path.join(outDir, "docs");
  const metaFiles = (await fs.readdir(docsDir)).filter((f) => f.endsWith(".meta.json"));
  const docs = [];
  for (const f of metaFiles) {
    const meta = await readJson(path.join(docsDir, f));
    if (meta.status !== "done" && meta.status !== "duplicate") continue;
    // Re-evaluate from scratch each run (canonical choice may change).
    const raw = await fs.readFile(path.join(docsDir, f.replace(".meta.json", ".chunks.jsonl")), "utf8");
    const hashes = new Set();
    for (const line of raw.split("\n")) {
      const m = line.match(/"content_hash":"([0-9a-f]{16})/);
      if (m) hashes.add(m[1]);
    }
    docs.push({ meta, metaFile: f, hashes });
  }
  const index = new Map();
  docs.forEach((d, i) => {
    for (const h of d.hashes) {
      if (!index.has(h)) index.set(h, []);
      index.get(h).push(i);
    }
  });
  const parent = docs.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < docs.length; i++) {
    const overlap = new Map();
    for (const h of docs[i].hashes) for (const j of index.get(h) || []) if (j > i) overlap.set(j, (overlap.get(j) || 0) + 1);
    for (const [j, n] of overlap) {
      const union = docs[i].hashes.size + docs[j].hashes.size - n;
      if (union && n / union >= threshold && docs[i].hashes.size >= 2) parent[find(i)] = find(j);
    }
  }
  const groups = new Map();
  docs.forEach((d, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(d);
  });

  let merged = 0;
  for (const group of groups.values()) {
    if (group.length < 2) {
      const d = group[0];
      if (d.meta.status === "duplicate") {
        d.meta.status = "done";
        delete d.meta.duplicateOf;
        await fs.writeFile(path.join(docsDir, d.metaFile), JSON.stringify(d.meta, null, 1), "utf8");
      }
      continue;
    }
    group.sort((a, b) => b.hashes.size - a.hashes.size || a.meta.documentId.localeCompare(b.meta.documentId));
    const [canon, ...dups] = group;
    const shardPath = path.join(docsDir, canon.metaFile.replace(".meta.json", ".chunks.jsonl"));
    const canonRows = (await fs.readFile(shardPath, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const products = new Map();
    const mpns = new Set(canonRows[0]?.mpns || []);
    const sourceIds = new Set(canonRows[0]?.source_file_ids || []);
    for (const p of canonRows[0]?.related_products || []) products.set(`${p.productId}|${p.productName}`, p);
    for (const d of dups) {
      const rows = (await fs.readFile(path.join(docsDir, d.metaFile.replace(".meta.json", ".chunks.jsonl")), "utf8"))
        .split("\n")
        .filter(Boolean)
        .slice(0, 1)
        .map((l) => JSON.parse(l));
      for (const p of rows[0]?.related_products || []) products.set(`${p.productId}|${p.productName}`, p);
      for (const m of rows[0]?.mpns || []) mpns.add(m);
      for (const s of rows[0]?.source_file_ids || []) sourceIds.add(s);
      d.meta.status = "duplicate";
      d.meta.duplicateOf = canon.meta.documentId;
      await fs.writeFile(path.join(docsDir, d.metaFile), JSON.stringify(d.meta, null, 1), "utf8");
    }
    const rel = [...products.values()];
    const mp = [...mpns].slice(0, 256);
    const src = [...sourceIds].slice(0, 16);
    const parts = new Set(String(canonRows[0]?.document_parts || "").split(",").map((s) => s.trim()).filter(Boolean));
    for (const p of rel) if (p.productName) parts.add(p.productName);
    const out = canonRows.map((c) => ({ ...c, related_products: rel, mpns: mp, source_file_ids: src, document_parts: [...parts].join(", ") }));
    await fs.writeFile(shardPath, out.map((c) => JSON.stringify(c)).join("\n") + "\n", "utf8");
    canon.meta.textDuplicates = dups.map((d) => d.meta.documentId);
    canon.meta.productCount = rel.length;
    canon.meta.status = "done";
    delete canon.meta.duplicateOf;
    await fs.writeFile(path.join(docsDir, canon.metaFile), JSON.stringify(canon.meta, null, 1), "utf8");
    merged += dups.length;
    log(`[v2:dedupe] ${canon.meta.fileName.slice(0, 16)} ⇐ ${dups.map((d) => d.meta.fileName.slice(0, 16)).join(", ")}`);
  }
  return { documents: docs.length, mergedDuplicates: merged };
}

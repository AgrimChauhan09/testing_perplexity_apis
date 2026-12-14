/**
 * Chunk-coverage audit for a profile's pipeline output.
 *
 *   node src/rag/auditChunkCoverage.js --profile rei [--compare path/to/old/chunks.jsonl]
 *
 * Verifies the guarantees the chunker must keep: every extracted character is
 * in some chunk, every page with text is covered, no document is truncated,
 * and chunks fit the embedder window. Exits 1 when a guarantee is violated.
 */
import fs from "node:fs";
import path from "node:path";

import { resolveManufacturerProfile } from "./manufacturerProfiles.js";
import { sectionChunkTargets } from "./chunkDocument.js";

const HEADER_RE = /^\[Datasheet: [^\]\n]*\]\n/;

function readJsonl(p) {
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function quantile(sorted, q) {
  return sorted.length ? sorted[Math.floor(q * (sorted.length - 1))] : 0;
}

export function auditChunks(chunks, extractedDir) {
  const byDoc = new Map();
  for (const c of chunks) {
    const id = c.metadata?.documentId;
    if (!byDoc.has(id)) byDoc.set(id, []);
    byDoc.get(id).push(c);
  }
  const docs = [];
  for (const [documentId, cs] of byDoc) {
    let extracted = null;
    try {
      extracted = JSON.parse(fs.readFileSync(path.join(extractedDir, `${documentId}.json`), "utf8"));
    } catch {
      /* metadata-only docs have no extracted file */
    }
    const bodyChars = cs.reduce((n, c) => n + String(c.text || "").replace(HEADER_RE, "").length, 0);
    const covered = new Set();
    for (const c of cs) {
      const a = Number(c.metadata?.page);
      const b = Number(c.metadata?.pageEnd ?? c.metadata?.page);
      if (Number.isFinite(a)) for (let p = a; p <= (Number.isFinite(b) ? b : a); p++) covered.add(p);
    }
    const textPages = (extracted?.pages || []).filter((p) => String(p.text || "").trim().length > 0).map((p) => p.page);
    const missingPages = textPages.filter((p) => !covered.has(p));
    docs.push({
      documentId,
      product: cs[0]?.metadata?.productName || "",
      chunks: cs.length,
      extractedChars: extracted?.totalChars ?? null,
      coverage: extracted?.totalChars ? bodyChars / extracted.totalChars : null,
      textPages: textPages.length,
      missingPages,
      documentParts: cs[0]?.metadata?.documentParts || "",
    });
  }
  const lens = chunks.map((c) => String(c.text || "").length).sort((a, b) => a - b);
  const cov = docs.map((d) => d.coverage).filter((v) => v != null).sort((a, b) => a - b);
  return {
    chunkCount: chunks.length,
    documentCount: docs.length,
    chunkLen: { median: quantile(lens, 0.5), p10: quantile(lens, 0.1), p90: quantile(lens, 0.9), max: lens[lens.length - 1] || 0 },
    under100Pct: lens.length ? (lens.filter((x) => x < 100).length / lens.length) * 100 : 0,
    coverage: { min: cov[0] ?? null, p10: quantile(cov, 0.1), median: quantile(cov, 0.5) },
    docsMissingPages: docs.filter((d) => d.missingPages.length),
    docsWithoutParts: docs.filter((d) => !d.documentParts),
    docs,
  };
}

function fmt(r) {
  const pct = (v) => (v == null ? "n/a" : `${(v * 100).toFixed(1)}%`);
  return [
    `chunks=${r.chunkCount} docs=${r.documentCount}`,
    `chunk length median=${r.chunkLen.median} p10=${r.chunkLen.p10} p90=${r.chunkLen.p90} max=${r.chunkLen.max}`,
    `chunks <100 chars: ${r.under100Pct.toFixed(1)}%`,
    `text coverage min=${pct(r.coverage.min)} p10=${pct(r.coverage.p10)} median=${pct(r.coverage.median)}`,
    `docs with uncovered text pages: ${r.docsMissingPages.length}`,
    `docs without documentParts: ${r.docsWithoutParts.length}`,
  ].join("\n  ");
}

async function main() {
  const args = process.argv.slice(2);
  const profile = resolveManufacturerProfile(args[args.indexOf("--profile") + 1] || "rei");
  const chunksPath = path.join(profile.outputDir, "chunks.jsonl");
  const extractedDir = path.join(profile.outputDir, "extracted");
  const report = auditChunks(readJsonl(chunksPath), extractedDir);
  console.log(`[audit] ${profile.id} NEW\n  ${fmt(report)}`);

  const cmpIdx = args.indexOf("--compare");
  if (cmpIdx >= 0 && args[cmpIdx + 1]) {
    const old = auditChunks(readJsonl(path.resolve(args[cmpIdx + 1])), extractedDir);
    console.log(`[audit] ${profile.id} OLD\n  ${fmt(old)}`);
  }

  const { max } = sectionChunkTargets();
  const problems = [];
  if (report.coverage.min != null && report.coverage.min < 0.97) problems.push("text coverage below 97%");
  if (report.docsMissingPages.length) problems.push(`${report.docsMissingPages.length} docs with uncovered pages`);
  if (report.chunkLen.max > max + 400) problems.push(`chunk longer than ${max + 400} chars`);
  for (const d of report.docsMissingPages.slice(0, 10)) {
    console.log(`  - uncovered pages ${d.missingPages.join(",")} in ${d.product || d.documentId}`);
  }
  for (const d of report.docs.filter((x) => x.coverage != null && x.coverage < 0.97).slice(0, 10)) {
    console.log(`  - low coverage ${(d.coverage * 100).toFixed(1)}% in ${d.product || d.documentId}`);
  }
  if (problems.length) {
    console.log(`[audit] FAIL: ${problems.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("[audit] PASS");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  main();
}

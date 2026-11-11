/**
 * Bulk-ingest PDF pipeline output (chunks.jsonl) into OpenSearch — idempotent, incremental.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { RAG_ROOT } from "../config.js";
import { sectionChunkTargets } from "../chunkDocument.js";
import {
  listDatasheetRagProfiles,
  profileChunksPath,
  resolveManufacturerProfile,
} from "../manufacturerProfiles.js";
import { normalizeManufacturerKey } from "../ragChunkMetadata.js";
import { ensureVectorlessIndices, INDEX_CHUNKS, INDEX_PRODUCTS } from "./indices.js";
import { getOpenSearchClient, waitForOpenSearch } from "./client.js";

const BULK_BATCH = 400;
const DEFAULT_STATE_DIR = path.join(RAG_ROOT, "output", "vectorless");

function sha256(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function normalizeMpn(mpn = "") {
  return String(mpn || "").trim();
}

function chunkRowToOpenSearchDoc(row, profileId, ingestedAt) {
  const md = row.metadata || {};
  const mpns = [];
  if (md.productName) mpns.push(normalizeMpn(md.productName));
  if (md.scopeParts) {
    for (const p of String(md.scopeParts).split(/[,;]/)) {
      const t = normalizeMpn(p);
      if (t) mpns.push(t);
    }
  }
  // Base + orderable part numbers of the datasheet (MC14528B, MC14528BCPG, …)
  // so an exact-MPN filter matches every documented variant.
  if (!md.scopeParts && md.documentParts) {
    for (const p of String(md.documentParts).split(/[,;]/)) {
      const t = normalizeMpn(p);
      if (t) mpns.push(t);
    }
  }
  const uniqueMpns = [...new Set(mpns.filter(Boolean))];
  const primaryMpn = uniqueMpns[0] || null;
  const searchable = [
    row.text,
    md.productName,
    md.productGeneric,
    md.series,
    md.documentParts,
    md.manufacturer,
    md.section,
    md.scopeParts,
    md.sectionDeviceHeader,
    md.fileName,
  ]
    .filter(Boolean)
    .join("\n");

  const contentHash = sha256(`${row.chunk_id}\n${row.text}`);

  return {
    chunk_id: row.chunk_id,
    document_id: md.documentId || null,
    filename: md.fileName || null,
    mpn: primaryMpn,
    mpn_list: uniqueMpns,
    manufacturer: md.manufacturer || null,
    manufacturer_key: normalizeManufacturerKey(md.manufacturer || ""),
    product_family: md.series || md.productGeneric || null,
    section_title: md.section || null,
    page_number: md.page != null ? Number(md.page) : null,
    chunk_text: row.text || "",
    searchable_text: searchable,
    datasheet_url: md.datasheetUrl || null,
    ingestion_timestamp: ingestedAt,
    content_hash: contentHash,
    rag_profile: profileId,
  };
}

function productDocFromChunkMeta(md, ingestedAt) {
  const mpn = normalizeMpn(md.productName);
  if (!mpn) return null;
  return {
    mpn,
    mpn_raw: mpn,
    manufacturer: md.manufacturer || null,
    manufacturer_key: normalizeManufacturerKey(md.manufacturer || ""),
    product_family: md.series || md.productGeneric || null,
    product_category: null,
    description: md.productGeneric || md.series || null,
    package: null,
    temperature_range: null,
    voltage_min: null,
    voltage_max: null,
    current_rating: null,
    lifecycle_status: null,
    datasheet_id: md.documentId || null,
    datasheet_filename: md.fileName || null,
    ingestion_timestamp: ingestedAt,
    content_hash: sha256(`${mpn}|${md.documentId}|${md.manufacturer}`),
  };
}

async function readChunksJsonl(chunksPath) {
  try {
    const raw = await fs.readFile(chunksPath, "utf8");
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

async function loadIngestionState(statePath) {
  try {
    const raw = await fs.readFile(statePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return { documents: {}, chunks: {}, lastRun: null };
  }
}

async function saveIngestionState(statePath, state) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), "utf8");
}

/** Delete chunks of a profile that are not in its current chunk files. */
async function deleteStaleChunks(client, profileId, currentByDoc) {
  let deleted = 0;
  const run = async (query) => {
    const res = await client.deleteByQuery({
      index: INDEX_CHUNKS,
      refresh: true,
      conflicts: "proceed",
      body: { query },
    });
    deleted += Number(res.body?.deleted || 0);
  };
  // Documents no longer in the profile (excluded / removed PDFs).
  await run({
    bool: {
      filter: [{ term: { rag_profile: profileId } }],
      must_not: [{ terms: { document_id: [...currentByDoc.keys()] } }],
    },
  });
  // Old chunk ids of documents that are still present (re-chunked).
  for (const [docId, ids] of currentByDoc) {
    await run({
      bool: {
        filter: [{ term: { rag_profile: profileId } }, { term: { document_id: docId } }],
        must_not: [{ terms: { chunk_id: [...ids] } }],
      },
    });
  }
  return deleted;
}

async function bulkIndex(client, index, docs, idField) {
  let indexed = 0;
  let errors = 0;
  for (let i = 0; i < docs.length; i += BULK_BATCH) {
    const slice = docs.slice(i, i + BULK_BATCH);
    const body = slice.flatMap((doc) => {
      const id = doc[idField];
      if (!id) return [];
      return [{ index: { _index: index, _id: id } }, doc];
    });
    if (!body.length) continue;
    const res = await client.bulk({ refresh: false, body });
    if (res.body.errors) {
      for (const item of res.body.items || []) {
        if (item.index?.error) errors += 1;
      }
    }
    indexed += slice.length;
  }
  await client.indices.refresh({ index });
  return { indexed, errors };
}

function parseIngestArgs(argv) {
  const opts = {
    profiles: listDatasheetRagProfiles(),
    reset: false,
    dryRun: false,
    stateDir: DEFAULT_STATE_DIR,
    forceReindex: false,
    skipUnchanged: true,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--profiles" && argv[i + 1]) {
      const ids = String(argv[++i])
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      opts.profiles = ids.map((id) => resolveManufacturerProfile(id));
    } else if (a === "--reset") opts.reset = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--force") opts.forceReindex = true;
    else if (a === "--state-dir") opts.stateDir = path.resolve(argv[++i]);
    else if (a === "--reindex-all") {
      opts.skipUnchanged = false;
      opts.forceReindex = true;
    }
  }
  return opts;
}

/**
 * @param {{ profiles?: object[], reset?: boolean, dryRun?: boolean, stateDir?: string, forceReindex?: boolean, skipUnchanged?: boolean }} opts
 */
export async function runVectorlessIngest(opts = {}) {
  const profiles = opts.profiles || listDatasheetRagProfiles();
  const statePath = path.join(opts.stateDir || DEFAULT_STATE_DIR, "ingestion_state.json");
  const summaryPath = path.join(opts.stateDir || DEFAULT_STATE_DIR, "ingestion_summary.json");
  const ingestedAt = new Date().toISOString();

  await waitForOpenSearch();
  const client = await getOpenSearchClient();
  if (opts.reset) {
    for (const index of [INDEX_CHUNKS, INDEX_PRODUCTS]) {
      const exists = await client.indices.exists({ index });
      if (exists.body) await client.indices.delete({ index });
    }
  }
  await ensureVectorlessIndices();

  const state = opts.reset ? { documents: {}, chunks: {}, lastRun: null } : await loadIngestionState(statePath);
  const chunkDocs = [];
  const productByMpn = new Map();
  const failures = [];
  const skippedDocs = [];
  const duplicateChunks = new Set();
  /** profileId → (documentId → Set(chunk_id)) of the CURRENT chunk files. */
  const currentChunksByProfile = new Map();

  for (const profile of profiles) {
    const chunksPath = profileChunksPath(profile);
    const rows = await readChunksJsonl(chunksPath);
    if (!rows) {
      failures.push({ profile: profile.id, error: `missing chunks: ${chunksPath}`, hint: "npm run rag:prepare" });
      continue;
    }

    const seenChunkIds = new Set();
    const docHashes = new Map();
    const currentByDoc = new Map();
    currentChunksByProfile.set(profile.id, currentByDoc);

    for (const row of rows) {
      const md = row.metadata || {};
      const docId = md.documentId || "unknown";
      const chunkHash = sha256(`${row.chunk_id}\n${row.text}`);

      if (seenChunkIds.has(row.chunk_id)) {
        duplicateChunks.add(row.chunk_id);
        continue;
      }
      seenChunkIds.add(row.chunk_id);
      if (!currentByDoc.has(docId)) currentByDoc.set(docId, new Set());
      currentByDoc.get(docId).add(row.chunk_id);

      if (!docHashes.has(docId)) {
        docHashes.set(docId, sha256(`${docId}|${md.fileName}|${rows.length}`));
      }

      const prevChunk = state.chunks[row.chunk_id];
      if (opts.skipUnchanged && !opts.forceReindex && prevChunk?.content_hash === chunkHash) {
        continue;
      }

      chunkDocs.push(chunkRowToOpenSearchDoc(row, profile.id, ingestedAt));
      state.chunks[row.chunk_id] = { content_hash: chunkHash, document_id: docId, profile: profile.id };

      const prod = productDocFromChunkMeta(md, ingestedAt);
      if (prod && !productByMpn.has(prod.mpn.toLowerCase())) {
        productByMpn.set(prod.mpn.toLowerCase(), prod);
      }
    }

    for (const [docId, hash] of docHashes) {
      const prev = state.documents[docId];
      if (opts.skipUnchanged && !opts.forceReindex && prev?.content_hash === hash) {
        skippedDocs.push({ documentId: docId, profile: profile.id });
        continue;
      }
      state.documents[docId] = { content_hash: hash, profile: profile.id, ingested_at: ingestedAt };
    }
  }

  const productDocs = [...productByMpn.values()];
  const summary = {
    ingestedAt,
    profiles: profiles.map((p) => p.id),
    chunkTargets: chunkDocs.length,
    productTargets: productDocs.length,
    duplicatesInSource: duplicateChunks.size,
    skippedDocuments: skippedDocs.length,
    failures,
    chunkCharConfig: sectionChunkTargets(),
    dryRun: Boolean(opts.dryRun),
  };

  if (!opts.dryRun) {
    const chunkRes = chunkDocs.length
      ? await bulkIndex(client, INDEX_CHUNKS, chunkDocs, "chunk_id")
      : { indexed: 0, errors: 0 };
    const productRes = productDocs.length
      ? await bulkIndex(client, INDEX_PRODUCTS, productDocs, "mpn")
      : { indexed: 0, errors: 0 };
    summary.indexedChunks = chunkRes.indexed;
    summary.chunkIndexErrors = chunkRes.errors;
    // Re-chunked documents get fewer/different chunk ids; upsert alone would
    // leave the old chunks searchable forever. Remove everything for these
    // profiles that is not in the current chunk files.
    summary.staleChunksDeleted = 0;
    if (!opts.reset) {
      for (const [profileId, currentByDoc] of currentChunksByProfile) {
        summary.staleChunksDeleted += await deleteStaleChunks(client, profileId, currentByDoc);
        for (const [chunkId, entry] of Object.entries(state.chunks)) {
          if (entry.profile !== profileId) continue;
          if (!currentByDoc.get(entry.document_id)?.has(chunkId)) delete state.chunks[chunkId];
        }
      }
    }
    summary.indexedProducts = productRes.indexed;
    summary.productIndexErrors = productRes.errors;
    state.lastRun = ingestedAt;
    await saveIngestionState(statePath, state);
  }

  await fs.mkdir(path.dirname(summaryPath), { recursive: true });
  await fs.writeFile(summaryPath, JSON.stringify(summary, null, 2), "utf8");
  return summary;
}

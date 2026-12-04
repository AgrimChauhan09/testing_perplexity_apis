/**
 * Source inventory: every PDF of the requested profiles, identified by the
 * SHA-256 of its bytes (not its filename / URL hash), with byte-identical
 * copies collapsed into one canonical document whose catalogue products are
 * the union of every copy's mapping.
 *
 * Why: filenames are URL hashes, so the same datasheet downloaded from two
 * URLs (or filed under two manufacturers) was chunked and indexed twice —
 * duplicate chunks crowd the top-k and split the product mapping.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { buildDocumentProductIndex, loadReiMapping, productsForDocument } from "../joinMetadata.js";

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    fs.createReadStream(filePath)
      .on("data", (d) => h.update(d))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

function productKey(p) {
  return `${p.productId || ""}|${p.productName || ""}`;
}

/**
 * @param {ReturnType<import('./config.js').resolveV2Profiles>} profiles
 * @param {{ limit?: number, log?: Function }} [opts]
 */
export async function buildSourceInventory(profiles, opts = {}) {
  const log = opts.log || (() => {});
  const byHash = new Map();
  let scanned = 0;
  let excluded = 0;
  for (const profile of profiles) {
    let mappingRows = [];
    try {
      mappingRows = await loadReiMapping(profile.mappingPath, fsp);
    } catch (err) {
      log(`[inventory] ${profile.id}: mapping not readable (${err.message}) — documents get no catalogue products`);
    }
    const index = buildDocumentProductIndex(mappingRows);
    // Recursive profiles (Advanced Energy: pdfs/<category>/<file>.pdf) list
    // relative paths; the mapping stem is always the bare file name.
    const files = (await fsp.readdir(profile.pdfDir, profile.pdfDirRecursive ? { recursive: true } : undefined))
      .map((f) => String(f))
      .filter((f) => f.toLowerCase().endsWith(".pdf"))
      .sort();
    for (const rel of files) {
      const file = path.basename(rel);
      const stem = file.replace(/\.pdf$/i, "");
      if (profile.excludedStems.has(stem)) {
        excluded += 1;
        continue;
      }
      const full = path.join(profile.pdfDir, rel);
      const hash = await sha256File(full);
      scanned += 1;
      const products = productsForDocument(stem, index);
      const entry = byHash.get(hash) || {
        documentId: hash,
        profile: profile.id,
        defaultManufacturer: profile.defaultManufacturer,
        pdfPath: full,
        pdfDir: path.dirname(full),
        fileName: file,
        size: (await fsp.stat(full)).size,
        sourceFileIds: [],
        aliases: [],
        products: [],
      };
      const isCopy = byHash.has(hash);
      const hadProducts = entry.products.length > 0;
      if (isCopy) entry.aliases.push({ profile: profile.id, path: full });
      entry.sourceFileIds.push(stem);
      const seen = new Set(entry.products.map(productKey));
      for (const p of products) {
        if (!seen.has(productKey(p))) {
          entry.products.push(p);
          seen.add(productKey(p));
        }
      }
      // A copy WITH a catalogue mapping is the better canonical source.
      if (isCopy && !hadProducts && products.length) {
        entry.profile = profile.id;
        entry.pdfPath = full;
        entry.pdfDir = path.dirname(full);
        entry.fileName = file;
        entry.defaultManufacturer = profile.defaultManufacturer;
      }
      byHash.set(hash, entry);
      if (opts.limit && byHash.size >= opts.limit) break;
    }
    if (opts.limit && byHash.size >= opts.limit) break;
  }
  const documents = [...byHash.values()];
  const duplicateCopies = documents.reduce((n, d) => n + d.aliases.length, 0);
  return {
    documents,
    stats: {
      pdfFilesScanned: scanned,
      excludedFiles: excluded,
      uniqueDocuments: documents.length,
      duplicateCopies,
      documentsWithoutProducts: documents.filter((d) => !d.products.length).length,
    },
  };
}

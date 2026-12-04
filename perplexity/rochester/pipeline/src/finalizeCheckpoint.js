/**
 * Build final JSON artifacts from output/full-catalog/checkpoint.json
 * (when the fetch phase finished but writeOutputs crashed).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCatalogConfig } from "./config.js";
import { loadCheckpoint } from "./checkpoint.js";
import { writeOutputs } from "./finalizeArtifacts.js";
import { logInfo } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const outDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(__dirname, "..", "output", "full-catalog");

const cfg = buildCatalogConfig();
const checkpointPath = path.join(outDir, "checkpoint.json");
const startedAt = Date.now();

const checkpoint = await loadCheckpoint(checkpointPath);
logInfo("Finalizing from checkpoint", {
  products: checkpoint.products.length,
  processed: checkpoint.processedIds.size,
});

let discoveredCount = checkpoint.products.length;
try {
  const raw = await import("node:fs/promises").then((fs) =>
    fs.readFile(path.join(outDir, "discovered_sitemap_products.json"), "utf8")
  );
  discoveredCount = JSON.parse(raw).count || discoveredCount;
} catch {
  /* optional */
}

const fetchedIds = new Set(checkpoint.products.map((p) => p.productId));
const failedUnique = [
  ...new Set([
    ...(checkpoint.failedIds || []),
    ...[...checkpoint.processedIds].filter((id) => !fetchedIds.has(id)),
  ]),
];

await writeOutputs({
  outDir,
  products: checkpoint.products,
  failedProductIds: failedUnique,
  runMeta: {
    _startedMs: startedAt,
    startedAt: new Date(startedAt).toISOString(),
    mode: "sitemap",
    productsDiscovered: discoveredCount,
    finalizedFromCheckpoint: true,
    config: {
      origin: cfg.origin,
      webstoreId: cfg.webstoreId,
      apiVersion: cfg.apiVersion,
      fullCatalog: true,
    },
  },
});

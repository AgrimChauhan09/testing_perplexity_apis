/**
 * Render installs only perplexity/package.json. RAG imports live under
 * ../rochester-product-discovery, so chromadb must exist in that package's node_modules.
 */
import { existsSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const discoveryDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "rochester-product-discovery"
);
const lock = path.join(discoveryDir, "package-lock.json");
if (!existsSync(lock)) {
  console.warn(
    "[install-discovery-deps] Skip — rochester-product-discovery not present (Docker-only perplexity context)."
  );
  process.exit(0);
}

console.info("[install-discovery-deps] npm ci in " + discoveryDir);
execSync("npm ci --omit=dev", { cwd: discoveryDir, stdio: "inherit", env: process.env });

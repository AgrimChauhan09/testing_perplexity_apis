#!/usr/bin/env node
/**
 * Full vectorless catalog: prepare all manufacturer PDF dirs (auto-OCR on) → OpenSearch ingest.
 * Profiles: rei, ti, nsc, onsemi, testpack (other_product_datasheets).
 * Log: output/vectorless/full_pipeline.log
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const logDir = path.join(root, "output", "vectorless");
const logPath = path.join(logDir, "full_pipeline.log");

process.env.RAG_AUTO_OCR = process.env.RAG_AUTO_OCR || "1";
process.env.RAG_AUTO_OCR_MIN_TOTAL_CHARS = process.env.RAG_AUTO_OCR_MIN_TOTAL_CHARS || "80";

const PREPARE_PROFILES = ["testpack", "rei", "nsc", "onsemi", "ti"];
const INGEST_PROFILES = "rei,ti,nsc,onsemi,testpack";

fs.mkdirSync(logDir, { recursive: true });
const logStream = fs.createWriteStream(logPath, { flags: "a" });

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  logStream.write(line);
  process.stdout.write(line);
}

function runNode(args) {
  return new Promise((resolve, reject) => {
    log(`$ node ${args.join(" ")}`);
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, RAG_AUTO_OCR: "1" },
    });
    child.stdout.on("data", (d) => {
      logStream.write(d);
      process.stdout.write(d);
    });
    child.stderr.on("data", (d) => {
      logStream.write(d);
      process.stderr.write(d);
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`exit ${code}: node ${args.join(" ")}`));
    });
  });
}

try {
  log(
    `=== START extended vectorless pipeline (OCR only when extracted chars < ${process.env.RAG_AUTO_OCR_MIN_TOTAL_CHARS}) ===`
  );
  for (const profile of PREPARE_PROFILES) {
    log(`--- prepare profile: ${profile} ---`);
    await runNode(["src/rag/runPipeline.js", "--profile", profile]);
    log(`prepare done: ${profile}`);
  }
  log("--- OpenSearch ingest (all profiles, reindex-all) ---");
  await runNode([
    "src/rag/opensearch/runVectorlessIngest.js",
    "--profiles",
    INGEST_PROFILES,
    "--reindex-all",
  ]);
  log("=== DONE extended vectorless pipeline ===");
} catch (err) {
  log(`FAILED: ${err.message}`);
  process.exitCode = 1;
} finally {
  logStream.end();
}

#!/usr/bin/env node
/**
 * Full catalog: REI + TI PDF prepare → OpenSearch ingest.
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
  log("=== START full vectorless prepare (rei + ti) ===");
  await runNode(["src/rag/runPipeline.js", "--profile", "rei"]);
  log("REI prepare done");
  await runNode(["src/rag/runPipeline.js", "--profile", "ti"]);
  log("TI prepare done");
  await runNode([
    "src/rag/opensearch/runVectorlessIngest.js",
    "--profiles",
    "rei,ti",
    "--reindex-all",
  ]);
  log("=== DONE full vectorless pipeline ===");
} catch (err) {
  log(`FAILED: ${err.message}`);
  process.exitCode = 1;
} finally {
  logStream.end();
}

#!/usr/bin/env node
/** Resume after testpack+rei — nsc, onsemi, ti → ingest */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const logPath = path.join(root, "output", "vectorless", "full_pipeline.log");

process.env.RAG_AUTO_OCR = "1";
process.env.RAG_AUTO_OCR_MIN_TOTAL_CHARS = process.env.RAG_AUTO_OCR_MIN_TOTAL_CHARS || "80";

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
      env: { ...process.env },
    });
    child.stdout.on("data", (d) => {
      logStream.write(d);
      process.stdout.write(d);
    });
    child.stderr.on("data", (d) => {
      logStream.write(d);
      process.stderr.write(d);
    });
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
  });
}

try {
  log("=== RESUME vectorless (nsc, onsemi, ti) — OCR only if extracted chars < 80 ===");
  for (const profile of ["nsc", "onsemi", "ti"]) {
    await runNode(["src/rag/runPipeline.js", "--profile", profile]);
    log(`prepare done: ${profile}`);
  }
  await runNode([
    "src/rag/opensearch/runVectorlessIngest.js",
    "--profiles",
    "rei,ti,nsc,onsemi,testpack",
    "--reindex-all",
  ]);
  log("=== DONE resume pipeline ===");
} catch (e) {
  log(`FAILED: ${e.message}`);
  process.exitCode = 1;
} finally {
  logStream.end();
}

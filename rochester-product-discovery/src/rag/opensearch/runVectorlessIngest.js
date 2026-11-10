#!/usr/bin/env node
import { runVectorlessIngest } from "./ingestPipeline.js";
import { listDatasheetRagProfiles, resolveManufacturerProfile } from "../manufacturerProfiles.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RAG_ROOT } from "../config.js";

const defaultStateDir = path.join(RAG_ROOT, "output", "vectorless");

function parseArgs(argv) {
  const opts = {
    profiles: listDatasheetRagProfiles(),
    reset: false,
    dryRun: false,
    stateDir: defaultStateDir,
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

const summary = await runVectorlessIngest(parseArgs(process.argv));
console.log(JSON.stringify(summary, null, 2));
if (summary.failures?.length) process.exitCode = 1;

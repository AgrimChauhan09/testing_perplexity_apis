#!/usr/bin/env node
/**
 * Periodic incremental sync (set ROCHESTER_SYNC_INTERVAL_MS, default 6h).
 * For production, prefer system cron calling runIncrementalSync.js instead.
 */
import "../loadEnv.js";
import { runIncrementalSync } from "./incrementalProductSync.js";

const INTERVAL_MS = Number(process.env.ROCHESTER_SYNC_INTERVAL_MS || 7 * 24 * 60 * 60 * 1000);
async function tick() {
  console.log("[sync:daemon] tick", new Date().toISOString());
  try {
    await runIncrementalSync({});
  } catch (err) {
    console.error("[sync:daemon] run failed", err?.message || err);
  }
}

console.log("[sync:daemon] interval ms:", INTERVAL_MS);
await tick();
setInterval(tick, INTERVAL_MS);

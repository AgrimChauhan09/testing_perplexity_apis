/**
 * Lightweight RSS/heap probes for Render 512MB diagnosis.
 * Logging only — does not change retrieval or model behavior.
 */

function mb(bytes) {
  return Math.round((Number(bytes) || 0) / 1024 / 1024);
}

export function readProcessMemory() {
  const u = process.memoryUsage();
  return {
    rssMb: mb(u.rss),
    heapUsedMb: mb(u.heapUsed),
    heapTotalMb: mb(u.heapTotal),
    externalMb: mb(u.external),
    arrayBuffersMb: mb(u.arrayBuffers),
    rss: u.rss,
    heapUsed: u.heapUsed,
    heapTotal: u.heapTotal,
    external: u.external,
    arrayBuffers: u.arrayBuffers,
  };
}

export function logProcessMemory(label, extra = {}) {
  const mem = readProcessMemory();
  const extraBits = Object.entries(extra)
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  console.log(
    `[mem] ${label} rss=${mem.rssMb}MB heapUsed=${mem.heapUsedMb}MB heapTotal=${mem.heapTotalMb}MB ` +
      `external=${mem.externalMb}MB arrayBuffers=${mem.arrayBuffersMb}MB` +
      (extraBits ? ` ${extraBits}` : "")
  );
  return mem;
}

let periodicStarted = false;

export function startPeriodicMemoryLogs(intervalMs = 60000) {
  if (periodicStarted) return;
  periodicStarted = true;
  logProcessMemory("periodic");
  setInterval(() => logProcessMemory("periodic"), intervalMs).unref();
}

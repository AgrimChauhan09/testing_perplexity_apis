const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };

function level() {
  const raw = String(process.env.LOG_LEVEL || "info").toLowerCase();
  return LEVELS[raw] ?? LEVELS.info;
}

function stamp() {
  return new Date().toISOString();
}

export function logInfo(msg, meta) {
  if (level() <= LEVELS.info) {
    console.info(`[${stamp()}] [info] ${msg}${meta ? " " + JSON.stringify(meta) : ""}`);
  }
}

export function logWarn(msg, meta) {
  if (level() <= LEVELS.warn) {
    console.warn(`[${stamp()}] [warn] ${msg}${meta ? " " + JSON.stringify(meta) : ""}`);
  }
}

export function logError(msg, meta) {
  if (level() <= LEVELS.error) {
    console.error(`[${stamp()}] [error] ${msg}${meta ? " " + JSON.stringify(meta) : ""}`);
  }
}

export function logDebug(msg, meta) {
  if (level() <= LEVELS.debug) {
    console.debug(`[${stamp()}] [debug] ${msg}${meta ? " " + JSON.stringify(meta) : ""}`);
  }
}

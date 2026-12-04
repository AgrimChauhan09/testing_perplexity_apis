import fs from "node:fs/promises";
import path from "node:path";

export async function loadCheckpoint(checkpointPath) {
  try {
    const raw = await fs.readFile(checkpointPath, "utf8");
    const data = JSON.parse(raw);
    return {
      processedIds: new Set(data.processedIds || []),
      products: Array.isArray(data.products) ? data.products : [],
      failedIds: Array.isArray(data.failedIds) ? data.failedIds : [],
      meta: data.meta || {},
    };
  } catch {
    return {
      processedIds: new Set(),
      products: [],
      failedIds: [],
      meta: {},
    };
  }
}

export async function saveCheckpoint(checkpointPath, state) {
  await fs.mkdir(path.dirname(checkpointPath), { recursive: true });
  const payload = {
    updatedAt: new Date().toISOString(),
    processedIds: [...state.processedIds],
    products: state.products,
    failedIds: state.failedIds,
    meta: state.meta,
  };
  await fs.writeFile(checkpointPath, JSON.stringify(payload), "utf8");
}

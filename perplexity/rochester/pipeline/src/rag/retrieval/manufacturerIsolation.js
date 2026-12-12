import { normalizeManufacturerKey, manufacturerHintToProfileKey } from "../ragChunkMetadata.js";
import { MANUFACTURER_PROFILES } from "../manufacturerProfiles.js";

function profileKeyFromHit(hit = {}) {
  const md = hit.metadata || {};
  if (md.manufacturerKey) return String(md.manufacturerKey);
  return normalizeManufacturerKey(md.manufacturer);
}

/** True if chunk belongs to the active manufacturer filter (conversation or query). */
export function hitMatchesManufacturerFilter(hit = {}, filter = null) {
  if (!filter) return true;
  const f =
    typeof filter === "string" ?
      normalizeManufacturerKey(filter)
    : manufacturerHintToProfileKey(filter) || normalizeManufacturerKey(filter?.search || filter?.key);
  if (!f) return true;
  const hitKey = profileKeyFromHit(hit);
  if (!hitKey) return false;

  if (f === hitKey) return true;

  const profile = MANUFACTURER_PROFILES[f];
  if (profile) {
    const label = normalizeManufacturerKey(profile.defaultManufacturer);
    if (label && label === hitKey) return true;
  }

  if (f === "stmicro" && /stmicro|st micro/i.test(String(hit.metadata?.manufacturer || ""))) {
    return true;
  }

  return false;
}

/**
 * Drop cross-manufacturer evidence when a filter is active.
 * Without a filter, all ingested manufacturer corpora may contribute hits.
 */
export function filterHitsByManufacturer(results = [], filter = null) {
  if (!filter) return results;
  const kept = results.filter((h) => hitMatchesManufacturerFilter(h, filter));
  return kept.length ? kept : results;
}

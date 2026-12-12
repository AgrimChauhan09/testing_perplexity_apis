/**
 * MPN resolution — normalize case/spacing/hyphens but never merge distinct suffixes.
 */
import {
  extractPartCandidates,
  extractRequestedCatalogPart,
  isPartLikeToken,
  normalizePartKey,
  sanitizePartTypography,
} from "../partNumbers.js";

export function normalizeMpnForLookup(mpn = "") {
  return sanitizePartTypography(mpn).toUpperCase();
}

/**
 * @param {string} userMpn
 * @param {string[]} catalogMpns
 * @returns {{ status: 'exact'|'possible'|'none', exact: string|null, possibleMatches: string[], userMpn: string }}
 */
export function resolveMpnAgainstCatalog(userMpn = "", catalogMpns = []) {
  const user = normalizeMpnForLookup(userMpn);
  if (!user) {
    return { status: "none", exact: null, possibleMatches: [], userMpn: userMpn };
  }
  const userKey = normalizePartKey(user);
  const catalog = (catalogMpns || []).map((m) => String(m || "").trim()).filter(Boolean);

  for (const row of catalog) {
    if (normalizeMpnForLookup(row) === user) {
      return { status: "exact", exact: row, possibleMatches: [], userMpn: user };
    }
    if (normalizePartKey(row) === userKey) {
      return { status: "exact", exact: row, possibleMatches: [], userMpn: user };
    }
  }

  const prefixMatches = catalog.filter((row) => {
    const k = normalizePartKey(row);
    return k.startsWith(userKey) || userKey.startsWith(k);
  });

  if (prefixMatches.length === 1 && normalizePartKey(prefixMatches[0]) !== userKey) {
    return {
      status: "possible",
      exact: null,
      possibleMatches: prefixMatches.slice(0, 5),
      userMpn: user,
    };
  }

  if (prefixMatches.length > 1) {
    return {
      status: "possible",
      exact: null,
      possibleMatches: prefixMatches.slice(0, 8),
      userMpn: user,
    };
  }

  return { status: "none", exact: null, possibleMatches: [], userMpn: user };
}

export function extractQueryMpn(query = "") {
  const fromPhrase = extractRequestedCatalogPart(query);
  if (fromPhrase && isPartLikeToken(fromPhrase)) return fromPhrase;
  const fromTokens = extractPartCandidates(query, { max: 1 })[0] || "";
  return fromTokens && isPartLikeToken(fromTokens) ? fromTokens : "";
}

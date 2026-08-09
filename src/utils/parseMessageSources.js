/**
 * Copilot Studio often appends reference definitions:
 *   [1]: https://example.com "Page title"
 * Inline citations use [1], [2], etc.
 *
 * Copilot Studio also emits unresolvable cite: placeholders:
 *   [1]: cite:1 "Citation-1"
 * These must be stripped before any other processing.
 */

const SOURCE_LINE =
  /^\[(\d+)\]:\s*(<?)(https?:\/\/[^\s>]+)(>?)(?:\s+"([^"]*)")?\s*$/;

/** Hostname or URL fragment → short display name for Sources list */
const HOST_DISPLAY_NAMES = [
  [/advancedenergy\.com/i, "Advanced Energy"],
  [/digikey\.com/i, "DigiKey"],
  [/mouser\.com/i, "Mouser"],
  [/newark\.com/i, "Newark"],
  [/arrow\.com/i, "Arrow"],
  [/microsoft\.com/i, "Microsoft"],
  [/powerplatform\.com/i, "Microsoft Power Platform"],
];

/** Match brand names inside Copilot citation titles */
const TITLE_BRAND_PATTERNS = [
  [/advanced\s*energy/i, "Advanced Energy"],
  [/digi-?\s*key/i, "DigiKey"],
  [/artesyn/i, "Artesyn"],
  [/mouser/i, "Mouser"],
];

/**
 * @param {string} text
 * @returns {{ body: string, sources: Array<{ id: string, url: string, title: string }> }}
 */
export function parseMessageSources(text) {
  if (!text) return { body: "", sources: [] };

  // Strip Copilot Studio cite: placeholder tokens anywhere in the text.
  // These appear as: [N]: cite:N "Citation-N"  (reference lines or inline).
  // They have no real URL so they must be removed before any other processing.
  text = text.replace(/\[\d+\]:\s*cite:\d+(?:\s+"[^"]*")?\s*/g, "").trim();

  const sources = [];
  const bodyLines = [];

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const match = trimmed.match(SOURCE_LINE);
    if (match) {
      const url = match[3].replace(/[.,;:!?)]+$/, "");
      const rawTitle = match[5]?.trim() || "";
      sources.push({
        id: match[1],
        url,
        title: resolveSourceDisplayName(url, rawTitle),
      });
    } else {
      bodyLines.push(line);
    }
  }

  const byId = new Map(sources.map((s) => [s.id, s]));
  const sorted = [...byId.values()].sort(
    (a, b) => Number(a.id) - Number(b.id)
  );

  let body = bodyLines.join("\n").trim();
  body = stripEmbeddedSourcesSection(body);
  body = collapseTableCitations(body);

  for (const s of sorted) {
    body = body.replace(
      new RegExp(`\\[${s.id}\\](?!\\[|\\()`, "g"),
      `[${s.id}](${s.url})`
    );
  }

  // Strip any remaining [N] markers that had no real URL source (cite: were already
  // removed above, but [N] inline markers may still be present with no mapping).
  const sourceIds = new Set(sorted.map((s) => s.id));
  body = body.replace(/\[(\d+)\](?!\[|\()/g, (match, id) =>
    sourceIds.has(id) ? match : ""
  );

  return { body, sources: sorted };
}

/**
 * Copilot often adds its own "Sources" numbered list in the message body.
 * We render a single SOURCES footer in the app — remove the duplicate block.
 */
function stripEmbeddedSourcesSection(body) {
  const lines = body.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    if (!isSourcesHeading(lines[i])) {
      out.push(lines[i]);
      i += 1;
      continue;
    }

    i += 1;
    while (i < lines.length && isSourceListContinuation(lines[i])) {
      i += 1;
    }
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function isSourcesHeading(line) {
  const t = line.trim();
  return (
    /^#{1,4}\s*sources\s*$/i.test(t) ||
    /^sources\s*$/i.test(t) ||
    /^\*\*sources\*\*\s*$/i.test(t)
  );
}

function isSourceListContinuation(line) {
  const t = line.trim();
  if (!t) return true;
  if (/^\d+\.\s+/.test(t)) return true;
  if (/^[-*]\s+/.test(t) && /https?:\/\//i.test(t)) return true;
  return false;
}

/** Table row in GitHub-flavored markdown */
function isTableRow(line) {
  const t = line.trim();
  return t.startsWith("|") && t.includes("|");
}

/**
 * Copilot often puts [2] on every table cell. If the whole table uses one source,
 * strip per-cell markers and put a single [n] on the heading line above the table.
 */
function collapseTableCitations(body) {
  const lines = body.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    if (!isTableRow(lines[i])) {
      out.push(lines[i]);
      i += 1;
      continue;
    }

    const citationIds = new Set();
    const tableLines = [];

    while (i < lines.length && isTableRow(lines[i])) {
      const row = lines[i];
      for (const m of row.matchAll(/\[(\d+)\]/g)) {
        citationIds.add(m[1]);
      }
      tableLines.push(row.replace(/\s*\[\d+\]/g, ""));
      i += 1;
    }

    if (citationIds.size === 1 && out.length > 0) {
      const id = [...citationIds][0];
      const headerIdx = out.length - 1;
      const header = out[headerIdx];
      if (header?.trim() && !isTableRow(header) && !/\[\d+\]/.test(header)) {
        out[headerIdx] = `${header.trimEnd()} [${id}]`;
      }
    }

    out.push(...tableLines);
  }

  return out.join("\n");
}

/**
 * Prefer a short publisher name (e.g. "Advanced Energy", "DigiKey") over long page titles.
 */
function resolveSourceDisplayName(url, rawTitle) {
  for (const [pattern, label] of HOST_DISPLAY_NAMES) {
    if (pattern.test(url)) return label;
  }

  if (rawTitle) {
    for (const [pattern, label] of TITLE_BRAND_PATTERNS) {
      if (pattern.test(rawTitle)) return label;
    }

    // e.g. "... - ARTESYN / Advanced Energy| DigiKey"
    const afterSlash = rawTitle.match(/\/\s*([^|"']+)/);
    if (afterSlash) {
      const segment = afterSlash[1].trim();
      for (const [pattern, label] of TITLE_BRAND_PATTERNS) {
        if (pattern.test(segment)) return label;
      }
    }

    const beforePipe = rawTitle.split("|")[0]?.trim();
    if (beforePipe && beforePipe.length <= 48 && !/^https?:/i.test(beforePipe)) {
      return beforePipe;
    }
  }

  return prettifyHostname(url);
}

function prettifyHostname(url) {
  try {
    const base = new URL(url).hostname.replace(/^www\./, "").split(".")[0];
    const known = {
      advancedenergy: "Advanced Energy",
      digikey: "DigiKey",
    };
    if (known[base.toLowerCase()]) return known[base.toLowerCase()];

    return base
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/energy$/i, " Energy")
      .replace(/key$/i, "Key")
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .trim();
  } catch {
    return url;
  }
}

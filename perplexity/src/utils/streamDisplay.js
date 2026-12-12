/** Copilot streams via typing activities (deltas or growing snapshots). */
export function appendStreamingChunk(accumulated, chunk) {
  if (!chunk) return accumulated;
  if (!accumulated) return chunk;
  if (chunk === accumulated) return accumulated;
  if (chunk.startsWith(accumulated)) return chunk;
  if (accumulated.endsWith(chunk)) return accumulated;
  // Server may send a full draft then a finalized rewrite (e.g. datasheet proxy URLs).
  const accHead = accumulated.slice(0, 120).replace(/\s+/g, " ").trim();
  const chunkHead = chunk.slice(0, 120).replace(/\s+/g, " ").trim();
  if (
    accHead &&
    chunkHead &&
    accHead === chunkHead &&
    Math.abs(chunk.length - accumulated.length) < accumulated.length * 0.35
  ) {
    return chunk;
  }
  return accumulated + chunk;
}

/** Copilot status lines — shown as UI status, stripped from answer body. */
const STATUS_LINE =
  /^(?:Searching(?:\s+through\s+knowledge\s+sources)?|Looking\s+(?:up|through)|Retrieving|Gathering|Checking)[^\n]*$/i;

export const STREAM_STATUS_LABELS = [
  "Searching knowledge sources…",
  "Looking up product data…",
  "Checking Advanced Energy catalog…",
  "Preparing your answer…",
];

export function extractCopilotStatusLine(text) {
  if (!text?.trim()) return null;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (STATUS_LINE.test(t)) {
      return t.endsWith("…") || t.endsWith("...") ? t : `${t}…`;
    }
  }
  return null;
}

export function stripCopilotStatusText(text) {
  if (!text) return "";
  return text
    .split("\n")
    .filter((line) => !STATUS_LINE.test(line.trim()))
    .join("\n")
    .replace(/^\s+/, "");
}

/**
 * Hide partial markdown at the start (e.g. lone "#" before the heading title arrives).
 */
export function trimIncompleteMarkdownHead(text) {
  if (!text) return "";

  const firstLine = text.split("\n")[0] ?? "";

  // Lone hash or "# " with no title yet
  if (/^#{1,6}\s*$/.test(firstLine.trim())) return "";

  // Heading started but title still too short to render cleanly
  const heading = firstLine.match(/^#{1,6}\s+(.*)$/);
  if (heading && !text.includes("\n")) {
    const title = (heading[1] || "").trim();
    if (title.length < 8) return "";
  }

  // Very short fragment that is only markdown syntax
  if (text.length <= 3 && /^#+$/.test(text.trim())) return "";

  return text;
}

/**
 * Hide trailing partial markdown so streaming does not flash raw `**`, or `|`.
 */
export function trimIncompleteMarkdownTail(text) {
  if (!text) return text;
  let lines = text.split("\n");

  while (lines.length > 0) {
    const last = lines[lines.length - 1];
    if (!last.trim()) {
      lines.pop();
      continue;
    }
    const dbl = (last.match(/\*\*/g) || []).length;
    if (dbl % 2 === 1) {
      lines.pop();
      continue;
    }
    if (last.includes("|") && !/^\|.+\|\s*$/.test(last.trim())) {
      lines.pop();
      continue;
    }
    if (/^#{1,6}\s*$/.test(last.trim())) {
      lines.pop();
      continue;
    }
    break;
  }

  return lines.join("\n");
}

/** Full pipeline for text shown while SSE is in progress. */
export function prepareStreamingDisplay(raw) {
  let text = stripCopilotStatusText(raw);
  text = trimIncompleteMarkdownHead(text);
  text = trimIncompleteMarkdownTail(text);
  return text;
}

function tableHasSeparator(block) {
  return block
    .split("\n")
    .some((line) => /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(line.trim()));
}

/**
 * Split stream into frozen paragraphs (render once) + active tail (plain text).
 * Pattern used by ChatGPT-style UIs: completed blocks never re-parse.
 */
export function splitStreamingBlocks(text) {
  if (!text.trim()) return { frozen: [], active: "" };

  const parts = text.split(/\n\n/);
  if (parts.length === 1) return { frozen: [], active: parts[0] };

  const frozen = [...parts.slice(0, -1)];
  let active = parts[parts.length - 1];

  while (frozen.length > 0) {
    const last = frozen[frozen.length - 1];
    const looksLikeTable = last.includes("|");
    if (looksLikeTable && !tableHasSeparator(last)) {
      active = `${frozen.pop()}\n\n${active}`;
    } else {
      break;
    }
  }

  return { frozen, active };
}

// ── Smooth reveal tuning (adjust for feel) ───────────────────────────────────
const REVEAL_TICK_MS = 38;
const REVEAL_CHARS = 1;
const REVEAL_CATCHUP_AT = 180;
const REVEAL_CATCHUP_CHARS = 6;
const REVEAL_FAR_BEHIND_AT = 420;
const REVEAL_FAR_BEHIND_CHARS = 12;
const FINISH_CHARS_PER_TICK = 2;

function nextVisibleIndex(target, visibleLen) {
  if (visibleLen >= target.length) return visibleLen;
  const rest = target.slice(visibleLen);
  // Prefer word boundaries for a natural reading rhythm
  const word = rest.match(/^(\s*\S+\s?)/);
  if (word && word[1].length <= 24) {
    return visibleLen + word[1].length;
  }
  const behind = target.length - visibleLen;
  if (behind > REVEAL_FAR_BEHIND_AT) return visibleLen + REVEAL_FAR_BEHIND_CHARS;
  if (behind > REVEAL_CATCHUP_AT) return visibleLen + REVEAL_CATCHUP_CHARS;
  return visibleLen + REVEAL_CHARS;
}

/**
 * Buffers SSE text, reveals smoothly behind the live target (ChatGPT-style pace).
 * Markdown cleanup runs on the visible slice only.
 */
export function createSmoothReveal({ onUpdate }) {
  let target = "";
  let visibleLen = 0;
  let timer = null;
  let finishing = false;

  function visibleRaw() {
    return target.slice(0, visibleLen);
  }

  function emit(stillStreaming) {
    const raw = visibleRaw();
    const fullyShown = visibleLen >= target.length;
    const cleaned =
      stillStreaming || !fullyShown
        ? prepareStreamingDisplay(raw)
        : prepareStreamingDisplay(target);
    onUpdate(cleaned, stillStreaming || !fullyShown, raw);
  }

  function tick() {
    if (visibleLen < target.length) {
      visibleLen = nextVisibleIndex(target, visibleLen);
      emit(!finishing);
      timer = setTimeout(tick, REVEAL_TICK_MS);
    } else if (finishing) {
      timer = null;
      emit(false);
    } else {
      timer = null;
      emit(true);
    }
  }

  function ensureRunning() {
    if (timer == null && visibleLen < target.length) {
      timer = setTimeout(tick, REVEAL_TICK_MS);
    }
  }

  return {
    push(next) {
      if (!next) return;
      if (next === target) return;
      // Final display_text can be a shorter rewrite (e.g. summary instead of a
      // streamed draft table). Accept replacements instead of keeping the draft.
      if (next.length < target.length) {
        target = next;
        visibleLen = Math.min(visibleLen, next.length);
        emit(true);
        ensureRunning();
        return;
      }
      target = next;
      ensureRunning();
    },

    finish() {
      finishing = true;
      return new Promise((resolve) => {
        const snap = () => {
          if (visibleLen < target.length) {
            visibleLen = Math.min(
              visibleLen + FINISH_CHARS_PER_TICK,
              target.length
            );
            emit(true);
            setTimeout(snap, REVEAL_TICK_MS);
          } else {
            if (timer) clearTimeout(timer);
            timer = null;
            emit(false);
            resolve(target);
          }
        };
        snap();
      });
    },

    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      finishing = false;
    },
  };
}

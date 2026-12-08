/**
 * Utility to clean Copilot AI search responses:
 * 1. Strips all emojis and non-standard icons (e.g. 🔋, 📊, 💡, 🔌, 🏢, ⚡, 🔧).
 * 2. Removes trailing "Tip:" blockquotes and recommendations.
 * 3. Removes trailing follow-up questions ("Would you like more details...").
 * 4. Removes inline citation tags ([1], [2], [1][2]) and citation footers ([1]: cite:1...).
 */

// Emoji matching regex (covers Unicode emoji ranges & symbols)
const EMOJI_REGEX =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F900}-\u{1F9FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F1E0}-\u{1F1FF}]/gu;

// Citation footer lines e.g. [1]: cite:1 "Citation-1" or [1]: https://...
const CITATION_FOOTER_REGEX =
  /^\s*\[\d+\]:\s*(?:cite:\d+|https?:\/\/[^\s]+|"[^"]*").*$/gim;

// Inline citation tags e.g. [1], [2], [1][2], [3]
const INLINE_CITATION_REGEX = /\[\d+\](?:\[\d+\])*/g;

// Follow-up question lines at the end of response
const FOLLOW_UP_QUESTION_REGEX =
  /^\s*(?:Would\s+you\s+like\s+more\s+details|Do\s+you\s+want\s+to\s+compare|Let\s+me\s+know\s+if\s+you\s+need|I'd\s+be\s+happy\s+to\s+help)[^\n]*\??\s*$/gim;

// "Tip:" blockquotes e.g. > 💡 Tip: ... or Tip: ...
const TIP_BLOCK_REGEX =
  /^\s*(?:>\s*)?(?:💡\s*)?\*?Tip:\*?\s*[^\n]+(?:\n\s*[^\n]+)*/gim;

export function hasSpecComparisonTable(text) {
  return /^\| Parameter \| Test conditions \| Temperature \| MIN \| TYP \| MAX \| Unit \|$/m.test(text);
}

/** Strip ** / escaping from markdown link labels so the UI does not show stars. */
export function sanitizeMarkdownLinkLabels(text = "") {
  return String(text || "").replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]+)\)/g,
    (_, label, url) => {
      const clean = String(label)
        .replace(/\\([*_`\[\]])/g, "$1")
        .replace(/\*{1,2}/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return `[${clean || "link"}](${url})`;
    }
  );
}

/** [Product name](https://...) → Product name inside table rows only. */
export function unwrapMarkdownLinksInTables(text) {
  return String(text || "")
    .split("\n")
    .map((line) => {
      if (!line.includes("|")) return line;
      return line.replace(/\[([^\]]+)\]\(\s*(?:https?:\/\/|www\.)[^)]+\)/g, "$1");
    })
    .join("\n");
}

function isOfficialSourcesSectionLine(line = "") {
  return /^##\s*Official sources\s*$/i.test(String(line).trim());
}

function isMarkdownSectionHeading(line = "") {
  return /^#{1,6}\s+\S/.test(String(line).trim());
}

/** Strip leftover [Model] / [Model wrappers from table cells and orphan brackets. */
function cleanLeftoverBrackets(text) {
  let inOfficialSources = false;
  return text
    .split("\n")
    .map((line) => {
      if (isOfficialSourcesSectionLine(line)) {
        inOfficialSources = true;
        return line;
      }
      if (inOfficialSources && isMarkdownSectionHeading(line) && !isOfficialSourcesSectionLine(line)) {
        inOfficialSources = false;
      }
      if (inOfficialSources) return line;

      if (line.includes("|")) {
        return line
          .split("|")
          .map((cell) => {
            const lead = cell.match(/^\s*/)?.[0] ?? "";
            const trail = cell.match(/\s*$/)?.[0] ?? "";
            let inner = cell.trim();
            if (!inner) return cell;
            inner = inner.replace(/^\[([^\]]*)\]$/, "$1");
            inner = inner.replace(/^\[+/, "").replace(/\]+$/, "");
            return `${lead}${inner}${trail}`;
          })
          .join("|");
      }
      return line.replace(/\[([^\]\n]+)\](?!\()/g, "$1");
    })
    .join("\n");
}

/** Convert common inline LaTeX from model output to readable plain text. */
function normalizeInlineMath(text) {
  let output = String(text || "");
  output = output.replace(/\[\s*([^\]\n]+)\s*\]/g, (match, inner) =>
    /\\?frac|\\(?:text|mathrm|times|cdot)|(?:\d|[A-Za-z])\s*=/.test(inner) ? inner : match
  );
  output = output
    .replace(/\\\[|\\\]/g, "")
    .replace(/\\\(|\\\)/g, "")
    .replace(/\$\$?([^$]+)\$\$?/g, "$1")
    .replace(/\\?(?:text|mathrm|mathbf)\s*\{([^{}]*)\}/g, "$1")
    // Operator commands require their LaTeX backslash. Without it, strings
    // such as "available", "voltage", and "single" can be corrupted.
    .replace(/\\(?:times|cdot)\b/g, "×")
    .replace(/\\(approx|sim)\b/g, "≈")
    .replace(/\\(geq|ge)\b/g, "≥")
    .replace(/\\(leq|le)\b/g, "≤")
    .replace(/\\pm\b/g, "±")
    .replace(/\\,/g, " ")
    .replace(/\\left|\\right/g, "")
    .replace(/\\([{}])/g, "$1");

  // Handle nested/common fractions over a few passes, including streams where
  // a renderer has already dropped the LaTeX backslash before `frac`.
  for (let pass = 0; pass < 4; pass += 1) {
    const next = output.replace(/\\?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, "($1)/($2)");
    if (next === output) break;
    output = next;
  }

  return output.replace(/\\([a-zA-Z]+)\b/g, "$1").replace(/[ \t]{2,}/g, " ");
}

/** Plain-text timing labels — stream-md does not render HTML sub/sup. */
function normalizeAssistantHtml(text) {
  let output = String(text || "");
  output = output.replace(/t\s*<sub>([^<]+)<\/sub>/gi, (_, s) => `t_${String(s).trim()}`);
  output = output.replace(/<sub>([^<]+)<\/sub>/gi, (_, s) => String(s).trim());
  output = output.replace(/<sup>([^<]+)<\/sup>/gi, (_, s) => String(s).trim());
  output = output.replace(/<\/?(?:em|strong|span|br)\b[^>]*>/gi, "");
  return output;
}

/**
 * Model often writes **Label:** paragraphs instead of markdown lists.
 * Convert those (and **Name** is/are… fact lines) so stream-md can render bullets.
 */
export function promoteFactLinesToLists(text) {
  let seenSectionHeading = false;
  let seenOpeningParagraph = false;
  return String(text || "")
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (/^#{1,6}\s/.test(trimmed)) {
        seenSectionHeading = true;
        return line;
      }
      if (!seenSectionHeading && trimmed.length > 40 && /\.\s*$/.test(trimmed)) {
        seenOpeningParagraph = true;
      }
      const allowPromotion = seenSectionHeading || seenOpeningParagraph;
      if (!allowPromotion) return line;
      if (trimmed.includes("|")) return line;
      if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) return line;
      if (/^\*\*[^*]+\*\*\s*$/.test(trimmed)) return line;

      const labeled =
        /^\*\*[^*]{1,80}\*\*\s*[:—–-]\s+\S/.test(trimmed) ||
        /^\*\*[^*]{1,80}:\*\*\s+\S/.test(trimmed);
      const namedFact =
        /^\*\*[^*]{1,60}\*\*\s+(is|are|has|have|provides|lists|was|were|offers|uses|supports|covers|includes)\b/i.test(
          trimmed
        );

      if (labeled || namedFact) return `- ${trimmed}`;
      return line;
    })
    .join("\n");
}

export function cleanAiResponseText(rawText) {
  if (!rawText) return "";

  let text = String(rawText);

  text = normalizeAssistantHtml(text);

  // Math support isn't enabled in the markdown renderer. Prevent raw LaTeX
  // delimiters/commands from appearing literally in answers.
  text = normalizeInlineMath(text);

  text = text.replace(/^\s*---\s*$/gm, "");
  text = text.replace(/\n---\s*\n/g, "\n\n");

  // 0. Unwrap markdown links only inside tables (keep links in Official sources, body text)
  text = unwrapMarkdownLinksInTables(text);
  text = sanitizeMarkdownLinkLabels(text);

  // 1. Remove Citation Footers at the bottom e.g. [1]: cite:1 ...
  text = text.replace(CITATION_FOOTER_REGEX, "");

  // 2. Remove "Tip:" blockquotes and tip callouts
  text = text.replace(TIP_BLOCK_REGEX, "");

  // 3. Remove follow-up questions at the end
  text = text.replace(FOLLOW_UP_QUESTION_REGEX, "");

  // 4. Remove inline citation markers e.g. [1], [2]
  text = text.replace(INLINE_CITATION_REGEX, "");

  // 5. Remove emojis from headings and text
  text = text.replace(EMOJI_REGEX, "");

  // 6. Clean dangling unlinked [Datasheet] tags
  text = text.replace(/\[Datasheet\](?!\()/gi, "");

  // 7. Remove leftover [brackets] from table cells / orphan wraps
  text = cleanLeftoverBrackets(text);

  // 8. Clean up trailing horizontal rules, extra empty lines at end
  text = text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/(?:\n\s*---\s*)+\s*$/, "")
    .trim();

  return text;
}

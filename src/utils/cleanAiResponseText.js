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

export function cleanAiResponseText(rawText) {
  if (!rawText) return "";

  let text = String(rawText);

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

  // 6. Clean up trailing horizontal rules, extra empty lines at end
  text = text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/(?:\n\s*---\s*)+\s*$/, "")
    .trim();

  return text;
}

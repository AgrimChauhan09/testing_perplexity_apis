/** Clean Groq grounded answers (Search API + synthesis) — not Sonar footnotes. */
import { naturalizeAssistantVoice } from "./assistantVoice.js";

/** Groq OSS models sometimes emit planning text before the user-facing answer. */
export function stripModelReasoningLeak(text = "") {
  let out = String(text || "").trim();
  if (!out) return out;

  const planningRe =
    /We need to answer based on the provided|The user asks:|Let's craft answer|We must not add|This is about support for|The instruction:|Provide bullet points summarizing|Use no raw URLs\. Provide answer/i;
  if (!planningRe.test(out)) return out;

  const craftSplit = out.split(/Let's craft answer\.?\s*/i);
  if (craftSplit.length > 1) {
    out = craftSplit[craftSplit.length - 1].trim();
  }

  out = out.replace(/^Yes\.\s*Yes\.\s*/i, "Yes. ");

  if (/^We need to answer/i.test(out)) {
    const start = out.search(
      /\n\n(?:Yes[.—] |Rochester Electronics|Here is |Here are |I couldn't find|For a |The [A-Z])/
    );
    if (start > 0) out = out.slice(start).trim();
  }

  const inlineStart = out.search(
    /(?:^|\n)(Yes[.—] |Rochester Electronics can|Rochester Electronics specializes|I couldn't find this information)/
  );
  if (inlineStart > 40 && planningRe.test(out.slice(0, inlineStart))) {
    out = out.slice(inlineStart).trim();
  }

  return out.trim();
}

export function sanitizeGroundedAnswerText(text = "") {
  let out = stripModelReasoningLeak(String(text));
  out = out.replace(/【\d+†[^】]*】/g, "");
  out = out.replace(/【[^】]*】/g, "");
  out = out.replace(/\s*†L\d+(?:-L\d+)?/gi, "");
  out = out.replace(/[ \t]+\|/g, " |");
  out = out.replace(/\|\s*†[^\n|]*/g, "|");
  out = out.replace(/\n{3,}/g, "\n\n");
  out = naturalizeAssistantVoice(out);
  return out.trim();
}

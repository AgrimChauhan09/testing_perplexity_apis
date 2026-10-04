/** Client-side parse of ## Related questions (mirrors server/answerRelatedQuestions.js). */

export function splitEmbeddedRelatedQuestions(text = "") {
  const source = String(text);
  const match = source.match(/\n##\s*Related questions\s*\n([\s\S]*)$/i);
  if (!match) {
    return { answerText: source.trim(), questions: [] };
  }

  const answerText = source.slice(0, match.index).trimEnd();
  const block = match[1] || "";
  const questions = [];

  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s/.test(trimmed)) break;
    const bullet = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
    if (bullet) {
      questions.push(bullet[1].replace(/\*\*/g, "").trim());
    }
  }

  return { answerText, questions };
}

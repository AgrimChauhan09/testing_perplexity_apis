/** Parse ## Related questions block from model answer (Groq / Standard tier). */

export function sanitizeRelatedQuestions(questions = []) {
  if (!Array.isArray(questions)) return [];

  const MATH_AND_OFFTOPIC_REGEX =
    /\b(lcm of|least common multiple|in math|stand for in math|math term|math\b|mathematics|arithmetic|prime factor|greatest common|gcd\b|gcf\b|hcf\b|algebra|calculus|geometry|polynomial|divisible by|divided by|fraction|subtraction|multiplication|square root|logarithm)\b/i;

  const valid = [];
  const seen = new Set();

  for (const item of questions) {
    if (typeof item !== "string") continue;
    const q = item.trim();
    if (!q || q.length < 5) continue;
    if (MATH_AND_OFFTOPIC_REGEX.test(q)) continue;

    const normalized = q.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    valid.push(q);
    if (valid.length >= 6) break;
  }

  return valid;
}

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

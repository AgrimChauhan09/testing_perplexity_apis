/** Parse ## Related questions block from model answer (Groq / Standard tier). */

/** Model sometimes emits several questions in one bullet separated by " - ". */
export function expandRelatedQuestionChunks(text = "") {
  let chunk = String(text || "").trim();
  if (!chunk) return [];
  chunk = chunk.replace(/^[-*•]\s+/, "").replace(/\*\*/g, "").trim();
  if (!chunk) return [];

  const pieces = chunk
    .split(/\s+-\s+(?=[A-Z"'(])/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 5);

  return pieces.length > 1 ? pieces : [chunk];
}

function parseRelatedQuestionsBlock(block = "") {
  const questions = [];
  const lines = String(block || "").split("\n");

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s/.test(trimmed)) break;

    const bullet = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
    const payload = bullet ? bullet[1] : trimmed;
    for (const q of expandRelatedQuestionChunks(payload)) {
      questions.push(q);
    }
  }

  if (!questions.length && block.trim()) {
    for (const q of expandRelatedQuestionChunks(block.trim())) {
      questions.push(q);
    }
  }

  return questions;
}

export function sanitizeRelatedQuestions(questions = []) {
  if (!Array.isArray(questions)) return [];

  const MATH_AND_OFFTOPIC_REGEX =
    /\b(lcm of|least common multiple|in math|stand for in math|math term|math\b|mathematics|arithmetic|prime factor|greatest common|gcd\b|gcf\b|hcf\b|algebra|calculus|geometry|polynomial|divisible by|divided by|fraction|subtraction|multiplication|square root|logarithm)\b/i;

  const valid = [];
  const seen = new Set();

  for (const item of questions) {
    const expanded = typeof item === "string" ? expandRelatedQuestionChunks(item) : [];
    for (const q of expanded) {
      if (!q || q.length < 5) continue;
      if (MATH_AND_OFFTOPIC_REGEX.test(q)) continue;

      const normalized = q.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      valid.push(q);
      if (valid.length >= 6) break;
    }
    if (valid.length >= 6) break;
  }

  return valid;
}

export function splitEmbeddedRelatedQuestions(text = "") {
  const source = String(text || "");
  const marker = source.search(/\s*##\s*Related questions\b/i);
  if (marker < 0) {
    return { answerText: source.trim(), questions: [] };
  }

  const answerText = source.slice(0, marker).trimEnd();
  const block = source
    .slice(marker)
    .replace(/^[\s\S]*?##\s*Related questions\s*\n?/i, "");

  return {
    answerText,
    questions: parseRelatedQuestionsBlock(block),
  };
}

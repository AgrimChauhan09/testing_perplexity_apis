/** Clean Groq grounded answers (Search API + synthesis) — not Sonar footnotes. */

export function sanitizeGroundedAnswerText(text = "") {
  let out = String(text);
  out = out.replace(/【\d+†[^】]*】/g, "");
  out = out.replace(/【[^】]*】/g, "");
  out = out.replace(/\s*†L\d+(?:-L\d+)?/gi, "");
  out = out.replace(/[ \t]+\|/g, " |");
  out = out.replace(/\|\s*†[^\n|]*/g, "|");
  out = out.replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

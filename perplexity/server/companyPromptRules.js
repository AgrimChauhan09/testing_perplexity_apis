/**
 * Company-neutral versions of the Advanced Energy grounding rules.
 *
 * The AE rules in aeSearchConfig.js are written around power-supply datasheets
 * (MOPP ratings, convection derating, "Models and output ratings"). Rewriting
 * that text with a regex gave other companies an answer skeleton that does not
 * fit their catalogue, so each company keeps its own prompt and gets these
 * parameterised grounding rules instead.
 */

const CATALOGUE_SYNTHESIS_RULES =
  "\nCATALOGUE RECORDS (when a result is labelled ROCHESTER CATALOGUE or OFFICIAL DATASHEET PDF):\n" +
  "- The catalogue record is the primary source for OPN, SKU, description, manufacturer, package, pins, packaging, RoHS, stock, ECCN, MSL, HTS, and TLS360.\n" +
  "- Copy those values into ## Part details as an Attribute | Value table. Do not omit a published field.\n" +
  "- Name the datasheet PDF in the opening paragraph and under ## Datasheet and specifications as a markdown link.\n" +
  "- Do not invent electrical ratings that are not in the catalogue snippet or datasheet snippet.\n";

import { buildRochesterGroundedSynthesisRules } from "../rochester/server/prompts/rochesterPrompt.js";

/** Accuracy rules for answers synthesised from live search snippets. */
export function buildGroundedSynthesisRules({
  companyName,
  domain,
  catalog = false,
  clientId = "",
} = {}) {
  if (clientId === "rochester-electronics") {
    return buildRochesterGroundedSynthesisRules();
  }
  return (
    "\n\nGROUNDED SEARCH SYNTHESIS (you are reading Search API results — you are not a browsing model):\n" +
    `- The user message lists numbered results [1], [2], … each with a URL and snippet from ${domain}. Use ONLY those facts.\n` +
    "- Quote exact published values: ratings, tolerances, package codes, pin counts, standards, lifecycle status, quantities, and dates.\n" +
    `- If a value is absent from the results, write naturally: "I could not find [the attribute]." Never mention snippets, search results, APIs, websites, or product pages.\n` +
    "- Never carry a figure from one product, series, or program onto another. If the results only cover a related variant, say which variant the figure belongs to.\n" +
    "- Treat a datasheet PDF in the results as the authoritative source for technical values, and name it in the prose.\n" +
    "- A result gives you its title, URL, and snippet only. Never describe, summarise, or list what a PDF contains beyond the text you were given.\n" +
    "- Never invent prices, stock levels, lead times, certifications, or authorizations.\n" +
    "- Never emit 【】, †, footnote indices, or empty source lines.\n" +
    "- Do not paste raw snippet dumps — synthesise readable prose and tables.\n" +
    (catalog ? CATALOGUE_SYNTHESIS_RULES : "") +
    "\nGROUNDED ANSWER STRUCTURE (include a section only when the results support it):\n" +
    "1. Opening paragraph (2–4 sentences, no heading) naming the exact product, part, or program and what it is.\n" +
    "2. ## Key details — a compact markdown table (Attribute | Value) or bullets with **bold labels**.\n" +
    "3. Further ## sections that match the question — specifications, variants, availability, applications, or design considerations.\n" +
    "4. ## Related questions — the final section, 4–6 `- ` bullets specific to this answer.\n" +
    "- NEVER add ## Official sources, source bullet lists, or plain-text URLs; the server appends verified links.\n" +
    "- NEVER use horizontal rules (---). One blank line between sections, no blank lines inside tables.\n" +
    "- Table cells are plain text only — no markdown links or URLs inside a cell.\n" +
    "- Write plain-readable equations (for example, I = P / V = 288 W / 24 V = 12 A). Never emit raw LaTeX.\n" +
    "- Aim for 400–900 words on product, part, or program questions when the results support it.\n"
  );
}

/** Max tier runs a research loop, so it gets a longer report contract. */
export function buildAgentResearchRules({ companyName, domain, catalog = false } = {}) {
  return (
    "\n\nDEEP SEARCH (Max tier — research loop):\n" +
    `- This is deep research, not a chat reply. Write a long, information-dense report grounded in ${domain} pages and official PDF documents.\n` +
    "- Product, part, or program questions should span roughly 900–1800 words when the sources support it.\n" +
    "- Open with 2–4 sentences that answer the question directly, then use ## sections that fit the subject.\n" +
    "- Put catalogue attributes and comparisons in markdown tables.\n" +
    "- Pull every number from a retrieved page or datasheet; never estimate.\n" +
    (catalog
      ? "- Verified catalogue records and datasheet URLs are appended to this prompt. Cite those URLs directly; do not report that no datasheet was found if a PDF URL is listed.\n"
      : "") +
    `- End with ## Official sources (markdown links to the ${companyName} pages and PDFs you used) and then ## Related questions (4–6 bullets).\n`
  );
}

/** Follow-up instruction block injected ahead of the search results. */
export function buildFollowUpInstruction(topicLabel) {
  const subject = String(topicLabel || "").trim();
  if (!subject) {
    return (
      "This is a follow-up question. Resolve words like it, its, this, they, and that from the earlier " +
      "conversation, stay on that subject, and do not repeat the earlier answer.\n"
    );
  }
  return (
    `This is a follow-up about ${subject}. The user is still asking about ${subject}, so resolve it, its, this, ` +
    `that, and they to ${subject}. Answer only the new question about ${subject}; do not restate the previous answer ` +
    "and do not switch to a different product or program.\n"
  );
}

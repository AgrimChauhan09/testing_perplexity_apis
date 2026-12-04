/**
 * Catalogue facts for datasheet-RAG turns (LITTELFUSE first; generic over the RAG profile).
 *
 * Test failures this fixes (LITTELFUSE eval, 2026-11-25):
 *  - "What is the FB series?" → "a resistor network" and "MPC = 1 nH–10 µH": FB (ferrite
 *    beads) and MPC (power inductors) are NOT in the indexed documents (134 resistor /
 *    varistor / MLCC specification sheets), so retrieval returned unrelated resistor
 *    chunks and the writer invented an identity. Unknown series now get a plain
 *    "not in the indexed documents" reply instead of an answer.
 *  - Series identity comes from the crawler mapping (series → description, category,
 *    technology), so a known series is never re-classified by the writer.
 *  - Contact questions: the address / phone / e-mail printed in the specification
 *    sheets' footers, instead of "contact details are not stated".
 *  - "What product categories …": the indexed catalogue (families → technologies →
 *    series), instead of a list the writer padded with "not explicitly listed" rows.
 */
import { lfDocumentIndex, lfDocumentsForModel, lfModelMentions } from "../intent/lfConversation.js";
import { currentRagProfile } from "../config/ragProfile.js";

const keyOf = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// Words that look like codes but are not product names.
const NOT_A_SERIES = new Set(
  "littelfuse smd smt tht rohs reach aec q200 pcb esd emi dc ac ic usa iso jis iec mil the and for rf led tcr pdf faq ppm".split(" ")
);

/** Series / part names the question is about: classifier products, "XX series", model tokens. */
function namedProducts(question = "", intent = null) {
  const out = [];
  const add = (t) => {
    const s = String(t || "").trim();
    if (s && !out.some((o) => keyOf(o) === keyOf(s))) out.push(s);
  };
  for (const p of intent?.products || []) add(p);
  for (const m of String(question).matchAll(/\b([A-Z][A-Z0-9/-]{1,11})\s+(?:series|family|product line|ferrite|inductors?|resistors?|varistors?|capacitors?)\b/g)) add(m[1]);
  for (const m of lfModelMentions(question)) add(m);
  return out.filter((p) => !NOT_A_SERIES.has(keyOf(p)) && !PACKAGE_RE.test(p) && keyOf(p).length >= 2);
}

// Package / case names (TO-220, SOT-23, DO-214, 0603 …) are not series.
const PACKAGE_RE = /^(?:TO|SOT|SOD|DO|SMA|SMB|SMC|DPAK|D2PAK|QFN|DFN|SOIC|SOP|MELF)[-\s]?\d*[A-Z]?$|^\d{4}$/i;

/** Names the user explicitly put forward as a product (classifier products or "XX series"). */
function explicitProducts(question, intent) {
  const set = new Set((intent?.products || []).map(keyOf));
  for (const m of String(question).matchAll(/\b([A-Z][A-Z0-9/-]{1,11})\s+(?:series|family|product line)\b/g)) set.add(keyOf(m[1]));
  return set;
}

function identityLine(name, doc) {
  const cat = [doc.category, doc.technology].filter(Boolean).join(" / ");
  return `- ${name}: ${doc.description || doc.documentTitle || doc.series}${cat ? ` (${cat})` : ""} — series ${doc.series}${doc.datasheetUrl ? `; document: ${doc.documentTitle || `${doc.series} datasheet`}` : ""}`;
}

const OVERVIEW_RE =
  /\b(product (?:categor\w*|types?|range|portfolio|lines?|families|search page)|what (?:types?|kinds?) of (?:products?|components?|parts?)|what (?:does|do) (?:littelfuse|littelfuse|you|they) (?:make|manufacture|offer|sell|produce)|which (?:components?|products?) (?:does|do) (?:littelfuse|littelfuse))\b/i;
const CONTACT_RE =
  /\b(contact|phone|telephone|call|e-?mail|address|headquarter\w*|office|reach (?:out|you|them|littelfuse|littelfuse)|samples?|customer service|sales (?:team|rep\w*)|support team)\b/i;

/** Indexed catalogue grouped by family / technology, with series names. */
function catalogueOverview(docs) {
  const tree = new Map();
  for (const d of docs) {
    if (!d.series || String(d.documentType || "DataSheet").toLowerCase() !== "datasheet") continue;
    const fam = d.category || "Other";
    const tech = d.technology || "Other";
    if (!tree.has(fam)) tree.set(fam, new Map());
    const t = tree.get(fam);
    if (!t.has(tech)) t.set(tech, new Set());
    t.get(tech).add(d.series);
  }
  const lines = [];
  for (const [fam, techs] of [...tree].sort((a, b) => b[1].size - a[1].size)) {
    lines.push(`- ${fam}:`);
    for (const [tech, series] of [...techs].sort((a, b) => b[1].size - a[1].size)) {
      lines.push(`  - ${tech}: ${[...series].sort().join(", ")}`);
    }
  }
  return lines.join("\n");
}

/**
 * @returns {{ block: string, unknownReply: string, unknown: string[], known: string[] }}
 *   block → appended to the writer instructions; unknownReply → answer directly (no retrieval).
 */
export function buildCatalogFacts({ question = "", intent = null, profile = currentRagProfile() } = {}) {
  const out = { block: "", unknownReply: "", unknown: [], known: [] };
  // Opt-in per profile (LITTELFUSE): its 134 documents are the whole indexed catalogue.
  if (!profile.unknownSeriesGuard && !profile.companyFacts) return out;
  const docs = lfDocumentIndex(profile);
  if (!docs.length) return out;
  const lines = [];

  // 1) identity of every named series / part (or that it is not indexed)
  const identities = [];
  for (const name of namedProducts(question, intent)) {
    const found = lfDocumentsForModel(name).docs;
    if (found.length) {
      out.known.push(name);
      identities.push(identityLine(name, found[0]));
    } else out.unknown.push(name);
  }
  if (identities.length) {
    lines.push(
      `SERIES IDENTITY (${profile.brand} catalogue — authoritative; never describe these as another component type):`,
      ...identities
    );
  }
  if (out.unknown.length) {
    lines.push(
      `NOT IN THE INDEXED ${profile.brand.toUpperCase()} DOCUMENTS: ${out.unknown.join(", ")}. Do not describe, classify or give specifications for them; say they are not in the indexed documents.`
    );
  }

  // 2) catalogue overview questions
  const named = out.known.length + out.unknown.length;
  if (OVERVIEW_RE.test(question) && !named) {
    lines.push(
      `INDEXED ${profile.brand.toUpperCase()} CATALOGUE (families → technologies → series, from the official series list). Answer category questions from this list only; do not add categories that are not listed:`,
      catalogueOverview(docs)
    );
    if (profile.catalogueScopeNote) lines.push(profile.catalogueScopeNote);
  }

  // 3) company contact facts printed in the documents
  const facts = profile.companyFacts;
  if (facts && (CONTACT_RE.test(question) || intent?.intent === "other")) {
    lines.push(
      `COMPANY CONTACT DETAILS (printed in ${profile.brand} specification sheets — give them when the user asks how to contact ${profile.shortBrand}):`,
      ...Object.entries(facts.fields).map(([k, v]) => `- ${k}: ${v}`),
      facts.note ? `(${facts.note})` : ""
    );
  }
  out.block = lines.filter(Boolean).join("\n");

  // 4) the question is only about products we do not have → answer that directly
  const explicit = explicitProducts(question, intent);
  const onlyUnknown = out.unknown.length && !out.known.length && out.unknown.every((u) => explicit.has(keyOf(u)));
  const technical = !intent || ["specification", "comparison", "datasheet", "pinout", "other", "product_discovery"].includes(intent.intent);
  if (profile.unknownSeriesGuard && onlyUnknown && technical) {
    const list = out.unknown.map((u) => `**${u}**`).join(", ");
    out.unknownReply = [
      `${list} ${out.unknown.length > 1 ? "are" : "is"} not in the ${profile.brand} documents I have indexed, so I can't give a verified description or specifications for ${out.unknown.length > 1 ? "them" : "it"}.`,
      "",
      profile.catalogueScopeNote || "",
      "",
      `For ${out.unknown.length > 1 ? "these products" : "this product"}, please check the ${profile.brand} website (${profile.siteUrl})${facts?.fields?.Phone ? ` or contact ${profile.shortBrand} at ${facts.fields.Phone}${facts.fields["E-mail"] ? ` / ${facts.fields["E-mail"]}` : ""}` : ""}.`,
    ]
      .filter((x, i, a) => x || (a[i - 1] && a[i + 1]))
      .join("\n");
  }
  return out;
}

/**
 * Sections from the PDF outline (bookmarks), with the heading-regex detector as
 * fallback. Regex headings left 16% of REI chunks as "Document", turned TOC
 * pages into "Features" and promoted random uppercase lines ("BDM CONFIGURATION
 * OUT-OF-RESET") to sections. Bookmarks are authored by the manufacturer and
 * give a real hierarchy ("6 Electrical characteristics > 6.3 Operating
 * conditions > 6.3.10 Memory characteristics").
 */
import { detectSectionsFromPages } from "../detectSections.js";

const MIN_OUTLINE_ENTRIES = 3;

function norm(s = "") {
  return String(s)
    .toLowerCase()
    .replace(/^[\s\d.]+(?=[a-z])/, "") // leading numbering "6.3.10 "
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function pathFor(stack) {
  return stack.map((e) => e.title).join(" > ");
}

/**
 * @param {{ page: number, text: string }[]} pages cleaned pages
 * @param {{ title: string, page: number, depth: number }[]} outline
 * @returns {{ section: string, sectionPath: string, startPage: number, lines: {text:string,page:number}[], text: string, source: "outline"|"heuristic" }[]}
 */
export function sectionsFromOutline(pages = [], outline = []) {
  // PowerPoint-made PDFs (Miller MMIC) carry placeholder bookmarks
  // "Slide Number 1…" — no section information, use page headings instead.
  const entries = (outline || []).filter(
    (e) => e.title && Number.isFinite(e.page) && !/^\s*(slide(\s+number)?|page|幻灯片(编号)?|スライド(番号)?)\s*\d+\s*$/i.test(e.title)
  );
  if (entries.length < MIN_OUTLINE_ENTRIES) {
    return detectSectionsFromPages(pages).map((s) => ({ ...s, sectionPath: s.section, source: "heuristic" }));
  }
  const byPage = new Map();
  for (const e of entries) {
    if (!byPage.has(e.page)) byPage.set(e.page, []);
    byPage.get(e.page).push(e);
  }
  const sections = [];
  const stack = [];
  let current = { section: "Document", sectionPath: "Document", startPage: pages[0]?.page || 1, lines: [] };
  const open = (entry, page) => {
    while (stack.length && stack[stack.length - 1].depth >= entry.depth) stack.pop();
    stack.push(entry);
    if (current.lines.some((l) => l.text.trim())) sections.push(finish(current));
    current = { section: entry.title, sectionPath: pathFor(stack), startPage: page, lines: [] };
  };

  for (const page of pages) {
    const pending = [...(byPage.get(page.page) || [])];
    const lines = String(page.text || "").split("\n");
    // Entries whose title is not printed on the page start at the page top.
    const matchable = pending.map((e) => ({ e, key: norm(e.title) }));
    const lineHits = new Map();
    let searchFrom = 0;
    for (const m of matchable) {
      if (m.key.length < 3) continue;
      for (let i = searchFrom; i < lines.length; i++) {
        const lk = norm(lines[i]);
        if (lk && (lk === m.key || (lk.startsWith(m.key) && lk.length <= m.key.length + 40))) {
          lineHits.set(m.e, i);
          searchFrom = i + 1;
          break;
        }
      }
    }
    for (const m of matchable) if (!lineHits.has(m.e)) open(m.e, page.page);
    const opensAt = new Map([...lineHits].map(([e, i]) => [i, e]));
    lines.forEach((text, i) => {
      if (opensAt.has(i)) open(opensAt.get(i), page.page);
      current.lines.push({ text, page: page.page });
    });
    current.lines.push({ text: "", page: page.page });
  }
  if (current.lines.some((l) => l.text.trim())) sections.push(finish(current));
  return sections.map((s) => ({ ...s, source: "outline" }));
}

function finish(block) {
  return {
    section: block.section,
    sectionPath: block.sectionPath,
    startPage: block.startPage,
    lines: block.lines,
    text: block.lines
      .map((l) => l.text)
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  };
}

/**
 * Print the spec-relevant chunks of a dumpMilvusDocs.mjs text file (drops TOC, revision history,
 * package drawings, notices; collapses empty table cells) so a datasheet can be read quickly.
 *
 *   node rochester/scripts/eval/gorilla/condenseDump.mjs <dump.txt> [maxChars=16000] [extraSkipRegex]
 */
import fs from "node:fs";
const [file, max = "16000", skipRe = ""] = process.argv.slice(2);
const t = fs.readFileSync(file, "utf8");
const parts = t.split(/\n### /);
const head = parts.shift();
const drop = /revision history|table of contents|mechanical|packag(e|ing) (option|information|outline)|orderable|tape and reel|important notice|trademark|electrostatic|glossary|documentation support|land pattern|marking|soldering/i;
let out = head.split("\n").slice(0,4).join("\n") + "\n";
for (const p of parts) {
  const [h, ...rest] = p.split("\n");
  if (drop.test(h)) continue;
  if (skipRe && new RegExp(skipRe, "i").test(h)) continue;
  let body = rest.filter((l) => !/^\[.* datasheet \|/.test(l) && !/^\s*\|?\s*(\|\s*)+$/.test(l)).join("\n").replace(/\n{2,}/g, "\n").replace(/(\| ){3,}/g, "| ");
  if (body.trim().length < 40) continue;
  out += `#${h.replace(/^chunk /, "")}\n${body.trim()}\n`;
  if (out.length > +max) break;
}
console.log(out);

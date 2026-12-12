import assert from "node:assert/strict";
import test from "node:test";

import { aeMilvusRowToSearchResult } from "../server/rag/aeMilvusRag.js";
import { buildAeOfficialSources, replaceAeOfficialSources } from "../server/rag/aeSources.js";

const row = (text, section, page, url, generic = "CSV") =>
  aeMilvusRowToSearchResult({ product_generic: generic, text, section, page, datasheet_url: url });

test("chunk titles use the real document kind from the chunk header", () => {
  const r = row("[CSV2000 technical reference | Advanced Energy | Absolute Maximum Ratings | pp. 9-10]\nx", "Absolute Maximum Ratings", 9, "https://ae/trn.pdf", "CSV2000");
  assert.equal(r.title, "CSV2000 technical reference — Absolute Maximum Ratings, p. 9");
  assert.equal(r.docName, "CSV2000 technical reference");
});

test("official sources: one line per PDF, every cited page, link opens on first page, markdown-safe", () => {
  const rows = [
    row("[CSV datasheet | AE | Ordering Information | p. 3]\ny", "Ordering Information", 3, "https://ae/ds.pdf"),
    row("[CSV datasheet | AE | Document | p. 2]\nz", "Document", 2, "https://ae/ds.pdf"),
    row("[CSV2000 technical reference | AE | Faults | p. 40]\nw", "Faults", 40, "https://ae/TRN-(2021).pdf", "CSV2000"),
    { title: "CSV product page", url: "https://www.advancedenergy.com/csv/" },
  ];
  const b = buildAeOfficialSources(rows);
  const lines = b.split("\n");
  assert.equal(lines[0], "## Official sources");
  assert.equal(lines.filter((l) => l.includes("ds.pdf")).length, 1, "one line for the datasheet");
  assert.match(b, /\[CSV datasheet \(PDF\)\]\(https:\/\/ae\/ds\.pdf#page=2\) — Ordering Information, p\. 3; Document, p\. 2/);
  assert.match(b, /TRN-%282021%29\.pdf#page=40/);
  assert.match(b, /\[CSV product page\]\(https:\/\/www\.advancedenergy\.com\/csv\/\)/);
});

test("replaceAeOfficialSources swaps the old block or inserts before related questions", () => {
  const block = "## Official sources\n- [X (PDF)](https://a/x.pdf#page=1)";
  assert.equal(
    replaceAeOfficialSources("A.\n\n## Official sources\n- [old](https://old)\n## Related questions\n- q?", block),
    "A.\n\n## Official sources\n- [X (PDF)](https://a/x.pdf#page=1)\n\n## Related questions\n- q?"
  );
  assert.match(replaceAeOfficialSources("A.\n\n## Related questions\n- q?", block), /A\.\n\n## Official sources[\s\S]*\n## Related questions/);
  assert.equal(replaceAeOfficialSources("A.", ""), "A.");
});

test("official sources include the series product page next to its PDFs", () => {
  const rows = [
    { aeMilvus: true, url: "https://ae/lcm300.pdf", docName: "LCM300 datasheet", where: "Document, p. 1", page: 1, series: "LCM300", productUrl: "https://www.advancedenergy.com/en-us/products/lcm300/" },
    { aeMilvus: true, url: "https://ae/lcm300-trn.pdf", docName: "LCM300 technical reference", where: "Faults, p. 40", page: 40, series: "LCM300", productUrl: "https://www.advancedenergy.com/en-us/products/lcm300/" },
  ];
  const b = buildAeOfficialSources(rows);
  assert.equal((b.match(/product page/g) || []).length, 1, "one product page line per series");
  assert.match(b, /- \[LCM300 series product page\]\(https:\/\/www\.advancedenergy\.com\/en-us\/products\/lcm300\/\)/);
});

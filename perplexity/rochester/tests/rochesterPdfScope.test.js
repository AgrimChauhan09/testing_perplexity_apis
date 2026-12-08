import assert from "node:assert/strict";
import test from "node:test";
import { rochesterPdfScope } from "../server/rag/rochesterPdfScope.js";

test("scopes a named PDF and its requested page independently of part numbers", () => {
  assert.deepEqual(rochesterPdfScope('Find R1 on page 7 of "D:\\Data\\Example circuit.pdf"'), [
    { filename: "Example circuit.pdf", url: "", page: 7 },
  ]);
  assert.equal(rochesterPdfScope("Give TLV2465's voltage gain"), null);
});

test("honors an explicit selection and keeps distinct URLs for duplicate filenames", () => {
  const references = [
    "https://example.com/one/A-1.pdf?t.download=true",
    "https://example.com/two/A-1.pdf#page=2",
  ];
  assert.deepEqual(rochesterPdfScope("Compare A-2.pdf", references), [
    { filename: "A-1.pdf", url: "https://example.com/one/A-1.pdf" },
    { filename: "A-1.pdf", url: "https://example.com/two/A-1.pdf" },
  ]);
  assert.deepEqual(rochesterPdfScope("Compare A-1.pdf and a-1.PDF"), [
    { filename: "A-1.pdf", url: "" },
  ]);
});

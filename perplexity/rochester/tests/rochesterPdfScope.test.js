import assert from "node:assert/strict";
import test from "node:test";
import { rochesterPdfScope, rochesterSpecTablePart } from "../server/rag/rochesterPdfScope.js";

test("scopes a named PDF and its requested page independently of part numbers", () => {
  assert.deepEqual(rochesterPdfScope('Find R1 on page 7 of "D:\\Data\\Example circuit.pdf"'), [
    { filename: "Example circuit.pdf", url: "", page: 7 },
  ]);
  assert.equal(rochesterPdfScope("Give TLV2465's voltage gain"), null);
});

test("routes one-part specifications with guaranteed limits to their datasheet tables", () => {
  const query = "For the TLV2465A, compare VIO, IIO, IIB, VOH, VOL, IOS, IO, and AVD. " +
    "Identify which parameters have typical values, guaranteed limits, or both. " +
    "Explain how the test conditions and temperature ranges affect interpretation of these specifications.";
  assert.equal(rochesterSpecTablePart(query), "TLV2465A");
  assert.equal(rochesterSpecTablePart("Show the electrical characteristics table for OPA333"), "OPA333");
  assert.equal(rochesterSpecTablePart("Compare OPA333 and TLV2465A guaranteed limits"), "");
  assert.equal(rochesterSpecTablePart("Show TLV2465A pricing and guaranteed limits"), "");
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

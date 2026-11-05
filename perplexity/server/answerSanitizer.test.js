import test from "node:test";
import assert from "node:assert/strict";

import {
  promoteParameterSpecTablesToBullets,
  sanitizeGroundedAnswerText,
  isMultiPartComparisonTableHeader,
} from "./answerSanitizer.js";

test("comparison table header is not treated as Parameter|Value", () => {
  const header =
    "| Specification | **NB6L295MMNTXG** (On‑Semi) | **STM32L151VCT6TR** (STMicro) | Source |";
  assert.equal(isMultiPartComparisonTableHeader(header), true);
});

test("sanitize preserves side-by-side comparison markdown table", () => {
  const raw = `Below is a comparison.

| Specification | **NB6L295MMNTXG** | **STM32L151VCT6TR** | Source |
|---------------|-------------------|---------------------|--------|
| Manufacturer | On‑Semi | STMicro | [1] |
| Package | QFN-24 | 100-QFP | [1] |
`;
  const out = sanitizeGroundedAnswerText(raw);
  assert.match(out, /\| Specification \|/);
  assert.match(out, /NB6L295MMNTXG/);
  assert.match(out, /STM32L151VCT6TR/);
  assert.doesNotMatch(out, /## Technical overview — NB6L295/i);
});

test("parameter value tables still become bullets", () => {
  const raw = `| Parameter | Value |
| --- | --- |
| Package | QFN-24 |
`;
  const out = promoteParameterSpecTablesToBullets(raw);
  assert.match(out, /\*\*Package:\*\* QFN-24/);
  assert.doesNotMatch(out, /^\| Parameter/m);
});

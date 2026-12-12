import test from "node:test";
import assert from "node:assert/strict";

import {
  promoteParameterSpecTablesToBullets,
  sanitizeGroundedAnswerText,
  isMultiPartComparisonTableHeader,
  dropHollowMarkdownTableColumns,
  sanitizeMarkdownLinkLabels,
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
  assert.doesNotMatch(out, /\|\s*Source\s*\|/i);
});

test("drops hollow Source columns from comparison tables", () => {
  const raw = `| Attribute | EN87C196NT | PEF24628EV1X | Source |
| --- | --- | --- | --- |
| Manufacturer | Intel | MaxLinear | / |
| Package | PLCC-68 | 324-BGA | / |
`;
  const out = dropHollowMarkdownTableColumns(raw);
  assert.match(out, /EN87C196NT/);
  assert.match(out, /PEF24628EV1X/);
  assert.doesNotMatch(out, /\bSource\b/i);
  assert.doesNotMatch(out, /\|\s*\/\s*\|/);
});

test("comparison summary strips tables and reuses prior Summary prose", () => {
  const raw = `## Comparison
| Attribute | EN87C196NT | PEF24628EV1X |
| --- | --- | --- |
| Package | PLCC-68 | 324-BGA |
For order-specific confirmation, contact Rochester Electronics via https://www.rocelec.com/contact-us.`;
  const out = sanitizeGroundedAnswerText(raw, {
    comparisonSummary: true,
    messages: [
      {
        role: "assistant",
        content:
          "## Summary\n\n**EN87C196NT** is a 16-bit MCU in PLCC-68. **PEF24628EV1X** is an SHDSL SoC in 324-BGA, so pick the MCU for control and the SoC for networking.",
      },
    ],
  });
  assert.doesNotMatch(out, /\| Attribute \|/);
  assert.match(out, /\*\*EN87C196NT\*\*/);
  assert.match(out, /SHDSL/i);
});

test("link labels drop leaked bold markers", () => {
  const out = sanitizeMarkdownLinkLabels(
    "[**EN87C196NT** product page](https://www.rocelec.com/part/EN87C196NT) | [**EN87C196NT** datasheet](/api/datasheet/view?url=https://example.com/a.pdf)"
  );
  assert.match(out, /\[EN87C196NT product page\]\(https:\/\/www\.rocelec\.com/);
  assert.match(out, /\[EN87C196NT datasheet\]\(\/api\/datasheet/);
  assert.doesNotMatch(out, /\[\*\*/);
});

test("product comparison tables with short model names stay tables", () => {
  const raw = `| Parameter | LCM300 | LPP300 |
| --- | --- | --- |
| Efficiency | 91% | 90% |
`;
  const out = promoteParameterSpecTablesToBullets(raw);
  assert.match(out, /^\| Parameter \| LCM300 \| LPP300 \|/m);
  assert.doesNotMatch(out, /\*\*Efficiency:\*\*/);
  const series = promoteParameterSpecTablesToBullets("| Parameter | LCM300 Series | LPP300 Series |\n| --- | --- | --- |\n| Efficiency | 91% | 90% |\n");
  assert.match(series, /^\| Parameter \| LCM300 Series \| LPP300 Series \|/m);
  const long = promoteParameterSpecTablesToBullets("| Parameter | LCM300 Variants (L, N, Q, U, W) | LPP300 Models (S12K, S24K) |\n| --- | --- | --- |\n| Current | 25 A | 24 A |\n");
  assert.match(long, /^\| Parameter \| LCM300 Variants/m);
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

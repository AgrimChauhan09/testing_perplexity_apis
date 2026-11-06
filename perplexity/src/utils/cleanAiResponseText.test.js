import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanAiResponseText, promoteFactLinesToLists } from "./cleanAiResponseText.js";

test("strips bold markers from markdown link labels", () => {
  const cleaned = cleanAiResponseText(
    "[**EN87C196NT** product page](https://www.rocelec.com/part/EN87C196NT)"
  );
  assert.match(cleaned, /\[EN87C196NT product page\]\(https:\/\/www\.rocelec\.com/);
  assert.doesNotMatch(cleaned, /\[\*\*/);
});

test("preserves markdown links outside tables (Official sources)", () => {
  const sample = [
    "## Official sources",
    "- [LPP300 Series product page](https://www.advancedenergy.com/en-us/products/ac-dc-dc-dc-power-supply-units/lpp-dc-input-power-supplies/lpp300-series/)",
    "- [LPP300 series datasheet](https://www.advancedenergy.com/en-us/pdf/lpp300-series-datasheet.pdf)",
  ].join("\n");

  const cleaned = cleanAiResponseText(sample);
  assert.match(cleaned, /\[LPP300 Series product page\]\(https:\/\/www\.advancedenergy\.com/);
  assert.match(cleaned, /\[LPP300 series datasheet\]\(https:\/\/www\.advancedenergy\.com/);
});

test("unwraps table links and leftover model brackets", () => {
  const sample = [
    "| Model | Key ratings |",
    "| --- | --- |",
    "| [eVerest RF Generator](https://www.advancedenergy.com/en-us/products/everest/) | 13 MHz |",
    "| [Paramount RF Generator] | 2 kW |",
    "| [eVerest RF Generat | 3.5 kW |",
  ].join("\n");

  const cleaned = cleanAiResponseText(sample);
  assert.doesNotMatch(cleaned, /\[eVerest/);
  assert.match(cleaned, /eVerest RF Generator/);
  assert.match(cleaned, /Paramount RF Generator/);
  assert.match(cleaned, /eVerest RF Generat/);
});

test("promotes bold-label paragraphs into markdown bullets", () => {
  const sample = [
    "## What these generators are used for",
    "",
    "**Etch and deposition:** Advanced Energy positions its RF plasma power products for etch.",
    "**Plasma process control:** The company emphasizes fast setpoint response.",
    "**eVerest** is the most advanced featured platform.",
  ].join("\n");

  const cleaned = promoteFactLinesToLists(cleanAiResponseText(sample));
  assert.match(cleaned, /^- \*\*Etch and deposition:\*\*/m);
  assert.match(cleaned, /^- \*\*Plasma process control:\*\*/m);
  assert.match(cleaned, /^- \*\*eVerest\*\* is/m);
  assert.match(cleaned, /^## What these generators are used for/m);
});

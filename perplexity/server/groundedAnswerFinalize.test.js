import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildOfficialSourcesMarkdown,
  extractProductHintsFromQuery,
  condenseNarrowFollowUpAnswer,
  finalizeGroundedSearchAnswer,
  isGenericApplicationUrl,
  polishGroundedAnswerBody,
  rankSearchResultsForQuery,
  stripOfficialSourcesSection,
} from "./groundedAnswerFinalize.js";

test("buildOfficialSourcesMarkdown uses exact search URLs", () => {
  const md = buildOfficialSourcesMarkdown(
    [
      {
        title: "LCM300 series",
        url: "https://www.advancedenergy.com/en-us/products/lcm300/",
      },
      {
        title: "LCM300 datasheet",
        url: "https://www.advancedenergy.com/en-us/pdf/lcm300-datasheet.pdf",
      },
    ],
    { query: "LCM300" }
  );
  assert.match(md, /\[LCM300 series\]\(https:\/\/www\.advancedenergy\.com\/en-us\/products\/lcm300\/\)/);
  assert.match(md, /\[LCM300 datasheet\]\(https:\/\/www\.advancedenergy\.com\/en-us\/pdf\/lcm300-datasheet\.pdf\)/);
});

test("rankSearchResultsForQuery deprioritizes unrelated LCM series", () => {
  const ranked = rankSearchResultsForQuery(
    [
      { title: "LCM600 Series", url: "https://www.advancedenergy.com/en-us/products/lcm600/" },
      { title: "LCM300 Series", url: "https://www.advancedenergy.com/en-us/products/lcm300/" },
    ],
    "tell me about lcm 300 spec"
  );
  assert.match(ranked[0].url, /lcm300/i);
});

test("finalizeGroundedSearchAnswer replaces broken official sources", () => {
  const raw = [
    "## Key specifications",
    "| Spec | Detail |",
    "| --- | --- |",
    "| Power | 300 W |",
    "",
    "---",
    "",
    "## Official sources",
    "- **Product page** – ",
    "- **Datasheet** – ).pdf",
    "",
    "## Related questions",
    "- What is the efficiency of LCM300?",
  ].join("\n");

  const searchResults = [
    { title: "LCM300 product page", url: "https://www.advancedenergy.com/en-us/products/lcm300/" },
    { title: "LCM300 PDF", url: "https://www.advancedenergy.com/en-us/pdf/lcm300.pdf" },
  ];

  const out = finalizeGroundedSearchAnswer(raw, searchResults, {
    query: "LCM300 specs",
  });
  assert.doesNotMatch(out, /\*\*Product page\*\* –/);
  assert.doesNotMatch(out, /^\s*---\s*$/m);
  assert.match(out, /\[LCM300 product page\]\(https:\/\/www\.advancedenergy\.com/);
  assert.match(out, /## Related questions/);
  assert.match(out, /What is the efficiency of LCM300/);
});

test("polishGroundedAnswerBody removes horizontal rules", () => {
  const out = polishGroundedAnswerBody("A\n\n---\n\nB");
  assert.doesNotMatch(out, /---/);
  assert.match(out, /A\n\nB/);
});

test("extractProductHintsFromQuery finds lcm300", () => {
  assert.deepEqual(extractProductHintsFromQuery("tell me about lcm 300 spec"), ["lcm300"]);
});

test("buildOfficialSourcesMarkdown skips generic application pages", () => {
  const md = buildOfficialSourcesMarkdown(
    [
      {
        title: "Infusion Pumps",
        url: "https://www.advancedenergy.com/en-us/applications/medical/patient-monitoring/infusion-pumps/",
      },
      {
        title: "LPP300 Series",
        url: "https://www.advancedenergy.com/en-us/products/lpp300-series/",
      },
      {
        title: "LPP300 PDF",
        url: "https://www.advancedenergy.com/getmedia/025e5391-ec7c-4c90-bf08-7a2a57a4c104/ENG-LPP300.pdf",
      },
    ],
    { query: "LPP300 specifications" }
  );
  assert.doesNotMatch(md, /Infusion Pumps/);
  assert.match(md, /\[LPP300 Series\]\(/);
  assert.match(md, /\[LPP300 PDF\]\(/);
});

test("isGenericApplicationUrl detects marketing application paths", () => {
  assert.equal(
    isGenericApplicationUrl(
      "https://www.advancedenergy.com/en-us/applications/medical/patient-monitoring/infusion-pumps/"
    ),
    true
  );
  assert.equal(
    isGenericApplicationUrl(
      "https://www.advancedenergy.com/en-us/products/ac-dc-power-supply-units/lpp300-series/"
    ),
    false
  );
});

test("condenseNarrowFollowUpAnswer keeps prose only", () => {
  const raw = [
    "The LPP300 delivers **300 W** with airflow and **170 W** convection.",
    "",
    "## Models and output ratings",
    "| Model | Power |",
    "## Safety and EMI",
    "Class B",
  ].join("\n");
  const out = condenseNarrowFollowUpAnswer(raw);
  assert.match(out, /300 W/);
  assert.doesNotMatch(out, /## Models/);
  assert.doesNotMatch(out, /Safety and EMI/);
});

test("finalizeGroundedSearchAnswer narrow mode skips sources and sections", () => {
  const raw = "Answer.\n\n## Electrical ratings\n- x\n\n## Official sources\n- bad";
  const out = finalizeGroundedSearchAnswer(raw, [{ url: "https://www.advancedenergy.com/x" }], {
    narrowFollowUp: true,
  });
  assert.equal(out, "Answer.");
});

test("stripOfficialSourcesSection removes trailing block", () => {
  const text = "Hello\n\n## Official sources\n- broken\n";
  assert.equal(stripOfficialSourcesSection(text), "Hello");
});

import test from "node:test";
import assert from "node:assert/strict";

import {
  applyVerifiedDatasheetsMarkdown,
  consolidateDatasheetMarkdown,
  shouldAttachRochesterDatasheet,
  stripDatasheetSections,
} from "../server/answer/rochesterDatasheetLinkInject.js";

test("topic-switch and okay turns do not attach a datasheet", () => {
  assert.equal(shouldAttachRochesterDatasheet("i want to discuss different topic"), false);
  assert.equal(shouldAttachRochesterDatasheet("lets discuss another topic"), false);
  assert.equal(
    shouldAttachRochesterDatasheet("Okay.", {
      messages: [
        { role: "assistant", content: "What topic would you like to discuss?" },
        { role: "user", content: "Okay." },
      ],
      topicHint: "STM32L151VCT6TR",
    }),
    false
  );
});

test("named part, comparison, and explicit PDF turns attach a datasheet", () => {
  assert.equal(shouldAttachRochesterDatasheet("Tell me about STM32L151VCT6TR"), true);
  assert.equal(
    shouldAttachRochesterDatasheet("compare both of them NB6L295MMNTXG and STM32L151VCT6TR"),
    true
  );
  assert.equal(shouldAttachRochesterDatasheet("show me the datasheet"), true);
});

test("comparison datasheet block keeps one link per MPN", () => {
  const out = applyVerifiedDatasheetsMarkdown("Comparison table here.", [
    { part: "NB6L295MMNTXG", url: "https://example.com/nb6.pdf" },
    { part: "STM32L151VCT6TR", url: "https://example.com/stm.pdf" },
  ]);
  assert.match(out, /NB6L295MMNTXG datasheet/);
  assert.match(out, /STM32L151VCT6TR datasheet/);
  assert.match(out, /https:\/\/example.com\/nb6\.pdf/);
  assert.match(out, /https:\/\/example.com\/stm\.pdf/);
});

test("consolidate removes repeated headings and triple links", () => {
  const url = "https://assets.nexperia.com/documents/data-sheet/PSMN4R3-40MLH.pdf";
  const messy = [
    "## Datasheet",
    "",
    "## Datasheet",
    "",
    `[PSMN4R3-40MLHX datasheet (PDF)](${url})`,
    `[PSMN4R3-40MLHX datasheet (PDF)](${url})`,
    `[PSMN4R3-40MLHX datasheet (PDF)](${url})`,
  ].join("\n");
  const out = consolidateDatasheetMarkdown(messy);
  assert.equal((out.match(/^##\s*Datasheet/gm) || []).length, 1);
  assert.equal((out.match(/PSMN4R3-40MLHX datasheet/g) || []).length, 1);
});

test("replaces duplicate datasheet links with one canonical block", () => {
  const url = "https://assets.nexperia.com/documents/data-sheet/PSMN4R3-40MLH.pdf";
  const messy = [
    "Price table here.",
    "",
    `[PSMN4R3-40MLHX datasheet (PDF)](${url})`,
    "",
    "## Datasheet",
    "",
    `[PSMN4R3-40MLHX datasheet (PDF)](${url})`,
  ].join("\n");
  const out = applyVerifiedDatasheetsMarkdown(messy, [{ part: "PSMN4R3-40MLHX", url }]);
  assert.equal((out.match(/PSMN4R3-40MLHX datasheet/g) || []).length, 1);
  assert.match(out, new RegExp(url.replace(/\./g, "\\.")));
});

test("stripDatasheetSections removes leftover PDF blocks", () => {
  const text = stripDatasheetSections(
    "Sure — happy to switch gears.\n\n## Datasheet\n\n[STM32L151VCT6TR datasheet (PDF)](https://example.com/x.pdf)"
  );
  assert.match(text, /switch gears/i);
  assert.doesNotMatch(text, /Datasheet/i);
  assert.doesNotMatch(text, /STM32/i);
});

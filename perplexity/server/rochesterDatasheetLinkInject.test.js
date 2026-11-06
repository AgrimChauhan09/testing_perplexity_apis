import test from "node:test";
import assert from "node:assert/strict";

import {
  applyVerifiedDatasheetsMarkdown,
  shouldAttachRochesterDatasheet,
  stripDatasheetSections,
} from "./rochesterDatasheetLinkInject.js";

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

test("stripDatasheetSections removes leftover PDF blocks", () => {
  const text = stripDatasheetSections(
    "Sure — happy to switch gears.\n\n## Datasheet\n\n[STM32L151VCT6TR datasheet (PDF)](https://example.com/x.pdf)"
  );
  assert.match(text, /switch gears/i);
  assert.doesNotMatch(text, /Datasheet/i);
  assert.doesNotMatch(text, /STM32/i);
});

import assert from "node:assert/strict";
import test from "node:test";

import {
  isNearMissPartEvidenceTurn,
  resolveDocumentedFamilyMatch,
  resolveEvidencePartMatch,
} from "../server/answer/rochesterDeterministicAnswers.js";
import { ragHitsToSearchResults } from "../server/rag/rochesterDatasheetRag.js";
import {
  buildEvidenceCoverageNote,
  buildMpnRelationshipNote,
  composeEvidenceNotes,
} from "../server/answer/rochesterEvidenceNotes.js";

// Shape produced by the re-chunked index (metadata from the pipeline).
function ragHit({ product, generic, parts, text = "", documentId = "doc1" }) {
  return {
    chunkId: `${documentId}-${text.length}`,
    text,
    product,
    series: generic,
    section: "Features",
    page: 1,
    datasheet: "https://rocelec.widen.net/view/pdf/x/RSEL.pdf",
    documentId,
    metadata: { productName: product, productGeneric: generic, documentParts: parts, documentId },
  };
}

const MC14528_ROWS = ragHitsToSearchResults([
  ragHit({
    product: "MC14528BCPG",
    generic: "MC14528B",
    parts: "MC14528B, MC14528BCPG, MC14528BDG, MC14528BDR2G",
    text: "Features\n• Supply Voltage Range = 3.0 Vdc to 18 Vdc",
  }),
  ragHit({
    product: "MC14528BCPG",
    generic: "MC14528B",
    parts: "MC14528B, MC14528BCPG, MC14528BDG, MC14528BDR2G",
    text: "ORDERING INFORMATION\nMC14528BCPG | PDIP−16\n500 Units / Rail",
  }),
]);
const CATALOG_ROW = {
  title: "MC14528BCPG | Rochester Electronics",
  url: "https://www.rocelec.com/part/01t4w00000PPi1EAAT-MC14528BCPG",
  snippet: "Manufacturer OPN: MC14528BCPG\nManufacturer: REI",
  sourceType: "catalog",
  officialCatalogRecord: true,
};

test("RAG evidence rows keep the datasheet's generic MPN and part list", () => {
  assert.equal(MC14528_ROWS[0].listProductMpn, "MC14528BCPG");
  assert.equal(MC14528_ROWS[0].listProductGeneric, "MC14528B");
  assert.match(MC14528_ROWS[0].documentParts, /MC14528BDG/);
});

test("documented base MPN is a verified match, not a typo (MC14528B → MC14528BCPG)", () => {
  for (const results of [MC14528_ROWS, [CATALOG_ROW, ...MC14528_ROWS]]) {
    const m = resolveEvidencePartMatch(results, "MC14528B");
    assert.equal(m.exact, true);
    assert.equal(m.listedPart, "MC14528BCPG");
    assert.equal(m.familyMatch?.kind, "base");
    assert.equal(isNearMissPartEvidenceTurn(results, "MC14528B"), false);
  }
});

test("orderable variant printed in the datasheet resolves to the same document", () => {
  const fam = resolveDocumentedFamilyMatch(MC14528_ROWS, "MC14528BDG");
  assert.ok(fam);
  assert.equal(fam.listedPart, "MC14528BCPG");
});

test("a real typo / unrelated part is NOT treated as a family member", () => {
  assert.equal(resolveDocumentedFamilyMatch(MC14528_ROWS, "MC14528BCP"), null, "not in the datasheet part list");
  assert.equal(resolveDocumentedFamilyMatch(MC14528_ROWS, "MC14538B"), null);
  const typo = resolveEvidencePartMatch(MC14528_ROWS, "MC14528BCP");
  assert.equal(typo.exact, false, "suffix typo still goes through the near-miss flow");
});

test("rows without part metadata keep the previous near-miss behaviour", () => {
  const legacy = [{ title: "MC14528BCPG — Features (p.1)", listProductMpn: "MC14528BCPG", sourceType: "datasheet", snippet: "x" }];
  assert.equal(resolveDocumentedFamilyMatch(legacy, "MC14528B"), null);
});

test("MPN relationship note tells the model to answer, not to call it a typo", () => {
  const note = buildMpnRelationshipNote(resolveDocumentedFamilyMatch(MC14528_ROWS, "MC14528B"));
  assert.match(note, /\*\*MC14528B\*\* is the base part number/);
  assert.match(note, /Rochester lists \*\*MC14528BCPG\*\*/);
  assert.match(note, /Do NOT say the part is unavailable or that it is a typo/);
  assert.match(note, /Do not present \*\*MC14528BCPG\*\* as a confirmed substitute/);
});

test("evidence note distinguishes operating vs absolute maximum and lists missing terms", () => {
  const covered = buildEvidenceCoverageNote({ needTerms: ["supply", "voltage"], matched: ["supply", "voltage"], missing: [], covered: true });
  assert.match(covered, /absolute-maximum/);
  assert.doesNotMatch(covered, /do not mention/);
  const missing = buildEvidenceCoverageNote({ needTerms: ["slew", "rate"], matched: [], missing: ["slew", "rate"], covered: false });
  assert.match(missing, /do not mention: slew, rate/);
  assert.equal(composeEvidenceNotes({}), "");
});

test("stock/price template only for stock, availability or price asks", async () => {
  const { isRochesterAvailabilityOrPriceAsk } = await import("../server/answer/rochesterDeterministicAnswers.js");
  for (const q of [
    "Do you have MC14528BCPG in stock?",
    "Is MC14528BCPG available?",
    "What is the price of MC14528BCPG?",
    "I need 500 pieces of MC14528BCPG",
    "Have STM806SM6F?",
  ]) {
    assert.equal(isRochesterAvailabilityOrPriceAsk(q), true, q);
  }
  for (const q of [
    "What package and shipping options does MC14528BCPG come in?",
    "Which package is MC14528BCPG listed in?",
    "What is the supply voltage range of MC14528B?",
  ]) {
    assert.equal(isRochesterAvailabilityOrPriceAsk(q), false, q);
  }
});

test("datasheet links to the same PDF (Widen view vs download URL) are shown once", async () => {
  const { consolidateDatasheetMarkdown } = await import("../server/answer/rochesterDatasheetLinkInject.js");
  const out = consolidateDatasheetMarkdown(
    "Body.\n\n## Datasheet\n\n" +
      "[MC14528BCPG Official Datasheet PDF](https://rocelec.widen.net/view/pdf/rmvmx1g7f5/RSEL-S-A0001214391-1.pdf?t.download=true&u=5oefqw)\n\n" +
      "[MC14528BCPG datasheet (PDF)](https://rocelec.widen.net/download/rocelec/rmvmx1g7f5/RSEL-S-A0001214391-1.pdf)\n\n" +
      "[MC14528BCPG datasheet — Features, page 1](https://rocelec.widen.net/download/rocelec/rmvmx1g7f5/RSEL-S-A0001214391-1.pdf#page=1)"
  );
  const links = out.match(/\]\(https?:[^)]+\)/g) || [];
  assert.equal(links.length, 2, out);
  assert.ok(links.some((l) => l.includes("#page=1")), "page anchor kept as a separate link");
});

test("family designation (STM32L152xC) is a family match, never a typo", async () => {
  const { isFamilyDesignation, familyDesignationPattern } = await import("../server/answer/rochesterDeterministicAnswers.js");
  assert.equal(isFamilyDesignation("STM32L152xC"), true);
  assert.equal(isFamilyDesignation("74HCxx"), true);
  assert.equal(isFamilyDesignation("MAX232"), false);
  assert.equal(isFamilyDesignation("MC14528BCPG"), false);
  const re = familyDesignationPattern("STM32L152xC");
  assert.ok(re.test("stm32l152vch6") && re.test("stm32l152rct6"));
  assert.ok(!re.test("stm32l151vct6") && !re.test("stm32l152vbt6"));

  const catalog = [
    { title: "STM32L152VCH6 | STM", url: "https://www.rocelec.com/part/x-STM32L152VCH6", snippet: "Manufacturer OPN: STM32L152VCH6", sourceType: "catalog", officialCatalogRecord: true },
    { title: "STM32L152RCT6 | STM", url: "https://www.rocelec.com/part/x-STM32L152RCT6", snippet: "Manufacturer OPN: STM32L152RCT6", sourceType: "catalog", officialCatalogRecord: true },
  ];
  const datasheet = { title: "STM32L151VCT6TR — Features (p.1)", sourceType: "datasheet", listProductMpn: "STM32L151VCT6TR", snippet: "STM32L151xC and STM32L152xC devices… Features" };
  const m = resolveEvidencePartMatch([...catalog, datasheet], "STM32L152xC");
  assert.equal(m.exact, true, "no near-miss for a family designation");
  assert.equal(m.familyMatch.kind, "family");
  assert.deepEqual(m.familyMatch.catalogMatches, ["STM32L152VCH6", "STM32L152RCT6"]);
  assert.equal(m.familyMatch.documentedInDatasheet, true);
  const note = buildMpnRelationshipNote(m.familyMatch);
  assert.match(note, /family designation/);
  assert.match(note, /NOT a typo/);
  assert.match(note, /\*\*STM32L152VCH6\*\*, \*\*STM32L152RCT6\*\*/);
});

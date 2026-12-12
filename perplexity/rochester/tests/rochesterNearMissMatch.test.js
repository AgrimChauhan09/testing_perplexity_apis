import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveEvidencePartMatch,
  buildRochesterNearMissEvidenceAnswer,
  shouldReplaceWithNearMissEvidenceAnswer,
  isRochesterHouseSkuAlias,
  isNearMissPartEvidenceTurn,
} from "../server/answer/rochesterDeterministicAnswers.js";

const ragRows = [
  {
    title: "STM806SM6F — Description (p.6)",
    url: "https://www.st.com/resource/en/datasheet/stm806t-slsh-s-slsh-r.pdf",
    snippet: "output (RST) is forced low. These devices also offer a watchdog timer",
    sourceType: "datasheet",
    listProductMpn: "STM806SM6F",
    metadata: { manufacturer: "STM", section: "Description", page: 6 },
  },
  {
    title: "STM806SM6F — Features (p.1)",
    url: "https://www.st.com/resource/en/datasheet/stm806t-slsh-s-slsh-r.pdf",
    snippet: "STM690, STM704, STM795, STM802, STM804, STM805, STM806 Description",
    sourceType: "datasheet",
    listProductMpn: "STM806SM6F",
  },
];

test("resolveEvidencePartMatch detects suffix near-miss from RAG rows", () => {
  const match = resolveEvidencePartMatch(ragRows, "STM806SM6");
  assert.equal(match.exact, false);
  assert.equal(match.listedPart, "STM806SM6F");
  assert.equal(match.enteredPart, "STM806SM6");
});

test("near-miss answer names closest part and uses listed MPN on datasheet", () => {
  const answer = buildRochesterNearMissEvidenceAnswer(ragRows, "STM806SM6", "");
  assert.match(answer, /STM806SM6F/);
  assert.match(answer, /STM806SM6/);
  assert.match(answer, /closest|not listed exactly|nearest|suffix match|no exact hit/i);
  assert.match(answer, /## Technical overview — STM806SM6F/);
  assert.match(answer, /STM806SM6F datasheet \(PDF\)/);
  assert.doesNotMatch(answer, /^not verified in retrieved sources/i);
});

const catalogRows = [
  {
    title: "STM806SM6F",
    url: "https://www.rocelec.com/part/STM806SM6F",
    snippet:
      "Manufacturer OPN: STM806SM6F\nManufacturer: STM\nDescription: Supervisory Circuit 2.925V 8-SOIC T/R\nPackage: 8-SOIC (0.154\", 3.90mm Width)-8\nAvailability: In Stock\nTotal inventory on hand: 6,091\nUnit price: $1.27",
    sourceType: "catalog",
    officialCatalogRecord: true,
    listProductMpn: "STM806SM6F",
  },
  ...ragRows,
];

test("near-miss with quantity uses prose not Part details table", () => {
  const answer = buildRochesterNearMissEvidenceAnswer(
    catalogRows,
    "STM806SM6",
    "i need 2000 piece of STM806SM6"
  );
  assert.doesNotMatch(answer, /\|\s*Field\s*\|/i);
  assert.doesNotMatch(answer, /##\s*Part details/i);
  assert.match(answer, /closest|not listed exactly/i);
  assert.match(answer, /## Technical overview — STM806SM6F/);
  assert.match(answer, /6,091|in stock/i);
  assert.match(answer, /STM806SM6F datasheet \(PDF\)/);
});

test("shouldReplace when LLM returns only not verified", () => {
  assert.equal(
    shouldReplaceWithNearMissEvidenceAnswer(
      "not verified in retrieved sources.",
      ragRows,
      "STM806SM6",
      "i need 2000 piece of STM806SM6"
    ),
    true
  );
});

const pefCatalog = [
  {
    title: "PEF24628EV1X-ROC | MaxLinear",
    url: "https://www.rocelec.com/part/PEF24628EV1X-ROC",
    snippet: "Rochester SKU: PEF24628EV1X-ROC\nManufacturer: MaxLinear\nDescription: Four-channel SHDSL transceiver\nPackage: 324-PLBGA",
    sourceType: "catalog",
    officialCatalogRecord: true,
    listProductMpn: "PEF24628EV1X-ROC",
  },
];

test("PEF24628EV1X vs PEF24628EV1X-ROC is the same Rochester line, not a typo", () => {
  assert.equal(isRochesterHouseSkuAlias("PEF24628EV1X", "PEF24628EV1X-ROC"), true);
  const match = resolveEvidencePartMatch(pefCatalog, "PEF24628EV1X");
  assert.equal(match.exact, true);
  assert.equal(isNearMissPartEvidenceTurn(pefCatalog, "PEF24628EV1X"), false);
});

test("a full Groq overview of PEF24628EV1X is not replaced by the confirm-suffix template", () => {
  const groq = `PEF24628EV1X is a MaxLinear-designed, Rochester-stocked system-on-chip that implements a four-channel SHDSL transceiver.\n\n## Technical overview — PEF24628EV1X\n- **Manufacturer:** MaxLinear\n- **Package:** 324-pin PLBGA\n- **RoHS:** Yes\n`;
  assert.equal(
    shouldReplaceWithNearMissEvidenceAnswer(
      groq,
      pefCatalog,
      "PEF24628EV1X",
      "tell me about PEF24628EV1X"
    ),
    false
  );
});

test("true suffix near-miss STM806SM6 vs STM806SM6F still flags", () => {
  const match = resolveEvidencePartMatch(ragRows, "STM806SM6");
  assert.equal(match.exact, false);
  assert.equal(match.listedPart, "STM806SM6F");
  assert.equal(isNearMissPartEvidenceTurn(ragRows, "STM806SM6"), true);
});

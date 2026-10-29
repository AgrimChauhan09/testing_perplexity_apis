import { test } from "node:test";
import assert from "node:assert/strict";
import {
  augmentSearchQueryWithConstraints,
  classifyRochesterQueryIntent,
  extractConstraintsFromText,
  mergeConversationConstraints,
} from "./rochesterQueryConstraints.js";
import {
  applyRochesterEvidenceSafeguards,
  classifyRochesterSourceKind,
  detectUnsupportedRelationshipClaims,
  enforceRetrievalGapPhrasing,
  findMalformedMarkdownLinks,
  validateSearchResultSourceIntegrity,
  NOT_VERIFIED_IN_SOURCES,
} from "./rochesterEvidenceValidation.js";
import { naturalizeAssistantVoice } from "./assistantVoice.js";
import { buildProductListMarkdownTable } from "./rochesterCatalogFilters.js";
import { extractPartCandidates } from "./partNumbers.js";

test("mergeConversationConstraints retains voltage across refinement follow-up", () => {
  const messages = [
    { role: "user", content: "Find a 3.3 V LDO at least 500 mA in SOIC" },
    { role: "assistant", content: "Here are candidates…" },
    { role: "user", content: "Also show ones rated -40 to 85 C" },
  ];
  const merged = mergeConversationConstraints(messages, "Also show ones rated -40 to 85 C");
  assert.equal(merged.outputVoltageV, 3.3);
  assert.equal(merged.minOutputCurrentMa, 500);
  assert.ok(merged.packageHints.some((p) => /soic/i.test(p)));
  assert.equal(merged.tempMinC, -40);
  assert.equal(merged.tempMaxC, 85);
});

test("replace phrasing drops prior voltage when user says instead", () => {
  const messages = [
    { role: "user", content: "Need 3.3 V LDO 500 mA" },
    { role: "user", content: "Instead find 5 V regulators" },
  ];
  const merged = mergeConversationConstraints(messages, "Instead find 5 V regulators");
  assert.equal(merged.outputVoltageV, 5);
});

test("classifyRochesterQueryIntent separates catalog list from technical selection", () => {
  const list = classifyRochesterQueryIntent("give me 5 products from Rochester", []);
  assert.equal(list.kind, "catalog_list");
  assert.equal(list.requestedCount, 5);

  const tech = classifyRochesterQueryIntent("find a 3.3 V LDO at least 200 mA", []);
  assert.equal(tech.kind, "technical_selection");
  assert.equal(tech.constraints.outputVoltageV, 3.3);
});

test("augmentSearchQueryWithConstraints appends cumulative filters", () => {
  const q = augmentSearchQueryWithConstraints("linear regulator", {
    outputVoltageV: 3.3,
    minOutputCurrentMa: 500,
    productTypes: ["ldo"],
  });
  assert.match(q, /3\.3 V/);
  assert.match(q, /500 mA/);
  assert.match(q, /ldo/i);
});

test("enforceRetrievalGapPhrasing replaces datasheet denial wording", () => {
  const out = enforceRetrievalGapPhrasing("The datasheet does not specify dropout voltage.");
  assert.match(out, new RegExp(NOT_VERIFIED_IN_SOURCES, "i"));
  assert.doesNotMatch(out, /datasheet does not specify/i);
});

test("naturalizeAssistantVoice aligns with retrieval-gap phrasing", () => {
  const out = naturalizeAssistantVoice("Not found in the retrieved datasheet evidence.");
  assert.match(out, new RegExp(NOT_VERIFIED_IN_SOURCES, "i"));
});

test("validateSearchResultSourceIntegrity flags product page marked as datasheet", () => {
  const { ok, issues } = validateSearchResultSourceIntegrity([
    {
      listProductMpn: "EXAMPLE1234AB",
      title: "EXAMPLE1234AB",
      url: "https://www.rocelec.com/part/01tExample-EXAMPLE1234AB",
      sourceType: "datasheet",
    },
  ]);
  assert.equal(ok, false);
  assert.equal(issues[0].reason, "product_page_marked_as_datasheet");
});

test("validateSearchResultSourceIntegrity flags mismatched PDF for MPN", () => {
  const { ok, issues } = validateSearchResultSourceIntegrity([
    {
      listProductMpn: "PARTAAAA1111",
      url: "https://embed.widen.net/pdf/plus/rochester-electronics/RE_DSHEET_PARTBBBB2222-ROC.pdf",
      sourceType: "datasheet",
    },
  ]);
  assert.equal(ok, false);
  assert.equal(issues[0].reason, "datasheet_url_part_mismatch");
});

test("classifyRochesterSourceKind distinguishes product page and PDF", () => {
  assert.equal(
    classifyRochesterSourceKind("https://www.rocelec.com/part/slug-MPN12345678"),
    "product_page"
  );
  assert.equal(
    classifyRochesterSourceKind(
      "https://embed.widen.net/pdf/plus/rochester-electronics/RE_DSHEET_MPN12345678-ROC.pdf"
    ),
    "datasheet_pdf"
  );
});

test("detectUnsupportedRelationshipClaims flags drop-in without record evidence", () => {
  const flagged = detectUnsupportedRelationshipClaims(
    "PARTA is a drop-in replacement for PARTB.",
    [{ title: "PARTA", snippet: "Manufacturer OPN: PARTA\nDescription: regulator" }]
  );
  assert.equal(flagged.flagged, true);
});

test("applyRochesterEvidenceSafeguards strips malformed markdown links", () => {
  const out = applyRochesterEvidenceSafeguards("See [broken link]() for details.", {
    searchResults: [],
  });
  assert.doesNotMatch(out, /\]\(\s*\)/);
});

test("findMalformedMarkdownLinks detects empty href", () => {
  const issues = findMalformedMarkdownLinks("[Page]()");
  assert.equal(issues.length, 1);
});

test("listingOnly product table omits price and stock columns", () => {
  const table = buildProductListMarkdownTable(
    [
      {
        url: "https://www.rocelec.com/part/example",
        snippet:
          "Manufacturer OPN: DEMO-OPN-001\nManufacturer: Example Semi\nDescription: Demo part\nAvailability: In Stock\nUnit price: $1.00",
        sourceType: "catalog",
        officialCatalogRecord: true,
      },
    ],
    { listingOnly: true, requestedCount: 1 }
  );
  assert.match(table, /Product page/);
  assert.doesNotMatch(table, /\| Price \|/);
  assert.doesNotMatch(table, /\| Stock \|/);
});

test("extractPartCandidates preserves prefixed catalogue numbers generically", () => {
  const parts = extractPartCandidates("tell me about 5962-0000000XY", { max: 2 });
  assert.equal(parts[0], "5962-0000000XY");
});

test("extractConstraintsFromText captures product type without hardcoded SKUs", () => {
  const c = extractConstraintsFromText("need a mosfet for 24 V switching");
  assert.ok(c.productTypes.some((t) => /mosfet/i.test(t)));
});

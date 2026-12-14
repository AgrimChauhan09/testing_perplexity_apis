import test from "node:test";
import assert from "node:assert/strict";

import {
  detectAeSpecParams,
  findConflicts,
  formatAeSpecRowsBlock,
  hasSpecValue,
  numbersIn,
  selectAeSpecRows,
  specRowsFromChunk,
  verifyAeAnswerGrounding,
  _test,
} from "../server/rag/aeSpecGrounding.js";

const chunk = (text, page = 2, documentId = "docA") => ({ text, metadata: { documentId, page } });

test("detects asked parameter families, default sheet for bare comparisons", () => {
  const a = detectAeSpecParams("compare XYZ100 and ABC200 efficiency and hold-up time", { products: ["XYZ100", "ABC200"], comparison: true });
  assert.deepEqual(a.params.filter((p) => !p.adhoc).map((p) => p.id), ["efficiency", "hold_up"]);
  assert.equal(a.explicit, true);
  const b = detectAeSpecParams("compare XYZ100 and ABC200", { products: ["XYZ100", "ABC200"], comparison: true });
  assert.equal(b.explicit, false);
  assert.ok(b.params.some((p) => p.id === "output_power") && b.params.some((p) => p.id === "efficiency"));
  // "output" / "voltage" are covered by the family, not extra free terms.
  const c = detectAeSpecParams("CSV2000 output voltage", { products: ["CSV2000"] });
  assert.deepEqual(c.params.map((p) => p.id), ["output_voltage"]);
});

test("table rows, row-span continuation and ordering-table headers", () => {
  const { rows } = specRowsFromChunk(
    [
      "[XYZ100 datasheet | Advanced Energy | Document | p. 2]",
      "Input |",
      "Efficiency | > 91% typical at full load",
      "Maximum Output Power | XYZ100A | 310 | W",
      " | XYZ100B | 360 | W",
      "Model Number | Output Voltage | Output Current",
      "XYZ100S12 | 12 V | 25 A",
      "Figure 3: XYZ100A Hold-up Time",
    ].join("\n")
  );
  assert.ok(rows.some((r) => r.label === "Efficiency" && /91%/.test(r.text)));
  assert.ok(rows.some((r) => r.label === "Maximum Output Power" && /XYZ100B \| 360/.test(r.text)), "row-span keeps the label");
  assert.ok(rows.some((r) => r.text === "XYZ100S12; Output Voltage=12 V; Output Current=25 A"));
  assert.ok(!rows.some((r) => /Figure 3/.test(r.text)), "figure captions are not spec rows");
  assert.equal(hasSpecValue("Figure 3: XYZ100A Hold-up Time"), false);
  assert.equal(hasSpecValue("Hold up time | 20 ms"), true);
});

test("product isolation: rows naming another model are dropped", () => {
  const { labelNamesForeignModel } = _test;
  assert.equal(labelNamesForeignModel("SLE06 05 3B01", "LPP300"), true);
  assert.equal(labelNamesForeignModel("CSU800AP Series", "CSU1600"), true);
  assert.equal(labelNamesForeignModel("LCM3000", "LCM300"), true);
  assert.equal(labelNamesForeignModel("LCM300Q", "LCM300"), false);
  assert.equal(labelNamesForeignModel("High efficiency 90% typical", "LPP300"), false);
  assert.equal(labelNamesForeignModel("Harmonics per EN61000-3-2", "LPP300"), false);

  const params = detectAeSpecParams("output power", {}).params;
  const rows = selectAeSpecRows(
    [chunk("Output Power | 300 W\nSLE06 05 3B01 | 5.0V | 1.0A | 5.0W\nModel | Output Power | Notes\nOTHER200 | 200 W | x")],
    params,
    { product: "LPP300", docInfo: new Map([["docA", { title: "LPP300 Data Sheet", typeKey: "datasheet" }]]) }
  ).get("output_power");
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((r) => !/SLE06|OTHER200/.test(r.text)));
  assert.equal(rows[0].doc, "LPP300 Data Sheet");
});

test("conflicts: same label, different documents, disjoint values; conditions excluded", () => {
  const rows = new Map([
    [
      "hold_up",
      [
        { label: "Hold up time", text: "Hold up time | 20 ms", documentId: "ds", doc: "DS", page: "p. 2" },
        { label: "Hold Up Time", text: "Hold Up Time | 16 ms", documentId: "trn", doc: "TRN", page: "p. 5" },
      ],
    ],
    [
      "efficiency",
      [
        { label: "Efficiency", text: "Efficiency | 96% peak", documentId: "ds" },
        { label: "Efficiency", text: "Efficiency | IO = 20% IO,max | 94 | %", documentId: "trn" },
      ],
    ],
  ]);
  const c = findConflicts(rows);
  assert.equal(c.length, 1);
  assert.equal(c[0].param, "hold_up");
  const block = formatAeSpecRowsBlock({
    params: detectAeSpecParams("hold-up", {}).params,
    explicit: true,
    products: new Map([["XYZ100", { docs: [{ documentTitle: "XYZ100 DS" }], rows, conflicts: c }]]),
  });
  assert.match(block, /CONFLICT/);
  assert.match(block, /### XYZ100/);
});

test("numbers are normalised", () => {
  const n = numbersIn("1,000 W, 4.0 V, 300K hours, 0.98, ±5%");
  for (const v of ["1000", "4", "300", "300000", "0.98", "5"]) assert.ok(n.has(v), v);
});

test("grounding guard: cross-product table cells and invented prose values are removed", () => {
  const rows = [
    { series: "LCM300", docName: "LCM300 datasheet", snippet: "Efficiency | 91% typical. Hold up time | 20 ms" },
    { series: "LPP300", docName: "LPP300 datasheet", snippet: "High efficiency 90% typical. Hold Up Time | 16 ms" },
  ];
  const evidenceText = rows.map((r) => r.snippet).join("\n");
  const answer = [
    "LCM300 is 91% efficient (LCM300 datasheet, p. 2).",
    "",
    "| Parameter | LCM300 | LPP300 |",
    "|---|---|---|",
    "| Efficiency | 91% | 91% |",
    "| Hold-up | 20 ms | 16 ms |",
    "| MTBF | 250,000 h | not stated |",
    "",
    "## Key details",
    "- LPP300 hold-up is 20 ms.",
    "- LCM300 weighs 1.2 kg.",
    "- Both are 300 W class supplies.",
    "",
    "## Official sources",
    "- [LCM300 datasheet](https://x/y.pdf#page=7) p. 77",
  ].join("\n");
  const out = verifyAeAnswerGrounding(answer, { evidenceText, rows, products: ["LCM300", "LPP300"], question: "compare LCM300 and LPP300" });
  assert.match(out.text, /\| Efficiency \| 91% \| not stated \|/, "LCM300 value in the LPP300 column is removed");
  assert.match(out.text, /\| Hold-up \| 20 ms \| 16 ms \|/);
  assert.match(out.text, /\| MTBF \| not stated \| not stated \|/, "invented MTBF removed");
  assert.doesNotMatch(out.text, /LPP300 hold-up is 20 ms/, "cross-product bullet removed");
  assert.doesNotMatch(out.text, /1\.2 kg/, "invented weight removed");
  assert.match(out.text, /Both are 300 W class/, "product-number 300 is not a spec claim");
  assert.match(out.text, /LCM300 is 91% efficient/);
  assert.match(out.text, /## Official sources\n- \[LCM300 datasheet\]\(https:\/\/x\/y\.pdf#page=7\) p\. 77/, "sources tail untouched");
  // The user-facing note is opt-in (AE_GROUNDING_NOTE=1); removals are still reported.
  assert.doesNotMatch(out.text, /Grounding check:/);
  assert.equal(out.removed.length, 4);
});

test("standards glued in evidence count; transposed tables use the row's product", () => {
  const rows = [
    { series: "AAA100", docName: "AAA100 datasheet", snippet: "Safety | IEC/EN60601-1, cUL62368-1\nOutput Power | 100 W" },
    { series: "BBB200", docName: "BBB200 datasheet", snippet: "Output Power | 200 W" },
  ];
  const evidenceText = rows.map((r) => r.snippet).join("\n");
  const answer = "AAA100 is certified to IEC 60601-1 and UL 62368-1.\n\n| Product | Output power |\n|---|---|\n| AAA100 | 200 W |\n| BBB200 | 200 W |";
  const out = verifyAeAnswerGrounding(answer, { evidenceText, rows, products: ["AAA100", "BBB200"], question: "compare AAA100 and BBB200" });
  assert.match(out.text, /IEC 60601-1 and UL 62368-1/);
  assert.match(out.text, /\| AAA100 \| not stated \|/);
  assert.match(out.text, /\| BBB200 \| 200 W \|/);
});

test("asked condition must co-occur with the value; corrections of a user claim survive", () => {
  const rows = [{ series: "LPP300", docName: "LPP300 datasheet", snippet: "High efficiency 90% typical\nOperating Temperature | -20°C to +70°C (derated to 50% load at 70°C)\nHold Up Time | 16 ms" }];
  const ev = rows[0].snippet;
  const a = verifyAeAnswerGrounding("The efficiency of LPP300 at 50% load is typically 90%. The datasheet gives 90% typical overall.", {
    evidenceText: ev, rows, products: ["LPP300"], question: "What is the efficiency of LPP300 at 50% load?",
  });
  assert.doesNotMatch(a.text, /at 50% load is typically 90%/);
  assert.match(a.text, /90% typical overall/);
  const b = verifyAeAnswerGrounding("The hold-up time is 16 ms, not 50 ms.", { evidenceText: ev, rows, products: ["LPP300"], question: "LPP300 hold-up is 50 ms, right?" });
  assert.equal(b.removed.length, 0);
});

test("undocumented feature: 'does not support' becomes 'is not documented to support'", () => {
  const out = verifyAeAnswerGrounding("The LPP300 does not support PMBus communication.", { evidenceText: "x", products: ["LPP300"], undocumentedFeature: true });
  assert.equal(out.text, "The LPP300 is not documented to support PMBus communication.");
});

test("ordering tables: every variant kept, header with (0-50 C) qualifier, standby tagged, datasheet-vs-TRN conflict", () => {
  const ds = chunk(
    [
      "[XYZ300 datasheet | Advanced Energy | Ordering Information | p. 4]",
      "Model Number | Output | Current - Max | Output Ripple P/P (0-50 ˚C) | Max Continuous Power1",
      "XYZ300L | 12 V | 25.0 A | 120 mV | 310 W",
      "XYZ300N | 15 V | 20.0 A | 150 mV | 310 W",
      "XYZ300Q | 24 V | 14.5 A | 240 mV | 360 W",
      "XYZ300U | 36 V | 9.7 A | 360 mV | 360 W",
      "XYZ300W | 48 V | 6.3 A | 480 mV | 310 W",
    ].join("\n"),
    4,
    "ds"
  );
  const trn = chunk("Output Current | XYZ300Q | All | IO | 0 | - | 12.5 | A\nOutput Current | All models | ISB | 0 | - | 2 | A", 5, "trn");
  const params = detectAeSpecParams("output current", {}).params;
  const docInfo = new Map([["ds", { title: "DS", typeKey: "datasheet" }], ["trn", { title: "TRN", typeKey: "technicalreference" }]]);
  const rows = selectAeSpecRows([ds, trn], params, { product: "XYZ300", docInfo, perParam: 2 });
  const cur = rows.get("output_current");
  for (const v of ["XYZ300L", "XYZ300N", "XYZ300Q", "XYZ300U", "XYZ300W"]) assert.ok(cur.some((r) => r.text.startsWith(v)), v);
  assert.ok(cur.some((r) => /^\[standby\/aux output/.test(r.text) && /ISB/.test(r.text)));
  const c = findConflicts(rows);
  assert.ok(c.some((x) => x.a.variant === "XYZ300Q" || x.b.variant === "XYZ300Q"), "14.5 A vs 12.5 A flagged");
});

test("condition-aware cells: a product without a 240 VAC / convection rating gets 'no separate rating'", () => {
  const rows = [
    { series: "AAA300", docName: "AAA300 datasheet", snippet: "Output rating | 90 to 264 VAC\nAAA300L | 12 V | 25.0 A | 310 W" },
    { series: "BBB300", docName: "BBB300 datasheet", snippet: "BBB300S12K; 240 VAC - Output Current (convection)=14.17 A; 115 VAC - Output Current (convection)=10.42 A" },
  ];
  const evidenceText = rows.map((r) => r.snippet).join("\n");
  const answer = "| Parameter | AAA300 | BBB300 |\n|---|---|---|\n| Output current at 240 VAC (convection) | AAA300L: 25.0 A | BBB300S12K: 14.17 A |";
  const out = verifyAeAnswerGrounding(answer, { evidenceText, rows, products: ["AAA300", "BBB300"], question: "output current at 240 VAC with convection cooling" });
  assert.match(out.text, /\| AAA300L: 25\.0 A \(general rating — no separate value at 240 VAC \/ convection\) \| BBB300S12K: 14\.17 A \|/);
});

test("grounding guard leaves a fully supported answer unchanged", () => {
  const rows = [{ series: "NCF425", docName: "NCF425 datasheet", snippet: "Output Power | 425 W\nEfficiency | up to 93.5%" }];
  const answer = "NCF425 delivers 425 W with up to 93.5% efficiency (NCF425 datasheet, p. 2).\n\n## Key details\n- Efficiency: up to 93.5%";
  const out = verifyAeAnswerGrounding(answer, { evidenceText: rows[0].snippet, rows, products: ["NCF425"], question: "NCF425 power" });
  assert.equal(out.text, answer);
  assert.equal(out.removed.length, 0);
});

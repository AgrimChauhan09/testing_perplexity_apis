import assert from "node:assert/strict";
import test from "node:test";
import { searchLiveRochesterSpecTables } from "../server/rag/rochesterLiveSpecTables.js";
import { formatRochesterSpecComparison } from "../server/rag/rochesterSpecComparison.js";

function makeSpecPdf() {
  const lines = [
    "BT /F1 10 Tf 20 370 Td (OPA333 specifications) Tj ET",
    ...[350, 330, 310].map((y) => `20 ${y} m 350 ${y} l S`),
    ...[20, 190, 250, 350].map((x) => `${x} 310 m ${x} 350 l S`),
    ...[
      [25, 337, "PARAMETER"], [197, 337, "TYP"], [260, 337, "MAX"],
      [25, 317, "Offset voltage"], [197, 317, "2"], [260, 317, "10 uV"],
    ].map(([x, y, text]) => `BT /F1 8 Tf ${x} ${y} Td (${text}) Tj ET`),
  ].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${lines.length} >>\nstream\n${lines}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const index = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${index}\n%%EOF\n`;
  return Buffer.from(pdf);
}

test("reads limits from the actual PDF and checks the requested part", async (t) => {
  const url = "https://maker.example/opa333.pdf";
  const config = { manufacturerDatasheetDomains: ["maker.example"] };
  t.mock.method(globalThis, "fetch", async (requested) => {
    assert.equal(requested, url);
    return new Response(makeSpecPdf(), { headers: { "content-type": "application/pdf" } });
  });
  const rows = await searchLiveRochesterSpecTables("OPA333 typical offset voltage and max", {
    part: "OPA333", pdf: { url }, config,
  });
  assert.equal(rows[0]?.datasheet, url);
  assert.match(rows[0]?.text || "", /Offset voltage \| 2 \| 10 uV/);
  const wrong = await searchLiveRochesterSpecTables("OPA330 max", {
    part: "OPA330", pdf: { url }, config,
  });
  assert.deepEqual(wrong, []);
});

test("does not follow a PDF redirect outside the configured source domains", async (t) => {
  const url = "https://maker.example/redirect.pdf";
  const config = { manufacturerDatasheetDomains: ["maker.example"] };
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, {
    status: 302, headers: { location: "https://unapproved.example/model.pdf" },
  }));
  assert.deepEqual(await searchLiveRochesterSpecTables("typical values", { pdf: { url }, config }), []);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("compares only the limits present in the corresponding specification columns", () => {
  const answer = formatRochesterSpecComparison("Compare IO and AVD for OPA333", "OPA333", [{
    page: 7,
    section: "electrical characteristics VDD = 3 V",
    text: [
      "PARAMETER | TEST CONDITIONS | TA | MIN | TYP | MAX | UNIT",
      "IOS Short-circuit current | Sourcing | Full range | 20 | | | mA",
      "IO Output current | 1 V from rail | 25°C | | ±40 | | mA",
      "AVD Differential gain | 10 kΩ | 25°C | 90 | 105 | | dB",
      "AVD Differential gain | 10 kΩ | Full range | 89 | | | dB",
    ].join("\n"),
  }]);
  assert.match(answer, /\*\*Typical only\*\* — IO\./);
  assert.match(answer, /### VDD = 3 V \(PDF p\. 7\)/);
  assert.match(answer, /\| \*\*IO\*\* \| 1 V from rail \| 25°C \| — \| ±40 \| — \| mA \|/);
  assert.match(answer, /\| \*\*AVD\*\* \| 10 kΩ \| 25°C \| 90 \| 105 \| — \| dB \|/);
  assert.match(answer, /\|  \|  \| Full range \| 89 \| — \| — \| dB \|/);
  assert.match(answer, /3\. \*\*Temperature\.\*\*/);
  assert.doesNotMatch(answer, /\bIOS\b/);
});

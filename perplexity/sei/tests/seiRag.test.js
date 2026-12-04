import test from "node:test";
import assert from "node:assert/strict";

import { RAG_PROFILES, isDatasheetRagClient, ragProfileForClient, runWithRagProfile } from "../server/config/ragProfile.js";
import { aeDocumentsForModel, aeModelMentions, classifyAeUserTurn } from "../server/intent/seiConversation.js";
import { aeRequestedSeries } from "../server/rag/seiMilvusRag.js";
import { detectAeSpecParams, selectAeSpecRows, specRowsFromChunk } from "../server/rag/seiSpecGrounding.js";
import { resolveAeSystemPromptForGroundedGroq } from "../server/prompts/seiSearchConfig.js";
import { aeTurnStyleInstructions } from "../server/intent/seiIntentClassifier.js";

const sei = (fn) => runWithRagProfile(RAG_PROFILES.sei, fn);

test("SEI is a datasheet-RAG client with its own profile", () => {
  assert.equal(ragProfileForClient("sei-electronics").id, "sei");
  assert.equal(isDatasheetRagClient({ clientId: "sei-electronics" }), true);
});

test("SEI part numbers resolve to their series specification sheet", () =>
  sei(() => {
    assert.deepEqual(aeDocumentsForModel("RMCF0603").docs.map((d) => d.localPdfStem), ["SEI-RMCF_RMCP"]);
    assert.deepEqual(aeDocumentsForModel("CSR1206").docs.map((d) => d.localPdfStem), ["SEI-CSR_CSRN"]);
    assert.ok(aeDocumentsForModel("RV").docs.some((d) => d.localPdfStem === "SEI-RV_RV-HE"));
    assert.equal(aeDocumentsForModel("MGM0207").docs[0]?.localPdfStem, "SEI-MG_MGM");
    assert.equal(aeRequestedSeries("CSR power rating"), "CSR");
    assert.deepEqual(aeModelMentions("give me the CSR series datasheet"), ["CSR"]);
    const doc = classifyAeUserTurn("give me the datasheet of RMCF0603");
    assert.equal(doc.kind, "document_request");
    assert.match(doc.reply, /seielect\.com\/catalog\/SEI-RMCF_RMCP\.pdf/);
    assert.match(classifyAeUserTurn("hi").reply, /Stackpole Electronics technical assistant/);
  }));

test("AE matching and replies are unchanged", () => {
  assert.equal(aeRequestedSeries("CSR power rating"), "");
  assert.deepEqual(aeModelMentions("CSR datasheet"), []);
  assert.match(classifyAeUserTurn("hi").reply, /Advanced Energy technical assistant/);
});

test("SEI size rows: header prefix stripped, every sub-row of the asked part kept", () =>
  sei(() => {
    const text =
      "[RMCF datasheet | Stackpole Electronics | Features | p. 1]\n" +
      "Electrical Specifications - RMCF | Electrical Specifications - RMCF - Power Rating (W) @ 70ºC | Electrical Specifications - RMCF - Max. Working Voltage (V) (1) | Electrical Specifications - RMCF - TCR (ppm/ºC) | Electrical Specifications - RMCF - Ohmic Range (Ω) and Tolerance (2) - 1%\n" +
      "RMCF0402 | 0.063 | 50 | ± 200 | 1 - 9.76\n" +
      "RMCF0603 | 0.1 | 75 | ± 500 | 0.1 - 0.499\n" +
      "RMCF0603 | 0.1 | 75 | ± 100 | 10 - 1M";
    const parsed = specRowsFromChunk(text).rows;
    assert.match(parsed.find((r) => r.label === "RMCF0603").text, /^RMCF0603; Power Rating \(W\) @ 70ºC=0\.1; Max\. Working Voltage \(V\) \(1\)=75; TCR \(ppm\/ºC\)=± 500/);
    const params = detectAeSpecParams("TCR of RMCF0603", { products: ["RMCF0603"] }).params;
    const rows = selectAeSpecRows([{ text, metadata: { documentId: "d", page: 1 } }], params, {
      product: "RMCF0603",
      docInfo: new Map([["d", { title: "RMCF / RMCP Specification Sheet", typeKey: "datasheet" }]]),
    }).get("tcr");
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => /^RMCF0603/.test(r.text)));
  }));

test("SEI prompts and turn instructions are passive-component specific", () =>
  sei(() => {
    const p = resolveAeSystemPromptForGroundedGroq();
    assert.match(p, /exclusively for Stackpole Electronics/);
    assert.match(p, /row of the asked size/);
    assert.doesNotMatch(p, /Advanced Energy|Miller MMIC/);
    assert.match(aeTurnStyleInstructions({ intent: "specification", products: ["RMCF0603"] }), /never from the neighbouring size/);
  }));

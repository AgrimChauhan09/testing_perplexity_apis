import test from "node:test";
import assert from "node:assert/strict";

import { RAG_PROFILES, currentRagProfile, isDatasheetRagClient, ragProfileForClient, runWithRagProfile } from "../server/config/ragProfile.js";
import { classifyAeUserTurn, aeDocumentsForModel, buildAeNoEvidenceReply } from "../server/intent/millerConversation.js";
import { aeRequestedSeries } from "../server/rag/millerMilvusRag.js";
import { detectAeSpecParams, selectAeSpecRows } from "../server/rag/millerSpecGrounding.js";
import { resolveAeSystemPromptForGroundedGroq } from "../server/prompts/millerSearchConfig.js";
import { aeTurnStyleInstructions } from "../server/intent/millerIntentClassifier.js";
import { buildAeOfficialSources } from "../server/rag/millerSources.js";

const miller = (fn) => runWithRagProfile(RAG_PROFILES.miller, fn);

test("profiles: AE and Miller are datasheet-RAG clients, others are not; default is AE", () => {
  assert.equal(ragProfileForClient("miller-mmic").id, "miller");
  assert.equal(ragProfileForClient({ clientId: "advanced-energy" }).id, "ae");
  assert.equal(isDatasheetRagClient("rochester-electronics"), false);
  assert.equal(currentRagProfile().id, "ae");
});

test("Miller conversation replies use the Miller brand and Miller documents", () =>
  miller(() => {
    assert.match(classifyAeUserTurn("hi").reply, /Miller MMIC technical assistant/);
    assert.doesNotMatch(classifyAeUserTurn("hi").reply, /Advanced Energy/);
    const doc = classifyAeUserTurn("give me the datasheet of MML011");
    assert.equal(doc.kind, "document_request");
    assert.match(doc.reply, /millermmic\.com\/pdf\/mmic_amplifier\/MML011\.pdf/);
    assert.match(doc.reply, /MML011 product page/);
    // Exact part wins over its package variant.
    assert.deepEqual(aeDocumentsForModel("MML011").docs.map((d) => d.partNumber), ["MML011"]);
    assert.equal(aeDocumentsForModel("MML011Q3B").docs[0]?.partNumber, "MML011Q3B");
    assert.match(buildAeNoEvidenceReply("MM3014"), /indexed Miller MMIC documentation[\s\S]*MM3014/);
  }));

test("AE replies are unchanged outside a Miller request", () => {
  assert.match(classifyAeUserTurn("hi").reply, /Advanced Energy technical assistant/);
});

test("Miller part numbers resolve from the crawler mapping", () =>
  miller(() => {
    assert.equal(aeRequestedSeries("what is the gain of MM3014Q3A"), "MM3014Q3A");
    assert.equal(aeRequestedSeries("MML011 noise figure"), "MML011");
  }));

test("Miller spec params: RF families, Min/Typ/Max rows kept", () =>
  miller(() => {
    const { params, explicit } = detectAeSpecParams("MML011 noise figure and P1dB", { products: ["MML011"] });
    assert.equal(explicit, true);
    assert.ok(params.some((p) => p.id === "noise_figure"));
    assert.ok(params.some((p) => p.id === "p1db"));
    const chunk = {
      text: "[MM3014 datasheet | Miller MMIC | Electrical Specifications | p. 1]\nParameters | Min. | Typ. | Max. | Units\nSmall Signal Gain | 14.5 | 15 | 15.5 | dB\nInput Return Loss | 5 | 19 | | dB\nP-1dB vs. Frequency | Psat vs. Frequency",
      metadata: { documentId: "d1", page: 1 },
    };
    const gainParams = detectAeSpecParams("MM3014 gain and P1dB", { products: ["MM3014"] }).params;
    const rows = selectAeSpecRows([chunk], gainParams, { product: "MM3014", docInfo: new Map([["d1", { title: "MM3014 datasheet", typeKey: "datasheet" }]]) });
    assert.match(rows.get("gain")[0].text, /Min\.=14\.5; Typ\.=15; Max\.=15\.5; Units=dB/);
    // Plot titles are not spec rows.
    assert.equal((rows.get("p1db") || []).length, 0);
  }));

test("Miller prompts and turn instructions are RF-specific", () =>
  miller(() => {
    const p = resolveAeSystemPromptForGroundedGroq();
    assert.match(p, /exclusively for Miller MMIC/);
    assert.match(p, /Min \/ Typ \/ Max/);
    assert.doesNotMatch(p, /Advanced Energy/);
    const t = aeTurnStyleInstructions({ intent: "specification", products: ["MML011"], answerDepth: "detailed" });
    assert.match(t, /Typ column is typical/);
    assert.doesNotMatch(t, /PMBus|CSV datasheet/);
  }));

test("Miller official sources: datasheet with pages + product page label", () =>
  miller(() => {
    const block = buildAeOfficialSources([
      { aeMilvus: true, url: "https://millermmic.com/pdf/mmic_amplifier/MML011.pdf", docName: "MML011 datasheet", where: "Electrical Specifications, p. 1", page: 1, productUrl: "https://millermmic.com/product/lowNoiseAmplifiers/MML011", series: "MML011" },
    ]);
    assert.match(block, /\[MML011 datasheet \(PDF\)\]\(https:\/\/millermmic\.com\/pdf\/mmic_amplifier\/MML011\.pdf#page=1\) — Electrical Specifications, p\. 1/);
    assert.match(block, /\[MML011 product page\]/);
  }));

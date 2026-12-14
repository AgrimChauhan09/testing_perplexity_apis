import assert from "node:assert/strict";
import test from "node:test";

import { aeDocumentsForModel, classifyAeUserTurn, isAeDocumentRequest, resolveThreadModel } from "../server/intent/aeConversation.js";

const thread = (q) => [
  { role: "user", content: "tell me the output voltage of this part CSV2000BP-3" },
  { role: "assistant", content: "The CSV2000BP-3 has a nominal main output voltage of 12.2 V.\n\nOfficial sources\n- CSV datasheet — Ordering Information, p. 3" },
  { role: "user", content: q },
];

test("greeting / thanks skip retrieval", () => {
  for (const q of ["Hey", "hello!", "good morning"]) assert.equal(classifyAeUserTurn(q, [{ role: "user", content: q }]).kind, "greeting");
  assert.equal(classifyAeUserTurn("thanks", []).kind, "acknowledgement");
  assert.equal(classifyAeUserTurn("thanks", []).skipRetrieval, true);
});

test("spec questions stay on the RAG path", () => {
  for (const q of ["tell me the output voltage of this part CSV2000BP-3", "what does the datasheet say about ripple for LCM300", "LCM300 efficiency at 230 VAC"]) {
    assert.equal(classifyAeUserTurn(q, [{ role: "user", content: q }]).kind, "none", q);
  }
});

test("document request resolves the model from the thread", () => {
  const q = "okay so can you give me the datasheet for this as evidance?";
  assert.equal(isAeDocumentRequest(q), true);
  assert.equal(resolveThreadModel(q, thread(q)), "CSV2000BP-3");
  const r = classifyAeUserTurn(q, thread(q));
  assert.equal(r.kind, "document_request");
  assert.match(r.reply, /\[CSV2000 Data ?Sheet \(PDF\)\]\(https:\/\/www\.advancedenergy\.com\/getmedia\/[^)]+CSV2000BP[^)]+\.pdf\)/i);
  assert.doesNotMatch(r.reply, /CSV1300|CSV550/);
  assert.match(r.reply, /Ordering Information\*\* section \(p\. 3\)/);
});

test("longest model prefix wins (CSV2000BP-3 → CSV2000, not other CSV sizes)", () => {
  const { docs } = aeDocumentsForModel("CSV2000BP-3");
  assert.ok(docs.length >= 1);
  assert.ok(docs.every((d) => /csv2000/i.test(`${d.documentTitle} ${d.datasheetUrl}`)));
});

test("links never contain raw parentheses (markdown-safe)", () => {
  const r = classifyAeUserTurn("give me the technical reference for CSV2000", []);
  for (const m of r.reply.matchAll(/\]\(([^)]*)\)/g)) assert.doesNotMatch(m[1], /[()\s]/);
});

test("no model anywhere → asks which model", () => {
  const r = classifyAeUserTurn("datasheet please", [{ role: "user", content: "datasheet please" }]);
  assert.equal(r.kind, "document_request");
  assert.match(r.reply, /Which Advanced Energy model/);
});

test("no evidence → refuses to quote specs and hands over official documents", async () => {
  const { buildAeNoEvidenceReply } = await import("../server/intent/aeConversation.js");
  const r = buildAeNoEvidenceReply("LCM300", { timedOut: true });
  assert.match(r, /will not quote a specification without evidence/);
  assert.match(r, /\[LCM300 Data ?Sheet \(PDF\)\]\(https:\/\/www\.advancedenergy\.com\//i);
  assert.doesNotMatch(r, /\d+(\.\d+)?\s*V\b/, "no voltage values");
});

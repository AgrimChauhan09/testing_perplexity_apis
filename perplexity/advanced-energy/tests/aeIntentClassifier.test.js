import assert from "node:assert/strict";
import test from "node:test";

import { classifyAeUserTurn, routeAeIntent, AE_FAREWELL_REPLY, AE_OUT_OF_SCOPE_REPLY } from "../server/intent/aeConversation.js";
import { aeIntentClassifierEnabled, aeTurnStyleInstructions, classifyAeTurnWithLlm, parseAeIntentJson } from "../server/intent/aeIntentClassifier.js";

const msgs = (...pairs) => pairs.map(([role, content]) => ({ role, content }));

// ── Level 1: rules, zero LLM calls ──────────────────────────────────────────
test("stage 1: greetings, thanks, goodbyes, dismissals answered without retrieval", () => {
  const cases = {
    Hey: "greeting",
    "good evening": "greeting",
    thanks: "acknowledgement",
    bye: "farewell",
    "no i dont want anything leave ": "farewell",
    "ok thanks, that is all": "farewell",
    "rehne do": "farewell",
    "leave it": "farewell",
    "what is the weather today": "out_of_scope",
    "tell me a joke": "out_of_scope",
  };
  for (const [q, kind] of Object.entries(cases)) {
    const r = classifyAeUserTurn(q, msgs(["user", q]));
    assert.equal(r.kind, kind, q);
    assert.equal(r.skipRetrieval, true, q);
  }
  assert.equal(classifyAeUserTurn("no i dont want anything leave", []).reply, AE_FAREWELL_REPLY);
});

test("stage 1 leaves technical turns to the classifier / RAG", () => {
  for (const q of ["LCM300 output voltage", "leave the fan on? LCM300", "what is the efficiency?", "its pinout?", "compare LCM300 and LCM600", "my CSV2000 shuts down at full load"]) {
    assert.equal(classifyAeUserTurn(q, msgs(["user", q])).kind, "none", q);
  }
});

// ── Level 2: LLM turn understanding (mocked) ────────────────────────────────
test("parseAeIntentJson validates and normalises", () => {
  const p = parseAeIntentJson('```json\n{"intent":"specification","products":["CSV2000BP-3"],"is_follow_up":true,"standalone_query":"CSV2000BP-3 efficiency","answer_depth":"short"}\n```');
  assert.deepEqual(p, { intent: "specification", products: ["CSV2000BP-3"], isFollowUp: true, standaloneQuery: "CSV2000BP-3 efficiency", clarificationQuestion: "", answerDepth: "short" });
  assert.equal(parseAeIntentJson('{"intent":"weather"}'), null);
  assert.equal(parseAeIntentJson("not json"), null);
});

test("classifier sends the thread, caches, and returns null on failure", async () => {
  let calls = 0;
  let sent = null;
  const callChat = async (payload) => {
    calls += 1;
    sent = payload;
    return '{"intent":"specification","products":["CSV2000BP-3"],"is_follow_up":true,"standalone_query":"What is the efficiency of CSV2000BP-3?","answer_depth":"short"}';
  };
  const thread = msgs(["user", "output voltage of CSV2000BP-3"], ["assistant", "12.2 V.\n\nOfficial sources\n- x"], ["user", "and its efficiency?"]);
  const a = await classifyAeTurnWithLlm({ userQuery: "and its efficiency?", messages: thread, callChat });
  const b = await classifyAeTurnWithLlm({ userQuery: "and its efficiency?", messages: thread, callChat });
  assert.equal(calls, 1, "second identical turn served from cache");
  assert.equal(a.standaloneQuery, "What is the efficiency of CSV2000BP-3?");
  assert.deepEqual(b.products, ["CSV2000BP-3"]);
  const body = JSON.parse(sent.messages[1].content);
  assert.equal(body.latest_message, "and its efficiency?");
  assert.ok(body.conversation.some((m) => /CSV2000BP-3/.test(m.content)));
  assert.ok(!body.conversation.some((m) => /Official sources/.test(m.content)), "source lists stripped from history");
  assert.equal(await classifyAeTurnWithLlm({ userQuery: "x?", messages: [], callChat: async () => { throw new Error("timeout"); } }), null);
});

test("classifier can be disabled by env", () => {
  assert.equal(aeIntentClassifierEnabled({ AE_INTENT_CLASSIFIER: "0" }), false);
  assert.equal(aeIntentClassifierEnabled({}), true);
});

// ── Stage 3 routing ─────────────────────────────────────────────────────────
test("routing: out of scope / conversational / clarification / datasheet are direct replies", () => {
  assert.equal(routeAeIntent({ intent: "out_of_scope", products: [] }, "who won the match").reply, AE_OUT_OF_SCOPE_REPLY);
  assert.equal(routeAeIntent({ intent: "conversational", products: [] }, "no I am good, leave").reply, AE_FAREWELL_REPLY);
  const clar = routeAeIntent({ intent: "clarification_needed", products: [], clarificationQuestion: "Which model do you mean?" }, "what is the efficiency?", msgs(["user", "what is the efficiency?"]));
  assert.equal(clar.kind, "clarification");
  assert.equal(clar.reply, "Which model do you mean?");
  // A product in the thread means no clarification: go to RAG.
  assert.equal(
    routeAeIntent({ intent: "clarification_needed", products: [] }, "what is the efficiency?", msgs(["user", "LCM300 output power"], ["assistant", "300 W"], ["user", "what is the efficiency?"])),
    null
  );
  const ds = routeAeIntent({ intent: "datasheet", products: ["CSV2000BP-3"] }, "send me that as evidence", []);
  assert.equal(ds.kind, "document_request");
  assert.match(ds.reply, /CSV2000 Data ?Sheet \(PDF\)/i);
});

test("routing: technical intents go to RAG", () => {
  for (const intent of ["specification", "pinout", "comparison", "troubleshooting", "product_discovery", "other"]) {
    assert.equal(routeAeIntent({ intent, products: ["LCM300"] }, "q", []), null, intent);
  }
});

// ── Level 3: writer instructions per intent ─────────────────────────────────
test("style instructions: comparison table, troubleshooting steps, short answers, resolved follow-up", () => {
  const cmp = aeTurnStyleInstructions({ intent: "comparison", products: ["LCM300", "LCM600"], answerDepth: "detailed" });
  assert.match(cmp, /ONE markdown table: first column Parameter, then exactly one column per product/);
  assert.match(cmp, /PRODUCT ISOLATION/);
  assert.match(cmp, /LCM300, LCM600/);
  assert.match(aeTurnStyleInstructions({ intent: "troubleshooting", products: ["CSV2000"], answerDepth: "detailed" }), /numbered list of checks/);
  const short = aeTurnStyleInstructions({ intent: "specification", products: ["CSV2000BP-3"], answerDepth: "short", isFollowUp: true, standaloneQuery: "CSV2000BP-3 efficiency?" });
  assert.match(short, /## Key details/);
  assert.match(short, /never infer a value from the model number/);
  assert.doesNotMatch(short, /1-4 sentences/);
  assert.match(short, /RESOLVED AGAINST THE CONVERSATION: "CSV2000BP-3 efficiency\?"/);
  assert.match(short, /every number must come from the numbered sources/);
  assert.equal(aeTurnStyleInstructions(null), "");
});

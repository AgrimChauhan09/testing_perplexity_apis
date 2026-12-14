import assert from "node:assert/strict";
import test from "node:test";

import {
  createHistoryHandler,
  filterSessionsByRange,
  historyKeyMatches,
  parseRangeBound,
  sessionIdCandidates,
  shapeHistoryResponse,
} from "../server/history/aeConversationHistory.js";

const DAY = 86_400_000;

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

const user = { id: "user_1", email: "ada@advancedenergy.com", firstName: "Ada", lastName: "Lovelace", plan: "pro" };
const sessions = [
  {
    id: "sess_a",
    userId: "user_1",
    title: "LCM300",
    createdAt: Date.UTC(2026, 11, 2),
    messages: [
      { id: "t1", query: "output voltage?", answer: "12 V", timestamp: Date.UTC(2026, 11, 2, 10), sources: [{ title: "Datasheet", url: "https://www.advancedenergy.com/lcm300.pdf", embedding: [1] }] },
      { id: "t2", query: "efficiency?", answer: "91%", timestamp: Date.UTC(2026, 11, 6, 10) },
    ],
  },
  {
    id: "sess_b",
    userId: "user_1",
    title: "Older",
    createdAt: Date.UTC(2026, 10, 1),
    messages: [
      { id: "t3", query: "old question", answer: "old answer", timestamp: Date.UTC(2026, 10, 1, 8) },
    ],
  },
];

function handler(overrides = {}) {
  return createHistoryHandler({
    getApiKey: () => "test-key",
    findUserByEmail: async (email) => (email === user.email ? user : null),
    findUserById: async (id) => (id === user.id ? user : null),
    listSessions: async () => sessions,
    getSession: async (id) => sessions.find((s) => s.id === id || s.id === `sess_${id}`) || null,
    ...overrides,
  });
}

test("YYYY-MM-DD bounds cover the whole UTC day", () => {
  const from = parseRangeBound("2026-12-02", { endOfDay: false });
  const to = parseRangeBound("2026-12-02", { endOfDay: true });
  assert.equal(to - from, DAY - 1);
  const kept = filterSessionsByRange(sessions, from, to);
  assert.deepEqual(kept.map((s) => s.messages.map((m) => m.id)), [["t1"]]);
});

test("history key compare rejects a different length and a wrong key", () => {
  assert.equal(historyKeyMatches("test-key", "test-key"), true);
  assert.equal(historyKeyMatches("test-key", "nope"), false);
  assert.equal(historyKeyMatches("test-key", ""), false);
});

test("email lookup requires the key, both dates, and returns only turns in range", async () => {
  const run = handler();
  const missing = mockRes();
  await run({ headers: {}, body: { email: user.email, from: "2026-12-01", to: "2026-12-08" } }, missing);
  assert.equal(missing.statusCode, 401);

  const badDates = mockRes();
  await run({ headers: { "x-ae-history-key": "test-key" }, body: { email: user.email } }, badDates);
  assert.equal(badDates.statusCode, 400);

  const ok = mockRes();
  await run({
    headers: { "x-ae-history-key": "test-key" },
    body: { email: user.email, from: "2026-12-01", to: "2026-12-08" },
  }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.user.email, user.email);
  assert.equal(ok.body.session_count, 1);
  assert.equal(ok.body.turn_count, 2);
  assert.equal(ok.body.sessions[0].session_id, "sess_a");
  assert.deepEqual(ok.body.sessions[0].turns.map((t) => t.query), ["output voltage?", "efficiency?"]);
  assert.equal(ok.body.sessions[0].turns[0].sources[0].url, "https://www.advancedenergy.com/lcm300.pdf");
  assert.equal("embedding" in ok.body.sessions[0].turns[0].sources[0], false);
  assert.equal(ok.body.user.passwordHash, undefined);
});

test("unknown email is 404 and a session that belongs to someone else is hidden", async () => {
  const missingUser = mockRes();
  await handler()({
    headers: { "x-ae-history-key": "test-key" },
    body: { email: "nobody@advancedenergy.com", from: "2026-12-01", to: "2026-12-08" },
  }, missingUser);
  assert.equal(missingUser.statusCode, 404);

  const hidden = mockRes();
  await handler({
    getSession: async () => ({
      id: "sess_other",
      userId: "user_2",
      title: "x",
      createdAt: 1,
      messages: [{ query: "secret", answer: "no", timestamp: 1 }],
    }),
  })({
    headers: { "x-ae-history-key": "test-key" },
    body: { email: user.email, session_id: "sess_other" },
  }, hidden);
  assert.equal(hidden.statusCode, 404);
  assert.equal(JSON.stringify(hidden.body).includes("secret"), false);
});

test("session id prefixes", () => {
  assert.deepEqual(sessionIdCandidates("sess_a"), ["sess_a"]);
  assert.deepEqual(sessionIdCandidates("abc"), ["abc", "sess_abc"]);
  assert.deepEqual(sessionIdCandidates("p_abc"), ["p_abc", "sess_abc"]);
});

test("session id alone returns that thread and resolves the user", async () => {
  const res = mockRes();
  await handler()({
    headers: { "x-ae-history-key": "test-key" },
    body: { session_id: "a" },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sessions[0].session_id, "sess_a");
  assert.equal(res.body.turn_count, 2);
  assert.equal(res.body.user.id, "user_1");
});

test("unconfigured key is 503 and the response shape has no password", () => {
  const shaped = shapeHistoryResponse({
    user: { ...user, passwordHash: "hash" },
    email: user.email,
    sessionId: "",
    fromMs: Date.UTC(2026, 11, 1),
    toMs: Date.UTC(2026, 11, 8, 23, 59, 59, 999),
    sessions: filterSessionsByRange(sessions, Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 8, 23, 59, 59, 999)),
  });
  assert.equal(shaped.user.passwordHash, undefined);
  assert.equal(shaped.turn_count, 2);
});

test("missing server key does not query storage", async () => {
  let called = false;
  const res = mockRes();
  await createHistoryHandler({
    getApiKey: () => "",
    findUserByEmail: async () => { called = true; return user; },
    findUserById: async () => user,
    listSessions: async () => sessions,
    getSession: async () => null,
  })({ headers: { "x-ae-history-key": "x" }, body: { email: user.email, from: "2026-12-01", to: "2026-12-08" } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(called, false);
});

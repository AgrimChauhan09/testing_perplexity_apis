import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isLikelyProductFollowUp,
  isNarrowSpecFollowUp,
  resolveGroundedSearchQuery,
  resolveTopicHintFromMessages,
  shouldUseNarrowAnswerMode,
} from "./conversationContext.js";

test("resolveTopicHintFromMessages reads series from prior assistant answer", () => {
  const hint = resolveTopicHintFromMessages([
    { role: "user", content: "What are the specifications of the LPP300 power supply?" },
    {
      role: "assistant",
      content: "The **LPP300 series** is a 300 W low-profile open-frame supply.",
    },
    { role: "user", content: "can you tell me output power ???" },
  ]);
  assert.equal(hint, "lpp300");
});

test("resolveGroundedSearchQuery expands follow-up search with product context", () => {
  const resolved = resolveGroundedSearchQuery([
    { role: "user", content: "LPP300 specifications" },
    { role: "assistant", content: "The LPP300 series provides 300 W with airflow." },
    { role: "user", content: "can you tell me output power ???" },
  ]);
  assert.equal(resolved.isFollowUp, true);
  assert.equal(resolved.topicHint, "lpp300");
  assert.match(resolved.searchQuery, /LPP300/i);
  assert.match(resolved.searchQuery, /output power/i);
});

test("isLikelyProductFollowUp detects short spec questions", () => {
  assert.equal(isLikelyProductFollowUp("can you tell me output power ???"), true);
  assert.equal(isLikelyProductFollowUp("LPP300 output power"), false);
});

test("narrow mode for and its Maximum output power follow-up", () => {
  assert.equal(isNarrowSpecFollowUp("and its Maximum output power???"), true);
  const msgs = [
    { role: "user", content: "LPP300 specs" },
    { role: "assistant", content: "The LPP300 series is a 300 W supply." },
    { role: "user", content: "and its Maximum output power???" },
  ];
  assert.equal(shouldUseNarrowAnswerMode(msgs, "and its Maximum output power???"), true);
  const resolved = resolveGroundedSearchQuery(msgs);
  assert.equal(resolved.isNarrowFollowUp, true);
});

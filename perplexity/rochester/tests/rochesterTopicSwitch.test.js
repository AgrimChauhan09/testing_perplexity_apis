import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveActiveTopicPart,
  sliceMessagesForActiveTopic,
} from "../server/shared/conversationContext.js";
import { resolveCommerceToolPartNumber } from "../server/commerce/rochesterCommerceTools.js";

const threadAfterTopicSwitch = [
  { role: "user", content: "what is the price of 100 unit of PEF24628EV1X" },
  { role: "assistant", content: "For **PEF24628EV1X** at 100 units, $71.56." },
  { role: "user", content: "give me Pricing table" },
  { role: "assistant", content: "pricing table for **PEF24628EV1X**" },
  { role: "user", content: "okay now i want to discuss another question" },
  { role: "assistant", content: "Tell me what you'd like to cover next." },
  { role: "user", content: "tell me about EN87C196NT" },
  { role: "assistant", content: "**EN87C196NT-ROC** is in stock." },
  { role: "user", content: "it is available ??" },
  { role: "assistant", content: "Yes — **EN87C196NT-ROC** is In Stock." },
];

test("topic switch excludes earlier PEF thread from active slice", () => {
  const scoped = sliceMessagesForActiveTopic([
    ...threadAfterTopicSwitch,
    { role: "user", content: "what price is for 200 units??" },
  ]);
  const userTexts = scoped.filter((m) => m.role === "user").map((m) => m.content);
  assert.ok(!userTexts.some((t) => /PEF24628/i.test(t)));
  assert.ok(userTexts.some((t) => /EN87C196NT/i.test(t)));
});

test("quantity follow-up after topic switch resolves EN87 not PEF", () => {
  const q = "what price is for 200 units??";
  const part = resolveActiveTopicPart(
    [...threadAfterTopicSwitch, { role: "user", content: q }],
    q
  );
  assert.match(part, /EN87C196NT/i);
});

test("commerce tool binds to EN87 when active topic switched away from PEF", () => {
  const q = "what price is for 200 units??";
  const active = resolveActiveTopicPart(
    [...threadAfterTopicSwitch, { role: "user", content: q }],
    q
  );
  const resolved = resolveCommerceToolPartNumber(
    { part_number: "PEF24628EV1X-ROC", quantity: 200 },
    { activePart: active, userQuery: q }
  );
  assert.match(resolved, /EN87C196NT/i);
});

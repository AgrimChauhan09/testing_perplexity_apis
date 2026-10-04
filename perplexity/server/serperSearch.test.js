import { test } from "node:test";
import assert from "node:assert/strict";
import { siteScopedQuery } from "./serperSearch.js";

test("siteScopedQuery adds advancedenergy.com when missing", () => {
  assert.equal(siteScopedQuery("LCM300 specs"), "LCM300 specs site:advancedenergy.com");
  assert.equal(siteScopedQuery("LCM300 site:example.com"), "LCM300 site:example.com");
});

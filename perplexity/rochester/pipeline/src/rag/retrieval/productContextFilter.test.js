import test from "node:test";
import assert from "node:assert/strict";

import { filterResultsForProductScope } from "./productContextFilter.js";

test("exact part queries reject unscoped generic chunks", () => {
  const rows = filterResultsForProductScope(
    [
      {
        chunkId: "generic",
        text: "6 Electrical characteristics and absolute maximum ratings",
        metadata: { section: "Electrical Characteristics" },
      },
    ],
    "ROCHESTER-TEST-NOT-A-REAL-PART-001"
  );
  assert.deepEqual(rows, []);
});

test("exact part queries keep chunks with matching product metadata", () => {
  const hit = {
    chunkId: "tps77533",
    text: "500 mA low-dropout regulator",
    metadata: { productName: "TPS77533PWP", section: "Features" },
  };
  assert.deepEqual(filterResultsForProductScope([hit], "TPS77533PWP"), [hit]);
});

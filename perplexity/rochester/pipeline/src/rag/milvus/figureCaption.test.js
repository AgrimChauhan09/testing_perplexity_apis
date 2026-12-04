import assert from "node:assert/strict";
import test from "node:test";

import { isFigureCaptionChunk } from "./searchMilvus.js";

test("figure-caption chunks are recognised; data tables and prose are not", () => {
  const captions = [
    "[ATA technical reference | Advanced Energy | Absolute Maximum Ratings | p. 14]",
    "Figure 10: ATA00A18-L Efficiency Versus Output Current Curve",
    "Vin = 9 to 36Vdc, Load: Io = 0 to 0.6A, Ta = 25 OC",
    "Figure 11: ATA00A18-L Efficiency Versus Input Voltage Curve",
    "Vin = 9 to 36Vdc, Load: Io = 0.6A, Ta = 25 OC",
  ].join("\n");
  assert.equal(isFigureCaptionChunk(captions), true);
  const table = "[ATA datasheet | AE | Ordering Information | p. 3]\nModel | Input | Output\nATA00A18-L | 9-36 VDC | 5 V | 600 mA | 78% | 3 W\nFigure 1: block diagram";
  assert.equal(isFigureCaptionChunk(table), false);
  assert.equal(isFigureCaptionChunk("The supply has 94% efficiency.\nIt is PMBus compliant."), false);
});

test("lightweight rerank: fused score + term coverage + table-row and datasheet priors, no model", async () => {
  const { lightweightRerank } = await import("./searchMilvus.js");
  const rows = [
    { chunk_id: "trn", distance: 0.05, text: "[LCM300 technical reference | AE | Typical Performance | p. 52]\nEfficiency vs load curves for 12 V model" },
    { chunk_id: "ds", distance: 0.04, text: "[LCM300 datasheet | AE | Document | p. 2]\nEfficiency | > 91% typical at full load / 230 VAC nominal" },
    { chunk_id: "noise", distance: 0.045, text: "[LCM300 datasheet | AE | Document | p. 1]\nMechanical drawing and mounting holes" },
  ];
  const out = lightweightRerank("What is the efficiency of the LCM300?", rows, 3);
  assert.equal(out[0].chunk_id, "ds", "datasheet table row with the value wins");
  assert.equal(out.length, 3);
  assert.equal(out[0].rerankerMode, "lightweight_fused");
});

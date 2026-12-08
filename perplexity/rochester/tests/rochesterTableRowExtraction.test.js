import assert from "node:assert/strict";
import test from "node:test";
import { detectTableGrids, renderTableGrid } from "../pipeline/src/rag/pdfTableLayout.js";

const horizontal = (y, x1 = 0, x2 = 270) => ({ x1, x2, y });
const vertical = (x, y1 = 0, y2 = 60) => ({ x, y1, y2 });
const item = (str, x, y, width = str.length * 4, height = 8) =>
  ({ str, transform: [height, 0, 0, height, x, y], width, height });

test("keeps merged conditions and units while assigning each limit to its column", () => {
  const [grid] = detectTableGrids({
    h: [horizontal(60), horizontal(45), horizontal(30, 115, 240), horizontal(15), horizontal(0)],
    v: [0, 65, 115, 165, 240, 270].map((x) => vertical(x)),
  });
  const items = [
    item("Parameter", 3, 49), item("Conditions", 68, 49), item("Temp.", 118, 49),
    item("MIN", 169, 49), item("TYP", 194, 49), item("MAX", 219, 49), item("Unit", 243, 49),
    item("Voltage", 3, 35), item("gain", 3, 22), item("At", 68, 35),
    item("Gain", 68, 22), item("Gain", 68, 22.1), item("25°C", 118, 34), item("90", 170, 34),
    item("105", 194, 34), item("Full range", 118, 19), item("89", 170, 19), item("dB", 243, 24),
    item("Resistance", 3, 4), item("25°C", 118, 4), item("10", 194, 4),
    item("9", 202, 6.5, 3, 5), item("Ω", 243, 4),
  ];
  assert.deepEqual(renderTableGrid(items, grid).text.split("\n"), [
    "Parameter | Conditions | Temp. | MIN | TYP | MAX | Unit",
    "Voltage gain | At Gain | 25°C | 90 | 105 |  | dB",
    "Voltage gain | At Gain | Full range | 89 |  |  | dB",
    "Resistance |  | 25°C |  | 10^9 |  | Ω",
  ]);
});

test("does not join independent ruled tables of the same width", () => {
  const grids = detectTableGrids({
    h: [90, 80, 70, 60, 50, 40].map((y) => horizontal(y)),
    v: [0, 115, 270].flatMap((x) => [vertical(x, 70, 90), vertical(x, 40, 60)]),
  });
  assert.deepEqual(grids.map(({ rowYs }) => rowYs), [[90, 80, 70], [60, 50, 40]]);
});

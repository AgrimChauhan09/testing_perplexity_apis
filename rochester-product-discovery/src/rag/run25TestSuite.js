/**
 * Run 25-test workbook conversations against multi-manufacturer RAG + rubric scoring.
 */
import "./loadEnv.js";
import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { multiManufacturerRetrieveFormatted } from "./multiManufacturerRetrieve.js";
import {
  combineTurnScore,
  scoreIntent,
  scoreRetrieval,
  SOURCE_PDF_HINTS,
} from "./test25Rubrics.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RAG_ROOT = path.join(__dirname, "..", "..");
const XLSX = path.join(RAG_ROOT, "data", "Rochester_25_Test_RAG_Ingestion_Research.xlsx");
const OUT_DIR = path.join(RAG_ROOT, "output", "rag", "test25");

function loadTestsFromExcel() {
  const py = `
import json, sys, openpyxl
wb = openpyxl.load_workbook(sys.argv[1], read_only=True)
ws = wb["25 Test Coverage"]
rows = list(ws.iter_rows(values_only=True))
hdr = rows[0]
out = []
for r in rows[1:]:
    if not r or r[0] is None: continue
    rec = {hdr[i]: r[i] for i in range(len(hdr)) if hdr[i]}
    out.append({
        "testId": rec.get("Test ID"),
        "category": rec.get("Category"),
        "opening": rec.get("Opening question"),
        "followUp1": rec.get("Follow-up 1"),
        "followUp2": rec.get("Follow-up 2"),
        "acceptance": rec.get("Expected behavior / acceptance criteria"),
        "seeds": rec.get("Seed parts / setup"),
        "sourceIds": rec.get("Source IDs"),
        "gaps": rec.get("Important behavior / gaps"),
    })
print(json.dumps(out, ensure_ascii=False))
`;
  const res = spawnSync("python", ["-c", py, XLSX], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(res.stderr || res.stdout);
  return JSON.parse(res.stdout.trim());
}

function buildTurns(test) {
  const labels = ["opening", "follow_up_1", "follow_up_2"];
  const parts = [test.opening, test.followUp1, test.followUp2].filter(Boolean);
  const turns = [];
  let ctx = "";
  for (let i = 0; i < parts.length; i++) {
    ctx = ctx ? `${ctx}\n\nUser follow-up: ${parts[i]}` : parts[i];
    turns.push({ label: labels[i], query: ctx, raw: parts[i] });
  }
  return turns;
}

async function runSuite(label = "run") {
  const tests = loadTestsFromExcel();
  const turnRows = [];
  const testRows = [];

  for (const test of tests) {
    const turns = buildTurns(test);
    const turnScores = [];

    for (const turn of turns) {
      const pack = await multiManufacturerRetrieveFormatted(turn.query, { topK: 8 });
      const retrieval = scoreRetrieval(test, pack.results || []);
      const intent = scoreIntent(test, turnScores.length, turn.query, pack.results || []);
      const combined = combineTurnScore(retrieval, intent);

      turnRows.push({
        testId: test.testId,
        turn: turn.label,
        query: turn.query,
        combined,
        retrievalScore: retrieval.score,
        retrievalNote: retrieval.note,
        missingDocs: retrieval.missingDocs || [],
        policyOnly: retrieval.policyOnly || false,
        intentScore: intent.score,
        intentNotes: intent.notes,
        topProduct: pack.results?.[0]?.product || null,
        topDatasheet: pack.results?.[0]?.datasheet || null,
        route: pack.route,
      });
      turnScores.push(combined);
    }

    const avg = turnScores.length
      ? Math.round(turnScores.reduce((a, b) => a + b, 0) / turnScores.length)
      : 0;
    testRows.push({
      testId: test.testId,
      category: test.category,
      avgScore: avg,
      acceptance: test.acceptance,
      sourceIds: test.sourceIds,
      gaps: test.gaps,
    });
  }

  const allTurnScores = turnRows.map((r) => r.combined);
  const overall = allTurnScores.length
    ? Math.round(allTurnScores.reduce((a, b) => a + b, 0) / allTurnScores.length)
    : 0;

  const report = {
    label,
    ranAt: new Date().toISOString(),
    overallIntentPct: overall,
    tests: testRows,
    turns: turnRows,
    profiles: process.env.RAG_DATASHEET_MANUFACTURERS,
  };

  await fs.mkdir(OUT_DIR, { recursive: true });
  const jsonPath = path.join(OUT_DIR, `report_${label}.json`);
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2), "utf8");
  return { report, jsonPath };
}

function diagnoseGaps(report) {
  const missing = new Map();
  for (const t of report.turns) {
    for (const d of t.missingDocs || []) {
      if (!missing.has(d)) {
        missing.set(d, { id: d, hint: String(SOURCE_PDF_HINTS[d] || ""), tests: new Set() });
      }
      missing.get(d).tests.add(t.testId);
    }
  }
  return [...missing.values()].map((m) => ({
    sourceId: m.id,
    tests: [...m.tests],
    hint: m.hint,
  }));
}

async function main() {
  const label = process.argv.includes("--after") ? "after" : "before";

  console.log("[test25] Running suite:", label);
  const { report, jsonPath } = await runSuite(label);
  console.log("[test25] Overall score:", report.overallIntentPct, "%");
  console.log("[test25] Tests below 80%:");
  for (const t of report.tests.filter((x) => x.avgScore < 80)) {
    console.log(`  - Test ${t.testId}: ${t.avgScore}% (${t.category})`);
  }
  const gaps = diagnoseGaps(report);
  if (gaps.length) {
    console.log("[test25] Missing PDF evidence in retrieval:", JSON.stringify(gaps, null, 2));
  }
  console.log("[test25] Wrote", jsonPath);

  const pyScript = path.join(OUT_DIR, "write_test25_excel.py");
  spawnSync("python", [pyScript, XLSX, jsonPath], { stdio: "inherit" });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

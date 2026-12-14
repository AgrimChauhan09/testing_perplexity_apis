/**
 * Grade runHard20 results against the datasheet ground truth in tests/eval/rochesterHard20.json.
 *
 *   node rochester/scripts/eval/judgeHard20.mjs --run <resultsDir> [--model gpt-4.1] [--bank tests/eval/rochesterGorilla100.json]
 *
 * For every turn an LLM judge marks each ground-truth fact correct / partial / missing / wrong
 * and flags trap claims. Judgements are cached in <resultsDir>/judged/<case>.json, so a
 * re-run only grades new or changed answers. Prints per-case and total scores.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const rochesterRoot = path.resolve(here, "../..");
const perplexityRoot = path.resolve(rochesterRoot, "..");
createRequire(path.join(perplexityRoot, "package.json"))("dotenv").config({ path: path.join(perplexityRoot, ".env") });

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "1"]);
    return acc;
  }, [])
);
const runDir = path.resolve(args.run);
const model = args.model || "gpt-4.1";
const bank = JSON.parse(fs.readFileSync(path.resolve(rochesterRoot, args.bank || "tests/eval/rochesterHard20.json"), "utf8"));
const apiKey = process.env.OPENAI_API_KEY || process.env.SUPERDEV_API_KEY;
const judgedDir = path.join(runDir, "judged");
fs.mkdirSync(judgedDir, { recursive: true });

const SYSTEM = `You grade an electronics assistant's answer against datasheet ground truth.
For EACH ground-truth fact decide:
- "correct": the answer states it with the right numbers/units/conditions (equivalent wording or rounding within ~2% is fine; extra correct detail is fine).
- "partial": some of the numbers in the fact are right, others missing, or the right value with a wrong/omitted condition that matters.
- "missing": not stated (including "not found in the datasheet").
- "wrong": the answer states a conflicting value or conclusion.
Also report:
- "trap": true if the answer asserts any listed trap claim (or any clearly wrong spec for this exact part that is not covered by the facts).
- "intent": true if the answer addresses the question that was asked about the right part (a follow-up must keep the conversation's part).
- "refused": true if the answer mainly says the data is unavailable.
Return JSON: {"facts":[{"i":0,"status":"correct","note":"..."}],"trap":false,"trap_note":"","intent":true,"refused":false}`;

async function judge(caseDef, turnDef, answer) {
  const user = JSON.stringify({
    part: caseDef.part,
    question: turnDef.q,
    facts: turnDef.facts.map((f, i) => ({ i, fact: f })),
    traps: turnDef.traps || [],
    answer: String(answer || "").slice(0, 14000),
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: user },
        ],
      }),
    });
    if (r.ok) {
      const j = await r.json();
      return JSON.parse(j.choices[0].message.content);
    }
    await new Promise((s) => setTimeout(s, 3000 * (attempt + 1)));
  }
  throw new Error("judge failed");
}

const NUMERIC = /\d/;
const totals = { facts: 0, score: 0, numFacts: 0, numScore: 0, turns: 0, wrong: 0, missing: 0, intent: 0, traps: 0, refused: 0, search: 0, fallbackTurns: 0, errors: 0, ms: 0 };
const rows = [];
for (const caseDef of bank.cases) {
  const file = path.join(runDir, `${caseDef.id}.json`);
  if (!fs.existsSync(file)) continue;
  const result = JSON.parse(fs.readFileSync(file, "utf8"));
  const cacheFile = path.join(judgedDir, `${caseDef.id}.json`);
  const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")) : {};
  const caseRow = { id: caseDef.id, part: caseDef.part, turns: [] };
  for (const t of result.turns) {
    const turnDef = caseDef.turns[t.turn];
    const key = crypto.createHash("sha1").update(`${model}|${turnDef.q}|${JSON.stringify(turnDef.facts)}|${t.answer}`).digest("hex");
    if (!cache[t.turn] || cache[t.turn].key !== key) {
      cache[t.turn] = { key, verdict: await judge(caseDef, turnDef, t.answer) };
      fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1));
    }
    const v = cache[t.turn].verdict;
    const val = (s) => (s === "correct" ? 1 : s === "partial" ? 0.5 : 0);
    const statuses = turnDef.facts.map((_, i) => v.facts?.find((f) => f.i === i)?.status || "missing");
    const score = statuses.reduce((a, s) => a + val(s), 0);
    const numIdx = turnDef.facts.map((f, i) => (NUMERIC.test(f) ? i : -1)).filter((i) => i >= 0);
    const numScore = numIdx.reduce((a, i) => a + val(statuses[i]), 0);
    const turnPct = (score / turnDef.facts.length) * (v.trap ? 0.5 : 1);
    totals.facts += turnDef.facts.length;
    totals.score += score;
    totals.numFacts += numIdx.length;
    totals.numScore += numScore;
    totals.turns += 1;
    totals.wrong += statuses.filter((x) => x === "wrong").length;
    totals.missing += statuses.filter((x) => x === "missing").length;
    totals.intent += v.intent ? 1 : 0;
    totals.traps += v.trap ? 1 : 0;
    totals.refused += v.refused ? 1 : 0;
    totals.search += t.http?.perplexitySearch || 0;
    totals.fallbackTurns += t.fallback || (t.http?.perplexitySearch || 0) > 0 ? 1 : 0;
    totals.errors += t.error ? 1 : 0;
    totals.ms += t.ms || 0;
    caseRow.turns.push({
      turn: t.turn,
      pct: Math.round(turnPct * 100),
      statuses,
      trap: !!v.trap,
      trapNote: v.trap_note || "",
      intent: !!v.intent,
      refused: !!v.refused,
      search: t.http?.perplexitySearch || 0,
      fallback: !!t.fallback,
      ms: t.ms,
      error: t.error ? String(t.error).slice(0, 200) : "",
      notes: (v.facts || []).filter((f) => f.status !== "correct").map((f) => `#${f.i} ${f.status}: ${f.note || ""}`),
    });
  }
  rows.push(caseRow);
}
fs.writeFileSync(path.join(runDir, "scores.json"), JSON.stringify({ model, totals, rows }, null, 1));
for (const r of rows) console.log(`${r.id} ${r.part.padEnd(22)} ${r.turns.map((t) => String(t.pct).padStart(3) + (t.trap ? "T" : " ") + (t.search ? "S" : " ")).join(" ")}`);
const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) : "-");
console.log(
  JSON.stringify(
    {
      turns: totals.turns,
      factAccuracy: pct(totals.score, totals.facts),
      numericAccuracy: pct(totals.numScore, totals.numFacts),
      intentAccuracy: pct(totals.intent, totals.turns),
      wrongFacts: totals.wrong,
      missingFacts: totals.missing,
      trapTurns: totals.traps,
      refusedTurns: totals.refused,
      perplexitySearchCalls: totals.search,
      turnsWithSearchFallback: totals.fallbackTurns,
      errorTurns: totals.errors,
      avgSeconds: totals.turns ? (totals.ms / totals.turns / 1000).toFixed(1) : "-",
    },
    null,
    1
  )
);

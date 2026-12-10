/**
 * Pairwise Pro (RAG) vs MAX (Agent API) comparison with an LLM judge (default gpt-4.1).
 *
 *   node rochester/scripts/eval/compareProMax.mjs --pro <proRunDir> --max <maxRunDir> [--cases C21,C22] [--model gpt-4.1] [--bank tests/eval/rochesterGorilla100.json]
 *
 * For every turn present in both runs the judge reads the question, the datasheet ground-truth
 * facts, the MAX answer and the Pro answer, and returns:
 *   - intentMatch: Pro answers the same question (same part, same asked items) as MAX
 *   - maxPoints:   the key technical points MAX makes, each marked covered / partial / missing /
 *                  conflict in the Pro answer (a conflict is settled by the ground-truth facts)
 *   - proScore / maxScore: 0-100 correctness of each answer against the ground truth
 * Results are cached in <proRunDir>/compare/<case>.json and summarised in <proRunDir>/compare.json.
 * Pro accuracy relative to MAX = sum(proScore) / sum(maxScore).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const rochesterRoot = path.resolve(here, "../..");
const perplexityRoot = path.resolve(rochesterRoot, "..");
createRequire(path.join(perplexityRoot, "package.json"))("dotenv").config({ path: path.join(perplexityRoot, ".env"), quiet: true });

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "1"]);
    return acc;
  }, [])
);
const proDir = path.resolve(args.pro);
const maxDir = path.resolve(args.max);
const model = args.model || "gpt-4.1";
const wanted = args.cases ? new Set(args.cases.split(",")) : null;
const bank = JSON.parse(fs.readFileSync(path.resolve(rochesterRoot, args.bank || "tests/eval/rochesterHard20.json"), "utf8"));
const apiKey = process.env.OPENAI_API_KEY || process.env.SUPERDEV_API_KEY;
const cacheDir = path.join(proDir, "compare");
fs.mkdirSync(cacheDir, { recursive: true });

const SYSTEM = `You compare two answers from electronics assistants to the same datasheet question.
"MAX" is a strong research agent used as the reference; "PRO" is the system under test.
The ground-truth facts were verified against the datasheet PDF and are the final authority:
when MAX and PRO disagree, the one matching the ground truth is right (MAX can be wrong).

Do this:
1. intentMatch: does PRO answer the same question as MAX — same part, the same asked items, the
   follow-up's conversation context kept? (true/false) and intentNote (one sentence).
2. maxPoints: list the key technical points of the MAX answer that address the question
   (values with conditions, calculation results, yes/no conclusions). Skip boilerplate.
   For each: "status" in PRO = "covered" (same value/conclusion, rounding within ~2% ok),
   "partial" (some numbers or the condition missing), "missing", or "conflict" (PRO states a
   different value/conclusion). For a conflict set "proRight": true if PRO agrees with the
   ground truth and MAX does not.
3. proExtra: correct ground-truth points PRO gives that MAX misses (short list).
4. proScore and maxScore: 0-100, how completely and correctly each answer covers the
   ground-truth facts (wrong values cost more than missing ones; "data not available" for a
   fact that is in the ground truth counts as missing).
5. gaps: short list of what PRO must fix to match or beat MAX on this turn.
Return JSON: {"intentMatch":true,"intentNote":"","maxPoints":[{"point":"","status":"covered","proRight":false}],"proExtra":[],"proScore":0,"maxScore":0,"gaps":[]}`;

async function judge(caseDef, turnDef, maxAnswer, proAnswer) {
  const user = JSON.stringify({
    part: caseDef.part,
    question: turnDef.q,
    groundTruthFacts: turnDef.facts,
    knownTraps: turnDef.traps || [],
    MAX: String(maxAnswer || "").slice(0, 12000),
    PRO: String(proAnswer || "").slice(0, 12000),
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
    if (r.ok) return JSON.parse((await r.json()).choices[0].message.content);
    await new Promise((s) => setTimeout(s, 3000 * (attempt + 1)));
  }
  throw new Error("compare judge failed");
}

// The citation / datasheet-link block is UI chrome, not part of the technical answer.
const body = (a = "") => String(a || "").split(/\n## (?:Datasheet|Sources)\b/)[0].trim();

const rows = [];
const totals = { turns: 0, intent: 0, pro: 0, max: 0, covered: 0, partial: 0, missing: 0, conflict: 0, conflictProRight: 0 };
for (const caseDef of bank.cases) {
  if (wanted && !wanted.has(caseDef.id)) continue;
  const pf = path.join(proDir, `${caseDef.id}.json`);
  const mf = path.join(maxDir, `${caseDef.id}.json`);
  if (!fs.existsSync(pf) || !fs.existsSync(mf)) continue;
  const pro = JSON.parse(fs.readFileSync(pf, "utf8"));
  const max = JSON.parse(fs.readFileSync(mf, "utf8"));
  const cacheFile = path.join(cacheDir, `${caseDef.id}.json`);
  const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")) : {};
  for (const pt of pro.turns) {
    const mt = max.turns.find((t) => t.turn === pt.turn);
    if (!mt || !String(mt.answer || "").trim() || mt.error) continue;
    const turnDef = caseDef.turns[pt.turn];
    const key = crypto.createHash("sha1").update(`${model}|${turnDef.q}|${JSON.stringify(turnDef.facts)}|${mt.answer}|${pt.answer}`).digest("hex");
    if (!cache[pt.turn] || cache[pt.turn].key !== key) {
      cache[pt.turn] = { key, verdict: await judge(caseDef, turnDef, body(mt.answer), body(pt.answer)) };
      fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1));
    }
    const v = cache[pt.turn].verdict;
    const pts = v.maxPoints || [];
    const count = (s) => pts.filter((p) => p.status === s).length;
    totals.turns += 1;
    totals.intent += v.intentMatch ? 1 : 0;
    totals.pro += Number(v.proScore) || 0;
    totals.max += Number(v.maxScore) || 0;
    for (const s of ["covered", "partial", "missing", "conflict"]) totals[s] += count(s);
    totals.conflictProRight += pts.filter((p) => p.status === "conflict" && p.proRight).length;
    rows.push({
      id: `${caseDef.id}T${pt.turn}`,
      intentMatch: !!v.intentMatch,
      intentNote: v.intentNote || "",
      proScore: v.proScore,
      maxScore: v.maxScore,
      points: `${count("covered")}c/${count("partial")}p/${count("missing")}m/${count("conflict")}x`,
      gaps: v.gaps || [],
      conflicts: pts.filter((p) => p.status === "conflict").map((p) => `${p.proRight ? "[PRO right] " : ""}${p.point}`),
      missing: pts.filter((p) => p.status === "missing" || p.status === "partial").map((p) => `${p.status}: ${p.point}`),
    });
  }
}
const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
const summary = {
  model,
  turns: totals.turns,
  intentMatch: pct(totals.intent, totals.turns),
  proAvg: pct(totals.pro, totals.turns * 100),
  maxAvg: pct(totals.max, totals.turns * 100),
  proVsMax: pct(totals.pro, totals.max),
  maxPoints: { covered: totals.covered, partial: totals.partial, missing: totals.missing, conflict: totals.conflict, conflictProRight: totals.conflictProRight },
};
fs.writeFileSync(path.join(proDir, "compare.json"), JSON.stringify({ summary, rows }, null, 1));
for (const r of rows) {
  console.log(`${r.id.padEnd(6)} intent=${r.intentMatch ? "Y" : "N"} pro=${String(r.proScore).padStart(3)} max=${String(r.maxScore).padStart(3)} ${r.points}`);
}
console.log(JSON.stringify(summary, null, 1));

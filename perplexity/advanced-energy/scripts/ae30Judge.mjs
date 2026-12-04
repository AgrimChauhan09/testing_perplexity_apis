/**
 * Scores Pro answers against the Max (Agent API) benchmark answers of ae30Eval.mjs.
 *
 *   node scripts/ae30Judge.mjs --pro eval_reports/ae30/run1_pro.json --max eval_reports/ae30/run1_agent.json [--tag run1] [--only 3,7] [--model gpt-4.1]
 *
 * Per question one LLM call (JSON): intent match % (does Pro answer what was asked, the
 * way the benchmark does), key-point coverage, factual agreement, missing points, wrong or
 * unsupported claims, where Pro is better. "accuracy" = weighted score
 * (0.4 intent + 0.35 coverage + 0.25 factual agreement). Writes
 * eval_reports/ae30/<tag>_judge.json + <tag>_report.md.
 */
import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const root = path.resolve(__dirname, "..");
const proFile = path.resolve(root, opt("--pro", "eval_reports/ae30/run1_pro.json"));
const maxFile = path.resolve(root, opt("--max", "eval_reports/ae30/run1_agent.json"));
const tag = opt("--tag", "run1");
const model = opt("--model", "gpt-4.1");
const only = opt("--only", "")
  .split(",")
  .map((x) => Number(x.trim()))
  .filter(Boolean);
const outDir = path.resolve(root, "eval_reports", "ae30");

const llm = await import("../server/shared/llmProviderConfig.js");
const readEnvVar = (k) => process.env[k];
const url = llm.resolveStandardChatUrl(readEnvVar, process.env);
const apiKey = llm.resolveLlmApiKey(readEnvVar, process.env, "openai");

const SYSTEM = `You grade a RAG chatbot answer ("PRO") for Advanced Energy (advancedenergy.com) against a benchmark answer ("MAX", a deep-research agent that browsed the website).
MAX is the reference for scope and intent, but MAX can also be wrong or padded: do not penalise PRO for leaving out MAX content that is off-topic, and do not reward MAX-only claims that look invented.
Score 0-100:
- intent_match: does PRO answer the question that was asked, with the same intent/scope as MAX (e.g. lists the asked categories, gives the asked specs, answers yes/no where asked)? A refusal, a clarifying question, or an answer about a different product = low.
- coverage: share of MAX's key on-topic points (product families, series, numbers, steps) that PRO also covers.
- factual_agreement: where both state the same fact, do they agree? Contradictions on numbers/models lower this; PRO facts MAX lacks are neutral unless clearly wrong.
Return JSON only: {"intent_match":n,"coverage":n,"factual_agreement":n,"missing":["key MAX point PRO lacks", ...≤6],"wrong":["PRO claim that contradicts MAX or is clearly wrong", ...≤4],"pro_better":["what PRO does better", ...≤3],"summary":"one sentence"}`;

async function judge(q, pro, max) {
  const body = {
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: `QUESTION:\n${q}\n\nMAX (benchmark):\n${String(max).slice(0, 14000)}\n\nPRO:\n${String(pro).slice(0, 14000)}` },
    ],
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      const j = await res.json();
      const out = JSON.parse(j.choices[0].message.content);
      const n = (x) => Math.max(0, Math.min(100, Number(x) || 0));
      out.intent_match = n(out.intent_match);
      out.coverage = n(out.coverage);
      out.factual_agreement = n(out.factual_agreement);
      out.accuracy = Math.round(0.4 * out.intent_match + 0.35 * out.coverage + 0.25 * out.factual_agreement);
      return out;
    } catch (e) {
      if (attempt === 2) return { error: String(e?.message || e), intent_match: 0, coverage: 0, factual_agreement: 0, accuracy: 0 };
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

const pro = JSON.parse(await fs.readFile(proFile, "utf8"));
const max = JSON.parse(await fs.readFile(maxFile, "utf8"));
const judgeFile = path.join(outDir, `${tag}_judge.json`);
let results = {};
try {
  results = JSON.parse(await fs.readFile(judgeFile, "utf8"));
} catch {
  results = {};
}
const ids = Object.keys(pro)
  .map(Number)
  .filter((id) => max[id] && (!only.length || only.includes(id)))
  .sort((a, b) => a - b);
let next = 0;
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (next < ids.length) {
      const id = ids[next++];
      const p = pro[id];
      const m = max[id];
      if (!m.answer) {
        results[id] = { id, question: p.question, skipped: "no MAX answer", error: m.error };
        continue;
      }
      const g = p.answer ? await judge(p.question, p.answer, m.answer) : { intent_match: 0, coverage: 0, factual_agreement: 0, accuracy: 0, summary: `PRO error: ${p.error}` };
      results[id] = { id, section: p.section, question: p.question, proMs: p.ms, maxMs: m.ms, ...g };
      console.log(`[judge] Q${id} accuracy ${g.accuracy} intent ${g.intent_match}`);
    }
  })
);
await fs.writeFile(judgeFile, JSON.stringify(results, null, 1), "utf8");

// ---- markdown report ----
const rows = Object.values(results).filter((r) => !r.skipped).sort((a, b) => a.id - b.id);
const avg = (k) => (rows.length ? Math.round((rows.reduce((s, r) => s + (Number(r[k]) || 0), 0) / rows.length) * 10) / 10 : 0);
const lines = [
  `# Advanced Energy — Pro vs Max benchmark (${tag})`,
  "",
  `Generated ${new Date().toISOString()} · judge model ${model} · Pro = Milvus RAG + ${process.env.LLM_STANDARD_MODEL || "LLM"}, Max = Perplexity Agent API (benchmark)`,
  "",
  `**Average accuracy: ${avg("accuracy")}%** · average intent match: ${avg("intent_match")}% · coverage ${avg("coverage")}% · factual agreement ${avg("factual_agreement")}% · questions scored: ${rows.length}`,
  `Below 88%: ${rows.filter((r) => r.accuracy < 88).length} (${rows.filter((r) => r.accuracy < 88).map((r) => `Q${r.id}`).join(", ") || "none"})`,
  "",
  "| # | Question | Accuracy | Intent | Coverage | Facts | Pro s | Max s | Summary |",
  "|---|---|---|---|---|---|---|---|---|",
  ...rows.map(
    (r) =>
      `| ${r.id} | ${r.question.replace(/\|/g, "/")} | ${r.accuracy}${r.accuracy < 88 ? " ⚠" : ""} | ${r.intent_match} | ${r.coverage} | ${r.factual_agreement} | ${((r.proMs || 0) / 1000).toFixed(0)} | ${((r.maxMs || 0) / 1000).toFixed(0)} | ${String(r.summary || r.error || "").replace(/\|/g, "/").replace(/\n/g, " ")} |`
  ),
  "",
  "## Gaps per question",
  ...rows.flatMap((r) => [
    "",
    `### Q${r.id} — ${r.accuracy}%`,
    r.question,
    r.missing?.length ? `- **Missing vs Max:** ${r.missing.join("; ")}` : "- **Missing vs Max:** —",
    r.wrong?.length ? `- **Wrong / unsupported:** ${r.wrong.join("; ")}` : "",
    r.pro_better?.length ? `- **Pro better:** ${r.pro_better.join("; ")}` : "",
  ].filter(Boolean)),
];
await fs.writeFile(path.join(outDir, `${tag}_report.md`), lines.join("\n") + "\n", "utf8");
console.log(`[judge] avg accuracy ${avg("accuracy")} · intent ${avg("intent_match")} → ${path.join(outDir, `${tag}_report.md`)}`);

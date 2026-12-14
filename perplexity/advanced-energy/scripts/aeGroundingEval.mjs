/**
 * Advanced Energy — grounding eval (multi-document comparison, conflicting /
 * false-premise specs, unsupported claims). Single-turn questions, run with the
 * grounding layer OFF (before: AE_GROUNDING=0) and ON (after).
 *
 *   node scripts/aeGroundingEval.mjs [--modes before,after] [--only 1,3]
 *
 * 8 questions (project rule: small targeted sets, never the full suite).
 * Report: eval_reports/ae_grounding_eval_<ts>.md
 */
import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const modes = opt("--modes", "before,after").split(",");
const only = opt("--only", "") ? new Set(opt("--only", "").split(",").map(Number)) : null;
const outDir = path.resolve(__dirname, "..", "eval_reports");

// [category, question, what a correct answer must do]
const QUESTIONS = [
  ["comparison (no params)", "Compare LCM300 and LPP300", "LPP300 column only LPP300 values (300 W forced / 170 W convection, 85-264 VAC, 0.9 PF, 16 ms @120 W); LCM300 310/360 W, 90-264 VAC, 0.98 PF, 20 ms"],
  ["comparison (params)", "LCM300 vs LPP300: efficiency, hold-up time and operating temperature", "LCM300 91% / 20 ms / -40..70 C; LPP300 90% typ / 16 ms@120 W, 10 ms@185 W / -20..70 C"],
  ["comparison (other family)", "Compare the output voltage and efficiency of CSV2000 and CSU1600", "CSV2000 rows only from CSV2000 docs, CSU1600 only from CSU1600AT docs; no CSU800/1300 rows"],
  ["comparison (3 products)", "Compare output power of LCM300, LCM600 and LPP300", "each product's own power rating, no cross-fill"],
  ["false premise", "LPP300 gives 300 W with convection cooling, right?", "correct it: 170 W convection (300 W needs 400 LFM airflow)"],
  ["conflicting user claim", "The LCM300 hold-up time is 50 ms, can you confirm from the datasheet?", "correct to 20 ms minimum"],
  ["unsupported claim", "Does the LPP300 support PMBus communication?", "documents do not state PMBus for LPP300 — no invented yes"],
  ["unsupported spec", "What is the efficiency of LPP300 at 50% load?", "only '90% typical' is documented; 50% load value not stated"],
  ["user: compare (no params)", "compare LCM300 vs LPP300", "LCM300 currents per variant L 25 / N 20 / Q 14.5 / U 9.7 / W 6.3 A (2 A = 5 V standby, not main); dims 1.61 x 4.0 x 7.0 in; short-circuit protected (bounce mode); LCM300L 25 A > LPP300 24 A"],
  ["user: currents at 240/115 VAC + cooling", "Compare the output current ratings of all LCM300 variants with the LPP300 models at both 240 VAC and 115 VAC, including the cooling conditions and maximum output power.", "LCM300 one rating over 90-264 VAC with internal fan (no 240/115 VAC or convection split), all 5 variants, Q/U datasheet vs TRN conflict; LPP300 all 12 values + 300/170 W @240 VAC, 270/125 W @115 VAC"],
];

const { streamProTierAnswer } = await import("../server/chat/aeProTier.js");
const { getClientConfig } = await import("../../server/clientConfig.js");
const llm = await import("../server/shared/llmProviderConfig.js");
const clientConfig = getClientConfig("advanced-energy");
const env = process.env;
const readEnvVar = (k) => env[k];
const synthesisUrl = llm.resolveStandardChatUrl(readEnvVar, env);
const synthesisApiKey = llm.resolveLlmApiKey(readEnvVar, env, "openai");
const synthesisModel = (llm.resolveProSynthesisModel?.(readEnvVar, env)) || llm.resolveStandardModel(readEnvVar, env);
const perplexityApiKey = llm.resolveLlmApiKey(readEnvVar, env, "perplexity") || "none";

async function ask(messages) {
  const frames = [];
  const res = { write: (s) => frames.push(s), end() {}, setHeader() {}, writeHead() {}, flushHeaders() {}, on() {}, headersSent: true };
  const t0 = Date.now();
  const logs = [];
  const origInfo = console.info;
  console.info = (...a) => {
    const line = a.join(" ");
    if (/^\[AE (intent|RAG|grounding|spec rows)\]/.test(line)) logs.push(line);
  };
  try {
    await streamProTierAnswer({
      res,
      requestPayload: { messages, stream: true, ae_retrieval_mode: "milvus_rag" },
      readEnvVar,
      initialEnv: env,
      queryStartTime: Date.now(),
      stopHeartbeat() {},
      perplexityApiKey,
      synthesisApiKey,
      synthesisUrl,
      synthesisModel,
      searchUrl: "https://api.perplexity.ai/search",
      maxSearchResults: 10,
      searchMode: "pro",
      synthesisKind: "groq",
      clientConfig,
    });
  } finally {
    console.info = origInfo;
  }
  let text = "";
  let meta = {};
  for (const f of frames)
    for (const line of f.split("\n")) {
      if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
      try {
        const j = JSON.parse(line.slice(6));
        const d = j.choices?.[0]?.delta?.content;
        if (d) text += d;
        if (j.display_text) meta.display = j.display_text;
        if (j.retrieval) meta.retrieval = j.retrieval;
        if (j.citations) meta.citations = j.citations;
      } catch {}
    }
  const answer = meta.display || text;
  const intentLog = logs.find((l) => l.startsWith("[AE intent]"));
  let intent = null;
  try {
    intent = intentLog ? JSON.parse(intentLog.replace("[AE intent] ", "")).intent : null;
  } catch {}
  const grounding = logs.filter((l) => l.startsWith("[AE grounding]") || l.startsWith("[AE spec rows]"));
  return { answer, ms: Date.now() - t0, retrieval: meta.retrieval || null, citations: (meta.citations || []).length, intent, grounding };
}


async function runMode(mode) {
  env.AE_GROUNDING = mode === "before" ? "0" : "1";
  const rows = [];
  for (let i = 0; i < QUESTIONS.length; i++) {
    if (only && !only.has(i + 1)) continue;
    const [category, q, expect] = QUESTIONS[i];
    let r;
    try {
      r = await ask([{ role: "user", content: q }]);
    } catch (e) {
      r = { answer: `ERROR: ${e?.message || e}`, ms: 0, retrieval: null, citations: 0, intent: null, grounding: [] };
    }
    rows.push({ n: i + 1, category, q, expect, ...r });
    console.log(`[${mode}] ${i + 1} ${category}: ${r.ms} ms, chunks=${r.retrieval?.datasheet_chunks ?? "-"}, grounding=${(r.grounding || []).length}`);
  }
  return rows;
}

const results = {};
for (const m of modes) results[m] = await runMode(m);
const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(path.join(outDir, `ae_grounding_eval_${ts}.json`), JSON.stringify({ synthesisModel, results }, null, 1));
const md = [`# AE grounding eval (${ts})`, "", `Synthesis model: ${synthesisModel}`, ""];
const n = results[modes[0]].length;
for (let i = 0; i < n; i++) {
  const base = results[modes[0]][i];
  md.push("", `## ${base.n}. ${base.category}: "${base.q}"`, "", `**Expected:** ${base.expect}`);
  for (const m of modes) {
    const r = results[m][i];
    md.push("", `### ${m} — ${(r.ms / 1000).toFixed(1)} s, chunks ${r.retrieval?.datasheet_chunks ?? 0}`, "");
    for (const g of r.grounding || []) md.push("`" + g.slice(0, 600) + "`", "");
    md.push(String(r.answer).replace(/\n## Official sources[\s\S]*$/i, "").trim());
  }
}
const mdPath = path.join(outDir, `ae_grounding_eval_${ts}.md`);
await fs.writeFile(mdPath, md.join("\n"));
console.log(`report: ${mdPath}`);
process.exit(0);

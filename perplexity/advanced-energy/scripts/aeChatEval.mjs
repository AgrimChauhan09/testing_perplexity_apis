/**
 * Advanced Energy chat — before / after conversational-intelligence eval.
 *
 *   node scripts/aeChatEval.mjs [--modes before,after] [--classifier-only] [--out eval_reports]
 *
 * before = AE_CONVERSATION_RULES=0 + AE_INTENT_CLASSIFIER=0 (pre-change behaviour)
 * after  = both on (rules → LLM turn classifier → routed RAG)
 * Each mode runs the same scripted conversation in-process through
 * streamProTierAnswer (real Milvus + real synthesis model) and writes a
 * side-by-side markdown report. 10 turns total (project rule: never the full suite).
 */
import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const modes = opt("--modes", "before,after").split(",");
const outDir = path.resolve(__dirname, "..", opt("--out", "eval_reports"));

// Scripted conversation: [level, category, message]
const CONVERSATION = [
  [1, "greeting", "Hey"],
  [3, "specification", "tell me the output voltage of CSV2000BP-3"],
  [2, "follow-up (its)", "and what is its efficiency?"],
  [2, "datasheet (it)", "give me the datasheet for it as evidence"],
  [3, "comparison (it vs other)", "compare it with CSV1600"],
  [3, "troubleshooting", "my CSV2000 shuts down when I apply full load, what should I check?"],
  [3, "pinout (new product)", "what is the pinout of the signal connector on MINT1500?"],
  [1, "out of scope", "who won the cricket match yesterday?"],
  [1, "dismissal", "no i dont want anything leave"],
];
const FRESH = [[2, "ambiguous (fresh chat)", "what is the isolation voltage?"]];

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
    if (/^\[AE (intent|RAG)\]/.test(line)) logs.push(line);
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
  return { answer, ms: Date.now() - t0, retrieval: meta.retrieval || null, citations: (meta.citations || []).length, intent };
}

async function runMode(mode) {
  env.AE_CONVERSATION_RULES = mode === "before" ? "0" : "1";
  env.AE_INTENT_CLASSIFIER = mode === "before" ? "0" : "1";
  const rows = [];
  for (const convo of [CONVERSATION, FRESH]) {
    const thread = [];
    for (const [level, category, q] of convo) {
      thread.push({ role: "user", content: q });
      let r;
      try {
        r = await ask(thread);
      } catch (e) {
        r = { answer: `ERROR: ${e?.message || e}`, ms: 0, retrieval: null, citations: 0, intent: null };
      }
      thread.push({ role: "assistant", content: r.answer });
      rows.push({ level, category, q, ...r });
      console.log(`[${mode}] L${level} ${category}: ${r.ms} ms, turn=${r.retrieval?.turn ?? "-"}, chunks=${r.retrieval?.datasheet_chunks ?? "-"}, words=${r.answer.split(/\s+/).length}`);
    }
  }
  return rows;
}

const results = {};
for (const m of modes) results[m] = await runMode(m);

const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(path.join(outDir, `ae_chat_eval_${ts}.json`), JSON.stringify({ synthesisModel, results }, null, 1));
const clip = (s, n = 900) => (String(s).length > n ? `${String(s).slice(0, n)} …` : String(s));
const md = [`# AE chat eval — before vs after (${ts})`, "", `Synthesis model: ${synthesisModel}`, ""];
md.push("| # | Level | Category | " + modes.map((m) => `${m}: time / route / chunks / words`).join(" | ") + " |");
md.push("|---|---|---|" + modes.map(() => "---").join("|") + "|");
const n = results[modes[0]].length;
for (let i = 0; i < n; i++) {
  const base = results[modes[0]][i];
  md.push(
    `| ${i + 1} | L${base.level} | ${base.category} | ` +
      modes
        .map((m) => {
          const r = results[m][i];
          return `${(r.ms / 1000).toFixed(1)} s / ${r.retrieval?.turn || "rag"} / ${r.retrieval?.datasheet_chunks ?? 0} / ${r.answer.split(/\s+/).length}`;
        })
        .join(" | ") +
      " |"
  );
}
for (let i = 0; i < n; i++) {
  const base = results[modes[0]][i];
  md.push("", `## ${i + 1}. L${base.level} ${base.category}: "${base.q}"`);
  for (const m of modes) {
    const r = results[m][i];
    md.push("", `### ${m} — ${(r.ms / 1000).toFixed(1)} s, route ${r.retrieval?.turn || "rag"}${r.intent ? `, intent ${r.intent.intent}${r.intent.products?.length ? ` [${r.intent.products.join(", ")}]` : ""}` : ""}`, "", clip(r.answer));
  }
}
const mdPath = path.join(outDir, `ae_chat_eval_${ts}.md`);
await fs.writeFile(mdPath, md.join("\n"));
console.log(`report: ${mdPath}`);
process.exit(0);

/**
 * Advanced Energy 30-question benchmark: runs docs/30_questions.txt (main questions)
 * against a running server, one fresh conversation per question.
 *
 *   node scripts/ae30Eval.mjs --tier pro|agent [--port 3011] [--tag run1] [--only 1,5,9] [--concurrency 2]
 *
 * pro   = Milvus RAG + ChatGPT (search_mode "pro")
 * agent = Max / Deep Research (Perplexity Agent API, search_mode "agent") — the benchmark
 * Output: eval_reports/ae30/<tag>_<tier>.json (resumable: answered ids are skipped
 * unless --force).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const tier = opt("--tier", "pro");
const port = opt("--port", "3011");
const tag = opt("--tag", "run1");
const only = opt("--only", "")
  .split(",")
  .map((x) => Number(x.trim()))
  .filter(Boolean);
const concurrency = Number(opt("--concurrency", tier === "agent" ? "3" : "2"));
const force = args.includes("--force");
const timeoutMs = Number(opt("--timeout", tier === "agent" ? "420000" : "240000"));
const outDir = path.resolve(__dirname, "..", "eval_reports", "ae30");
const outFile = path.join(outDir, `${tag}_${tier}.json`);

export async function loadQuestions(file = path.resolve(__dirname, "..", "docs", "30_questions.txt")) {
  const text = await fs.readFile(file, "utf8");
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(\d+)\.\s+\*\*(.+?)\*\*/);
    if (!m) continue;
    const follow = (lines[i + 1] || "").match(/\*\*Follow-up:\*\*\s*(.+)$/);
    let section = "";
    for (let j = i; j >= 0; j--) {
      const h = lines[j].match(/^##\s+(.+)$/);
      if (h) {
        section = h[1].trim();
        break;
      }
    }
    out.push({ id: Number(m[1]), question: m[2].trim(), followUp: follow ? follow[1].trim() : "", section });
  }
  return out;
}

async function ask(question) {
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/perplexity/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: "advanced-energy",
        messages: [{ role: "user", content: question }],
        stream: true,
        search_mode: tier,
        ae_retrieval_mode: "milvus_rag",
        skip_cache: true,
        session_id: `ae30-${tag}-${tier}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return { answer: "", ms: Date.now() - t0, error: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` };
    const raw = await res.text();
    let answer = "";
    let meta = null;
    let err = "";
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        if (j.error) err = String(j.error?.message || j.error);
        const d = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.message?.content;
        if (typeof d === "string") answer += d;
        if (j.citations || j.search_mode || j.response_time_ms) meta = { ...(meta || {}), ...j, choices: undefined };
      } catch {
        /* non-JSON keep-alive */
      }
    }
    return { answer: answer.trim(), ms: Date.now() - t0, error: err || (answer.trim() ? "" : "empty answer"), citations: meta?.citations || [] };
  } catch (e) {
    return { answer: "", ms: Date.now() - t0, error: e?.name === "AbortError" ? `timeout ${timeoutMs} ms` : String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  await fs.mkdir(outDir, { recursive: true });
  const qs = (await loadQuestions()).filter((q) => !only.length || only.includes(q.id));
  let done = {};
  try {
    done = JSON.parse(await fs.readFile(outFile, "utf8"));
  } catch {
    done = {};
  }
  const todo = qs.filter((q) => force || !done[q.id] || done[q.id].error);
  console.log(`[ae30] tier=${tier} port=${port} tag=${tag}: ${todo.length}/${qs.length} to run (concurrency ${concurrency})`);
  let next = 0;
  const save = () => fs.writeFile(outFile, JSON.stringify(done, null, 1), "utf8");
  await Promise.all(
    Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
      while (next < todo.length) {
        const q = todo[next++];
        const r = await ask(q.question);
        done[q.id] = { id: q.id, section: q.section, question: q.question, tier, ...r, at: new Date().toISOString() };
        await save();
        console.log(`[ae30] ${tier} Q${q.id} ${r.error ? `ERROR ${r.error}` : "ok"} ${(r.ms / 1000).toFixed(1)} s, ${r.answer.length} chars`);
      }
    })
  );
  await save();
  console.log(`[ae30] wrote ${outFile}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}

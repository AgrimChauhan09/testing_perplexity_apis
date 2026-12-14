/**
 * Rochester hard-question evaluation runner.
 *
 *   node rochester/scripts/eval/runHard20.mjs --mode rag|max --out <dir> [--cases C01,C02] [--parallel 3]
 *     [--bank tests/eval/rochesterGorilla100.json]   (default: tests/eval/rochesterHard20.json)
 *
 * Runs every case of tests/eval/rochesterHard20.json as ONE conversation (primary +
 * follow-ups, prior answers kept in the thread) through the real Rochester chat handler:
 *   rag = Pro tier + Milvus RAG (search_mode "pro", retrieval_mode "milvus_rag")
 *   max = Agent API (search_mode "deep_research")
 * Each case runs in its own child process, so console logs and outbound HTTP calls are
 * attributed to one turn. Per turn it records the answer, citations, latency, Perplexity
 * Search API / Agent API / LLM call counts and the retrieval log lines.
 *
 * Run from the perplexity/ folder (the handler reads .env from cwd).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const rochesterRoot = path.resolve(here, "../..");
const perplexityRoot = path.resolve(rochesterRoot, "..");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "1"]);
    return acc;
  }, [])
);
const mode = args.mode === "max" ? "max" : "rag";
const outDir = path.resolve(args.out || path.join(rochesterRoot, "tests/eval/results", `${mode}-${Date.now()}`));
const bankPath = path.resolve(rochesterRoot, args.bank || "tests/eval/rochesterHard20.json");
const bank = JSON.parse(fs.readFileSync(bankPath, "utf8"));

// Exit code a child uses when the provider says credits / quota are exhausted.
const CREDIT_EXIT = 3;
const CREDIT_RE = /insufficient[_ ](?:credit|quota|balance|funds)|out of credits|credit(?:s)? (?:exhausted|balance)|quota exceeded|payment required|\b402\b/i;

if (args.child) {
  await runChild(args.child);
} else {
  await runParent();
}

async function runParent() {
  fs.mkdirSync(outDir, { recursive: true });
  const wanted = args.cases ? new Set(args.cases.split(",")) : null;
  const done = (c) => {
    try {
      // A turn that errored or came back empty (MAX out of credits) is not done: rerun resumes it.
      const r = JSON.parse(fs.readFileSync(path.join(outDir, `${c.id}.json`), "utf8"));
      return r.turns.length === c.turns.length && r.turns.every((t) => !t.error && String(t.answer || "").trim());
    } catch {
      return false;
    }
  };
  const cases = bank.cases.filter((c) => !wanted || wanted.has(c.id)).filter((c) => args.force || !done(c));
  const parallel = Math.max(1, Number(args.parallel) || 3);
  console.log(`[eval] mode=${mode} cases=${cases.length} parallel=${parallel} out=${outDir}`);
  let next = 0;
  let outOfCredits = false;
  const worker = async () => {
    while (next < cases.length && !outOfCredits) {
      const c = cases[next++];
      const t0 = Date.now();
      const code = await new Promise((resolve) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", c.id, "--mode", mode, "--out", outDir, "--bank", bankPath], {
          cwd: perplexityRoot,
          stdio: ["ignore", "ignore", "pipe"],
          env: { ...process.env, ROCHESTER_PIPELINE_DEBUG: "1" },
        });
        let err = "";
        child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
        child.on("exit", (code) => {
          if (code) fs.writeFileSync(path.join(outDir, `${c.id}.err.txt`), err);
          resolve(code);
        });
      });
      console.log(`[eval] ${c.id} ${c.part} exit=${code} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      if (code === CREDIT_EXIT) {
        outOfCredits = true;
        console.log("[eval] provider credits / quota exhausted - stopping; rerun the same command later to resume");
      }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
}

async function runChild(caseId) {
  const require = createRequire(path.join(perplexityRoot, "package.json"));
  require("dotenv").config({ path: path.join(perplexityRoot, ".env") });
  const c = bank.cases.find((x) => x.id === caseId);

  // Outbound HTTP accounting for the current turn.
  let calls = [];
  let prompts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url || String(input);
    let host = "";
    try {
      const u = new URL(url);
      host = u.host + u.pathname.replace(/\/[^/]*$/, (m) => (/\d/.test(m) ? "/*" : m));
    } catch {
      host = url.slice(0, 80);
    }
    calls.push(host);
    // Keep the exact synthesis prompt (system + messages) so a judge can tell a
    // retrieval gap (fact absent from the evidence) from a generation error.
    if (/chat\/completions/.test(url) && typeof init?.body === "string") {
      try {
        const body = JSON.parse(init.body);
        const text = (body.messages || [])
          .map((m) => `## ${m.role}\n${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
          .join("\n\n");
        if (text.length > (prompts[0]?.length || 0)) prompts = [text];
      } catch {}
    }
    return realFetch(input, init);
  };
  // Log capture for the current turn.
  let logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level].bind(console);
    console[level] = (...a) => {
      const line = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
      logs.push(line.length > 6000 ? line.slice(0, 6000) + "…" : line);
      if (level === "error") orig(...a);
    };
  }

  const jwt = require("jsonwebtoken");
  const token = jwt.sign({ id: "eval-hard20", plan: "max" }, process.env.JWT_SECRET, { expiresIn: "6h" });
  const { handleChat } = await import(pathToFileURL(path.join(rochesterRoot, "server/index.js")).href);
  const { getClientConfig } = await import(pathToFileURL(path.join(perplexityRoot, "server/clientConfig.js")).href);
  const clientConfig = getClientConfig("rochester-electronics");

  const messages = [];
  const turns = [];
  // EVAL_ONLY_TURNS='{"C01":[0,1]}' + EVAL_HISTORY_FROM=<run dir>: rerun only those turns;
  // every other turn (and the conversation before a rerun turn) is copied from that run.
  const only = process.env.EVAL_ONLY_TURNS ? JSON.parse(process.env.EVAL_ONLY_TURNS)[caseId] || [] : null;
  const prior = only && process.env.EVAL_HISTORY_FROM
    ? JSON.parse(fs.readFileSync(path.join(process.env.EVAL_HISTORY_FROM, `${caseId}.json`), "utf8"))
    : null;
  for (const [i, turn] of c.turns.entries()) {
    messages.push({ role: "user", content: turn.q });
    if (only && prior && !only.includes(i)) {
      const kept = { ...prior.turns[i], reused: true };
      turns.push(kept);
      messages.push({ role: "assistant", content: kept.answer || "" });
      fs.writeFileSync(path.join(outDir, `${caseId}.json`), JSON.stringify({ id: caseId, part: c.part, mode, turns }, null, 1));
      continue;
    }
    calls = [];
    logs = [];
    prompts = [];
    let raw = "";
    const req = new EventEmitter();
    req.headers = { "x-ae-auth": token };
    const res = new EventEmitter();
    Object.assign(res, {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      setHeader() {},
      getHeader() {},
      flushHeaders() {},
      write(chunk) {
        raw += String(chunk);
        return true;
      },
      end(chunk) {
        if (chunk) raw += String(chunk);
        this.writableEnded = true;
        this.emit("finish");
      },
    });
    const t0 = Date.now();
    let error = "";
    try {
      await handleChat({
        req,
        res,
        requestPayload: {
          messages: JSON.parse(JSON.stringify(messages)),
          search_mode: mode === "max" ? "deep_research" : "pro",
          retrieval_mode: "milvus_rag",
          session_id: `eval-${mode}-${caseId}`,
        },
        clientConfig,
      });
    } catch (err) {
      error = err?.stack || String(err);
    }
    let text = "";
    let citations = [];
    for (const line of raw.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const body = line.slice(5).trim();
      if (!body || body === "[DONE]") continue;
      try {
        const j = JSON.parse(body);
        const d = j?.choices?.[0]?.delta?.content ?? "";
        if (typeof d === "string") text += d;
        if (Array.isArray(j.citations)) citations = j.citations;
        if (j.error) error = error || String(j.error);
      } catch {
        /* non-JSON frame */
      }
    }
    const count = (re) => calls.filter((h) => re.test(h)).length;
    turns.push({
      turn: i,
      q: turn.q,
      answer: text,
      error,
      citations,
      ms: Date.now() - t0,
      http: {
        perplexitySearch: count(/api\.perplexity\.ai\/search/),
        perplexityAgent: count(/api\.perplexity\.ai\/v1\/agent/),
        perplexityOther: count(/api\.perplexity\.ai/) - count(/api\.perplexity\.ai\/search/) - count(/api\.perplexity\.ai\/v1\/agent/),
        llm: count(/api\.openai\.com|groq|openrouter/),
        serper: count(/serper/),
        all: calls,
      },
      fallback: logs.some((l) => /rag_perplexity_fallback|RAG_PERPLEXITY_FALLBACK"|RAG_PERPLEXITY_FALLBACK /.test(l) && !/ATTEMPT|EMPTY/.test(l)),
      synthesisPrompt: mode === "rag" ? (prompts[0] || "").slice(0, 120000) : undefined,
      retrievalLogs: logs.filter((l) => /\[Rochester (RAG|retrieval)\]|RAG_|FOLLOWUP_RESOLVED|QUERY_ROUTE|INTENT|milvus retrieve|verified|scopedBy|datasheet/i.test(l)).slice(0, 80),
    });
    messages.push({ role: "assistant", content: text });
    fs.writeFileSync(path.join(outDir, `${caseId}.json`), JSON.stringify({ id: caseId, part: c.part, mode, turns }, null, 1));
    // A failed turn poisons the rest of the thread and wastes paid calls: stop this case.
    if (error || !text.trim()) {
      const creditText = [error, ...logs.slice(-40)].join("\n");
      process.exit(CREDIT_RE.test(creditText) ? CREDIT_EXIT : 2);
    }
  }
  process.exit(0);
}

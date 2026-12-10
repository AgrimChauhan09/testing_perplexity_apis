/**
 * Retrieval vs writer triage of judged turns: for every fact the judge did not mark
 * correct, are the fact's numbers in the evidence the writer saw (synthesisPrompt)?
 *   node rochester/scripts/eval/gorilla/triage.mjs <runDir> [--bank tests/eval/rochesterGorilla100.json]
 * RETRIEVAL = most numbers absent from the evidence; WRITER = present but answered wrong / missing.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const rochesterRoot = path.resolve(here, "../../..");
const run = path.resolve(process.argv[2]);
const bi = process.argv.indexOf("--bank");
const bank = JSON.parse(fs.readFileSync(path.resolve(rochesterRoot, bi > 0 ? process.argv[bi + 1] : "tests/eval/rochesterGorilla100.json"), "utf8"));
const nums = (s) => [...new Set((String(s).match(/\d+(?:\.\d+)?/g) || []).filter((n) => !/^(?:0|1|2|25)$/.test(n)))];
const norm = (s) => String(s).replace(/[−–]/g, "-");
for (const c of bank.cases) {
  const resFile = path.join(run, `${c.id}.json`);
  const judFile = path.join(run, "judged", `${c.id}.json`);
  if (!fs.existsSync(resFile) || !fs.existsSync(judFile)) continue;
  const res = JSON.parse(fs.readFileSync(resFile, "utf8"));
  const jud = JSON.parse(fs.readFileSync(judFile, "utf8"));
  for (const t of res.turns) {
    const facts = jud[t.turn]?.verdict?.facts || [];
    const ev = norm(t.synthesisPrompt || "");
    for (const f of facts) {
      if (f.status === "correct") continue;
      const fact = c.turns[t.turn].facts[f.i] || "";
      const ns = nums(fact);
      const inEv = ns.filter((n) => new RegExp(`(?<![\d.])${n.replace(".", "\.")}(?![\d])`).test(ev));
      const label = !ns.length ? "?" : inEv.length / ns.length >= 0.6 ? "WRITER" : "RETRIEVAL";
      console.log(`${c.id}T${t.turn}#${f.i} ${f.status.padEnd(7)} ${label.padEnd(9)} ev ${inEv.length}/${ns.length} | ${fact.slice(0, 110)}`);
    }
  }
}

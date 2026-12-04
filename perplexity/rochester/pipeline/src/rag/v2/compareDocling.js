/**
 * A/B report: our pdf.js extraction vs Docling, on the pages triage flagged.
 *
 *   node src/rag/v2/compareDocling.js --docling output/docling_ae --golden src/rag/v2/goldenChecks_ae.json
 *
 * Per flagged page:
 *   recall  — share of poppler `pdftotext` word tokens present in the output
 *             (completeness; a different PDF engine than both candidates)
 *   rows    — table rows ("a | b | c") each side produced
 * Golden facts (regex per document) are checked against both outputs, with
 * Docling markdown tables rewritten to our "a | b" row format first.
 * Writes <docling>/compare.json and <docling>/compare.html (side by side).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { extractPdfPages } from "../extractPdf.js";
import { doclingToRows } from "./doclingTables.js";

// Same tokenizer as src/advancedEnergy/verifyAeExtraction.js (that file runs on import).
const FOOTER_TOKENS = new Set(["advancedenergy", "com", "www"]);
function tokens(text = "") {
  return (
    String(text)
      .normalize("NFKC")
      .replace(/[‐-―−]/g, "-")
      .toLowerCase()
      .replace(/([a-zµ°±Ω])(?=[0-9])|([0-9])(?=[a-zµ°±Ω])/g, "$1$2 ")
      .match(/[a-z0-9µ°±Ω]+(?:[.,][0-9]+)*/g) || []
  ).filter((t) => !FOOTER_TOKENS.has(t));
}

function recall(ref, cand) {
  const have = new Map();
  for (const t of tokens(cand)) have.set(t, (have.get(t) || 0) + 1);
  let hit = 0;
  const ref_ = tokens(ref);
  const missing = [];
  for (const t of ref_) {
    const n = have.get(t) || 0;
    if (n > 0) {
      hit += 1;
      have.set(t, n - 1);
    } else if (missing.length < 15) missing.push(t);
  }
  return { recall: ref_.length ? hit / ref_.length : 1, missing };
}

const tableRows = (text) => String(text).split("\n").filter((l) => l.includes(" | ")).length;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function parseDoclingPages(md) {
  const pages = new Map();
  md = md.replace(/\r\n/g, "\n");
  const re = /<!-- page (\d+) -->\n/g;
  const marks = [...md.matchAll(re)];
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : md.length;
    pages.set(Number(m[1]), md.slice(m.index + m[0].length, end).trim());
  });
  return pages;
}

async function main() {
  const args = process.argv.slice(2);
  const get = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const dir = path.resolve(get("--docling", "output/docling_ae"));
  const golden = JSON.parse(await fs.readFile(path.resolve(get("--golden", "src/rag/v2/goldenChecks_ae.json")), "utf8"));
  const triage = JSON.parse(await fs.readFile(path.join(dir, "triage.json"), "utf8"));
  const timings = (await fs.readFile(path.join(dir, "timings.jsonl"), "utf8").catch(() => ""))
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));

  const rows = [];
  const goldenOut = [];
  for (const d of triage.docs) {
    const flagged = d.pages.filter((p) => p.reasons.length);
    if (!flagged.length) continue;
    const md = await fs.readFile(path.join(dir, `${d.stem}.md`), "utf8").catch(() => null);
    if (md == null) continue;
    const dl = parseDoclingPages(md);
    const ours = await extractPdfPages(d.pdf);
    for (const p of flagged) {
      const ref = execFileSync("pdftotext", ["-layout", "-f", String(p.page), "-l", String(p.page), d.pdf, "-"], { encoding: "utf8" });
      const a = ours.pages[p.page - 1]?.text || "";
      const b = doclingToRows(dl.get(p.page) || "");
      const ra = recall(ref, a);
      const rb = recall(ref, b);
      rows.push({
        stem: d.stem, page: p.page, reasons: p.reasons, detail: p.detail,
        oursRecall: +ra.recall.toFixed(3), doclingRecall: +rb.recall.toFixed(3),
        oursRows: tableRows(a), doclingRows: tableRows(b),
        oursMissing: ra.missing, doclingMissing: rb.missing, ours: a, docling: b,
      });
    }
    for (const g of golden.filter((x) => x.sourceFileId === d.stem)) {
      const re = new RegExp(g.mustMatch, "m");
      const pagesOurs = ours.pages.map((x) => x.text).join("\n");
      // hybrid = what production would index: Docling text on flagged pages, ours elsewhere
      const hybrid = ours.pages.map((x) => (dl.has(x.page) ? doclingToRows(dl.get(x.page)) : x.text)).join("\n");
      const hitPage = ours.pages.find((x) => re.test(x.text))?.page ?? null;
      goldenOut.push({ name: g.name, ours: re.test(pagesOurs), hybrid: re.test(hybrid), pageFlagged: hitPage != null && dl.has(hitPage) });
    }
  }
  const mean = (k) => rows.length ? +(rows.reduce((n, r) => n + r[k], 0) / rows.length).toFixed(3) : null;
  const ok = timings.filter((t) => !t.error && !t.skipped);
  const summary = {
    pagesCompared: rows.length,
    meanRecall: { ours: mean("oursRecall"), docling: mean("doclingRecall") },
    tableRows: { ours: rows.reduce((n, r) => n + r.oursRows, 0), docling: rows.reduce((n, r) => n + r.doclingRows, 0) },
    doclingWorse: rows.filter((r) => r.doclingRecall < r.oursRecall - 0.05).length,
    doclingBetter: rows.filter((r) => r.doclingRecall > r.oursRecall + 0.05).length,
    golden: goldenOut,
    doclingSeconds: +ok.reduce((n, t) => n + t.seconds, 0).toFixed(1),
    doclingPages: ok.reduce((n, t) => n + t.pages, 0),
    doclingErrors: timings.filter((t) => t.error).map((t) => `${t.stem}: ${t.error}`),
  };
  console.log(JSON.stringify(summary, null, 1));
  await fs.writeFile(path.join(dir, "compare.json"), JSON.stringify({ summary, rows }, null, 1));

  const html = `<!doctype html><meta charset="utf-8"><title>Docling vs pdf.js</title>
<style>body{font:13px system-ui;margin:16px}h2{font-size:15px;margin:24px 0 4px}.g{display:grid;grid-template-columns:1fr 1fr;gap:8px}
pre{white-space:pre-wrap;background:#f6f6f6;padding:8px;max-height:520px;overflow:auto;margin:0}.m{color:#666}</style>
<h1>Docling vs pdf.js — flagged pages</h1><pre>${esc(JSON.stringify(summary, null, 1))}</pre>
${rows.map((r) => `<h2>${esc(r.stem)} — p${r.page} <span class="m">${esc(r.detail.join("; "))}</span></h2>
<div class="m">recall ours ${r.oursRecall} · docling ${r.doclingRecall} | rows ours ${r.oursRows} · docling ${r.doclingRows}</div>
<div class="g"><div><b>ours (pdf.js)</b><pre>${esc(r.ours)}</pre></div><div><b>Docling</b><pre>${esc(r.docling)}</pre></div></div>`).join("")}`;
  await fs.writeFile(path.join(dir, "compare.html"), html);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

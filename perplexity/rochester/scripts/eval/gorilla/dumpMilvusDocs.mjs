/**
 * Dump indexed Rochester datasheets from Milvus so a person (or Claude) can write
 * ground-truth questions from exactly the text the RAG retrieves.
 *
 *   node rochester/scripts/eval/gorilla/dumpMilvusDocs.mjs --list <out.json>
 *       one row per indexed document (documentId, datasheetUrl, productName, productGeneric, documentParts)
 *   node rochester/scripts/eval/gorilla/dumpMilvusDocs.mjs --docs <docs.json> --parts "INA219BIDR,TMP117AIDRVT" --out <dir>
 *       full chunk text of each part's document → <dir>/<part>.txt (chunk index, page, TABLE flag, section)
 *
 * Run from perplexity/ (reads .env). Read-only: never writes to Milvus.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const perplexityRoot = path.resolve(here, "../../../..");
createRequire(path.join(perplexityRoot, "package.json"))("dotenv").config({ path: path.join(perplexityRoot, ".env"), quiet: true });
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "1"]);
    return acc;
  }, [])
);
const m = await import(pathToFileURL(path.join(perplexityRoot, "rochester/pipeline/src/rag/milvus/searchMilvus.js")).href);

if (args.list) {
  const docs = await m.listDocumentsMilvus({});
  fs.writeFileSync(path.resolve(args.list), JSON.stringify(docs));
  console.log(`[gorilla] ${docs.length} documents → ${args.list}`);
} else if (args.docs && args.parts && args.out) {
  const docs = JSON.parse(fs.readFileSync(path.resolve(args.docs), "utf8"));
  fs.mkdirSync(path.resolve(args.out), { recursive: true });
  for (const part of args.parts.split(",").map((s) => s.trim()).filter(Boolean)) {
    const d = docs.find((x) => x.productName === part) || docs.find((x) => (x.documentParts || []).includes(part));
    if (!d) {
      console.log(`[gorilla] MISSING ${part}`);
      continue;
    }
    const rows = (await m.loadDocumentRowsMilvus([d.documentId])).sort((a, b) => (a.metadata.chunkIndex | 0) - (b.metadata.chunkIndex | 0));
    const body = rows
      .map((r) => `\n### chunk ${r.metadata.chunkIndex} p${r.metadata.page}${r.metadata.isTable ? " TABLE" : ""} [${r.metadata.section || ""}]\n${r.text}`)
      .join("\n");
    const file = path.join(path.resolve(args.out), `${part.replace(/[^A-Za-z0-9.-]/g, "_")}.txt`);
    fs.writeFileSync(file, `DOC ${d.documentId}\nURL ${d.datasheetUrl}\nGENERIC ${d.productGeneric}\nPARTS ${(d.documentParts || []).join(", ")}\n${body}`);
    console.log(`[gorilla] ${part}: ${rows.length} chunks, ${body.length} chars → ${file}`);
  }
} else {
  console.log("usage: --list <out.json> | --docs <docs.json> --parts A,B --out <dir>");
}
process.exit(0);

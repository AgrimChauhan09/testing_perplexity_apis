/**
 * Lists every Docling table the loss guard rejected (our pdf.js text was kept).
 *   node src/rag/v2/doclingRejectReport.js --out output/rag_v2_ae
 * Writes <out>/docling/rejected_tables.json and .csv.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

import { STANDARD_FONT_DATA_URL } from "../extractPdf.js";
import { MANUFACTURER_PROFILES } from "../manufacturerProfiles.js";
import { loadDoclingTables, tokenRecall } from "./doclingTables.js";

const MIN = Number(process.env.DOCLING_MIN_RECALL || 0.9);
const args = process.argv.slice(2);
const out = path.resolve(args.includes("--out") ? args[args.indexOf("--out") + 1] : "output/rag_v2_ae");
const profile = MANUFACTURER_PROFILES[args.includes("--profile") ? args[args.indexOf("--profile") + 1] : "ae"];
const dir = path.join(out, "docling");
const inv = JSON.parse(await fs.readFile(path.join(out, "inventory.json"), "utf8"));
const pdfByName = new Map();
for (const rel of await fs.readdir(profile.pdfDir, { recursive: true })) if (/\.pdf$/i.test(String(rel))) pdfByName.set(path.basename(String(rel)), path.join(profile.pdfDir, String(rel)));

const rows = [];
for (const d of inv.documents) {
  const meta = JSON.parse(await fs.readFile(path.join(out, "docs", `${d.documentId}.meta.json`), "utf8").catch(() => "{}"));
  if (!meta.docling?.tablesRejected) continue;
  const dt = await loadDoclingTables(dir, d);
  const pdf = pdfByName.get(d.fileName);
  const doc = await getDocument({ data: new Uint8Array(await fs.readFile(pdf)), useSystemFonts: true, disableFontFace: true, standardFontDataUrl: STANDARD_FONT_DATA_URL, verbosity: 0 }).promise;
  for (const [pageNo, reps] of dt.byPage) {
    const page = await doc.getPage(pageNo);
    const [vx, vy] = page.view;
    const items = (await page.getTextContent()).items;
    const taken = new Set();
    for (const r0 of reps) {
      const r = { ...r0, x1: r0.x1 + vx, x2: r0.x2 + vx, y1: r0.y1 + vy, y2: r0.y2 + vy };
      const members = [];
      items.forEach((it, i) => {
        if (taken.has(i) || !String(it?.str || "").trim()) return;
        const tr = it.transform;
        const h = Math.abs(it.height || tr[3] || 0) || 8;
        const cx = tr[4] + (Number(it.width) || 0) / 2;
        const cy = tr[5] + h * 0.3;
        if (cx >= r.x1 - 2 && cx <= r.x2 + 2 && cy >= r.y1 - 2 && cy <= r.y2 + 2) members.push(i);
      });
      const ours = members.map((i) => items[i].str).join(" ");
      const recall = tokenRecall(ours, r.text);
      if (members.length >= 3 && recall >= MIN) {
        members.forEach((i) => taken.add(i));
        continue;
      }
      rows.push({
        file: d.fileName, pdf: path.relative(process.cwd(), pdf), page: pageNo,
        doclingRecall: +recall.toFixed(3), ourItems: members.length,
        reason: members.length < 3 ? "no pdf.js text in table box (bbox mismatch / image table)" : "Docling table missing words",
        doclingPreview: r.text.slice(0, 300), oursPreview: ours.slice(0, 300),
      });
    }
  }
  await doc.destroy();
}
rows.sort((a, b) => a.file.localeCompare(b.file) || a.page - b.page);
await fs.writeFile(path.join(dir, "rejected_tables.json"), JSON.stringify(rows, null, 1));
const csv = ["file,page,doclingRecall,ourItems,reason,pdf", ...rows.map((r) => [r.file, r.page, r.doclingRecall, r.ourItems, r.reason, r.pdf].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","))];
await fs.writeFile(path.join(dir, "rejected_tables.csv"), csv.join("\n"));
console.log(`rejected tables: ${rows.length} in ${new Set(rows.map((r) => r.file)).size} PDFs`);
for (const r of rows) console.log(`${r.file}\tp${r.page}\trecall=${r.doclingRecall}\titems=${r.ourItems}\t${r.reason}`);

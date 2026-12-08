/**
 * URL list of NEW datasheets (2026-12-04 full re-crawl, not in the old datasheet_urls_az.json) for a set
 * of manufacturer codes → docs/<out>.json (same shape as rei_new_datasheet_urls.json).
 * `manufacturers` entries can be combined codes ("NXP;WEE") — split on ";". Skipped: datasheets that also
 * carry REI (profile reinew) and URLs already listed in any --exclude file (earlier batches).
 *
 *   node tools/mfr_new/buildUrlList.mjs                       → batch 1 (rank 41–115) docs/mfr_new_datasheet_urls.json
 *   node tools/mfr_new/buildUrlList.mjs --batch 2             → rank 20–39 + blank manufacturer + batch-1 codes
 *        that batch 1 missed (combined codes) → docs/mfr_new2_datasheet_urls.json, excluding batch 1's URLs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BATCH1 = `WEE ELA SIP LAT UBL SMC ROH CSI MXL ISS XCR ABR HTT SPA AND ALT BEN GNM LAN ZAR XLX LMN NEC PHI MCN ZLG DSC IBM VAN RAM WOL SHM BDC QVO GAL AVG GSI AMI SIM AMC PER QLG SIE APT AGE SIG WOS IMM PMI LLF CON RCA CHE KYO PMA CMD CAT POW VIS LUC SLB SIL NUM EXA CHI ERI MLC TRI MMI FOX HIT ACT GEN MSC ISI`.split(/\s+/);
const RANK_20_39 = `FRE IRF TOS NIS MOT SNY IDT ALL MCL BUR INT UNI AMP ATM AMD RIC SET SIT CIR`.split(/\s+/);
const BLANK = "?";

const batch = process.argv.includes("--batch") ? Number(process.argv[process.argv.indexOf("--batch") + 1]) : 1;
const cfg =
  batch === 2
    ? { codes: [...RANK_20_39, BLANK, ...BATCH1], out: "mfr_new2_datasheet_urls.json", exclude: ["mfr_new_datasheet_urls.json"] }
    : { codes: BATCH1, out: "mfr_new_datasheet_urls.json", exclude: [] };

const want = new Set(cfg.codes);
const excluded = new Set(
  cfg.exclude.flatMap((f) => JSON.parse(fs.readFileSync(path.join(ROOT, "docs", f), "utf8")).urls.map((u) => u.url)),
);
const src = JSON.parse(fs.readFileSync(path.join(ROOT, "docs", "datasheet_urls_new_discovered.json"), "utf8"));
const codesOf = (d) => {
  const c = (d.manufacturers || []).flatMap((m) => String(m).split(";")).map((s) => s.trim()).filter(Boolean);
  return c.length ? [...new Set(c)] : [BLANK];
};
const urls = [];
const perMfr = {};
let skippedRei = 0, skippedNoUrl = 0, skippedEarlierBatch = 0;
for (const d of src.datasheets) {
  const m = codesOf(d);
  if (!m.some((x) => want.has(x))) continue;
  if (!/^https?:\/\//i.test(String(d.datasheetUrl || ""))) { skippedNoUrl++; continue; }
  if (m.includes("REI")) { skippedRei++; continue; }
  if (excluded.has(d.datasheetUrl)) { skippedEarlierBatch++; continue; }
  urls.push({ url: d.datasheetUrl, key: d.key, parts: d.parts });
  for (const x of m) if (want.has(x)) perMfr[x] = (perMfr[x] || 0) + 1;
}
const out = path.join(ROOT, "docs", cfg.out);
const meta = { builtAt: new Date().toISOString(), source: "datasheet_urls_new_discovered.json", batch, codes: cfg.codes, count: urls.length, skippedRei, skippedNoUrl, skippedEarlierBatch, perMfr };
fs.writeFileSync(out, JSON.stringify({ meta, urls }));
console.log(`[mfr_new] batch ${batch}: ${urls.length} URLs (REI-shared ${skippedRei}, no URL ${skippedNoUrl}, earlier batch ${skippedEarlierBatch}) → ${out}`);
console.log(Object.fromEntries(Object.entries(perMfr).sort((a, b) => b[1] - a[1])));

import assert from "node:assert/strict";
import test from "node:test";
import {
  appendDatasheetSectionLinks,
  buildDatasheetSectionLinks,
  collectVerifiedDatasheetUrls,
  enforceVerifiedDatasheetLinks,
  ensureReachableDatasheetUrls,
} from "../server/answer/rochesterDatasheetLinks.js";
import { toBrowserViewDatasheetUrl, rewriteMarkdownDatasheetLinksForBrowser } from "../../server/datasheetViewRoute.js";
import { finalizeGroundedSearchAnswer } from "../server/shared/groundedAnswerFinalize.js";

const PART = "STM32L151VCT6TR";
const PDF = "https://www.st.com/resource/en/datasheet/stm32l151vc.pdf";
const RAG_ROWS = [
  { title: `${PART} — Timers and watchdogs (p.25)`, url: PDF, sourceType: "datasheet", officialTechnicalPdf: true, listProductMpn: PART, pdfPage: 25, pdfSection: "3.17 Timers and watchdogs", snippet: "TIM2 TIM3 TIM4 …" },
  { title: `${PART} — Timers and watchdogs (p.26)`, url: PDF, sourceType: "datasheet", officialTechnicalPdf: true, listProductMpn: PART, pdfPage: 26, pdfSection: "Basic timers", snippet: "TIM6 TIM7 …" },
  { title: `${PART} — Timers (p.25 dup)`, url: PDF, sourceType: "datasheet", listProductMpn: PART, pdfPage: 25, pdfSection: "Timers" },
];

test("model-written PDF links not in evidence are unlinked; verified ones stay", () => {
  const verified = collectVerifiedDatasheetUrls(RAG_ROWS, [PART]);
  const md =
    "Answer.\n\n## Datasheet\n\n" +
    `[${PART} datasheet (PDF)](${PDF})\n\n` +
    "[STM32L151x6/x8/xB datasheet - Timers section](https://www.st.com/resource/en/datasheet/stm32l151x6.pdf#page=25)";
  const out = enforceVerifiedDatasheetLinks(md, verified);
  assert.match(out, new RegExp(`\(${PDF.replace(/[.]/g, "\.")}\)`));
  assert.doesNotMatch(out, /stm32l151x6\.pdf/);
  assert.match(out, /STM32L151x6\/x8\/xB datasheet - Timers section/, "label kept as plain text");
});

test("hollow ## Datasheet block is removed when its only link was unverified", () => {
  const out = enforceVerifiedDatasheetLinks(
    "Body text.\n\n## Datasheet\n\n[Some datasheet](https://www.ti.com/lit/ds/symlink/fake.pdf)",
    new Set()
  );
  assert.doesNotMatch(out, /## Datasheet/);
  assert.match(out, /Body text\./);
});

test("section links point at the verified PDF with #page, deduped by page", () => {
  const links = buildDatasheetSectionLinks(RAG_ROWS, PART, PDF);
  assert.equal(links.length, 2);
  assert.match(links[0], /Timers and watchdogs, page 25\]\(https:\/\/www\.st\.com\/resource\/en\/datasheet\/stm32l151vc\.pdf#page=25\)/);
  assert.match(links[1], /#page=26\)$/);
});

test("section links are never built for a different document", () => {
  const other = [{ ...RAG_ROWS[0], url: "https://www.st.com/resource/en/datasheet/stm32l151c6.pdf", listProductMpn: "STM32L151x6/x8/xB" }];
  assert.deepEqual(buildDatasheetSectionLinks(other, PART, PDF), []);
});

test("page-1 chunks without a section are not linked (fallback extractor artefact)", () => {
  const rows = [{ ...RAG_ROWS[0], pdfPage: 1, pdfSection: null }];
  assert.deepEqual(buildDatasheetSectionLinks(rows, PART, PDF), []);
});

test("proxy viewer URL keeps the #page fragment outside the encoded upstream URL", () => {
  const view = toBrowserViewDatasheetUrl(`${PDF}#page=25`);
  // Signed viewer link (&sig=…) — the fragment stays outside the encoded upstream URL.
  const prefix = `/api/datasheet/view?url=${encodeURIComponent(PDF)}&sig=`;
  assert.ok(view.startsWith(prefix), view);
  assert.match(view.slice(prefix.length), /^[0-9a-f]{20}#page=25$/);
  const md = rewriteMarkdownDatasheetLinksForBrowser(`[p25](${PDF}#page=25)`);
  assert.match(md, /\/api\/datasheet\/view\?url=[^)#]+#page=25\)/);
});

test("finalize: verified datasheet + page link survive, fabricated link is removed", () => {
  const raw =
    "The STM32L151VCT6TR has 11 timers (see the Timers section, p. 25).\n\n## Datasheet\n\n" +
    `[${PART} datasheet (PDF)](${PDF})\n\n` +
    "[STM32L151x6/x8/xB datasheet - Timers section](https://www.st.com/resource/en/datasheet/stm32l151x6.pdf)";
  const out = finalizeGroundedSearchAnswer(raw, RAG_ROWS, {
    query: `How many timers does ${PART} have? cite the datasheet`,
    topicHint: PART,
    pruneHollowDatasheet: true,
    omitOfficialSources: true,
    enforceVerifiedPdfLinks: true,
  });
  assert.doesNotMatch(out, /stm32l151x6\.pdf/);
  assert.match(out, /\/api\/datasheet\/view\?url=[^)#]*stm32l151vc\.pdf&sig=[0-9a-f]{20}\)/);
  assert.match(out, /\/api\/datasheet\/view\?url=[^)#]*stm32l151vc\.pdf&sig=[0-9a-f]{20}#page=25\)/);
});

test("reachability: broken URL swapped for a reachable alternative, else cleared", async (t) => {
  const route = await import("../../server/datasheetViewRoute.js");
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const pdfBytes = Buffer.from("%PDF-1.7 test");
  globalThis.fetch = async (url) => {
    if (String(url).includes("stm32l151vc.pdf")) {
      return new Response(pdfBytes, { status: 206, headers: { "content-type": "application/pdf" } });
    }
    return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
  };
  assert.equal((await route.probeDatasheetUrl(PDF)).status, "ok");

  const rows = [
    { url: "https://www.st.com/resource/en/datasheet/stm32l151vc-moved.pdf", sourceType: "datasheet", listProductMpn: PART },
    { url: "https://www.ti.com/lit/ds/symlink/gone123.pdf", sourceType: "datasheet", listProductMpn: "GONE123" },
  ];
  const out = await ensureReachableDatasheetUrls(rows, { parts: [PART] });
  assert.equal(out[0].url, PDF, "swapped to the reachable ST resource PDF for the part");
  assert.equal(out[1].url, "");
  assert.equal(out[1].datasheetUnreachable, true);
});

test("signed viewer links work for any manufacturer host; tampered links are rejected", async () => {
  const route = await import("../../server/datasheetViewRoute.js");
  const renesas = "https://www.renesas.com/us/en/document/dst/isl80101-datasheet.pdf";
  const view = route.toBrowserViewDatasheetUrl(`${renesas}#page=3`);
  assert.match(view, /^\/api\/datasheet\/view\?url=.+&sig=[0-9a-f]{20}#page=3$/);
  const sig = new URLSearchParams(view.split("?")[1].split("#")[0]).get("sig");
  assert.equal(sig, route.signDatasheetViewUrl(renesas));
  assert.notEqual(sig, route.signDatasheetViewUrl(`${renesas}?x=1`));
  // Rochester REI Widen share links are datasheet documents too.
  assert.equal(route.isDatasheetDocumentUrl("https://rocelec.widen.net/s/xzqqx9bhnm/re_dsheet_100324qi"), true);
  assert.equal(route.isDatasheetDocumentUrl("https://www.rocelec.com/part/01tRl0000083JPoIAM-100324QI"), false);
});

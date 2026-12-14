import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveWidenViewerToDownloadUrl,
  widenDatasheetFetchCandidates,
} from "../server/answer/rochesterDatasheetUrl.js";
import { fetchHeadersForUrl } from "../../server/datasheetViewRoute.js";

test("Widen viewer URLs normalize to rocelec download", () => {
  const view =
    "https://rocelec.widen.net/view/pdf/abc123/RE_DSHEET_FOO.pdf";
  assert.equal(
    resolveWidenViewerToDownloadUrl(view),
    "https://rocelec.widen.net/download/rocelec/abc123/RE_DSHEET_FOO.pdf"
  );
});

test("widen fetch candidates include embed and download alternates", () => {
  const embed =
    "https://embed.widencdn.net/pdf/plus/rocelec/xyz789/datasheet.pdf";
  const candidates = widenDatasheetFetchCandidates(embed);
  assert.ok(
    candidates.some((u) => /rocelec\.widen\.net\/download\/rocelec\/xyz789/i.test(u)),
    candidates.join(" | ")
  );
  assert.ok(candidates.some((u) => /embed\.widencdn\.net/i.test(u)));
});

test("Widen fetches use rocelec.com referer", () => {
  const headers = fetchHeadersForUrl(
    "https://rocelec.widen.net/download/rocelec/a/b.pdf"
  );
  assert.equal(headers.Referer, "https://www.rocelec.com/");
  assert.match(headers["User-Agent"], /Chrome/i);
});

test("Nexperia fetches use nexperia.com referer", () => {
  const headers = fetchHeadersForUrl(
    "https://assets.nexperia.com/documents/data-sheet/PSMN4R3-40MLH.pdf"
  );
  assert.equal(headers.Referer, "https://www.nexperia.com/");
  assert.match(headers["User-Agent"], /Chrome/i);
});

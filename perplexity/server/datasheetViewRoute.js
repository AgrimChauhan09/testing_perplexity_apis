/**
 * Stream official datasheet PDFs with Content-Disposition: inline so Chrome
 * opens the viewer tab instead of forcing a download (ST / Widen / onsemi, etc.).
 */
import { citationDomains, getClientConfig, isAllowedDomain } from "./clientConfig.js";
import {
  isDirectDatasheetPdfUrl,
  sanitizeCitationUrl,
} from "./rochesterDatasheetUrl.js";

const FETCH_HEADERS = {
  Accept: "application/pdf,application/octet-stream,*/*;q=0.8",
  "User-Agent":
    "Mozilla/5.0 (compatible; RochesterCatalogBot/1.0; +https://www.rocelec.com/)",
};

function decodeTargetUrl(raw = "") {
  let url = String(raw || "").trim();
  if (!url) return "";
  try {
    url = decodeURIComponent(url);
  } catch {
    /* use raw */
  }
  return sanitizeCitationUrl(url);
}

export function toBrowserViewDatasheetUrl(url = "", clientId = "rochester-electronics") {
  const target = sanitizeCitationUrl(String(url || "").trim());
  if (!target || !isDirectDatasheetPdfUrl(target)) return target;
  const cfg = getClientConfig(clientId);
  if (!isAllowedDomain(target, citationDomains(cfg))) return target;
  return `/api/datasheet/view?url=${encodeURIComponent(target)}`;
}

/** Rewrite markdown PDF links to the inline viewer route. */
export function rewriteMarkdownDatasheetLinksForBrowser(text = "", clientId = "rochester-electronics") {
  return String(text || "").replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    (full, label, href) => {
      const view = toBrowserViewDatasheetUrl(href, clientId);
      if (view === href) return full;
      return `[${label}](${view})`;
    }
  );
}

export function registerDatasheetViewRoute(app) {
  app.get("/api/datasheet/view", async (req, res) => {
    const target = decodeTargetUrl(req.query.url);
    if (!target || !/^https?:\/\//i.test(target)) {
      res.status(400).send("Missing or invalid url parameter.");
      return;
    }
    if (!isDirectDatasheetPdfUrl(target)) {
      res.status(400).send("URL is not an allowed datasheet document.");
      return;
    }
    const cfg = getClientConfig("rochester-electronics");
    if (!isAllowedDomain(target, citationDomains(cfg))) {
      res.status(403).send("Datasheet host is not on the allowlist.");
      return;
    }

    try {
      const upstream = await fetch(target, {
        headers: FETCH_HEADERS,
        redirect: "follow",
        signal: AbortSignal.timeout(45_000),
      });
      if (!upstream.ok) {
        res.status(502).send(`Upstream datasheet returned ${upstream.status}.`);
        return;
      }
      const ct = String(upstream.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html") && !ct.includes("pdf")) {
        res.status(502).send("Upstream returned HTML instead of a PDF.");
        return;
      }
      const body = Buffer.from(await upstream.arrayBuffer());
      const fileName =
        target
          .split("?")[0]
          .split("/")
          .pop()
          ?.replace(/[^\w.\-()+]/g, "_") || "datasheet.pdf";
      res.setHeader("Content-Type", ct.includes("pdf") ? ct.split(";")[0] : "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${fileName}"`);
      res.setHeader("Cache-Control", "public, max-age=1800");
      res.send(body);
    } catch (err) {
      res.status(504).send(err?.message || "Failed to fetch datasheet.");
    }
  });
}

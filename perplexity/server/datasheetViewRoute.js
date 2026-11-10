/**
 * Stream official datasheet PDFs with Content-Disposition: inline so Chrome
 * opens the viewer tab instead of forcing a download (ST / Widen / onsemi, etc.).
 */
import { citationDomains, getClientConfig, isAllowedDomain } from "./clientConfig.js";
import {
  isDirectDatasheetPdfUrl,
  resolveStComDirectPdfUrl,
  sanitizeCitationUrl,
  widenDatasheetFetchCandidates,
} from "./rochesterDatasheetUrl.js";

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

export function fetchHeadersForUrl(target = "") {
  const u = String(target || "").toLowerCase();
  const base = {
    Accept: "application/pdf,application/octet-stream,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };
  if (/widen\.net|widencdn\.net/i.test(u)) {
    return {
      ...base,
      "User-Agent": CHROME_UA,
      Referer: "https://www.rocelec.com/",
      Origin: "https://www.rocelec.com",
    };
  }
  if (/st\.com/i.test(u)) {
    return {
      ...base,
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
      Referer: "https://www.st.com/",
    };
  }
  if (/ti\.com/i.test(u)) {
    return {
      ...base,
      "User-Agent": CHROME_UA,
      Referer: "https://www.ti.com/",
    };
  }
  if (/nexperia\.com/i.test(u)) {
    return {
      ...base,
      "User-Agent": CHROME_UA,
      Referer: "https://www.nexperia.com/",
      Origin: "https://www.nexperia.com",
    };
  }
  if (/onsemi\.com/i.test(u)) {
    return {
      ...base,
      "User-Agent": CHROME_UA,
      Referer: "https://www.onsemi.com/",
    };
  }
  if (/microchip\.com/i.test(u)) {
    return {
      ...base,
      "User-Agent": CHROME_UA,
      Referer: "https://www.microchip.com/",
    };
  }
  return {
    ...base,
    "User-Agent":
      "Mozilla/5.0 (compatible; RochesterCatalogBot/1.0; +https://www.rocelec.com/)",
  };
}

async function fetchDatasheetBytes(target = "") {
  const primary = sanitizeCitationUrl(target);
  const candidates = [primary];
  if (/widen\.net|widencdn\.net/i.test(primary) || /widen\.net|widencdn\.net/i.test(String(target))) {
    candidates.unshift(...widenDatasheetFetchCandidates(target));
  }
  if (/st\.com/i.test(primary)) {
    const direct = resolveStComDirectPdfUrl(primary);
    if (direct && direct !== primary) candidates.unshift(direct);
  }

  let lastError = null;
  for (const url of [...new Set(candidates)]) {
    try {
      const upstream = await fetch(url, {
        headers: fetchHeadersForUrl(url),
        redirect: "follow",
        signal: AbortSignal.timeout(45_000),
      });
      if (!upstream.ok) {
        lastError = new Error(`Upstream datasheet returned ${upstream.status}.`);
        continue;
      }
      const ct = String(upstream.headers.get("content-type") || "").toLowerCase();
      const body = Buffer.from(await upstream.arrayBuffer());
      const looksPdf =
        ct.includes("pdf") ||
        (body.length > 4 && body[0] === 0x25 && body[1] === 0x50 && body[2] === 0x44 && body[3] === 0x46);
      if (ct.includes("text/html") && !looksPdf) {
        lastError = new Error("Upstream returned HTML instead of a PDF.");
        continue;
      }
      return { body, ct, finalUrl: url };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("Failed to fetch datasheet.");
}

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
  const raw = String(url || "").trim();
  if (raw.startsWith("/api/datasheet/view")) return raw;
  const target = sanitizeCitationUrl(raw);
  if (!target || !isDirectDatasheetPdfUrl(target)) return raw;
  const cfg = getClientConfig(clientId);
  if (!isAllowedDomain(target, citationDomains(cfg))) return raw;
  return `/api/datasheet/view?url=${encodeURIComponent(target)}`;
}

/** Citations panel + SSE: open PDFs inline via our proxy instead of upstream attachment. */
export function mapCitationUrlsForBrowser(urls = [], clientId = "rochester-electronics") {
  const out = [];
  const seen = new Set();
  for (const url of urls || []) {
    const next = toBrowserViewDatasheetUrl(String(url || "").trim(), clientId);
    if (!next || seen.has(next)) continue;
    seen.add(next);
    out.push(next);
  }
  return out;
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
      const { body, ct, finalUrl } = await fetchDatasheetBytes(target);
      const fileName =
        finalUrl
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

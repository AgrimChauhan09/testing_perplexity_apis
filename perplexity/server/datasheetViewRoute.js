/**
 * Stream official datasheet PDFs with Content-Disposition: inline so Chrome
 * opens the viewer tab instead of forcing a download (ST / Widen / onsemi, etc.).
 */
import crypto from "node:crypto";

import { CLIENTS, citationDomains, getClientConfig, isAllowedDomain } from "./clientConfig.js";

/** Hosts of every configured client (Rochester catalogue, Advanced Energy, …). */
function viewerAllowedDomains() {
  const out = new Set();
  for (const id of Object.keys(CLIENTS || {})) {
    try {
      for (const d of citationDomains(getClientConfig(id))) out.add(d);
    } catch {
      /* unknown / disabled client */
    }
  }
  return [...out];
}
import {
  isDirectDatasheetPdfUrl,
  resolveStComDirectPdfUrl,
  sanitizeCitationUrl,
  widenDatasheetFetchCandidates,
} from "../rochester/server/answer/rochesterDatasheetUrl.js";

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
        signal: AbortSignal.timeout(Number(process.env.DATASHEET_PROXY_TIMEOUT_MS || 15_000)),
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

/**
 * Viewer links are SIGNED (HMAC of the target URL): any manufacturer's
 * datasheet URL that came from our own index / catalogue can be opened through
 * the inline viewer, without a hard-coded list of allowed manufacturer domains
 * (19k datasheets span far more hosts than st/ti/onsemi/nxp/microchip/analog/
 * nexperia). Unsigned requests still fall back to the domain allow-list.
 */
function viewSecret() {
  return (
    process.env.DATASHEET_VIEW_SECRET ||
    getClientConfig("rochester-electronics")?.clientSecret ||
    "datasheet-view"
  );
}

export function signDatasheetViewUrl(target = "") {
  return crypto.createHmac("sha256", viewSecret()).update(String(target)).digest("hex").slice(0, 20);
}

function validViewSignature(target = "", sig = "") {
  const want = signDatasheetViewUrl(target);
  const got = String(sig || "");
  return got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

/** Datasheet-like document URL (generic: PDF path, Widen share/viewer link). */
export function isDatasheetDocumentUrl(url = "") {
  const u = String(url || "");
  if (!/^https?:\/\//i.test(u)) return false;
  return isDirectDatasheetPdfUrl(u) || /\.pdf(?:$|[?#/])/i.test(u) || /widen\.net\/(?:s|view|content)\//i.test(u);
}

export function toBrowserViewDatasheetUrl(url = "", clientId = "rochester-electronics") {
  const raw = String(url || "").trim();
  if (raw.startsWith("/api/datasheet/view")) return raw;
  // `#page=N` is a browser PDF-viewer fragment: never sent upstream, re-attached
  // to the proxy URL so the viewer opens on the cited page.
  const hashAt = raw.indexOf("#");
  const base = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const fragment = hashAt >= 0 ? raw.slice(hashAt) : "";
  const target = sanitizeCitationUrl(base);
  if (!target || !isDatasheetDocumentUrl(target)) return raw;
  void clientId;
  return `/api/datasheet/view?url=${encodeURIComponent(target)}&sig=${signDatasheetViewUrl(target)}${fragment}`;
}

/* ------------------------------------------------------------------ */
/* Reachability: probe exactly what the viewer route will fetch.       */
/* ------------------------------------------------------------------ */

const PROBE_OK_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_FAIL_TTL_MS = 30 * 60 * 1000;
const probeCache = new Map();

/**
 * @returns {Promise<{ status: "ok"|"broken"|"unknown", url: string, reason?: string }>}
 *   ok      — PDF bytes available; `url` is the candidate that worked
 *   broken  — every candidate answered 4xx/HTML (definitively not viewable)
 *   unknown — timeout / network error (do not hide the link for this)
 */
export async function probeDatasheetUrl(target = "", { timeoutMs = 7000 } = {}) {
  const primary = sanitizeCitationUrl(target);
  if (!primary || !isDirectDatasheetPdfUrl(primary)) {
    return { status: "broken", url: primary, reason: "not a PDF url" };
  }
  const cached = probeCache.get(primary);
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  const candidates = [primary];
  if (/widen\.net|widencdn\.net/i.test(primary)) candidates.unshift(...widenDatasheetFetchCandidates(primary));
  if (/st\.com/i.test(primary)) {
    const direct = resolveStComDirectPdfUrl(primary);
    if (direct && direct !== primary) candidates.unshift(direct);
  }

  let sawDefinitiveFailure = false;
  let reason = "";
  for (const url of [...new Set(candidates)]) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { ...fetchHeadersForUrl(url), Range: "bytes=0-1023" },
        redirect: "follow",
        signal: ctrl.signal,
      });
      const ct = String(res.headers.get("content-type") || "").toLowerCase();
      if (!res.ok) {
        sawDefinitiveFailure = sawDefinitiveFailure || (res.status >= 400 && res.status < 500);
        reason = `HTTP ${res.status}`;
        try { await res.body?.cancel(); } catch { /* ignore */ }
        continue;
      }
      const chunk = Buffer.from(await res.arrayBuffer()).subarray(0, 8);
      const looksPdf = ct.includes("pdf") || chunk.toString("latin1").startsWith("%PDF");
      if (!looksPdf) {
        sawDefinitiveFailure = true;
        reason = "HTML instead of PDF";
        continue;
      }
      const result = { status: "ok", url };
      probeCache.set(primary, { result, expiresAt: Date.now() + PROBE_OK_TTL_MS });
      return result;
    } catch (err) {
      reason = err?.name === "AbortError" ? "timeout" : String(err?.message || err);
    } finally {
      clearTimeout(timer);
    }
  }
  const result = { status: sawDefinitiveFailure ? "broken" : "unknown", url: primary, reason };
  if (result.status === "broken") {
    probeCache.set(primary, { result, expiresAt: Date.now() + PROBE_FAIL_TTL_MS });
  }
  return result;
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
  const rewritten = String(text || "").replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    (full, label, href) => {
      const view = toBrowserViewDatasheetUrl(href, clientId);
      if (view === href) return full;
      return `[${label}](${view})`;
    }
  );
  // Two different upstream URLs of the same PDF (e.g. ti.com/lit/ds/… and
  // …/symlink/…) map to ONE viewer link; keep the first line that shows it.
  const seen = new Set();
  return rewritten
    .split("\n")
    .filter((line) => {
      const m = /^\s*\[[^\]]+\]\((\/api\/datasheet\/view\?[^)\s]+)\)\s*$/.exec(line);
      if (!m) return true;
      const key = line.trim();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

export function registerDatasheetViewRoute(app) {
  app.get("/api/datasheet/view", async (req, res) => {
    // Express already decoded the query once; decodeTargetUrl decodes again, so a
    // signed "…%28…%29.pdf" (parentheses escaped for markdown) became "(…)" and
    // failed the signature. Accept the signature on either form.
    const onceDecoded = sanitizeCitationUrl(String(req.query.url || "").trim());
    let target = decodeTargetUrl(req.query.url);
    if (!target || !/^https?:\/\//i.test(target)) {
      res.status(400).send("Missing or invalid url parameter.");
      return;
    }
    // Signed links were generated by this server from indexed datasheet URLs.
    let signed = validViewSignature(target, req.query.sig);
    if (!signed && onceDecoded && onceDecoded !== target && validViewSignature(onceDecoded, req.query.sig)) {
      signed = true;
      target = onceDecoded;
    }
    if (!signed) {
      if (!isDirectDatasheetPdfUrl(target)) {
        res.status(400).send("URL is not an allowed datasheet document.");
        return;
      }
      // Any configured client's hosts (Rochester catalogue, Advanced Energy, …).
      if (!isAllowedDomain(target, viewerAllowedDomains())) {
        res.status(403).send("Datasheet host is not on the allowlist.");
        return;
      }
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
      // The manufacturer blocked or timed out the server-side fetch: send the
      // browser straight to the manufacturer's PDF instead of an error page
      // (the user's browser is usually allowed where a server is not).
      if (signed || isAllowedDomain(target, viewerAllowedDomains())) {
        res.setHeader("Cache-Control", "no-store");
        res.redirect(302, target);
        return;
      }
      const reason = String(err?.message || "Failed to fetch datasheet.");
      const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
      res.status(/\b404\b/.test(reason) ? 404 : 502);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.send(
        `<!doctype html><meta charset="utf-8"><title>Datasheet unavailable</title>` +
          `<body style="font:15px/1.5 system-ui,sans-serif;max-width:640px;margin:48px auto;padding:0 16px">` +
          `<h1 style="font-size:20px">This datasheet could not be loaded</h1>` +
          `<p>The manufacturer's server did not return the PDF (${esc(reason)}).</p>` +
          `<p><a href="${esc(target)}" rel="noopener noreferrer">Try opening it directly on the manufacturer's site</a> ` +
          `or <a href="https://www.rocelec.com/contact-us" rel="noopener noreferrer">contact Rochester</a> for documentation.</p>` +
          `</body>`
      );
    }
  });
}

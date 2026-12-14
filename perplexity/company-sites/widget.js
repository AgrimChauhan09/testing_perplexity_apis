/**
 * Company-sites widget. client_id + secret HTML mein hardcode.
 * Localhost → local API. Warna AWS CloudFront.
 */
(function () {
  const AWS_API = "https://d2u9tmjlemhxqx.cloudfront.net/api/perplexity/chat";

  function defaultApiUrl() {
    const host = location.hostname;
    const port = location.port;
    // Local backend when the HTML is served by this Express app (any port).
    if (host === "localhost" || host === "127.0.0.1") {
      return "/api/perplexity/chat";
    }
    if (host === "d2u9tmjlemhxqx.cloudfront.net") return "/api/perplexity/chat";
    if (host.endsWith(".onrender.com")) return "/api/perplexity/chat";
    // Live Server, file://, or any other host → CloudFront (ECR backend)
    return AWS_API;
  }

  const script = document.currentScript;
  const cfg = {
    clientId: script?.dataset.clientId || "advanced-energy",
    clientSecret: script?.dataset.secret || script?.dataset.clientSecret || "",
    company: script?.dataset.company || "Company",
    apiUrl: script?.dataset.api || defaultApiUrl(),
    open: script?.dataset.open || "#open-search",
    accent: script?.dataset.accent || "#f15a24",
    heroTitle: script?.dataset.heroTitle || "Where knowledge meets power",
    heroSubtitle:
      script?.dataset.heroSubtitle ||
      "Search official products, datasheets, and technical documentation.",
    placeholder:
      script?.dataset.placeholder || "Ask a follow-up question…",
    suggestions: (script?.dataset.suggestions || "")
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean),
    domains: (script?.dataset.domains || "")
      .split(",")
      .map((s) => s.trim().toLowerCase().replace(/^www\./, ""))
      .filter(Boolean),
    tiers: script?.dataset.tiers === "1" || script?.dataset.tiers === "true",
  };

  function looksLikeHtmlErrorPage(text) {
    const s = String(text || "").trim().slice(0, 2048);
    if (!s) return false;
    if (/^<!DOCTYPE\s+html/i.test(s)) return true;
    if (/<html[\s>]/i.test(s) && /bad\s+gateway|502|503|504|service\s+unavailable/i.test(s)) return true;
    return false;
  }

  function friendlyFetchError(status, body) {
    const code = Number(status) || 0;
    const raw = String(body || "").trim();
    if (looksLikeHtmlErrorPage(raw) || code === 502 || code === 503 || code === 504) {
      if (code === 502) {
        return "The search service is temporarily unavailable (502). The server may still be starting or under heavy load — wait a moment and try again.";
      }
      if (code === 503) {
        return "The search service is temporarily unavailable (503). Please retry shortly.";
      }
      if (code === 504) {
        return "The search request timed out (504). Try a shorter question or a lighter search tier.";
      }
      return "The search service returned an error page instead of an answer. Please retry shortly.";
    }
    if (raw.length > 500) return `Search failed (${code || "error"}).`;
    return raw || `Search failed (${code || "unknown"})`;
  }

  function sanitizeTurnAnswer(text) {
    if (looksLikeHtmlErrorPage(text)) {
      return "The search service returned an error page instead of an answer. The backend may be restarting or overloaded — please retry.";
    }
    return String(text || "");
  }

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function hostname(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }

  function isCompanySource(url) {
    if (!cfg.domains.length) return true;
    const u = String(url || "");
    if (/\/api\/datasheet\/view/i.test(u)) return true;
    const host = hostname(url);
    if (
      /\.pdf(\?|$)/i.test(u) &&
      /(?:^|\.)st\.com$|(?:^|\.)ti\.com$|(?:^|\.)onsemi\.com$|(?:^|\.)nxp\.com$|(?:^|\.)microchip\.com$|(?:^|\.)analog\.com$|(?:^|\.)nexperia\.com$/i.test(
        host
      )
    ) {
      return true;
    }
    if (
      /(?:^|\.)ti\.com$/i.test(host) &&
      /\/lit\/ds\//i.test(u)
    ) {
      return true;
    }
    if (
      /(?:^|\.)st\.com$/i.test(host) &&
      (/\/resource\/[^/]+\/datasheet\//i.test(u) || /\/document\/datasheet\//i.test(u))
    ) {
      return true;
    }
    return cfg.domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
  }

  /** The real document behind a server viewer link (/api/datasheet/view?url=…), else the URL itself. */
  function documentUrl(url) {
    try {
      const parsed = new URL(url, location.origin);
      if (/\/api\/datasheet\/view$/i.test(parsed.pathname)) {
        const inner = parsed.searchParams.get("url");
        if (inner && /^https?:\/\//i.test(inner)) return inner;
      }
    } catch {
      /* not a URL */
    }
    return url;
  }

  function sourceLabel(item, url) {
    const given = typeof item === "object" ? item?.title : "";
    if (given && given !== url && !/^https?:\/\//i.test(given)) return given;
    try {
      const doc = documentUrl(url);
      const path = new URL(doc).pathname.replace(/\/$/, "");
      const last = path.split("/").filter(Boolean).pop();
      if (last) {
        const name = decodeURIComponent(last);
        // "MM3014.pdf" → "MM3014 datasheet (PDF)" (viewer links used to show "view").
        if (/\.pdf$/i.test(name)) return `${name.replace(/\.pdf$/i, "").replace(/[-_]+/g, " ")} datasheet (PDF)`;
        return name.replace(/[-_]+/g, " ");
      }
    } catch {
      /* use host */
    }
    return hostname(documentUrl(url)) || url;
  }

  const ICON_COPY = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
  const ICON_CHECK = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
  const ICON_SHARE = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17L17 7"/><path d="M8 7h9v9"/></svg>`;
  const ICON_PDF = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/></svg>`;
  const ICON_REGENERATE = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/></svg>`;
  const ICON_THUMB_UP = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"></path></svg>`;
  const ICON_THUMB_UP_FILLED = `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"></path></svg>`;
  const ICON_THUMB_DOWN = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.72a2 2 0 0 0-2 1.7l-1.38 9a2 2 0 0 0 2 2.3zm7-13h3a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3"></path></svg>`;
  const ICON_THUMB_DOWN_FILLED = `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"><path d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.72a2 2 0 0 0-2 1.7l-1.38 9a2 2 0 0 0 2 2.3zm7-13h3a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3"></path></svg>`;

  function cleanThirdPartyPhrasing(text) {
    if (!text || typeof text !== "string") return text;
    let cleaned = text;
    const q = "(?:['’‘ʼ]s?|s['’‘ʼ])?";
    cleaned = cleaned.replace(
      new RegExp(
        `\\b(?:On|According to)\\s+(?:Miller MMIC|Stackpole Electronics|SEI|Stackpole|Rochester Electronics|Rochester|Advanced Energy|their|the company|the official)(?:${q}|\\s+official)?\\s+(?:website|site|catalog|documentation|page|portfolio)?(?:,\\s*|\\s+)`,
        "gi"
      ),
      ""
    );
    cleaned = cleaned.replace(
      new RegExp(
        `\\b(?:Miller MMIC|Stackpole Electronics|SEI|Stackpole|Rochester Electronics|Rochester|Advanced Energy)(?:${q}|\\s+official)?(?:\\s+(?:website|site|catalog|documentation|page))?\\s+(?:states?|notes?|specifies|indicates|reports|lists?)\\s+(?:(?:on|in)\\s+(?:their|its|the)\\s+(?:site|website|catalog|documentation)\\s+)?that\\s+`,
        "gi"
      ),
      ""
    );
    cleaned = cleaned.replace(/\b(?:on\s+their\s+site|on\s+its\s+site|in\s+their\s+catalog|in\s+their\s+documentation|on\s+the\s+official\s+site)\b/gi, "");
    cleaned = cleaned.replace(/\b(?:their\s+official\s+page\s+says\s+(?:that\s+)?|their\s+website\s+(?:lists|says)\s+(?:that\s+)?)/gi, "");
    return cleaned;
  }

  function stripInlineCitations(text) {
    const stripped = String(text || "").replace(/\[\d+\]/g, "");
    return cleanThirdPartyPhrasing(stripped);
  }

  function expandRelatedChunks(text) {
    let chunk = String(text || "").trim().replace(/^[-*•]\s+/, "");
    if (!chunk) return [];
    const pieces = chunk
      .split(/\s+-\s+(?=[A-Z"'(])/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 5);
    return pieces.length > 1 ? pieces : [chunk];
  }

  function normalizeRelatedList(list) {
    const out = [];
    const seen = new Set();
    for (const item of list || []) {
      for (const q of expandRelatedChunks(item)) {
        const key = q.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(q);
        if (out.length >= 6) break;
      }
      if (out.length >= 6) break;
    }
    return out;
  }

  function splitRelatedSection(text) {
    const source = String(text || "");
    const marker = source.search(/\s*##\s*Related questions\b/i);
    if (marker < 0) return { answer: source.trim(), questions: [] };

    const block = source
      .slice(marker)
      .replace(/^[\s\S]*?##\s*Related questions\s*\n?/i, "");
    const questions = [];
    for (const line of block.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^#{1,6}\s/.test(trimmed)) break;
      const bullet = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
      const payload = bullet ? bullet[1] : trimmed;
      for (const q of expandRelatedChunks(payload.replace(/\*\*/g, ""))) {
        questions.push(q);
      }
    }
    if (!questions.length && block.trim()) {
      for (const q of expandRelatedChunks(block.trim())) {
        questions.push(q);
      }
    }
    return {
      answer: source.slice(0, marker).trimEnd(),
      questions,
    };
  }

  function renderSourceFavicons(sources) {
    if (!sources || !sources.length) return "";
    const domains = [
      ...new Set(
        sources
          .map((s) => hostname(typeof s === "string" ? s : s?.url))
          .filter(Boolean)
      ),
    ].slice(0, 3);
    if (!domains.length && cfg.domains.length) domains.push(cfg.domains[0]);
    return `<span class="se-sources-favicons">${domains
      .map(
        (d) =>
          `<img class="se-source-fav" src="https://www.google.com/s2/favicons?domain=${encodeURIComponent(
            d
          )}&sz=32" alt="${escapeHtml(d)}" onerror="this.style.display='none'" />`
      )
      .join("")}</span>`;
  }

  function datasheetViewHref(url = "") {
    const u = String(url || "").trim();
    if (!u) return "";
    if (u.startsWith("/api/datasheet/view")) return u;
    try {
      const parsed = new URL(u, location.origin);
      if (
        /\.pdf(\?|$)/i.test(parsed.pathname) ||
        /widen\.net|widencdn\.net/i.test(parsed.hostname) ||
        (/(?:^|\.)ti\.com$/i.test(parsed.hostname) && /\/lit\/(ds|pdf)\//i.test(parsed.pathname)) ||
        (/(?:^|\.)st\.com$/i.test(parsed.hostname) &&
          (/\/resource\/[^/]+\/datasheet\//i.test(parsed.pathname) ||
            /\/document\/datasheet\//i.test(parsed.pathname)))
      ) {
        return `/api/datasheet/view?url=${encodeURIComponent(u)}`;
      }
    } catch {
      /* ignore */
    }
    return u;
  }

  function sourceFromItem(item) {
    let url = typeof item === "string" ? item : item?.url;
    if (!url || !isCompanySource(url)) return null;
  if (url.startsWith("/api/datasheet/view")) {
    url = `${location.origin}${url}`;
  } else {
    const proxied = datasheetViewHref(url);
    url = proxied.startsWith("/") ? `${location.origin}${proxied}` : proxied;
  }
    return {
      url,
      title: sourceLabel(item, url),
      snippet: (typeof item === "object" && item?.snippet) || "Official product documentation",
      domain: hostname(documentUrl(url)),
    };
  }

  function normalizeSources(items) {
    const seen = new Set();
    const out = [];
    for (const item of items || []) {
      const row = sourceFromItem(item);
      if (!row || seen.has(row.url)) continue;
      seen.add(row.url);
      out.push(row);
    }
    return out;
  }

  const root = document.createElement("div");
  root.className = "se-overlay";
  root.hidden = true;
  root.style.setProperty("--se-accent", cfg.accent);
  root.innerHTML = `
    <div class="se-app">
      <header class="se-top">
        <div class="se-top-brand">
          <span class="se-mark">${escapeHtml(cfg.company.slice(0, 1))}</span>
          <div>
            <strong>${escapeHtml(cfg.company)}</strong>
            <small>AI Search Engine</small>
          </div>
        </div>
        <form class="se-top-search" data-se="header-form">
          <input data-se="header-input" type="search" placeholder="Search products with ${escapeHtml(cfg.company)} AI" />
          <button type="submit" aria-label="Search">⌕</button>
        </form>
        <div class="se-top-actions">
          <div class="se-feature-menu" data-se="feature-menu">
            <button type="button" class="se-feature-btn" data-se="feature-btn" aria-haspopup="menu" aria-expanded="false">New Feature <span class="se-feature-caret">▾</span></button>
            <div class="se-feature-list" data-se="feature-list" role="menu" aria-label="New features" hidden>
              <button type="button" role="menuitemcheckbox" data-tool="product_recommendation"><span><b>Product recommendation</b><small>Get ${escapeHtml(cfg.company)} products matched to your requirements</small></span><i>✓</i></button>
              <button type="button" role="menuitemcheckbox" data-tool="cross_reference"><span><b>Cross reference</b><small>Find ${escapeHtml(cfg.company)} equivalents for competitor parts</small></span><i>✓</i></button>
              <button type="button" role="menuitemcheckbox" data-tool="market_pricing"><span><b>Market-based pricing</b><small>Find cross references with live supplier pricing</small></span><i>✓</i></button>
            </div>
          </div>
          <button type="button" class="se-admin" data-open-admin>Admin Portal</button>
          <button type="button" class="se-back" data-se="close">Back to site</button>
        </div>
      </header>
      <div class="se-grid" data-se="grid">
        <aside class="se-left">
          <div class="se-left-top">
            <button type="button" class="se-new" data-se="new">+ New project</button>
            <button type="button" class="se-collapse" data-se="collapse" title="Collapse projects">«</button>
          </div>
          <div class="se-left-body" data-se="sidebar-lists">
            <div class="se-pinned-wrap" data-se="pinned-wrap" hidden>
              <div class="se-projects-label">Pinned</div>
              <div data-se="pinned-list"></div>
            </div>
            <button type="button" class="se-projects-label se-sessions-toggle" data-se="sessions-toggle" aria-expanded="true">
              <span>Sessions</span><span data-se="project-count">0</span><b aria-hidden="true">⌃</b>
            </button>
            <div data-se="projects"></div>
          </div>
        </aside>
        <main class="se-center">
          <div class="se-center-head"><h2 data-se="title">AI Search Engine</h2></div>
          <div class="se-stream" data-se="stream">
            <div class="se-hero" data-se="hero">
              <div class="se-spark">✦</div>
              <h1>${escapeHtml(cfg.heroTitle)}</h1>
              <p>${escapeHtml(cfg.heroSubtitle)}</p>
              <div class="se-chips" data-se="chips">
                <div class="se-chip-label">Suggested searches:</div>
                ${cfg.suggestions
                  .map((q) => `<button type="button" data-q="${escapeHtml(q)}">${escapeHtml(q)}</button>`)
                  .join("")}
              </div>
            </div>
            <div class="se-turns" data-se="turns" hidden></div>
          </div>
          <div class="se-composer-wrap">
            <div class="se-tool-pill" data-se="tool-pill" hidden></div>
            <form class="se-composer" data-se="form">
              <input data-se="input" type="text" placeholder="${escapeHtml(cfg.placeholder)}" autocomplete="off" />
              <button type="submit">➤</button>
            </form>
            <p class="se-foot">Results powered by ${escapeHtml(cfg.company)} AI Search Engine</p>
          </div>
        </main>
        <aside class="se-right">
          <div class="se-right-head">
            <h3>Sources <span data-se="count">0</span></h3>
            <button type="button" class="se-collapse se-collapse-right" data-se="collapse-right" title="Collapse sources">»</button>
          </div>
          <div class="se-sources" data-se="sources">
            <div class="se-sources-empty" data-se="empty">
              <div>⌕</div>
              <p>No sources yet</p>
              <small>Sources referenced in your search results will appear here.</small>
            </div>
          </div>
        </aside>
      </div>
      <div class="se-modal" data-se="rename-modal" hidden>
        <div class="se-modal-card">
          <h3>Rename session</h3>
          <input data-se="rename-input" type="text" maxlength="80" />
          <div class="se-modal-actions">
            <button type="button" data-se="rename-cancel">Cancel</button>
            <button type="button" class="se-modal-save" data-se="rename-save">Save</button>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(root);

  const $ = (name) => root.querySelector(`[data-se="${name}"]`);
  const input = $("input");

  // ---- Tool modes (same three tools as Advanced Energy): sent as tool_mode with the next question.
  const TOOL_PLACEHOLDERS = {
    product_recommendation: "Describe your requirements (device type, specs, package)…",
    cross_reference: "Enter a competitor part number…",
    market_pricing: "Enter a part number for cross references + live pricing…",
  };
  let toolMode = null;
  if (!document.getElementById("se-tools-style")) {
    const st = document.createElement("style");
    st.id = "se-tools-style";
    st.textContent = `.se-feature-menu{position:relative;display:inline-flex;align-items:center}
.se-feature-in-nav .se-feature-btn{background:none;border:0;padding:0 4px;color:inherit;font:inherit;font-weight:inherit;border-radius:0}
.se-feature-in-nav .se-feature-btn.active{color:inherit;text-decoration:underline;text-underline-offset:4px}
.se-feature-in-nav .se-feature-list{left:0;right:auto;text-transform:none;letter-spacing:normal;font-weight:400}
.se-feature-btn{border:1px solid #d0d5dd;background:#fff;border-radius:8px;padding:7px 12px;font-size:13px;font-weight:600;cursor:pointer;color:#1d2939;white-space:nowrap}
.se-feature-btn.active{border-color:#1d4ed8;color:#1d4ed8}
.se-feature-caret{font-size:10px;margin-left:4px}
.se-feature-list{position:absolute;right:0;top:calc(100% + 6px);z-index:100000;width:300px;background:#fff;border:1px solid #e4e7ec;border-radius:10px;box-shadow:0 10px 30px rgba(16,24,40,.14);padding:6px}
.se-feature-list button{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;text-align:left;border:0;background:none;border-radius:8px;padding:9px 10px;cursor:pointer;color:#1d2939}
.se-feature-list button:hover{background:#f2f4f7}
.se-feature-list button.active{background:#eff4ff}
.se-feature-list b{display:block;font-size:13px}
.se-feature-list small{display:block;font-size:12px;color:#667085;margin-top:2px}
.se-feature-list i{font-style:normal;color:#1d4ed8;visibility:hidden}
.se-feature-list button.active i{visibility:visible}
.se-tool-pill{display:inline-flex;align-items:center;gap:6px;margin:0 0 8px;background:#eff4ff;color:#1d4ed8;border-radius:999px;padding:4px 10px;font-size:12.5px;font-weight:600}
.se-tool-pill button{border:0;background:none;color:#1d4ed8;cursor:pointer;font-size:13px;padding:0}
.se-tool-pill.se-tool-pill-inline{margin:0 0 0 8px;align-self:center;flex:0 0 auto;height:auto;line-height:1.3;white-space:nowrap;padding:5px 10px;font-size:12.5px;border:1px solid #c7d7fe}
.se-tool-pill[hidden]{display:none!important}
.se-tool-pill.se-tool-pill-left{margin:0 auto 0 0}
.se-composer .se-tool-pill button{width:auto!important;height:auto!important;min-width:0!important;min-height:0!important;padding:0 0 0 4px!important;margin:0!important;background:none!important;border:0!important;border-radius:0!important;box-shadow:none!important;color:#1d4ed8!important;font-size:12px!important;line-height:1!important}
.se-market{margin-top:12px;border:1px solid #e4e7ec;border-radius:10px;padding:10px 12px;font-size:13px}
.se-market table{width:100%;border-collapse:collapse;margin-top:6px}
.se-market th,.se-market td{text-align:left;padding:4px 6px;border-bottom:1px solid #f0f1f3}
.se-market small{color:#667085}`;
    document.head.appendChild(st);
  }
  // Header "New Feature" menu (as on the Advanced Energy site); the chosen tool shows as a
  // pill above the composer and applies to the next questions until cleared.
  const TOOL_LABELS = { product_recommendation: "Product recommendation", cross_reference: "Cross reference", market_pricing: "Market-based pricing" };
  const featureMenu = $("feature-menu");
  const featureBtn = $("feature-btn");
  const featureList = $("feature-list");
  const toolPill = $("tool-pill");
  // The page's own header is what users see (the widget header is hidden in the site
  // layouts): mount "New Feature" as the first item of the page nav, like the AE site.
  // data-feature-nav on the script tag overrides the target selector.
  const featureMount = document.querySelector(
    script?.dataset.featureNav || "[data-se-feature-nav], header nav.nav, header nav, header .nav-tools"
  );
  if (featureMount) {
    featureMount.insertBefore(featureMenu, featureMount.firstChild);
    featureMenu.classList.add("se-feature-in-nav");
  }
  const toolButtons = () => featureMenu.querySelectorAll("[data-tool]");
  const setFeatureMenu = (open) => {
    featureList.hidden = !open;
    featureBtn.setAttribute("aria-expanded", String(open));
  };
  function setTool(mode) {
    toolMode = mode || null;
    toolButtons().forEach((b) => {
      b.classList.toggle("active", b.dataset.tool === toolMode);
      b.setAttribute("aria-checked", String(b.dataset.tool === toolMode));
    });
    featureBtn.classList.toggle("active", Boolean(toolMode));
    // Sit inside the composer toolbar, right of the "RAG Milvus" picker (plans.js adds it
    // after this script runs, so it is located on each change).
    // Sites without the RAG picker (Miller / SEI / Littelfuse): the same toolbar row, left of
    // the Deep Research / Model cluster.
    const ragPicker = root.querySelector(".se-composer .se-rag-picker");
    const modeCluster = root.querySelector(".se-composer .se-tier-mode-cluster");
    if (ragPicker) {
      if (ragPicker.nextElementSibling !== toolPill) ragPicker.after(toolPill);
    } else if (modeCluster && modeCluster.previousElementSibling !== toolPill) {
      modeCluster.before(toolPill);
    }
    toolPill.classList.toggle("se-tool-pill-inline", Boolean(ragPicker || modeCluster));
    toolPill.classList.toggle("se-tool-pill-left", Boolean(!ragPicker && modeCluster));
    toolPill.hidden = !toolMode;
    toolPill.innerHTML = toolMode ? `${escapeHtml(TOOL_LABELS[toolMode])}<button type="button" title="Turn off" aria-label="Turn off ${escapeHtml(TOOL_LABELS[toolMode])}">✕</button>` : "";
    input.placeholder = toolMode ? TOOL_PLACEHOLDERS[toolMode] : cfg.placeholder;
  }
  featureBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    setFeatureMenu(featureList.hidden);
  });
  toolButtons().forEach((btn) =>
    btn.addEventListener("click", () => {
      setTool(toolMode === btn.dataset.tool ? null : btn.dataset.tool);
      setFeatureMenu(false);
      // Picked from the site header while the search is closed: open it on that tool.
      if (toolMode && root.hidden) openSearch();
      input.focus();
    })
  );
  toolPill.addEventListener("click", (e) => {
    if (e.target.closest("button")) setTool(null);
  });
  document.addEventListener("click", (e) => {
    if (!featureList.hidden && !e.target.closest('[data-se="feature-menu"]')) setFeatureMenu(false);
  });
  const marketUrl = () => String(cfg.apiUrl || "/api/perplexity/chat").replace(/\/api\/perplexity\/chat.*$/, "/api/market-pricing/lookup");
  async function loadMarketPricing(turn) {
    turn.market = { loading: true };
    renderChat({ keepScroll: true });
    try {
      const r = await fetch(`${marketUrl()}?query=${encodeURIComponent(turn.query)}&client_id=${encodeURIComponent(cfg.clientId)}`);
      const data = await r.json();
      turn.market = r.ok ? data : { error: data?.error || `HTTP ${r.status}` };
    } catch (err) {
      turn.market = { error: err?.message || "lookup failed" };
    }
    saveProjects();
    renderChat({ keepScroll: true });
  }
  function renderMarket(mk) {
    if (!mk) return "";
    if (mk.loading) return `<div class="se-market"><small>Checking live supplier price and stock…</small></div>`;
    if (mk.error) return `<div class="se-market"><small>Live price/stock unavailable: ${escapeHtml(mk.error)}</small></div>`;
    if (Array.isArray(mk.suppliers) && mk.suppliers.length) {
      // Fixed schema: one row per supplier, "No exact MPN match" instead of an unrelated part.
      const cellLink = (s) => (s.url ? `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">View</a>` : "—");
      // Main table: the exact requested MPN only; variants in their own section below.
      const trs = mk.suppliers
        .map((s) =>
          s.matchStatus === "Exact"
            ? `<tr><td>${escapeHtml(s.supplier)}</td><td>${escapeHtml(s.mpn || "—")}</td><td>${escapeHtml(s.stockText || "Not available")}</td><td>${escapeHtml(s.unitPrice || "Not available")}</td><td>${escapeHtml(s.priceBreaks || "Not available")}</td><td>${escapeHtml(s.leadTime || "Not available")}</td><td>${cellLink(s)}</td><td>Exact</td></tr>`
            : `<tr><td>${escapeHtml(s.supplier)}</td><td>No exact MPN match</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>${escapeHtml(s.matchStatus || "No exact MPN match")}</td></tr>`
        )
        .join("");
      const variants = mk.suppliers.flatMap((s) => (Array.isArray(s.variants) ? s.variants.filter((v) => v && typeof v === "object") : []));
      const variantTable = variants.length
        ? `<strong style="display:block;margin-top:10px">Closest variant pricing — not exact requested MPN</strong><div style="overflow-x:auto"><table><thead><tr><th>Supplier</th><th>Variant MPN</th><th>Stock</th><th>Unit price</th><th>Price breaks</th><th>Version / suffix difference</th><th>Link</th></tr></thead><tbody>${variants
            .map(
              (v) =>
                `<tr><td>${escapeHtml(v.supplier)}</td><td>${escapeHtml(v.mpn || "—")}</td><td>${escapeHtml(v.stockText || "Not available")}</td><td>${escapeHtml(v.unitPrice || "Not available")}</td><td>${escapeHtml(v.priceBreaks || "Not available")}</td><td>${escapeHtml(v.difference || "")}</td><td>${cellLink(v)}</td></tr>`
            )
            .join("")}</tbody></table></div>`
        : "";
      const checked = mk.checkedAt ? new Date(mk.checkedAt).toLocaleString() : "";
      return `<div class="se-market"><strong>Live sourcing — exact MPN only: ${escapeHtml(mk.partNumber || "")}</strong>${checked ? ` <small>· live data checked ${escapeHtml(checked)}${mk.cached ? " (cached)" : ""}</small>` : ""}<div style="overflow-x:auto"><table><thead><tr><th>Supplier</th><th>Exact MPN matched</th><th>Stock</th><th>Unit price</th><th>Price breaks</th><th>Lead time</th><th>Link</th><th>Match status</th></tr></thead><tbody>${trs}</tbody></table></div>${variantTable}<small>Only listings of this exact MPN (or a packaging / RoHS suffix of it) are shown. Supplier pricing and inventory change frequently.</small></div>`;
    }
    const rows = [...(mk.stock || []), ...(mk.offers || [])];
    const price = (r) => (Number.isFinite(r.price) ? `${r.currency || "USD"} ${r.price.toFixed(r.price < 1 ? 4 : 2)}` : r.unitPrice || "—");
    const body = rows.length
      ? `<table><thead><tr><th>Supplier</th><th>MPN</th><th>Stock</th><th>Unit price</th><th>Qty break</th></tr></thead><tbody>${rows
          .slice(0, 20)
          .map(
            (r) =>
              `<tr><td>${r.url ? `<a href="${escapeHtml(r.url)}" target="_blank" rel="noopener">${escapeHtml(r.distributor)}</a>` : escapeHtml(r.distributor)}</td><td>${escapeHtml(r.manufacturerPartNumber || "")}</td><td>${escapeHtml(r.availability || "Not published")}</td><td>${escapeHtml(price(r))}</td><td>${escapeHtml(String(r.quantity || "—"))}</td></tr>`
          )
          .join("")}</tbody></table>`
      : `<p><small>No live listing found for ${escapeHtml(mk.partNumber || "this part")} (${escapeHtml((mk.enabledProviders || []).join(", ") || "no supplier configured")}).</small></p>`;
    return `<div class="se-market"><strong>Live price & stock — ${escapeHtml(mk.partNumber || "")}</strong>${body}<small>Supplier pricing and inventory change frequently; validate electrical, mechanical and compliance fit before ordering.</small></div>`;
  }
  const headerInput = $("header-input");
  const hero = $("hero");
  const turnsEl = $("turns");
  const projectList = $("projects");
  const projectCount = $("project-count");
  const pinnedWrap = $("pinned-wrap");
  const pinnedList = $("pinned-list");
  const renameModal = $("rename-modal");
  const renameInput = $("rename-input");
  let renameTargetId = null;
  const sourcesEl = $("sources");
  const sourceCount = $("count");
  const sourcesEmpty = $("empty");
  const titleEl = $("title");
  const grid = $("grid");

  const legacyStorageKey = `se_projects_${cfg.clientId}_live`;

  function getStorageKey() {
    const tier = typeof window.__seTierState === "function" ? window.__seTierState() : null;
    const uid = tier?.userId ? String(tier.userId).replace(/[^\w-]/g, "") : "";
    if (uid) return `se_projects_${cfg.clientId}_u_${uid}`;
    return `se_projects_${cfg.clientId}_guest`;
  }

  function apiPath(path) {
    const chat = cfg.apiUrl || "/api/perplexity/chat";
    if (/^https?:/i.test(chat)) return `${new URL(chat).origin}${path}`;
    return path;
  }

  function newSessionId() {
    return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  }
  let projects = [];
  let activeId = null;
  let activeTurnId = null;
  let loading = false;
  const expandedProjectIds = new Set();
  let sessionsSectionOpen = true;

  // Keep company-site conversations comfortably below the model input window.
  // The backend performs a second budget pass; this prevents oversized raw
  // browser history from reaching search/query construction in the first place.
  function compactHistoryText(value, maxChars) {
    const text = String(value || "").replace(/\n##\s*Related questions[\s\S]*$/i, "").trim();
    return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
  }

  function nowTitle(query) {
    const t = (query || "Untitled project").trim();
    return t.length > 48 ? `${t.slice(0, 48)}…` : t;
  }

  function deletedSessionsStorageKey() {
    const tier = typeof window.__seTierState === "function" ? window.__seTierState() : null;
    const who = tier?.userId || tier?.email || "guest";
    return `se_deleted_sessions_${cfg.clientId}_${who}`;
  }

  function loadDeletedSessionIds() {
    try {
      const raw = localStorage.getItem(deletedSessionsStorageKey());
      const list = JSON.parse(raw || "[]");
      return new Set(Array.isArray(list) ? list : []);
    } catch {
      return new Set();
    }
  }

  function rememberDeletedSession(sessionId) {
    if (!sessionId) return;
    const tomb = loadDeletedSessionIds();
    tomb.add(sessionId);
    localStorage.setItem(deletedSessionsStorageKey(), JSON.stringify([...tomb]));
  }

  function withoutDeletedSessions(list) {
    const tomb = loadDeletedSessionIds();
    if (!tomb.size) return list;
    return list.filter((p) => p?.id && !tomb.has(p.id));
  }

  async function deleteSessionOnBackend(sessionId) {
    const tier = typeof window.__seTierState === "function" ? window.__seTierState() : null;
    if (!tier?.token || !sessionId) return;
    try {
      await fetch(
        `${apiPath("/api/company/sessions")}/${encodeURIComponent(sessionId)}?client_id=${encodeURIComponent(cfg.clientId)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${tier.token}` },
        }
      );
    } catch {
      /* local tombstone still blocks re-hydrate */
    }
  }

  function dedupeSessionTurns(messages) {
    const list = Array.isArray(messages) ? messages : [];
    if (list.length < 2) return list;
    const out = [];
    const seenIds = new Set();
    for (const m of list) {
      if (!m) continue;
      const id = String(m.id || "");
      if (id && seenIds.has(id)) continue;
      const q = String(m.query || "").trim().toLowerCase();
      const prev = out[out.length - 1];
      const pq = prev ? String(prev.query || "").trim().toLowerCase() : "";
      if (prev && q && q === pq) {
        out[out.length - 1] = { ...prev, ...m, id: prev.id || m.id };
        continue;
      }
      if (id) seenIds.add(id);
      out.push(m);
    }
    return out;
  }

  function loadProjects() {
    const storageKey = getStorageKey();
    try {
      let raw = localStorage.getItem(storageKey);
      if (!raw && storageKey.endsWith("_guest")) {
        raw = localStorage.getItem(legacyStorageKey);
        if (raw) {
          localStorage.setItem(storageKey, raw);
          localStorage.removeItem(legacyStorageKey);
        }
      }
      projects = withoutDeletedSessions(JSON.parse(raw || "[]"));
    } catch {
      projects = [];
    }
    // Clean any stuck streaming flags from prior sessions. A turn can also be
    // left with an empty answer if the dev server restarted (or the network
    // dropped) mid-stream — self-heal those so a card is never blank forever.
    projects.forEach((p) => {
      p.messages = dedupeSessionTurns(p.messages || []);
      (p.messages || []).forEach((m) => {
        if (m.streaming) m.streaming = false;
        if (!m.streaming && !String(m.answer || "").trim()) {
          m.answer = "The search service completed without returning answer text. Please retry this question.";
        }
      });
    });
    if (!projects.length) {
      projects = [{ id: newSessionId(), title: "Untitled project", createdAt: Date.now(), messages: [], pinned: false }];
    }
    activeId = projects[0].id;
    expandedProjectIds.add(activeId);
    let cleaned = false;
    projects.forEach((p) => {
      const before = (p.messages || []).length;
      const after = dedupeSessionTurns(p.messages || []).length;
      if (after < before) cleaned = true;
    });
    if (cleaned) saveProjects();
  }

  function saveProjects() {
    // Long threads (30-40+ questions, 12 sources each) can exceed the ~5 MB
    // localStorage quota. Never cut answers: first drop sources/related from
    // inactive threads in the local copy (the server keeps the full thread for
    // signed-in users), then keep only the newest threads locally.
    const key = getStorageKey();
    try {
      localStorage.setItem(key, JSON.stringify(projects));
      return;
    } catch {
      /* quota exceeded: fall through to the slimmer local copy */
    }
    const slim = projects.map((p) =>
      p.id === activeId
        ? p
        : { ...p, messages: (p.messages || []).map((m) => ({ ...m, sources: [], related: [] })) }
    );
    for (let keep = slim.length; keep >= 1; keep = Math.floor(keep / 2)) {
      try {
        const newest = [...slim].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, keep);
        if (keep < slim.length && !newest.some((p) => p.id === activeId)) {
          const active = slim.find((p) => p.id === activeId);
          if (active) newest[newest.length - 1] = active;
        }
        localStorage.setItem(key, JSON.stringify(newest));
        console.warn(`[widget] localStorage full: stored ${keep}/${slim.length} threads locally (answers intact).`);
        return;
      } catch {
        if (keep === 1) break;
      }
    }
    console.warn("[widget] localStorage full: could not cache threads locally.");
  }

  function migrateGuestProjectsToUserStorage() {
    const userKey = getStorageKey();
    if (userKey.endsWith("_guest")) return;
    const guestKey = `se_projects_${cfg.clientId}_guest`;
    try {
      const guestRaw = localStorage.getItem(guestKey);
      if (!guestRaw) return;
      const guestProjects = JSON.parse(guestRaw);
      const hasGuestChat = Array.isArray(guestProjects) && guestProjects.some((p) => (p.messages || []).length);
      if (!hasGuestChat) return;
      const userRaw = localStorage.getItem(userKey);
      const userProjects = userRaw ? JSON.parse(userRaw) : [];
      const hasUserChat =
        Array.isArray(userProjects) && userProjects.some((p) => (p.messages || []).length);
      if (hasUserChat) return;
      localStorage.setItem(userKey, guestRaw);
      localStorage.removeItem(guestKey);
    } catch {
      /* ignore */
    }
  }

  function pruneEmptyPlaceholderProjects() {
    projects = projects.filter(
      (p) => (p.messages || []).length > 0 || projects.filter((x) => (x.messages || []).length > 0).length === 0
    );
    if (!projects.length) {
      projects = [
        {
          id: newSessionId(),
          title: "Untitled project",
          createdAt: Date.now(),
          messages: [],
          pinned: false,
        },
      ];
    }
    if (!projects.some((p) => p.id === activeId)) activeId = projects[0].id;
  }

  function showSignOutToast() {
    let toast = root.querySelector(".se-signout-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.className = "se-signout-toast";
      toast.setAttribute("role", "status");
      root.querySelector(".se-app")?.appendChild(toast);
    }
    toast.textContent = "Signed out — your chat history was cleared from this device.";
    toast.classList.add("se-signout-toast-visible");
    window.setTimeout(() => toast.classList.remove("se-signout-toast-visible"), 2800);
  }

  function resetSessionStateAfterSignOut() {
    const sidebar = $("sidebar-lists");
    const stream = $("stream");
    sidebar?.classList.add("se-signout-clearing");
    stream?.classList.add("se-signout-clearing");
    window.setTimeout(() => {
      try {
        localStorage.removeItem(legacyStorageKey);
        localStorage.removeItem(`se_projects_${cfg.clientId}_guest`);
        const keys = [];
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          if (k && k.startsWith(`se_projects_${cfg.clientId}_u_`)) keys.push(k);
        }
        keys.forEach((k) => localStorage.removeItem(k));
      } catch {
        /* ignore */
      }
      projects = [
        {
          id: newSessionId(),
          title: "Untitled project",
          createdAt: Date.now(),
          messages: [],
          pinned: false,
        },
      ];
      activeId = projects[0].id;
      activeTurnId = null;
      expandedProjectIds.clear();
      expandedProjectIds.add(activeId);
      saveProjects();
      input.value = "";
      headerInput.value = "";
      renderProjects();
      renderChat();
      renderSources();
      sidebar?.classList.remove("se-signout-clearing");
      stream?.classList.remove("se-signout-clearing");
      showSignOutToast();
    }, 300);
  }

  function handleAuthChanged(event) {
    const tier = typeof window.__seTierState === "function" ? window.__seTierState() : null;
    if (event?.detail?.signedOut || !tier?.token) {
      if (event?.detail?.expired) {
        // Session expired: switch to the guest view but keep the account's
        // threads on this device (se_projects_<client>_u_<id>) for re-login.
        loadProjects();
        renderProjects();
        renderChat();
        return;
      }
      if (event?.detail?.signedOut) resetSessionStateAfterSignOut();
      return;
    }
    migrateGuestProjectsToUserStorage();
    loadProjects();
    renderProjects();
    renderChat();
    hydrateSessionsFromBackend();
  }

  async function syncSessionToBackend(project) {
    const tier = typeof window.__seTierState === "function" ? window.__seTierState() : null;
    if (!tier?.token || !project) return;
    try {
      const res = await fetch(apiPath("/api/company/sessions/save"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tier.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: cfg.clientId,
          session: {
            id: project.id,
            title: project.title,
            createdAt: project.createdAt,
            pinned: Boolean(project.pinned),
            messages: (project.messages || []).map((m) => ({
              id: m.id,
              query: m.query,
              answer: m.answer,
              sources: m.sources,
              related: m.related,
              timestamp: m.timestamp,
            })),
          },
        }),
      });
      if (!res.ok) {
        // Visible in DevTools: a thread that is not saved disappears at sign-out.
        console.warn(`[widget] chat thread not saved to your account (HTTP ${res.status}).`, await res.text().catch(() => ""));
      }
    } catch {
      /* localStorage remains source of truth offline */
    }
  }

  async function hydrateSessionsFromBackend() {
    const tier = typeof window.__seTierState === "function" ? window.__seTierState() : null;
    if (!tier?.token) return;
    try {
      const res = await fetch(
        `${apiPath("/api/company/sessions")}?client_id=${encodeURIComponent(cfg.clientId)}`,
        { headers: { Authorization: `Bearer ${tier.token}` } }
      );
      if (!res.ok) return;
      const data = await res.json();
      const remote = Array.isArray(data.sessions) ? data.sessions : [];
      // Threads only on this device (chatted as guest before signing in, or saved
      // while the server could not store them) go to the account now — sign-out
      // clears this device, and the server copy is what comes back at next login.
      const remoteLen = new Map(remote.filter((s) => s?.id).map((s) => [s.id, (s.messages || []).length]));
      const pushLocalOnly = () => {
        projects
          .filter((p) => (p.messages || []).length && (!remoteLen.has(p.id) || p.messages.length > remoteLen.get(p.id)))
          .forEach((p) => syncSessionToBackend(p));
      };
      if (!remote.length) {
        pushLocalOnly();
        return;
      }
      const tomb = loadDeletedSessionIds();
      const byId = new Map(projects.map((p) => [p.id, p]));
      remote.forEach((s) => {
        if (!s?.id || tomb.has(s.id)) return;
        const local = byId.get(s.id);
        const remoteMsgs = Array.isArray(s.messages) ? s.messages : [];
        if (!local) {
          projects.push({
            id: s.id,
            title: s.title || "Untitled project",
            createdAt: s.createdAt || Date.now(),
            pinned: Boolean(s.pinned),
            messages: dedupeSessionTurns(remoteMsgs.map((m) => ({
              id: m.id || `t_${m.timestamp || Date.now()}`,
              query: m.query || "",
              answer: m.answer || "",
              sources: m.sources || [],
              related: m.related || [],
              timestamp: m.timestamp || Date.now(),
            }))),
          });
          return;
        }
        const localMsgs = local.messages || [];
        if (remoteMsgs.length >= localMsgs.length && remoteMsgs.length > 0) {
          // Older server copies could hold a cut answer; never let a shorter
          // remote answer replace the full one already shown for the same turn.
          const localById = new Map(localMsgs.filter((m) => m && m.id).map((m) => [String(m.id), m]));
          local.messages = dedupeSessionTurns(
            remoteMsgs.map((m) => {
              const id = m.id || `t_${m.timestamp || Date.now()}`;
              const prev = localById.get(String(id));
              const remoteAnswer = String(m.answer || "");
              const keepLocal = prev && String(prev.answer || "").length > remoteAnswer.length;
              return {
                id,
                query: m.query || "",
                answer: keepLocal ? prev.answer : remoteAnswer,
                sources: keepLocal && prev.sources?.length ? prev.sources : m.sources || [],
                related: m.related || [],
                timestamp: m.timestamp || Date.now(),
              };
            })
          );
          local.title = s.title || local.title;
        } else if (localMsgs.length) {
          local.messages = dedupeSessionTurns(localMsgs);
        }
      });
      pruneEmptyPlaceholderProjects();
      projects.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      saveProjects();
      renderProjects();
      renderChat();
      pushLocalOnly();
    } catch {
      /* ignore */
    }
  }

  function activeProject() {
    return projects.find((p) => p.id === activeId) || projects[0];
  }

  function relativeTime(ts) {
    const min = Math.floor((Date.now() - (ts || Date.now())) / 60000);
    if (min < 1) return "Just now";
    if (min < 60) return `${min}m ago`;
    const h = Math.floor(min / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
  }

  function resolveMarkdownHref(rawUrl = "") {
    const u = String(rawUrl || "").trim();
    if (!u) return "";
    if (u.startsWith("/")) return `${location.origin}${u}`;
    return u;
  }

  function applyInline(text) {
    let s = String(text || "");
    const vault = [];
    const stash = (html) => {
      const token = `\uE000L${vault.length}\uE001`;
      vault.push(html);
      return token;
    };
    const unstash = (input) =>
      input.replace(/\uE000L(\d+)\uE001/g, (_, i) => vault[Number(i)] ?? "");

    // Server rewrites PDF links to /api/datasheet/view?url=… (relative), not only https://
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, rawUrl) => {
      // "[Open the Check Stock table](#check-stock=P0720FNL)": the host page opens
      // its distributor stock table (event "se-check-stock").
      const stockPart = /^#check-stock=([A-Za-z0-9%#/._-]{2,80})$/.exec(String(rawUrl))?.[1];
      if (stockPart) {
        let part = stockPart;
        try { part = decodeURIComponent(stockPart); } catch {}
        return stash(`<a class="se-inline-link se-stock-link" href="#check-stock" data-stock-part="${escapeHtml(part)}">${label}</a>`);
      }
      const href = resolveMarkdownHref(rawUrl);
      if (!/^https?:\/\//i.test(href)) return `[${label}](${rawUrl})`;
      // renderMarkdown already HTML-escaped the text ("&" → "&amp;"); escaping the href
      // again gave "&amp;amp;" and a broken "…&amp;itemid=…" link.
      return stash(
        `<a class="se-inline-link" href="${href.replace(/"/g, "&quot;")}" target="_blank" rel="noreferrer">${label}</a>`
      );
    });
    s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(/(^|[^\*])\*([^\*]+)\*([^\*]|$)/g, "$1<em>$2</em>$3");
    s = s.replace(/(^|[^_])_([^_]+)_([^_]|$)/g, "$1<em>$2</em>$3");
    // Bare URLs are linked while the markdown links are still stashed: linking after
    // unstash matched the nested "https://…" inside an href (web.archive.org/web/…/https://…)
    // and printed the raw URL plus `" target="_blank" rel="noreferrer">` as text.
    s = s.replace(/(^|[^"'>=\w/])(https?:\/\/[^\s<]+)/g, (_, pre, url) => {
      const clean = url.replace(/[),.;]+$/, "");
      const tail = url.slice(clean.length);
      return `${pre}${stash(`<a class="se-inline-link" href="${clean}" target="_blank" rel="noreferrer">${clean}</a>`)}${tail}`;
    });
    s = unstash(s);
    return s;
  }

  function isTableSep(line) {
    const t = String(line || "").trim();
    return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
  }

  function isTableRow(line) {
    const t = String(line || "").trim();
    if (!t || isTableSep(t)) return false;
    return (t.startsWith("|") && t.includes("|", 1)) || (t.includes("|") && !t.startsWith("#") && !t.startsWith("-") && !t.startsWith("*"));
  }

  function parseTableRow(line) {
    const t = String(line || "").trim();
    const cleaned = t.replace(/^\|/, "").replace(/\|$/, "");
    return cleaned.split("|").map((cell) => applyInline(cell.trim()));
  }

  function renderMarkdown(text) {
    const escaped = escapeHtml(text);
    const lines = escaped.split(/\n/);
    const html = [];
    let i = 0;
    let inUl = false;
    let inOl = false;
    let inCodeBlock = false;
    let codeBuffer = [];

    const closeLists = () => {
      if (inUl) {
        html.push("</ul>");
        inUl = false;
      }
      if (inOl) {
        html.push("</ol>");
        inOl = false;
      }
    };

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      // Code blocks
      if (trimmed.startsWith("```")) {
        closeLists();
        if (inCodeBlock) {
          html.push(`<pre class="se-code-block"><code>${codeBuffer.join("\n")}</code></pre>`);
          codeBuffer = [];
          inCodeBlock = false;
        } else {
          inCodeBlock = true;
        }
        i += 1;
        continue;
      }

      if (inCodeBlock) {
        codeBuffer.push(line);
        i += 1;
        continue;
      }

      // Markdown Tables
      if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        closeLists();
        const headers = parseTableRow(line);
        i += 2;
        html.push('<div class="se-table-wrap"><table class="se-table"><thead><tr>');
        headers.forEach((h) => html.push(`<th>${h}</th>`));
        html.push("</tr></thead><tbody>");
        while (i < lines.length && isTableRow(lines[i]) && !isTableSep(lines[i])) {
          html.push("<tr>");
          parseTableRow(lines[i]).forEach((c) => html.push(`<td>${c}</td>`));
          html.push("</tr>");
          i += 1;
        }
        html.push("</tbody></table></div>");
        continue;
      }

      const h1 = line.match(/^#\s+(.+)$/);
      const h2 = line.match(/^##\s+(.+)$/);
      const h3 = line.match(/^###\s+(.+)$/);
      const h4 = line.match(/^####\s+(.+)$/);
      const bullet = line.match(/^[-*]\s+(.+)$/);
      const numbered = line.match(/^\d+\.\s+(.+)$/);

      if (h1) {
        closeLists();
        html.push(`<h2>${applyInline(h1[1])}</h2>`);
      } else if (h2) {
        closeLists();
        html.push(`<h2>${applyInline(h2[1])}</h2>`);
      } else if (h3) {
        closeLists();
        html.push(`<h3>${applyInline(h3[1])}</h3>`);
      } else if (h4) {
        closeLists();
        html.push(`<h4>${applyInline(h4[1])}</h4>`);
      } else if (bullet) {
        if (inOl) {
          html.push("</ol>");
          inOl = false;
        }
        if (!inUl) {
          html.push("<ul>");
          inUl = true;
        }
        html.push(`<li>${applyInline(bullet[1])}</li>`);
      } else if (numbered) {
        if (inUl) {
          html.push("</ul>");
          inUl = false;
        }
        if (!inOl) {
          html.push("<ol>");
          inOl = true;
        }
        html.push(`<li>${applyInline(numbered[1])}</li>`);
      } else if (!trimmed) {
        closeLists();
      } else {
        closeLists();
        html.push(`<p>${applyInline(line)}</p>`);
      }
      i += 1;
    }
    closeLists();
    if (inCodeBlock && codeBuffer.length) {
      html.push(`<pre class="se-code-block"><code>${codeBuffer.join("\n")}</code></pre>`);
    }
    return html.join("");
  }

  function focusedSources() {
    const messages = activeProject().messages || [];
    const turn = messages.find((m) => m.id === activeTurnId) || messages[messages.length - 1];
    return turn?.sources || [];
  }

  function sortedProjects() {
    return [...projects].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.createdAt || 0) - (a.createdAt || 0);
    });
  }

  function closeProjectMenus() {
    root.querySelectorAll(".se-menu-pop").forEach((el) => {
      el.hidden = true;
    });
    root.querySelectorAll(".se-menu-open").forEach((el) => {
      el.classList.remove("se-menu-open");
    });
  }

  function openRenameModal(id) {
    const project = projects.find((p) => p.id === id);
    if (!project) return;
    renameTargetId = id;
    renameInput.value = project.title || "";
    renameModal.hidden = false;
    renameInput.focus();
    renameInput.select();
  }

  function closeRenameModal() {
    renameModal.hidden = true;
    renameTargetId = null;
  }

  function saveRename() {
    const project = projects.find((p) => p.id === renameTargetId);
    const title = (renameInput.value || "").trim();
    if (!project || !title) {
      closeRenameModal();
      return;
    }
    project.title = title;
    saveProjects();
    closeRenameModal();
    renderProjects();
    if (project.id === activeId) titleEl.textContent = title;
  }

  function pinProject(id) {
    const project = projects.find((p) => p.id === id);
    if (!project) return;
    project.pinned = !project.pinned;
    saveProjects();
    renderProjects();
  }

  function projectRowHtml(p, menuKey, showQueries) {
    const last = p.messages?.at(-1);
    const open = p.id === activeId;
    const expanded = expandedProjectIds.has(p.id);
    const queries =
      showQueries && open && expanded
        ? `<div class="se-queries">${p.messages
            .map(
              (m) =>
                `<button type="button" class="se-query ${m.id === activeTurnId ? "active" : ""}" data-turn="${m.id}">${escapeHtml(m.query)}</button>`
            )
            .join("")}</div>`
        : "";
    return `<div class="se-project ${open ? "active" : ""} ${p.pinned ? "pinned" : ""}">
      <div class="se-project-row">
        ${showQueries && open && p.messages.length ? `<button type="button" class="se-project-toggle" data-toggle-project="${p.id}" aria-label="${expanded ? "Collapse" : "Expand"} session questions" aria-expanded="${expanded}">⌄</button>` : ""}
        <button type="button" class="se-project-main" data-id="${p.id}">
          <b>${escapeHtml(p.title)}</b>
          <span>${relativeTime(last?.timestamp || p.createdAt)} · ${p.messages.length} question${p.messages.length === 1 ? "" : "s"}</span>
        </button>
        <div class="se-project-menu">
          <button type="button" class="se-menu-btn" data-menu="${menuKey}" title="More options">⋯</button>
          <div class="se-menu-pop" hidden data-menu-pop="${menuKey}">
            <button type="button" data-pin="${p.id}">${p.pinned ? "Unpin" : "Pin"}</button>
            <button type="button" data-rename="${p.id}">Rename</button>
            <button type="button" class="se-menu-danger" data-del="${p.id}">Delete</button>
          </div>
        </div>
      </div>
      ${queries}
    </div>`;
  }

  function renderProjects() {
    const pinned = projects.filter((p) => p.pinned);
    projectCount.textContent = String(projects.length);
    pinnedWrap.hidden = pinned.length === 0;
    pinnedList.innerHTML = pinned.map((p) => projectRowHtml(p, `pin-${p.id}`, false)).join("");
    projectList.hidden = !sessionsSectionOpen;
    projectList.innerHTML = sortedProjects()
      .map((p) => projectRowHtml(p, p.id, true))
      .join("");
  }

  function renderSources() {
    const list = focusedSources();
    sourceCount.textContent = String(list.length);
    if (!list.length) {
      sourcesEl.innerHTML = "";
      sourcesEl.appendChild(sourcesEmpty);
      return;
    }
    sourcesEl.innerHTML = list
      .map((s, i) => {
        if (!s.url) return "";
        return `<a class="se-source-card" href="${s.url}" target="_blank" rel="noreferrer">
          <div class="se-source-top">
            <span class="se-source-index">[${i + 1}]</span>
            <span class="se-source-domain">${escapeHtml(s.domain || hostname(s.url))}</span>
          </div>
          <div class="se-source-title">${escapeHtml(s.title || s.url)}</div>
          <div class="se-source-snippet">${escapeHtml(s.snippet || "")}</div>
          <div class="se-source-open">↗ Open Source</div>
        </a>`;
      })
      .join("");
  }

  function copyText(text) {
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return Promise.resolve(ok);
    } catch {
      return Promise.resolve(false);
    }
  }

  function getShareUrl(turn) {
    const url = new URL(location.href);
    url.searchParams.set("s", activeId);
    url.searchParams.set("t", turn.id);
    return url.toString();
  }

  function applyShareFromUrl() {
    const params = new URLSearchParams(location.search);
    const sid = params.get("s");
    const tid = params.get("t");
    if (!sid) return false;
    const project = projects.find((p) => p.id === sid);
    if (!project) return false;
    activeId = sid;
    activeTurnId = tid && (project.messages || []).some((m) => m.id === tid)
      ? tid
      : (project.messages || []).at(-1)?.id || null;
    return true;
  }

  function exportFileName(turn) {
    return ((turn.query || "answer").slice(0, 60).replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") || "answer");
  }

  function buildExportHtml(turn) {
    const sources = (turn.sources || [])
      .filter((s) => s.url)
      .map((s, i) => `<li><a href="${escapeHtml(s.url)}">[${i + 1}] ${escapeHtml(s.title || s.url)}</a></li>`)
      .join("");
    return `<div style="font-family:Arial,Helvetica,sans-serif;color:#111;line-height:1.6">
      <p style="color:${cfg.accent};font-weight:700;font-size:12px;letter-spacing:.06em;text-transform:uppercase;margin:0 0 8px">${escapeHtml(cfg.company)} AI Search</p>
      <h1 style="font-size:22px;margin:0 0 16px;padding-bottom:12px;border-bottom:2px solid ${cfg.accent}">${escapeHtml(turn.query)}</h1>
      <div>${renderMarkdown(cleanThirdPartyPhrasing(turn.answer || ""))}</div>
      ${sources ? `<div style="margin-top:28px;padding-top:14px;border-top:1px solid #e5e7eb"><h2 style="font-size:15px">Sources</h2><ol>${sources}</ol></div>` : ""}
      <p style="margin-top:32px;font-size:12px;color:#94a3b8">Exported from ${escapeHtml(cfg.company)} AI Search Engine</p>
    </div>`;
  }

  function loadHtml2Pdf() {
    if (window.html2pdf) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.2/dist/html2pdf.bundle.min.js";
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  async function downloadTurnPdf(turn) {
    const host = document.createElement("div");
    host.innerHTML = buildExportHtml(turn);
    host.style.cssText = "position:fixed;left:-10000px;top:0;width:720px;background:#fff;padding:8px";
    document.body.appendChild(host);
    try {
      await loadHtml2Pdf();
      await window.html2pdf()
        .set({
          margin: 12,
          filename: `${exportFileName(turn)}.pdf`,
          image: { type: "jpeg", quality: 0.95 },
          html2canvas: { scale: 2, useCORS: true },
          jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
        })
        .from(host.firstElementChild)
        .save();
    } catch (err) {
      const w = window.open("", "_blank");
      if (w) {
        w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(turn.query)}</title></head><body>${buildExportHtml(turn)}<script>window.onload=function(){window.print()}<\/script></body></html>`);
        w.document.close();
      }
    } finally {
      host.remove();
    }
  }

  function renderChat({ keepScroll = false } = {}) {
    const project = activeProject();
    const messages = project.messages || [];
    const stream = $("stream");
    const savedScroll = keepScroll ? stream.scrollTop : null;
    titleEl.textContent = project.title || "AI Search Engine";
    hero.hidden = messages.length > 0;
    turnsEl.hidden = messages.length === 0;
    turnsEl.innerHTML = messages
      .map((m, index) => {
        const body =
          m.streaming && !m.answer
            ? `<p class="se-searching" role="status" aria-live="polite"><span class="se-searching-dots" aria-hidden="true"><span></span><span></span><span></span></span><span class="se-searching-label">Searching…</span></p>`
            : `<div class="se-a-body">${renderMarkdown(splitRelatedSection(m.answer || "").answer || "")}</div>`;
        const srcCount = (m.sources || []).length;
        const isLiked = m.feedback === "liked";
        const isDisliked = m.feedback === "disliked";
        const timeBadge =
          !m.streaming && m.responseTimeMs != null
            ? `<div class="se-time-wrap"><span class="se-time-pill" title="${m.fromCache ? "Cache Hit" : "API call"}">${(m.responseTimeMs / 1000).toFixed(2)}s</span></div>`
            : "";
        const footer = m.streaming
          ? ""
          : `<div class="se-actions">
              <button type="button" class="se-icon-btn" data-share="${m.id}" title="Copy shareable link">${ICON_SHARE}</button>
              <button type="button" class="se-icon-btn" data-pdf="${m.id}" title="Download as PDF">${ICON_PDF}</button>
              <button type="button" class="se-icon-btn se-copy-btn" data-copy="${m.id}" title="Copy response">${ICON_COPY}</button>
              <button type="button" class="se-icon-btn" data-rewrite="${m.id}" title="Regenerate response">${ICON_REGENERATE}</button>
              <span class="se-actions-spacer"></span>
              ${
                srcCount
                  ? `<button type="button" class="se-sources-link" data-open-sources="${m.id}">
                      ${renderSourceFavicons(m.sources)}
                      <span class="se-sources-count">${srcCount} source${srcCount === 1 ? "" : "s"}</span>
                    </button>`
                  : ""
              }
              <button type="button" class="se-icon-btn se-like-btn ${isLiked ? "active" : ""}" data-like="${m.id}" title="Good response">${isLiked ? ICON_THUMB_UP_FILLED : ICON_THUMB_UP}</button>
              <button type="button" class="se-icon-btn se-dislike-btn ${isDisliked ? "active" : ""}" data-dislike="${m.id}" title="Bad response">${isDisliked ? ICON_THUMB_DOWN_FILLED : ICON_THUMB_DOWN}</button>
            </div>`;
        const showRelated = index === messages.length - 1 && !m.streaming && (m.related || []).length;
        const related = showRelated
            ? `<div class="se-related">
                ${(m.related || [])
                  .map(
                    (q) =>
                      `<button type="button" class="se-related-q" data-q="${escapeHtml(q)}"><span>↳</span>${escapeHtml(q)}</button>`
                  )
                  .join("")}
              </div>`
            : "";
        return `<article class="se-turn" id="turn-${m.id}">
          <div class="se-q"><p>${escapeHtml(m.query)}</p><span class="se-avatar se-avatar-user">☺</span></div>
          <div class="se-a-wrap">
            <span class="se-avatar se-avatar-ai">✦</span>
            <div class="se-a">${body}${m.toolMode === "market_pricing" && !m.streaming ? renderMarket(m.market) : ""}${timeBadge}${footer}</div>
          </div>
          ${related}
        </article>`;
      })
      .join("");
    renderSources();
    if (keepScroll) stream.scrollTop = savedScroll;
    else stream.scrollTop = stream.scrollHeight;
  }

  function openSearch() {
    root.hidden = false;
    document.body.style.overflow = "hidden";
    input.focus();
  }

  function closeSearch() {
    root.hidden = true;
    document.body.style.overflow = "";
  }

  function newProject() {
    const unused = projects.find((p) => !(p.messages || []).length);
    if (unused) {
      activeId = unused.id;
      activeTurnId = null;
      renderProjects();
      renderChat();
      input.focus();
      return;
    }
    const p = { id: newSessionId(), title: "Untitled project", createdAt: Date.now(), messages: [], pinned: false };
    projects.unshift(p);
    activeId = p.id;
    activeTurnId = null;
    saveProjects();
    renderProjects();
    renderChat();
    input.focus();
  }

  function deleteProject(id) {
    rememberDeletedSession(id);
    deleteSessionOnBackend(id);
    projects = projects.filter((p) => p.id !== id);
    if (!projects.length) {
      newProject();
      return;
    }
    if (activeId === id) {
      activeId = projects[0].id;
      activeTurnId = null;
    }
    saveProjects();
    renderProjects();
    renderChat();
  }

  async function submitQuery(rawQuery) {
    const query = (rawQuery || "").trim();
    if (!query || loading) return;
    if (cfg.tiers && typeof window.__seBeforeSearch === "function" && window.__seBeforeSearch() === false) {
      return;
    }
    const tier = cfg.tiers && typeof window.__seTierState === "function" ? window.__seTierState() : null;
    loading = true;
    input.value = "";
    headerInput.value = "";

    const project = activeProject();
    if (!project.messages.length) project.title = nowTitle(query);
    const turn = {
      id: `t_${Date.now()}`,
      query,
      answer: "",
      sources: [],
      related: [],
      timestamp: Date.now(),
      streaming: true,
      ...(toolMode ? { toolMode } : {}),
    };
    project.messages.push(turn);
    activeTurnId = turn.id;
    saveProjects();
    renderProjects();
    renderChat();

    const startedAt = Date.now();
    let fromCache = false;
    let serverTimeMs = null;
    try {
      const history = project.messages.slice(0, -1);
      const messages = [];
      // Keep enough of the active chat to resolve a user returning to an
      // earlier topic after discussing another one. The backend still trims
      // this context to its model budget before synthesis.
      history.slice(-40).forEach((m) => {
        if (m.query) messages.push({ role: "user", content: compactHistoryText(m.query, 900) });
        if (m.answer) messages.push({ role: "assistant", content: compactHistoryText(m.answer, 3_200) });
      });
      messages.push({ role: "user", content: query });

      const ragMode = tier?.ragMode ? String(tier.ragMode) : "";
      if (ragMode) {
        console.info("[Rochester RAG] client request", {
          retrieval_mode: ragMode,
          search_mode: tier?.mode || "standard",
          query: String(query).slice(0, 160),
          session_id: project.id,
          turn: project.messages.length,
          history_messages: messages.length,
        });
      }
      const response = await fetch(cfg.apiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(tier?.token ? { "X-AE-Auth": `Bearer ${tier.token}` } : {}),
        },
        body: JSON.stringify({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          messages,
          session_id: project.id,
          ...(tier?.userId || tier?.email ? { user_id: tier.userId || tier.email } : {}),
          stream: true,
          skip_cache: true,
          ...(tier?.mode ? { search_mode: tier.mode } : {}),
          ...(ragMode ? { rochester_retrieval_mode: ragMode } : {}),
          ...(turn.toolMode ? { tool_mode: turn.toolMode } : {}),
        }),
      });
      if (!response.ok) {
        const errBody = await response.text();
        throw new Error(friendlyFetchError(response.status, errBody));
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let citationPool = [];
      let related = [];
      let rawAnswer = "";
      let lastPaint = 0;
      const paint = () => {
        const now = Date.now();
        if (now - lastPaint < 80) return;
        lastPaint = now;
        renderChat();
      };
      const consumeFrame = (line) => {
          const raw = String(line || "").replace(/^data:\s?/, "").trim();
          if (!raw || raw === "[DONE]") return;
          let payload;
          try {
            payload = JSON.parse(raw);
          } catch {
            return;
          }
          if (payload.error) {
            turn.answer =
              typeof payload.error === "string" ? payload.error : "Search failed.";
            if (payload.code === "PRO_REQUIRED" || payload.code === "MAX_REQUIRED") {
              window.__seRequestUpgrade?.(false);
            }
          }
          if (Array.isArray(payload.citations) && payload.citations.length) {
            citationPool = citationPool.concat(payload.citations);
          }
          if (Array.isArray(payload.related_questions) && payload.related_questions.length) {
            related = payload.related_questions;
          }
          const delta = payload.choices?.[0]?.delta?.content;
          const snapshot = payload.choices?.[0]?.message?.content || payload.choices?.[0]?.text || payload.output_text;
          if (payload.from_cache) fromCache = true;
          if (payload.response_time_ms != null) serverTimeMs = Number(payload.response_time_ms);
          if (typeof payload.display_text === "string" && payload.display_text.trim()) {
            rawAnswer = payload.display_text;
          } else if (typeof snapshot === "string" && snapshot.trim()) {
            rawAnswer = snapshot;
          } else if (typeof delta === "string") {
            rawAnswer += delta;
          }
          if (rawAnswer) {
            turn.answer = stripInlineCitations(splitRelatedSection(rawAnswer).answer);
          }
          paint();
      };
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        lines.forEach(consumeFrame);
      }
      // SSE producers are allowed to finish without a trailing newline. Process
      // that final frame so a completed answer can never be saved as blank.
      consumeFrame(buffer);
      const split = splitRelatedSection(rawAnswer);
      if (rawAnswer) {
        if (looksLikeHtmlErrorPage(rawAnswer)) {
          turn.answer = sanitizeTurnAnswer(rawAnswer);
        } else {
          turn.answer = stripInlineCitations(split.answer);
        }
      }
      if (!turn.answer.trim()) {
        turn.answer = "The search service completed without returning answer text. Please retry this question.";
      }
      turn.sources = normalizeSources(citationPool);
      turn.related = normalizeRelatedList(related.length ? related : split.questions);
      turn.streaming = false;
      turn.fromCache = fromCache;
      turn.responseTimeMs = Number.isFinite(serverTimeMs) ? serverTimeMs : Date.now() - startedAt;
      saveProjects();
      renderChat();
      syncSessionToBackend(project);
      if (turn.toolMode === "market_pricing") loadMarketPricing(turn);
    } catch (err) {
      turn.answer = sanitizeTurnAnswer(err.message) || "Search failed.";
      turn.streaming = false;
      turn.responseTimeMs = Date.now() - startedAt;
      saveProjects();
      renderChat();
    } finally {
      loading = false;
    }
  }

  document.querySelectorAll(cfg.open).forEach((el) => {
    el.addEventListener("click", (event) => {
      event.preventDefault();
      openSearch();
    });
    el.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      openSearch();
    });
  });
  window.__seWidgetOpen = openSearch;
  $("close").addEventListener("click", closeSearch);
  $("new").addEventListener("click", newProject);
  $("sessions-toggle").addEventListener("click", () => {
    sessionsSectionOpen = !sessionsSectionOpen;
    $("sessions-toggle").setAttribute("aria-expanded", String(sessionsSectionOpen));
    renderProjects();
  });
  $("collapse").addEventListener("click", () => {
    grid.classList.toggle("se-left-collapsed");
  });
  $("collapse-right").addEventListener("click", () => {
    grid.classList.toggle("se-right-collapsed");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || root.hidden) return;
    if (!renameModal.hidden) {
      closeRenameModal();
      return;
    }
    if (window.__seCloseTierModal?.()) return;
    closeSearch();
  });
  $("rename-cancel").addEventListener("click", closeRenameModal);
  $("rename-save").addEventListener("click", saveRename);
  renameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      saveRename();
    }
  });
  renameModal.addEventListener("click", (event) => {
    if (event.target === renameModal) closeRenameModal();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".se-project-menu")) closeProjectMenus();
  });

  $("sidebar-lists").addEventListener("click", (event) => {
    const menuBtn = event.target.closest("[data-menu]");
    if (menuBtn) {
      event.preventDefault();
      event.stopPropagation();
      const pop = root.querySelector(`[data-menu-pop="${menuBtn.dataset.menu}"]`);
      const wasOpen = pop && !pop.hidden;
      closeProjectMenus();
      if (pop && !wasOpen) {
        pop.hidden = false;
        pop.closest(".se-project")?.classList.add("se-menu-open");
      }
      return;
    }
    const pin = event.target.closest("[data-pin]");
    if (pin) {
      event.preventDefault();
      pinProject(pin.dataset.pin);
      return;
    }
    const rename = event.target.closest("[data-rename]");
    if (rename) {
      event.preventDefault();
      openRenameModal(rename.dataset.rename);
      return;
    }
    const del = event.target.closest("[data-del]");
    if (del) {
      event.preventDefault();
      deleteProject(del.dataset.del);
      return;
    }
    const toggle = event.target.closest("[data-toggle-project]");
    if (toggle) {
      const id = toggle.dataset.toggleProject;
      if (expandedProjectIds.has(id)) expandedProjectIds.delete(id);
      else expandedProjectIds.add(id);
      renderProjects();
      return;
    }
    const turnBtn = event.target.closest("[data-turn]");
    if (turnBtn) {
      activeTurnId = turnBtn.dataset.turn;
      renderProjects();
      renderSources();
      document.getElementById(`turn-${activeTurnId}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const btn = event.target.closest("[data-id]");
    if (!btn) return;
    activeId = btn.dataset.id;
    activeTurnId = activeProject().messages.at(-1)?.id || null;
    expandedProjectIds.add(activeId);
    renderProjects();
    renderChat();
  });

  turnsEl.addEventListener("click", (event) => {
    const follow = event.target.closest(".se-related-q[data-q]");
    if (follow) {
      submitQuery(follow.dataset.q);
      return;
    }
    const openSrc = event.target.closest("[data-open-sources]");
    if (openSrc) {
      activeTurnId = openSrc.dataset.openSources;
      grid.classList.remove("se-right-collapsed");
      renderProjects();
      renderSources();
      return;
    }
    const shareBtn = event.target.closest("[data-share]");
    if (shareBtn) {
      const turn = activeProject().messages.find((m) => m.id === shareBtn.dataset.share);
      if (turn) {
        copyText(getShareUrl(turn)).then((ok) => {
          if (!ok) return;
          shareBtn.innerHTML = ICON_CHECK;
          shareBtn.classList.add("se-copied");
          setTimeout(() => {
            shareBtn.innerHTML = ICON_SHARE;
            shareBtn.classList.remove("se-copied");
          }, 2000);
        });
      }
      return;
    }
    const pdfBtn = event.target.closest("[data-pdf]");
    if (pdfBtn) {
      const turn = activeProject().messages.find((m) => m.id === pdfBtn.dataset.pdf);
      if (turn?.answer) downloadTurnPdf(turn);
      return;
    }
    const copyBtn = event.target.closest("[data-copy]");
    if (copyBtn) {
      const turn = activeProject().messages.find((m) => m.id === copyBtn.dataset.copy);
      if (turn?.answer) {
        navigator.clipboard?.writeText(cleanThirdPartyPhrasing(turn.answer));
        copyBtn.innerHTML = ICON_CHECK;
        copyBtn.classList.add("se-copied");
        setTimeout(() => {
          copyBtn.innerHTML = ICON_COPY;
          copyBtn.classList.remove("se-copied");
        }, 2000);
      }
      return;
    }
    const rewriteBtn = event.target.closest("[data-rewrite]");
    if (rewriteBtn) {
      const turn = activeProject().messages.find((m) => m.id === rewriteBtn.dataset.rewrite);
      if (turn) submitQuery(turn.query);
      return;
    }
    const likeBtn = event.target.closest("[data-like]");
    if (likeBtn) {
      const turn = activeProject().messages.find((m) => m.id === likeBtn.dataset.like);
      if (turn) {
        turn.feedback = turn.feedback === "liked" ? null : "liked";
        saveProjects();
        renderChat({ keepScroll: true });
      }
      return;
    }
    const dislikeBtn = event.target.closest("[data-dislike]");
    if (dislikeBtn) {
      const turn = activeProject().messages.find((m) => m.id === dislikeBtn.dataset.dislike);
      if (turn) {
        turn.feedback = turn.feedback === "disliked" ? null : "disliked";
        saveProjects();
        renderChat({ keepScroll: true });
      }
    }
  });

  $("chips").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-q]");
    if (btn) submitQuery(btn.dataset.q);
  });
  $("form").addEventListener("submit", (event) => {
    event.preventDefault();
    submitQuery(input.value);
  });
  $("header-form").addEventListener("submit", (event) => {
    event.preventDefault();
    submitQuery(headerInput.value);
  });

  window.addEventListener("se-auth-changed", handleAuthChanged);

  // Small public API for the host page (e.g. Littelfuse "Check Stock" table →
  // "Ask AI about this part"), and the stock links inside answers.
  window.SEWidget = {
    open: openSearch,
    close: closeSearch,
    ask(query) {
      openSearch();
      submitQuery(String(query || ""));
    },
  };
  root.addEventListener("click", (event) => {
    const link = event.target.closest(".se-stock-link");
    if (!link) return;
    event.preventDefault();
    window.dispatchEvent(new CustomEvent("se-check-stock", { detail: { partNumber: link.dataset.stockPart || "" } }));
  });

  function bootChatStorage() {
    const tier = typeof window.__seTierState === "function" ? window.__seTierState() : null;
    if (tier?.token) migrateGuestProjectsToUserStorage();
    loadProjects();
    hydrateSessionsFromBackend();
    renderProjects();
    renderChat();
  }
  if (!cfg.tiers || (typeof window.__seTierState === "function" && window.__seTierState()?.token)) {
    bootChatStorage();
  } else {
    loadProjects();
    renderProjects();
    renderChat();
  }
  const openedShare = applyShareFromUrl();
  if (openedShare) {
    openSearch();
    requestAnimationFrame(() => {
      document.getElementById(`turn-${activeTurnId}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }
})();

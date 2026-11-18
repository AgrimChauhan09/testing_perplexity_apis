/**
 * Company-site admin portal (Miller / SEI).
 * Same telemetry dashboard as Advanced Energy, scoped to this client's Chroma collection.
 *
 * Required window.COMPANY_ADMIN:
 *   { clientId, brand, email, password, tokenKey }
 */
(function () {
  const ADMIN = window.COMPANY_ADMIN || {};
  if (!ADMIN.clientId || !ADMIN.brand) return;

  const TOKEN_KEY = ADMIN.tokenKey || `${ADMIN.clientId}_admin_token`;
  // LLM usage & cost dashboard ships next to this file (company-sites/usage-dashboard.js).
  const USAGE_SCRIPT_URL = (() => {
    try {
      return new URL("usage-dashboard.js", document.currentScript && document.currentScript.src ? document.currentScript.src : location.href).href;
    } catch {
      return "usage-dashboard.js";
    }
  })();
  const AWS_ORIGIN = "https://d2u9tmjlemhxqx.cloudfront.net";

  function apiOrigin() {
    const host = location.hostname;
    const port = location.port;
    if ((host === "localhost" || host === "127.0.0.1") && port === "3001") return "";
    if (host === "d2u9tmjlemhxqx.cloudfront.net") return "";
    if (host.endsWith(".onrender.com")) return "";
    return AWS_ORIGIN;
  }

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  const ICON = {
    sparkles:
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3z"/><path d="M19 15l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2z"/></svg>',
    search:
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    cpu: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="7" y="7" width="10" height="10" rx="1"/><path d="M9 1v4M15 1v4M9 19v4M15 19v4M1 9h4M1 15h4M19 9h4M19 15h4"/></svg>',
    bolt: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L3 14h8l-1 8 10-12h-8l1-8z"/></svg>',
    gear: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9c.3.6.9 1 1.5 1H21a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.5 1z"/></svg>',
    refresh:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>',
    lock: '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  };

  const CSS = `
.ae-admin-root{position:fixed;inset:0;z-index:100000;background:#090d16;color:#e5e7eb;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;overflow:auto}
.ae-admin-root[hidden]{display:none!important}
.ae-admin-login-wrapper{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:radial-gradient(circle at 50% 30%,#1a233a 0%,#0b0f19 70%)}
.ae-admin-login-card{width:100%;max-width:440px;background:rgba(17,24,39,.85);backdrop-filter:blur(16px);border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:36px 32px;box-shadow:0 20px 50px rgba(0,0,0,.5)}
.ae-admin-card-header{text-align:center;margin-bottom:28px}
.ae-admin-badge-icon{width:52px;height:52px;background:rgba(254,80,0,.15);color:#fe5000;border-radius:14px;display:flex;align-items:center;justify-content:center;margin:0 auto 16px;border:1px solid rgba(254,80,0,.3)}
.ae-admin-login-title{font-size:22px;font-weight:700;color:#fff;margin:0 0 6px}
.ae-admin-login-subtitle{font-size:13px;color:#9ca3af;margin:0;line-height:1.5}
.ae-admin-error-banner,.ae-admin-error-box{background:rgba(239,68,68,.15);border:1px solid rgba(239,68,68,.3);color:#f87171;padding:10px 14px;border-radius:8px;font-size:13px;display:flex;align-items:center;gap:8px}
.ae-admin-error-banner{margin-bottom:20px}
.ae-admin-error-box{margin:12px 24px 0}
.ae-admin-form-group{margin-bottom:20px}
.ae-admin-form-group label{display:block;font-size:12px;font-weight:700;color:#d1d5db;text-transform:uppercase;letter-spacing:.05em;margin-bottom:8px}
.ae-admin-form-group input{width:100%;background:rgba(31,41,55,.8);border:1px solid rgba(75,85,99,.5);border-radius:8px;padding:12px 14px;font-size:14px;color:#fff;outline:none;box-sizing:border-box}
.ae-admin-form-group input:focus{border-color:#fe5000}
.ae-admin-actions{display:flex;flex-direction:column;gap:12px;margin-top:24px}
.ae-admin-btn-primary{width:100%;background:linear-gradient(135deg,#fe5000 0%,#d94300 100%);color:#fff;border:none;padding:12px;border-radius:8px;font-size:14px;font-weight:700;cursor:pointer}
.ae-admin-btn-primary:hover:not(:disabled){box-shadow:0 4px 14px rgba(254,80,0,.4)}
.ae-admin-btn-secondary{width:100%;background:transparent;color:#9ca3af;border:1px solid rgba(75,85,99,.4);padding:10px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer}
.ae-admin-credentials-note{margin-top:24px;padding-top:16px;border-top:1px solid rgba(255,255,255,.08);font-size:11px;color:#6b7280;text-align:center}
.ae-admin-credentials-note code{background:rgba(255,255,255,.08);color:#fe5000;padding:2px 6px;border-radius:4px}
.ae-admin-portal{min-height:100vh;background:#090d16;color:#e5e7eb}
.ae-admin-topbar{display:flex;justify-content:space-between;align-items:center;padding:16px 32px;background:#111827;border-bottom:1px solid rgba(255,255,255,.08);position:sticky;top:0;z-index:100;gap:16px;flex-wrap:wrap}
.ae-admin-topbar-left{display:flex;align-items:center;gap:14px}
.ae-admin-brand-icon{width:40px;height:40px;background:#fe5000;color:#fff;border-radius:10px;display:flex;align-items:center;justify-content:center}
.ae-admin-portal-title{font-size:18px;font-weight:700;color:#fff;margin:0}
.ae-admin-portal-subtitle{font-size:12px;color:#9ca3af;margin:2px 0 0}
.ae-admin-topbar-right{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.ae-admin-btn-crawler{background:#0284c7;color:#fff;border:none;padding:8px 14px;border-radius:6px;font-size:12px;font-weight:700;display:flex;align-items:center;gap:8px;cursor:pointer}
.ae-admin-btn-nav{background:rgba(255,255,255,.08);color:#d1d5db;border:1px solid rgba(255,255,255,.15);padding:8px 14px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer}
.ae-admin-btn-logout{background:rgba(239,68,68,.15);color:#f87171;border:1px solid rgba(239,68,68,.3);padding:8px 14px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer}
.ae-admin-main-container{max-width:1320px;margin:0 auto;padding:32px 24px}
.ae-admin-stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:20px;margin-bottom:32px}
.ae-admin-stat-card{background:#111827;border:1px solid rgba(255,255,255,.08);border-radius:12px;padding:20px 22px}
.ae-stat-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}
.ae-stat-label{font-size:12px;font-weight:700;color:#9ca3af;text-transform:uppercase;letter-spacing:.05em}
.ae-stat-icon{color:#6b7280}
.ae-stat-value{font-size:28px;font-weight:800;color:#fff;margin-bottom:6px}
.ae-text-green{color:#10b981}
.ae-text-orange{color:#fe5000}
.ae-text-blue{color:#38bdf8}
.ae-stat-subtext{font-size:12px;color:#6b7280}
.ae-crawler-dot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#22c55e;box-shadow:0 0 10px #22c55e;margin-right:8px;animation:ae-pulse 1.6s ease-in-out infinite}
@keyframes ae-pulse{0%,100%{opacity:1}50%{opacity:.45}}
.ae-admin-table-section{background:#111827;border:1px solid rgba(255,255,255,.08);border-radius:14px;overflow:hidden}
.ae-admin-table-header{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:16px;padding:20px 24px;border-bottom:1px solid rgba(255,255,255,.08)}
.ae-table-title-wrap{display:flex;align-items:center;gap:12px}
.ae-table-title-wrap h2{font-size:16px;font-weight:700;color:#fff;margin:0}
.ae-table-count-badge{background:rgba(255,255,255,.08);color:#9ca3af;padding:3px 9px;border-radius:999px;font-size:12px;font-weight:600}
.ae-table-controls{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.ae-admin-search-input-wrap{display:flex;align-items:center;gap:8px;background:#1f2937;border:1px solid rgba(255,255,255,.1);border-radius:8px;padding:6px 12px;width:260px}
.ae-admin-search-input-wrap input{background:transparent;border:none;color:#fff;font-size:13px;outline:none;width:100%}
.ae-admin-filter-tabs{display:flex;background:#1f2937;padding:3px;border-radius:8px;border:1px solid rgba(255,255,255,.08)}
.ae-admin-filter-tabs button{background:transparent;border:none;color:#9ca3af;padding:6px 12px;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer}
.ae-admin-filter-tabs button.active{background:#fe5000;color:#fff}
.ae-admin-table{width:100%;border-collapse:collapse;text-align:left;font-size:13px}
.ae-admin-table th{background:#1a2332;color:#9ca3af;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;padding:12px 18px;border-bottom:1px solid rgba(255,255,255,.08)}
.ae-admin-table td{padding:14px 18px;border-bottom:1px solid rgba(255,255,255,.06);color:#d1d5db}
.ae-query-text{font-weight:600;color:#fff}
.ae-repeated-badge{display:inline-flex;margin-top:4px;background:rgba(254,80,0,.15);color:#fe5000;border:1px solid rgba(254,80,0,.3);padding:2px 7px;border-radius:4px;font-size:10px;font-weight:700}
.ae-badge-status{padding:4px 10px;border-radius:999px;font-size:11px;font-weight:700;display:inline-flex;align-items:center;gap:6px}
.ae-badge-cache-hit{background:rgba(16,185,129,.15);color:#10b981;border:1px solid rgba(16,185,129,.3)}
.ae-badge-api-call{background:rgba(56,189,248,.15);color:#38bdf8;border:1px solid rgba(56,189,248,.3)}
.ae-similarity-text{color:#10b981;font-weight:600}
.ae-similarity-na{color:#6b7280}
.ae-time-fast{color:#10b981;font-weight:700}
.ae-time-slow{color:#f59e0b;font-weight:700}
.ae-btn-view-detail{background:rgba(255,255,255,.08);color:#fff;border:1px solid rgba(255,255,255,.15);padding:4px 10px;border-radius:6px;font-size:11px;font-weight:600;cursor:pointer}
.ae-btn-view-detail:hover{background:#fe5000;border-color:#fe5000}
.ae-admin-loading,.ae-admin-empty{padding:48px 24px;text-align:center;color:#9ca3af}
.ae-modal-overlay{position:fixed;inset:0;background:rgba(0,0,0,.75);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;z-index:100001;padding:24px}
.ae-admin-detail-modal{width:100%;max-width:640px;background:#111827;border:1px solid rgba(255,255,255,.15);border-radius:16px;overflow:hidden}
.ae-modal-header{display:flex;justify-content:space-between;align-items:center;padding:18px 24px;background:#1a2332}
.ae-modal-header h3{margin:0;font-size:16px;color:#fff}
.ae-close-modal{background:transparent;border:none;color:#9ca3af;font-size:16px;cursor:pointer}
.ae-modal-body{padding:24px;max-height:70vh;overflow-y:auto}
.ae-detail-group{margin-bottom:18px}
.ae-detail-group label,.ae-detail-grid label{display:block;font-size:11px;font-weight:700;color:#9ca3af;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px}
.ae-detail-box{background:#1f2937;border:1px solid rgba(255,255,255,.08);border-radius:8px;padding:12px;font-size:13px;color:#fff;white-space:pre-wrap}
.ae-detail-answer-box{max-height:180px;overflow-y:auto;color:#d1d5db;line-height:1.5}
.ae-detail-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:18px;background:#1a2332;padding:14px;border-radius:8px}
.ae-detail-val{font-size:13px;font-weight:700;color:#fff}
.ae-detail-sources-list{padding-left:20px;margin:0;font-size:12px}
.ae-detail-sources-list a{color:#38bdf8}
.ae-modal-footer{padding:14px 24px;background:#1a2332;text-align:right}
.ae-btn-close-modal{background:#fe5000;color:#fff;border:none;padding:8px 18px;border-radius:6px;font-weight:700;cursor:pointer}
.ae-spin{animation:ae-spin 1s linear infinite}
@keyframes ae-spin{to{transform:rotate(360deg)}}
body.ae-admin-open{overflow:hidden}
`;

  const style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  const root = document.createElement("div");
  root.className = "ae-admin-root";
  root.hidden = true;
  document.body.appendChild(root);

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || "",
    stats: null,
    queries: [],
    loading: false,
    error: "",
    search: "",
    filter: "all",
    detail: null,
    inspectLoading: false,
    view: "telemetry", // "telemetry" | "usage"
  };

  // The usage dashboard keeps its own state, so its host node survives portal re-renders.
  const usageHost = document.createElement("div");
  let usageDash = null;
  let usageScript = null;

  function loadUsageScript() {
    if (window.UsageDashboard) return Promise.resolve();
    if (!usageScript) {
      usageScript = new Promise((resolve, reject) => {
        const el = document.createElement("script");
        el.src = USAGE_SCRIPT_URL;
        el.onload = () => resolve();
        el.onerror = () => {
          usageScript = null;
          reject(new Error("Could not load the usage dashboard"));
        };
        document.head.appendChild(el);
      });
    }
    return usageScript;
  }

  async function showUsage() {
    state.view = "usage";
    render();
    try {
      await loadUsageScript();
      if (!usageDash && state.token && state.view === "usage") {
        usageDash = window.UsageDashboard.mount(usageHost, {
          apiOrigin: apiOrigin(),
          token: state.token,
          brand: ADMIN.brand,
          onUnauthorized: () => logout(),
        });
      }
    } catch (err) {
      state.error = err.message;
      render();
    }
  }

  function destroyUsage() {
    if (usageDash) usageDash.destroy();
    usageDash = null;
  }

  function openAdmin() {
    root.hidden = false;
    document.body.classList.add("ae-admin-open");
    if (state.token) fetchData();
    else render();
  }

  function closeAdmin() {
    root.hidden = true;
    document.body.classList.remove("ae-admin-open");
  }

  function logout() {
    state.token = "";
    localStorage.removeItem(TOKEN_KEY);
    destroyUsage();
    state.view = "telemetry";
    state.stats = null;
    state.queries = [];
    render();
  }

  async function login(email, password) {
    state.error = "";
    state.loading = true;
    render();
    try {
      const res = await fetch(`${apiOrigin()}/api/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, clientId: ADMIN.clientId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to log in as administrator");
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      await fetchData();
    } catch (err) {
      state.error = err.message;
      state.loading = false;
      render();
    }
  }

  async function fetchData() {
    if (!state.token) return;
    state.loading = true;
    state.error = "";
    render();
    try {
      const headers = { Authorization: `Bearer ${state.token}` };
      const [statsRes, queriesRes] = await Promise.all([
        fetch(`${apiOrigin()}/api/admin/stats`, { headers }),
        fetch(`${apiOrigin()}/api/admin/queries`, { headers }),
      ]);
      if (statsRes.status === 401 || queriesRes.status === 401) {
        logout();
        return;
      }
      if (!statsRes.ok || !queriesRes.ok) throw new Error("Failed to load admin analytics data");
      const statsData = await statsRes.json();
      const queriesData = await queriesRes.json();
      state.stats = statsData.stats || null;
      state.queries = queriesData.queries || [];
    } catch (err) {
      state.error = err.message;
    } finally {
      state.loading = false;
      render();
    }
  }

  async function inspect(item) {
    state.detail = item;
    state.inspectLoading = true;
    render();
    try {
      const res = await fetch(
        `${apiOrigin()}/api/admin/query-detail?query=${encodeURIComponent(item.query)}`,
        { headers: { Authorization: `Bearer ${state.token}` } }
      );
      if (res.ok) {
        const data = await res.json();
        if (data.detail && state.detail && state.detail.id === item.id) {
          state.detail = { ...state.detail, ...data.detail, id: item.id, query: item.query };
        }
      }
    } catch (e) {
      console.error("[AdminPortal] inspect error", e);
    } finally {
      state.inspectLoading = false;
      render();
    }
  }

  function filteredQueries() {
    return state.queries.filter((item) => {
      const q = state.search.toLowerCase();
      const textMatch =
        !q ||
        (item.query || "").toLowerCase().includes(q) ||
        (item.userId || "").toLowerCase().includes(q);
      if (!textMatch) return false;
      if (state.filter === "cache") return item.fromCache;
      if (state.filter === "api") return !item.fromCache;
      if (state.filter === "repeated") return item.isRepeated || item.repeatCount > 1;
      return true;
    });
  }

  function formatStamp(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "—";
    const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return `${time}, ${d.toDateString()}`;
  }

  function renderLogin() {
    return `
      <div class="ae-admin-login-wrapper">
        <div class="ae-admin-login-card">
          <div class="ae-admin-card-header">
            <div class="ae-admin-badge-icon">${ICON.lock}</div>
            <h2 class="ae-admin-login-title">Admin Portal</h2>
            <p class="ae-admin-login-subtitle">Authenticated access for ${escapeHtml(ADMIN.brand)} telemetry analytics, cache proofs, and crawler controls.</p>
          </div>
          ${state.error ? `<div class="ae-admin-error-banner">${escapeHtml(state.error)}</div>` : ""}
          <form class="ae-admin-form" data-admin="login">
            <div class="ae-admin-form-group">
              <label for="admin-email">Admin Email</label>
              <input id="admin-email" name="email" type="email" placeholder="Enter admin email" autocomplete="off" required />
            </div>
            <div class="ae-admin-form-group">
              <label for="admin-password">Password</label>
              <input id="admin-password" name="password" type="password" placeholder="••••••••" autocomplete="new-password" required />
            </div>
            <div class="ae-admin-actions">
              <button type="submit" class="ae-admin-btn-primary" ${state.loading ? "disabled" : ""}>${state.loading ? "Authenticating..." : "Login to Admin Dashboard"}</button>
              <button type="button" class="ae-admin-btn-secondary" data-admin="back">← Return to AI Search Engine</button>
            </div>
          </form>
        </div>
      </div>`;
  }

  function renderStats() {
    const s = state.stats;
    if (!s) return "";
    const crawlerRunning = s.crawlerStatus?.status === "running";
    const speedup = s.speedupFactor === "N/A" ? "N/A" : `${s.speedupFactor}x Faster`;
    return `
      <div class="ae-admin-stats-grid">
        <div class="ae-admin-stat-card">
          <div class="ae-stat-header"><span class="ae-stat-label">Total Queries</span><span class="ae-stat-icon">${ICON.search}</span></div>
          <div class="ae-stat-value">${s.totalQueries}</div>
          <div class="ae-stat-subtext">Across all user sessions</div>
        </div>
        <div class="ae-admin-stat-card">
          <div class="ae-stat-header"><span class="ae-stat-label">Cache Hit Rate</span><span class="ae-stat-icon">${ICON.cpu}</span></div>
          <div class="ae-stat-value ae-text-green">${s.cacheHitRate}%</div>
          <div class="ae-stat-subtext">${s.cacheHitCount} Hits • ${s.apiCallCount} API Calls</div>
        </div>
        <div class="ae-admin-stat-card">
          <div class="ae-stat-header"><span class="ae-stat-label">Latency Speedup</span><span class="ae-stat-icon">${ICON.bolt}</span></div>
          <div class="ae-stat-value ae-text-orange">${speedup}</div>
          <div class="ae-stat-subtext">Cache: <strong>${(s.avgCacheTimeMs / 1000).toFixed(2)}s</strong> vs API: <strong>${(s.avgApiTimeMs / 1000).toFixed(2)} s</strong></div>
        </div>
        <div class="ae-admin-stat-card">
          <div class="ae-stat-header"><span class="ae-stat-label">Crawler Status</span><span class="ae-stat-icon">${ICON.gear}</span></div>
          <div class="ae-stat-value ae-text-blue">${crawlerRunning ? "🔄 Running" : '<span class="ae-crawler-dot"></span>Active'}</div>
          <div class="ae-stat-subtext">${s.repeatedQueryCount} repeated queries monitored</div>
        </div>
      </div>`;
  }

  function renderRows(rows) {
    if (state.loading && !rows.length) return `<div class="ae-admin-loading">Loading telemetry records...</div>`;
    if (!rows.length) return `<div class="ae-admin-empty">No queries match the selected filters.</div>`;
    return `
      <table class="ae-admin-table">
        <thead>
          <tr>
            <th>Query Text</th>
            <th>Cache Status &amp; Proof</th>
            <th>Similarity Score</th>
            <th>Response Time</th>
            <th>Timestamp</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map(
              (item) => `
            <tr>
              <td>
                <div class="ae-query-text">${escapeHtml(item.query)}</div>
                ${item.isRepeated ? `<span class="ae-repeated-badge">🔁 Repeated ${item.repeatCount}x</span>` : ""}
              </td>
              <td>
                ${
                  item.fromCache
                    ? `<span class="ae-badge-status ae-badge-cache-hit">🟢 Cache Hit</span>`
                    : `<span class="ae-badge-status ae-badge-api-call">🔵 API Called</span>`
                }
              </td>
              <td>${
                item.fromCache
                  ? `<span class="ae-similarity-text">${((item.similarityScore || 0) * 100).toFixed(1)}% match</span>`
                  : `<span class="ae-similarity-na">—</span>`
              }</td>
              <td><span class="${item.fromCache ? "ae-time-fast" : "ae-time-slow"}">${
                item.fromCache ? "⚡" : "⏱️"
              } ${((item.responseTimeMs || 0) / 1000).toFixed(2)} s</span></td>
              <td>${escapeHtml(formatStamp(item.timestamp))}</td>
              <td><button type="button" class="ae-btn-view-detail" data-inspect="${escapeHtml(item.id)}">Inspect</button></td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>`;
  }

  function renderModal() {
    const d = state.detail;
    if (!d) return "";
    const sources = Array.isArray(d.sources) ? d.sources : [];
    return `
      <div class="ae-modal-overlay" data-admin="close-modal">
        <div class="ae-admin-detail-modal">
          <header class="ae-modal-header">
            <h3>Query Inspection &amp; Metric Detail</h3>
            <button type="button" class="ae-close-modal" data-admin="close-modal">✕</button>
          </header>
          <div class="ae-modal-body">
            <div class="ae-detail-group"><label>User Query</label><div class="ae-detail-box">${escapeHtml(d.query)}</div></div>
            <div class="ae-detail-grid">
              <div><label>Source Pipeline</label><div class="ae-detail-val">${d.fromCache ? "ChromaDB Cloud Semantic Cache" : "Live Perplexity API"}</div></div>
              <div><label>Similarity Score</label><div class="ae-detail-val">${d.fromCache ? `${((d.similarityScore || 0) * 100).toFixed(2)}%` : "N/A (Fresh Generation)"}</div></div>
              <div><label>Total Response Time</label><div class="ae-detail-val">${((d.responseTimeMs || 0) / 1000).toFixed(2)}s</div></div>
              <div><label>Query Repeat Count</label><div class="ae-detail-val">${d.repeatCount || 1} times</div></div>
            </div>
            ${
              state.inspectLoading && !d.answer
                ? `<div class="ae-detail-group"><label>Cached / Generated Answer Preview</label><div class="ae-detail-box ae-detail-answer-box" style="color:#94a3b8;font-style:italic">Fetching full context &amp; answer from ChromaDB...</div></div>`
                : ""
            }
            ${
              d.answer
                ? `<div class="ae-detail-group"><label>Cached / Generated Answer Preview</label><div class="ae-detail-box ae-detail-answer-box">${escapeHtml(d.answer)}</div></div>`
                : ""
            }
            ${
              sources.length
                ? `<div class="ae-detail-group"><label>Retrieved Sources (${sources.length})</label><ul class="ae-detail-sources-list">${sources
                    .map((s, i) => {
                      const url = typeof s === "string" ? s : s.url;
                      const title = typeof s === "string" ? s : s.title || s.url;
                      return `<li><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">[${i + 1}] ${escapeHtml(title)}</a></li>`;
                    })
                    .join("")}</ul></div>`
                : ""
            }
          </div>
          <footer class="ae-modal-footer"><button type="button" class="ae-btn-close-modal" data-admin="close-modal">Close</button></footer>
        </div>
      </div>`;
  }

  function renderPortal() {
    const rows = filteredQueries();
    return `
      <div class="ae-admin-portal">
        <header class="ae-admin-topbar">
          <div class="ae-admin-topbar-left">
            <div class="ae-admin-brand-icon">${ICON.sparkles}</div>
            <div>
              <h1 class="ae-admin-portal-title">${escapeHtml(ADMIN.brand)} Admin Portal</h1>
              <p class="ae-admin-portal-subtitle">${state.view === "usage" ? "LLM Usage, Tokens &amp; Cost" : "Query Telemetry &amp; Cache Analytics"}</p>
            </div>
          </div>
          <div class="ae-admin-topbar-right">
            <button type="button" class="ae-admin-btn-crawler" data-admin="refresh" ${state.loading ? "disabled" : ""}>
              <span class="${state.loading ? "ae-spin" : ""}">${ICON.refresh}</span>
              <span>${state.loading ? "Refreshing..." : "Refresh"}</span>
            </button>
            <button type="button" class="ae-admin-btn-nav" data-admin="view">${state.view === "usage" ? "Query Telemetry" : "Usage &amp; Cost"}</button>
            <button type="button" class="ae-admin-btn-nav" data-admin="back">← Back to AI Search</button>
            <button type="button" class="ae-admin-btn-logout" data-admin="logout">Logout</button>
          </div>
        </header>
        ${state.error ? `<div class="ae-admin-error-box">${escapeHtml(state.error)}</div>` : ""}
        ${state.view === "usage" ? `<main class="ae-admin-main-container" data-usage-slot></main>` : ""}
        <main class="ae-admin-main-container"${state.view === "usage" ? " hidden" : ""}>
          ${renderStats()}
          <section class="ae-admin-table-section">
            <div class="ae-admin-table-header">
              <div class="ae-table-title-wrap">
                <h2>User Queries Analytics &amp; Cache Proofs</h2>
                <span class="ae-table-count-badge">${rows.length} Entries</span>
              </div>
              <div class="ae-table-controls">
                <div class="ae-admin-search-input-wrap">
                  ${ICON.search}
                  <input type="text" placeholder="Filter by query or user..." value="${escapeHtml(state.search)}" data-admin="search" />
                </div>
                <div class="ae-admin-filter-tabs">
                  <button type="button" class="${state.filter === "all" ? "active" : ""}" data-filter="all">All</button>
                  <button type="button" class="${state.filter === "cache" ? "active" : ""}" data-filter="cache">Cache Hits</button>
                  <button type="button" class="${state.filter === "api" ? "active" : ""}" data-filter="api">API Calls</button>
                  <button type="button" class="${state.filter === "repeated" ? "active" : ""}" data-filter="repeated">Repeated Queries</button>
                </div>
              </div>
            </div>
            <div class="ae-admin-table-container">${renderRows(rows)}</div>
          </section>
          ${renderModal()}
        </main>
      </div>`;
  }

  function render() {
    root.innerHTML = state.token ? renderPortal() : renderLogin();
    const slot = root.querySelector("[data-usage-slot]");
    if (slot) slot.appendChild(usageHost);
  }

  root.addEventListener("submit", (event) => {
    const form = event.target.closest("[data-admin='login']");
    if (!form) return;
    event.preventDefault();
    const email = form.email.value.trim();
    const password = form.password.value;
    if (email && password) login(email, password);
  });

  root.addEventListener("click", (event) => {
    const back = event.target.closest("[data-admin='back']");
    if (back) {
      closeAdmin();
      return;
    }
    const logoutBtn = event.target.closest("[data-admin='logout']");
    if (logoutBtn) {
      logout();
      return;
    }
    const viewBtn = event.target.closest("[data-admin='view']");
    if (viewBtn) {
      if (state.view === "usage") {
        state.view = "telemetry";
        render();
      } else showUsage();
      return;
    }
    const refresh = event.target.closest("[data-admin='refresh']");
    if (refresh) {
      if (state.view === "usage" && usageDash) usageDash.refresh();
      else fetchData();
      return;
    }
    const filterBtn = event.target.closest("[data-filter]");
    if (filterBtn) {
      state.filter = filterBtn.dataset.filter;
      render();
      return;
    }
    const inspectBtn = event.target.closest("[data-inspect]");
    if (inspectBtn) {
      const item = state.queries.find((q) => q.id === inspectBtn.dataset.inspect);
      if (item) inspect(item);
      return;
    }
    if (
      event.target.classList.contains("ae-modal-overlay") ||
      event.target.closest(".ae-close-modal, .ae-btn-close-modal")
    ) {
      state.detail = null;
      render();
    }
  });

  root.addEventListener("input", (event) => {
    if (event.target.dataset.admin === "search") {
      state.search = event.target.value;
      const active = document.activeElement === event.target;
      const pos = event.target.selectionStart;
      render();
      if (active) {
        const next = root.querySelector("[data-admin='search']");
        if (next) {
          next.focus();
          next.setSelectionRange(pos, pos);
        }
      }
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !root.hidden && !document.querySelector(".ud-overlay")) {
      if (state.detail) {
        state.detail = null;
        render();
      } else {
        closeAdmin();
      }
    }
  });

  document.addEventListener("click", (event) => {
    const trigger = event.target.closest("#open-admin, [data-open-admin]");
    if (!trigger) return;
    event.preventDefault();
    openAdmin();
  });

  render();
})();

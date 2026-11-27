/**
 * Standard / Pro / Max upgrade for a company site.
 * Loaded only when widget.js has data-tiers="1".
 * Demo upgrades hit the same /api/billing/demo-upgrade route as Advanced Energy.
 */
(function () {
  const widget = document.querySelector('script[data-tiers="1"],script[data-tiers="true"]');
  if (!widget) return;

  const clientId = widget.dataset.clientId || "company";
  const storageKey = `se_tier_${clientId}`;
  const DEEP_RESEARCH_KEY = `se_deep_research_${clientId}`;
  // v2 key: everyone starts on the Milvus default once (old key stored "vector").
  const RAG_STORAGE_KEY = `se_rag_retrieval_v2_${clientId}`;
  const showRagPicker = clientId === "rochester-electronics";
  const RAG_MODES = [
    { id: "milvus", value: "milvus_rag", label: "RAG Milvus", short: "Milvus", subtitle: "Milvus hybrid (dense + BM25)" },
    { id: "vector", value: "datasheet_rag", label: "RAG", short: "Chroma", subtitle: "Chroma hybrid retrieval" },
    {
      id: "vectorless",
      value: "vectorless_rag",
      label: "RAG Dynamic",
      short: "Vectorless",
      subtitle: "Dynamic Pro",
    },
  ];

  function readStoredRagUiMode() {
    try {
      const v = String(localStorage.getItem(RAG_STORAGE_KEY) || "").trim().toLowerCase();
      if (v === "vectorless" || v === "vectorless_rag") return "vectorless";
      if (v === "vector" || v === "datasheet_rag" || v === "chroma") return "vector";
      if (v === "milvus" || v === "milvus_rag") return "milvus";
    } catch {
      /* ignore */
    }
    return "milvus";
  }

  function ragModeApiValue(uiMode = ragUiMode) {
    const item = RAG_MODES.find((m) => m.id === uiMode) || RAG_MODES[0];
    return item.value;
  }

  function readDeepResearchEnabled() {
    try {
      return localStorage.getItem(DEEP_RESEARCH_KEY) === "1";
    } catch {
      return false;
    }
  }

  function defaultChatUrl() {
    const host = location.hostname;
    if (host === "localhost" || host === "127.0.0.1") {
      // Vite (5174) proxies /api/* to the Express backend on 3001.
      return "/api/perplexity/chat";
    }
    if (host === "d2u9tmjlemhxqx.cloudfront.net") return "/api/perplexity/chat";
    if (host.endsWith(".onrender.com")) return "/api/perplexity/chat";
    return "https://d2u9tmjlemhxqx.cloudfront.net/api/perplexity/chat";
  }

  function apiPath(path) {
    const chat = widget.dataset.api || defaultChatUrl();
    if (/^https?:/i.test(chat)) return `${new URL(chat).origin}${path}`;
    return path;
  }

  function normalizePlan(plan) {
    const value = String(plan || "free").trim().toLowerCase();
    if (value === "max" || value === "premium") return "max";
    if (value === "pro") return "pro";
    return "free";
  }

  function normalizeMode(mode) {
    const value = String(mode || "standard").trim().toLowerCase();
    if (value === "agent" || value === "max" || value === "deep") return "agent";
    if (value === "pro") return "pro";
    return "standard";
  }

  // data-plans="off": no paid plans (Miller MMIC, like Advanced Energy) —
  // Standard, Pro and Max / Deep Research are open to everyone, no locks,
  // no upgrade / sign-in footer.
  const openTiers = /^(off|open|none|false|0)$/i.test(String(widget.dataset.plans || "").trim());

  function canAccess(mode, plan) {
    if (openTiers) return true;
    const m = normalizeMode(mode);
    const p = normalizePlan(plan);
    if (m === "pro") return p === "pro" || p === "max";
    if (m === "agent") return p === "max";
    return true;
  }

  function planLabel(plan) {
    const p = normalizePlan(plan);
    if (p === "max") return "Max";
    if (p === "pro") return "Pro";
    return "Standard";
  }

  // Subtitles can be set per site: data-tier-standard / data-tier-pro / data-tier-max.
  const MODES = [
    { id: "standard", label: "Standard", subtitle: widget.dataset.tierStandard || "Live web search + GPT-4.1 mini synthesis" },
    { id: "pro", label: "Pro", subtitle: widget.dataset.tierPro || "Search API + Gpt — grounded structured answers" },
    { id: "agent", label: "Max", subtitle: widget.dataset.tierMax || "Deep Search — expert multi-step research" },
  ];

  const domain = (widget.dataset.domains || "the catalog").split(",")[0].trim() || "the catalog";

  const CARDS = [
    {
      key: "free",
      title: "Standard",
      price: "Free",
      suffix: "",
      tagline: "Keep chatting with essential catalog coverage",
      features: [
        `Live search on ${domain} + GPT-4.1 mini`,
        "Fewer sources per answer",
        "Shorter conversation memory",
        "Free for all users",
      ],
    },
    {
      key: "pro",
      title: "Pro",
      price: "$20",
      suffix: "USD / month",
      tagline: "Unlock the full search experience",
      features: [
        `More sources from ${domain}`,
        "Longer memory across chats",
        "Smarter Pro Search + synthesis",
        "Standard and Pro search modes",
      ],
    },
    {
      key: "max",
      title: "Max",
      price: "$100",
      suffix: "USD / month",
      tagline: "Maximize research depth and quality",
      features: [
        "Deep Search — multi-step research",
        "Expert-level research quality",
        "Longer, richer answers",
        "Highest usage limits",
        "Priority access to new features",
        "Standard, Pro, and Deep Search (Max) modes",
      ],
    },
  ];

  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(storageKey) || "{}");
      return {
        token: raw.token || "",
        email: raw.email || "",
        userId: raw.userId || "",
        firstName: raw.firstName || "",
        lastName: raw.lastName || "",
        plan: normalizePlan(raw.plan),
        mode: normalizeMode(raw.mode || widget.dataset.defaultMode),
      };
    } catch {
      return {
        token: "",
        email: "",
        userId: "",
        firstName: "",
        lastName: "",
        plan: "free",
        mode: normalizeMode(widget.dataset.defaultMode),
      };
    }
  }

  let auth = load();
  let searchMode = canAccess(auth.mode, auth.plan) ? auth.mode : "standard";
  let deepResearchEnabled = readDeepResearchEnabled();
  let ragUiMode = showRagPicker ? readStoredRagUiMode() : "vector";

  function effectiveSearchMode() {
    return deepResearchEnabled ? "agent" : searchMode;
  }
  let upgrading = null;
  let authView = "login";
  let pendingPlan = null;
  let formError = "";
  let upgradeError = "";
  let authSubmitting = false;
  const companyName = widget.dataset.company || "our";

  function save() {
    auth.mode = searchMode;
    localStorage.setItem(storageKey, JSON.stringify(auth));
  }

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function cardAction(key) {
    const plan = auth.plan;
    if (key === "free") return plan === "free" ? "current" : "included";
    if (key === "pro") {
      if (plan === "pro") return "current";
      if (plan === "max") return "included";
      return auth.token ? "upgrade" : "signin";
    }
    if (plan === "max") return "current";
    return auth.token ? "upgrade" : "signin";
  }

  function cardButtonLabel(action, key) {
    if (action === "current") return "Your current plan";
    if (action === "included") return "Included in your plan";
    if (action === "signin") return `Upgrade to ${key === "max" ? "Max" : "Pro"}`;
    if (key === "max") return "Upgrade to Max";
    if (key === "pro") return "Upgrade to Pro";
    return "Upgrade";
  }

  const style = document.createElement("style");
  style.textContent = `
    .se-tier-foot { margin-top: auto; padding-top: 12px; display: flex; flex-direction: column; gap: 8px; }
    .se-left-collapsed .se-tier-foot { display: none; }
    .se-tier-foot[hidden] { display: none; }
    .se-tier-upgrade[hidden] { display: none; }
    .se-tier-upgrade {
      width: 100%; display: flex; align-items: center; justify-content: center; gap: 8px;
      border: 1px solid color-mix(in srgb, var(--se-accent) 45%, #fff);
      background: color-mix(in srgb, var(--se-accent) 10%, #fff);
      color: var(--se-accent); border-radius: 10px; padding: 10px 12px;
      font-size: 13px; font-weight: 700; cursor: pointer;
    }
    .se-tier-upgrade:hover { background: color-mix(in srgb, var(--se-accent) 16%, #fff); }
    .se-tier-user {
      display: flex; align-items: center; gap: 8px; padding: 8px; border-radius: 10px; background: #fff;
      border: 1px solid var(--se-line);
    }
    .se-tier-avatar {
      width: 32px; height: 32px; border-radius: 50%; display: grid; place-items: center;
      background: #111; color: #fff; font-size: 11px; font-weight: 700; flex-shrink: 0;
    }
    .se-tier-user b { display: block; font-size: 13px; line-height: 1.2; }
    .se-tier-user small { color: var(--se-muted); font-size: 11px; }
    .se-tier-user button {
      margin-left: auto; border: 0; background: none; color: #555; font-size: 12px; font-weight: 700; cursor: pointer;
    }
    .se-tier-signin {
      width: 100%; height: 36px; border-radius: 8px; border: 1px solid var(--se-line);
      background: #fff; font-weight: 700; cursor: pointer;
    }
    .se-composer .se-rag-picker {
      position: relative; flex-shrink: 0; margin: 0; align-self: center;
    }
    .se-composer .se-rag-picker .se-tier-menu { left: 0; right: auto; width: 300px; }
    .se-composer .se-tier-mode-cluster {
      display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
      margin-left: auto; margin-right: 6px; align-self: center;
    }
    .se-composer .se-tier-picker { position: relative; margin-left: 0; margin-right: 0; align-self: center; }
    .se-composer .se-deep-research-btn {
      width: auto; height: 28px; display: inline-flex; align-items: center; gap: 4px;
      border: 1px solid #e5e7eb; background: #fff; color: #1f2937; border-radius: 999px;
      padding: 0 10px; font-size: 11px; font-weight: 700; cursor: pointer; transform: none; opacity: 1;
      white-space: nowrap;
    }
    .se-composer .se-deep-research-btn:hover { border-color: var(--se-accent); transform: none; opacity: 1; }
    .se-composer .se-deep-research-btn.active {
      border-color: var(--se-accent);
      background: color-mix(in srgb, var(--se-accent) 10%, #fff);
      color: var(--se-accent);
    }
    .se-composer .se-deep-research-btn.locked { opacity: 0.85; }
    .se-composer .se-tier-picker .se-tier-picker-btn {
      width: auto; height: 28px; display: inline-flex; align-items: center; gap: 5px;
      border: 1px solid #e5e7eb; background: #fff; color: #1f2937; border-radius: 999px;
      padding: 0 10px; font-size: 11px; transform: none; opacity: 1;
    }
    .se-composer .se-tier-picker .se-tier-picker-btn:hover { border-color: var(--se-accent); transform: none; opacity: 1; }
    .se-tier-picker-btn b { font-weight: 700; }
    .se-tier-picker-btn span { color: #6b7280; }
    .se-tier-picker-btn i { font-style: normal; font-size: 9px; color: #6b7280; }
    .se-tier-menu {
      position: absolute; right: 0; bottom: calc(100% + 10px); width: 280px; background: #fff;
      border: 1px solid #e5e7eb; border-radius: 12px; box-shadow: 0 16px 40px rgba(16,24,40,.14); padding: 8px; z-index: 5;
    }
    .se-tier-menu[hidden] { display: none; }
    .se-tier-menu-head { font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #6b7280; padding: 6px 8px 8px; }
    .se-composer .se-tier-picker .se-tier-option {
      width: 100%; height: auto; display: flex; align-items: center; gap: 8px; text-align: left;
      border: 0; background: none; color: #111; border-radius: 8px; padding: 8px; font-size: 13px;
      transform: none; opacity: 1;
    }
    .se-composer .se-tier-picker .se-tier-option:hover { background: #f6f7f9; transform: none; opacity: 1; }
    .se-composer .se-tier-picker .se-tier-option.active { background: color-mix(in srgb, var(--se-accent) 8%, #fff); }
    .se-tier-option b { display: block; font-size: 13px; }
    .se-tier-option small { display: block; color: #6b7280; font-size: 11px; line-height: 1.35; margin-top: 2px; }
    .se-tier-option i { margin-left: auto; font-style: normal; color: var(--se-accent); font-weight: 700; }
    .se-tier-pricing-panel, .se-tier-auth-card {
      width: min(1040px, calc(100% - 28px)); background: linear-gradient(165deg, #fff 0%, #fff8f8 55%, #fff1f4 100%);
      border-radius: 20px; padding: 28px 22px 20px; position: relative;
      border: 1px solid color-mix(in srgb, var(--se-accent) 28%, #fff);
      box-shadow: 0 24px 60px rgba(16,24,40,.18);
    }
    .se-tier-x {
      position: absolute; top: 12px; right: 12px; width: 32px; height: 32px; border-radius: 8px;
      border: 1px solid #e5e7eb; background: #fff; cursor: pointer;
    }
    .se-tier-pricing-panel h2, .se-tier-auth-card h2 { text-align: center; font-size: 26px; margin: 0 0 6px; }
    .se-tier-lead { text-align: center; color: #4b5563; font-size: 14px; margin: 0 0 22px; }
    .se-tier-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
    .se-tier-card {
      display: flex; flex-direction: column; gap: 12px; background: #fff; border: 1px solid #e5e7eb;
      border-radius: 16px; padding: 18px 16px; min-height: 100%;
      transition: transform .25s cubic-bezier(.34, 1.25, .64, 1), box-shadow .25s ease, border-color .25s ease;
      will-change: transform;
    }
    .se-tier-card.is-current { border-color: var(--se-accent); box-shadow: 0 10px 24px color-mix(in srgb, var(--se-accent) 16%, transparent); }
    .se-tier-card:hover {
      transform: translateY(-5px);
      border-color: var(--se-accent);
      box-shadow: 0 18px 36px color-mix(in srgb, var(--se-accent) 18%, transparent), 0 6px 16px rgba(16, 24, 40, .06);
    }
    .se-tier-cta { transition: transform .18s ease, filter .18s ease; }
    .se-tier-cta.upgrade:hover:not(:disabled), .se-tier-cta.signin:hover:not(:disabled) { transform: translateY(-1px); filter: brightness(1.08); }
    @media (prefers-reduced-motion: reduce) {
      .se-tier-card, .se-tier-cta { transition: border-color .2s ease, box-shadow .2s ease; }
      .se-tier-card:hover, .se-tier-cta:hover { transform: none; }
    }
    .se-tier-card h3 { margin: 0; font-size: 22px; }
    .se-tier-price { display: flex; align-items: baseline; gap: 6px; margin-top: 6px; }
    .se-tier-price strong { font-size: 30px; letter-spacing: -.03em; }
    .se-tier-price span { color: #6b7280; font-size: 13px; }
    .se-tier-card p { margin: 0; color: #4b5563; font-size: 13px; line-height: 1.45; min-height: 2.8em; }
    .se-tier-cta {
      width: 100%; border: 0; border-radius: 999px; padding: 11px 12px; font-weight: 700; cursor: pointer; font-size: 13px;
    }
    .se-tier-cta.upgrade, .se-tier-cta.signin { background: var(--se-accent); color: #fff; }
    .se-tier-cta.current, .se-tier-cta.included { background: #f3f4f6; color: #111; border: 1px solid #e5e7eb; cursor: default; }
    .se-tier-cta:disabled { opacity: .9; }
    .se-tier-card ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .se-tier-card li { display: flex; gap: 8px; font-size: 13px; line-height: 1.4; }
    .se-tier-card li em { color: var(--se-accent); font-style: normal; font-weight: 700; }
    .se-tier-note { text-align: center; color: #6b7280; font-size: 12px; margin: 16px 0 0; }
    .se-modal.se-tier-auth { position: fixed; inset: 0; z-index: 100000; padding: 16px; overflow: auto; }
    .se-tier-auth-card {
      width: min(400px, 100%); max-height: calc(100vh - 32px); overflow-y: auto;
      background: #fff; border: 1px solid #e5e7eb; border-radius: 18px; padding: 18px 22px 14px;
      box-shadow: 0 30px 70px rgba(16, 24, 40, .22); animation: se-auth-in .22s ease-out;
    }
    @keyframes se-auth-in { from { opacity: 0; transform: translateY(10px) scale(.98); } to { opacity: 1; transform: none; } }
    .se-tier-auth-card .se-tier-x {
      top: 18px; right: 18px; border: 0; background: transparent; color: #94a3b8; font-size: 18px; border-radius: 50%;
    }
    .se-tier-auth-card .se-tier-x:hover { background: #f1f5f9; color: #334155; }
    .se-auth-badge {
      width: 36px; height: 36px; margin: 0 auto 8px; border-radius: 11px; display: grid; place-items: center;
      background: color-mix(in srgb, var(--se-accent) 12%, #fff); color: var(--se-accent);
      border: 1px solid color-mix(in srgb, var(--se-accent) 28%, #fff);
    }
    .se-tier-auth-card h2 { font-size: 22px; font-weight: 800; color: #111827; letter-spacing: -.02em; margin: 0 0 4px; }
    .se-auth-sub { text-align: center; color: #475569; font-size: 13px; line-height: 1.4; margin: 0 auto 12px; max-width: 320px; }
    .se-tier-switch {
      display: grid; grid-template-columns: 1fr 1fr; gap: 4px; padding: 3px; margin-bottom: 12px;
      background: #f1f5f9; border-radius: 12px;
    }
    .se-tier-switch button {
      height: 36px; border: 0; border-radius: 9px; background: transparent; color: #475569;
      font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; transition: background .18s ease, color .18s ease, box-shadow .18s ease;
    }
    .se-tier-switch button.on { background: #fff; color: #111827; font-weight: 800; box-shadow: 0 2px 8px rgba(15, 23, 42, .1); }
    .se-tier-auth-card form { display: flex; flex-direction: column; gap: 10px; }
    .se-auth-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .se-auth-field label { font-size: 13px; font-weight: 700; color: #334155; }
    .se-tier-auth-card input {
      width: 100%; box-sizing: border-box; height: 40px; padding: 0 14px; font: inherit; font-size: 14px; color: #111827;
      background: #f8fafc; border: 1.5px solid #e2e8f0; border-radius: 12px; outline: none;
      transition: border-color .18s ease, box-shadow .18s ease, background .18s ease;
    }
    .se-tier-auth-card input::placeholder { color: #94a3b8; }
    .se-tier-auth-card input:focus {
      background: #fff; border-color: var(--se-accent);
      box-shadow: 0 0 0 4px color-mix(in srgb, var(--se-accent) 14%, transparent);
    }
    .se-tier-names { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
    .se-tier-names[hidden] { display: none; }
    .se-tier-error { color: #b91c1c; font-size: 13px; margin: -4px 0 0; }
    .se-tier-error:empty { display: none; }
    .se-tier-auth-card .se-tier-cta {
      height: 42px; margin-top: 2px; border-radius: 10px; font-size: 15px; font-weight: 800;
      box-shadow: 0 10px 22px color-mix(in srgb, var(--se-accent) 30%, transparent);
    }
    .se-tier-auth-card .se-tier-cta:disabled { opacity: .7; cursor: progress; }
    .se-auth-alt { text-align: center; color: #475569; font-size: 13px; margin: 10px 0 0; }
    .se-auth-alt button {
      border: 0; background: none; padding: 0; font: inherit; font-weight: 800; color: var(--se-accent);
      text-decoration: underline; text-underline-offset: 3px; cursor: pointer;
    }
    .se-auth-demo { text-align: center; color: #94a3b8; font-size: 12px; margin: 4px 0 0; }
    @media (max-width: 480px) {
      .se-tier-auth-card { padding: 28px 18px 20px; }
      .se-tier-names { grid-template-columns: 1fr; }
    }
    @media (max-width: 900px) { .se-tier-grid { grid-template-columns: 1fr; } }
    .se-left-body.se-signout-clearing,
    .se-stream.se-signout-clearing {
      opacity: 0;
      transform: translateY(6px);
      transition: opacity .28s ease, transform .28s ease;
      pointer-events: none;
    }
    .se-signout-toast {
      position: fixed;
      left: 50%;
      bottom: 28px;
      z-index: 100001;
      transform: translate(-50%, 12px);
      opacity: 0;
      padding: 12px 18px;
      border-radius: 12px;
      background: #111827;
      color: #f9fafb;
      font-size: 13px;
      font-weight: 600;
      box-shadow: 0 12px 32px rgba(15, 23, 42, .28);
      pointer-events: none;
      transition: opacity .32s ease, transform .32s ease;
    }
    .se-signout-toast.se-signout-toast-visible {
      opacity: 1;
      transform: translate(-50%, 0);
    }
  `;
  document.head.appendChild(style);

  const overlay = document.querySelector(".se-overlay");
  const left = overlay?.querySelector(".se-left");
  const composer = overlay?.querySelector(".se-composer-wrap");
  const app = overlay?.querySelector(".se-app");
  if (!left || !composer || !app) return;

  const foot = document.createElement("div");
  foot.className = "se-tier-foot";
  foot.innerHTML = `
    <button type="button" class="se-tier-upgrade" data-tier="upgrade">✦ Upgrade plan</button>
    <div data-tier="account"></div>
  `;
  // No plans on this site (Miller, SEI …): keep the account row (Sign in /
  // name / Sign out) but hide the upgrade button.
  if (openTiers) foot.querySelector("[data-tier='upgrade']").hidden = true;
  left.appendChild(foot);

  const modeCluster = document.createElement("div");
  modeCluster.className = "se-tier-mode-cluster";
  modeCluster.dataset.tier = "picker-wrap";

  const deepResearchBtn = document.createElement("button");
  deepResearchBtn.type = "button";
  deepResearchBtn.className = "se-deep-research-btn";
  deepResearchBtn.dataset.tier = "deep-research";
  deepResearchBtn.setAttribute("aria-pressed", "false");
  deepResearchBtn.title = "Run queries with Max Deep Search (Agent API)";

  const tools = document.createElement("div");
  tools.className = "se-tier-picker";
  tools.innerHTML = `
    <button type="button" class="se-tier-picker-btn" data-tier="picker" aria-haspopup="listbox">
      <span>Model</span>
      <b data-tier="mode-label">Standard</b>
      <i aria-hidden="true">▾</i>
    </button>
    <div class="se-tier-menu" data-tier="menu" hidden></div>
  `;
  modeCluster.appendChild(deepResearchBtn);
  modeCluster.appendChild(tools);

  const composerForm = composer.querySelector(".se-composer");
  composerForm.insertBefore(modeCluster, composerForm.querySelector('button[type="submit"]'));

  let ragMenu = null;
  let ragModeLabel = null;
  if (showRagPicker) {
    const ragPicker = document.createElement("div");
    ragPicker.className = "se-tier-picker se-rag-picker";
    ragPicker.innerHTML = `
      <button type="button" class="se-tier-picker-btn" data-rag="picker" aria-haspopup="listbox">
        <span>RAG</span>
        <b data-rag="mode-label">Mode</b>
        <i aria-hidden="true">▾</i>
      </button>
      <div class="se-tier-menu" data-rag="menu" hidden></div>
    `;
    composerForm.insertBefore(ragPicker, modeCluster);
    ragMenu = ragPicker.querySelector("[data-rag='menu']");
    ragModeLabel = ragPicker.querySelector("[data-rag='mode-label']");
    ragPicker.querySelector("[data-rag='picker']").addEventListener("click", () => {
      if (!ragMenu) return;
      menu.hidden = true;
      ragMenu.hidden = !ragMenu.hidden;
    });
    ragMenu.addEventListener("click", (event) => {
      const btn = event.target.closest("[data-rag-mode]");
      if (!btn) return;
      ragUiMode = RAG_MODES.some((m) => m.id === btn.dataset.ragMode) ? btn.dataset.ragMode : "milvus";
      ragMenu.hidden = true;
      try {
        localStorage.setItem(RAG_STORAGE_KEY, ragUiMode);
      } catch {
        /* ignore */
      }
      console.info("[Rochester RAG] UI mode switched", {
        uiMode: ragUiMode,
        apiMode: ragModeApiValue(),
        label: (RAG_MODES.find((m) => m.id === ragUiMode) || RAG_MODES[0]).label,
      });
      render();
    });
  }

  const footNote = composer.querySelector(".se-foot");

  const pricing = document.createElement("div");
  pricing.className = "se-modal se-tier-pricing";
  pricing.hidden = true;
  pricing.innerHTML = `
    <div class="se-tier-pricing-panel" role="dialog" aria-modal="true" aria-labelledby="se-plan-title">
      <button type="button" class="se-tier-x" data-tier="close-pricing" aria-label="Close">✕</button>
      <h2 id="se-plan-title">Choose your plan</h2>
      <p class="se-tier-lead">Standard is free. Pro adds deeper search. Max unlocks Deep Search.</p>
      <div class="se-tier-grid" data-tier="cards"></div>
      <p class="se-tier-note" data-tier="note"></p>
    </div>
  `;
  app.appendChild(pricing);

  const authModal = document.createElement("div");
  authModal.className = "se-modal se-tier-auth";
  authModal.hidden = true;
  authModal.innerHTML = `
    <div class="se-tier-auth-card" role="dialog" aria-modal="true" aria-labelledby="se-auth-title">
      <button type="button" class="se-tier-x" data-tier="close-auth" aria-label="Close">✕</button>
      <div class="se-auth-badge" aria-hidden="true">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>
      </div>
      <h2 id="se-auth-title">Welcome Back</h2>
      <p class="se-auth-sub" data-tier="auth-sub"></p>
      <div class="se-tier-switch" role="tablist">
        <button type="button" role="tab" data-tier="view" data-view="signup">Sign Up</button>
        <button type="button" role="tab" data-tier="view" data-view="login" class="on">Sign In</button>
      </div>
      <form data-tier="auth-form" novalidate>
        <div class="se-tier-names" data-tier="names" hidden>
          <div class="se-auth-field">
            <label for="se-auth-first">First Name</label>
            <input id="se-auth-first" name="firstName" placeholder="First name" autocomplete="given-name" />
          </div>
          <div class="se-auth-field">
            <label for="se-auth-last">Last Name</label>
            <input id="se-auth-last" name="lastName" placeholder="Last name" autocomplete="family-name" />
          </div>
        </div>
        <div class="se-auth-field">
          <label for="se-auth-email">Email Address</label>
          <input id="se-auth-email" name="email" type="email" placeholder="you@company.com" autocomplete="username" required />
        </div>
        <div class="se-auth-field">
          <label for="se-auth-password">Password</label>
          <input id="se-auth-password" name="password" type="password" placeholder="••••••••" autocomplete="current-password" required />
        </div>
        <p class="se-tier-error" data-tier="form-error" role="alert"></p>
        <button type="submit" class="se-tier-cta upgrade" data-tier="auth-submit">Sign In &amp; Continue</button>
      </form>
      <p class="se-auth-alt" data-tier="auth-alt"></p>
      <p class="se-auth-demo">Demo mode — no payment required.</p>
    </div>
  `;
  app.appendChild(authModal);

  const menu = tools.querySelector("[data-tier='menu']");
  const modeLabel = tools.querySelector("[data-tier='mode-label']");
  const upgradeBtn = foot.querySelector("[data-tier='upgrade']");
  const account = foot.querySelector("[data-tier='account']");
  const cardsEl = pricing.querySelector("[data-tier='cards']");
  const noteEl = pricing.querySelector("[data-tier='note']");
  const siteLogin = document.getElementById("site-login");

  function initials() {
    const a = auth.firstName.trim();
    const b = auth.lastName.trim();
    if (a && b) return `${a[0]}${b[0]}`.toUpperCase();
    if (a.length >= 2) return a.slice(0, 2).toUpperCase();
    if (auth.email) return auth.email.slice(0, 2).toUpperCase();
    return "U";
  }

  function displayName() {
    const name = [auth.firstName, auth.lastName].filter(Boolean).join(" ").trim();
    if (name) return name;
    if (auth.email.includes("@")) return auth.email.split("@")[0];
    return "User";
  }

  function render() {
    const mode = MODES.find((item) => item.id === searchMode) || MODES[0];
    modeLabel.textContent = mode.label;
    if (showRagPicker && ragModeLabel && ragMenu) {
      const rag = RAG_MODES.find((item) => item.id === ragUiMode) || RAG_MODES[0];
      ragModeLabel.textContent = rag.short;
      ragMenu.innerHTML = `<div class="se-tier-menu-head">Retrieval backend</div>${RAG_MODES.map((item) => {
        const selected = item.id === ragUiMode;
        return `<button type="button" class="se-tier-option${selected ? " active" : ""}" data-rag-mode="${item.id}">
          <span><b>${item.label}</b><small>${item.subtitle}</small></span>
          <i>${selected ? "✓" : ""}</i>
        </button>`;
      }).join("")}`;
    }
    const deepLocked = !canAccess("agent", auth.plan);
    deepResearchBtn.classList.toggle("active", deepResearchEnabled);
    deepResearchBtn.classList.toggle("locked", deepLocked);
    deepResearchBtn.setAttribute("aria-pressed", deepResearchEnabled ? "true" : "false");
    deepResearchBtn.title = deepLocked
      ? "Deep Research uses the Max agent API — upgrade to enable"
      : "Run queries with Max Deep Search (Agent API)";
    deepResearchBtn.textContent = deepLocked ? "🔒 Deep Research" : "Deep Research";
    if (footNote) {
      footNote.textContent = deepResearchEnabled
        ? "Deep search activated"
        : `${mode.label} — ${mode.subtitle}`;
    }
    menu.innerHTML = `<div class="se-tier-menu-head">Choose search mode</div>${MODES.map((item) => {
      const locked = !canAccess(item.id, auth.plan);
      const selected = item.id === searchMode;
      return `<button type="button" class="se-tier-option${selected ? " active" : ""}" data-mode="${item.id}">
        <span><b>${item.label}</b><small>${item.subtitle}</small></span>
        <i>${locked ? "🔒" : selected ? "✓" : ""}</i>
      </button>`;
    }).join("")}`;

    if (auth.plan === "max") upgradeBtn.textContent = "✦ Manage plan";
    else if (auth.plan === "pro") upgradeBtn.textContent = "✦ Upgrade to Max";
    else upgradeBtn.textContent = "✦ Upgrade plan";

    if (auth.token) {
      account.innerHTML = `
        <div class="se-tier-user">
          <span class="se-tier-avatar">${escapeHtml(initials())}</span>
          <div><b>${escapeHtml(displayName())}</b><small>${planLabel(auth.plan)}</small></div>
          <button type="button" data-tier="signout">Sign out</button>
        </div>`;
    } else {
      account.innerHTML = `<button type="button" class="se-tier-signin" data-tier="signin">Sign in</button>`;
    }

    cardsEl.innerHTML = CARDS.map((card) => {
      const action = cardAction(card.key);
      const busy = upgrading === card.key;
      const disabled = action === "current" || action === "included" || (upgrading && upgrading !== card.key);
      return `<article class="se-tier-card${action === "current" ? " is-current" : ""}">
        <div>
          <h3>${card.title}</h3>
          <div class="se-tier-price"><strong>${card.price}</strong>${card.suffix ? `<span>${card.suffix}</span>` : ""}</div>
          <p>${card.tagline}</p>
        </div>
        <button type="button" class="se-tier-cta ${action}" data-plan="${card.key}" ${disabled ? "disabled" : ""}>
          ${busy ? "Upgrading…" : cardButtonLabel(action, card.key)}
        </button>
        <ul>${card.features.map((feature) => `<li><em>✓</em><span>${escapeHtml(feature)}</span></li>`).join("")}</ul>
      </article>`;
    }).join("");

    if (upgradeError) noteEl.textContent = upgradeError;
    else if (!auth.token) noteEl.textContent = "Sign in to upgrade. Demo mode — no payment required.";
    else if (auth.plan === "pro") noteEl.textContent = "You have Pro — Standard and Pro search are unlocked. Upgrade to Max for Deep Search.";
    else if (auth.plan === "max") noteEl.textContent = "You have Max — Standard, Pro, and Deep Search (Max) are all unlocked.";
    else noteEl.textContent = "Demo mode: upgrades apply instantly to your account for testing.";

    const names = authModal.querySelector("[data-tier='names']");
    names.hidden = authView !== "signup";
    authModal.querySelectorAll("[data-tier='view']").forEach((btn) => {
      btn.classList.toggle("on", btn.dataset.view === authView);
    });
    const signup = authView === "signup";
    authModal.querySelector("#se-auth-title").textContent = signup ? "Create an Account" : "Welcome Back";
    authModal.querySelector("[data-tier='auth-sub']").textContent = pendingPlan
      ? `Sign in or create an account to upgrade to ${planLabel(pendingPlan)}.`
      : signup
        ? `Create your ${companyName} account ${openTiers ? "to keep your chats and keep asking" : "to save your plan and unlock Pro and Max search"}.`
        : `Sign in to continue with ${companyName} search${openTiers ? "" : " and your plan"}.`;
    const submitBtn = authModal.querySelector("[data-tier='auth-submit']");
    submitBtn.disabled = authSubmitting;
    submitBtn.textContent = authSubmitting
      ? (signup ? "Creating account…" : "Signing in…")
      : (signup ? "Sign Up & Continue" : "Sign In & Continue");
    authModal.querySelector("[data-tier='auth-alt']").innerHTML = signup
      ? 'Already have an account? <button type="button" data-tier="view" data-view="login">Sign In</button>'
      : 'Don\'t have an account? <button type="button" data-tier="view" data-view="signup">Sign Up</button>';
    const passwordInput = authModal.querySelector("#se-auth-password");
    passwordInput.autocomplete = signup ? "new-password" : "current-password";
    authModal.querySelector("[data-tier='form-error']").textContent = formError;

    if (siteLogin) {
      siteLogin.textContent = auth.token ? (openTiers ? displayName() : planLabel(auth.plan)) : "Login";
      siteLogin.title = auth.token ? `Signed in as ${auth.email}` : "Sign in or create an account";
    }
    save();
  }

  function openPricing() {
    // No plans on this site: the pricing cards never open.
    if (openTiers) return;
    upgradeError = "";
    pricing.hidden = false;
    render();
  }

  function openAuth() {
    formError = "";
    authModal.hidden = false;
    render();
    setTimeout(() => {
      authModal.querySelector(authView === "signup" ? "#se-auth-first" : "#se-auth-email")?.focus();
    }, 60);
  }

  // data-guest-limit="100": guests (not signed in) get that many questions per
  // browser, then the sign-in modal — same rule as the Advanced Energy app.
  const guestLimit = Number(widget.dataset.guestLimit || 0);
  const GUEST_COUNT_KEY = `se_guest_questions_${clientId}`;
  function guestCount() {
    try {
      return Number(localStorage.getItem(GUEST_COUNT_KEY) || 0) || 0;
    } catch {
      return 0;
    }
  }

  window.__seBeforeSearch = function () {
    if (guestLimit > 0 && !auth.token) {
      const used = guestCount();
      if (used >= guestLimit) {
        formError = `You've used your ${guestLimit} free guest questions. Sign in or create an account to keep asking.`;
        authModal.hidden = false;
        render();
        return false;
      }
      try {
        localStorage.setItem(GUEST_COUNT_KEY, String(used + 1));
      } catch {
        /* storage blocked: no limit */
      }
    }
    if (canAccess(effectiveSearchMode(), auth.plan)) return true;
    openPricing();
    return false;
  };

  window.__seTierState = function () {
    return {
      mode: effectiveSearchMode(),
      ragMode: showRagPicker ? ragModeApiValue() : "",
      ragUiMode: showRagPicker ? ragUiMode : "",
      token: auth.token || "",
      email: auth.email || "",
      userId: auth.userId || "",
    };
  };

  window.__seRequestUpgrade = function () {
    openPricing();
  };

  window.__seOpenAuth = function () {
    window.__seWidgetOpen?.();
    openAuth();
  };

  window.__seCloseTierModal = function () {
    if (ragMenu && !ragMenu.hidden) {
      ragMenu.hidden = true;
      return true;
    }
    if (!menu.hidden) {
      menu.hidden = true;
      return true;
    }
    if (!authModal.hidden) {
      authModal.hidden = true;
      return true;
    }
    if (!pricing.hidden) {
      pricing.hidden = true;
      return true;
    }
    return false;
  };

  deepResearchBtn.addEventListener("click", () => {
    if (!canAccess("agent", auth.plan)) {
      openPricing();
      return;
    }
    deepResearchEnabled = !deepResearchEnabled;
    try {
      localStorage.setItem(DEEP_RESEARCH_KEY, deepResearchEnabled ? "1" : "0");
    } catch {
      /* ignore */
    }
    render();
  });

  tools.querySelector("[data-tier='picker']").addEventListener("click", () => {
    if (ragMenu) ragMenu.hidden = true;
    menu.hidden = !menu.hidden;
  });

  menu.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-mode]");
    if (!btn) return;
    const next = normalizeMode(btn.dataset.mode);
    menu.hidden = true;
    if (!canAccess(next, auth.plan)) {
      openPricing();
      return;
    }
    searchMode = next;
    render();
  });

  document.addEventListener("click", (event) => {
    if (!event.target.closest("[data-tier='picker-wrap']")) menu.hidden = true;
    if (ragMenu && !event.target.closest(".se-rag-picker")) ragMenu.hidden = true;
  });

  upgradeBtn.addEventListener("click", () => {
    window.__seWidgetOpen?.();
    openPricing();
  });

  foot.addEventListener("click", (event) => {
    if (event.target.closest("[data-tier='signin']")) openAuth();
    if (event.target.closest("[data-tier='signout']")) {
      auth = {
        token: "",
        email: "",
        userId: "",
        firstName: "",
        lastName: "",
        plan: "free",
        mode: "standard",
      };
      searchMode = "standard";
      pendingPlan = null;
      save();
      window.dispatchEvent(new CustomEvent("se-auth-changed", { detail: { signedOut: true } }));
      render();
    }
  });

  pricing.addEventListener("click", (event) => {
    if (event.target === pricing || event.target.closest("[data-tier='close-pricing']")) {
      pricing.hidden = true;
      return;
    }
    const btn = event.target.closest("[data-plan]");
    if (!btn || btn.disabled) return;
    const key = btn.dataset.plan;
    const action = cardAction(key);
    if (action === "signin") {
      pendingPlan = key === "free" ? null : key;
      openAuth();
      return;
    }
    if (action === "upgrade") upgrade(key);
  });

  authModal.addEventListener("click", (event) => {
    if (event.target === authModal || event.target.closest("[data-tier='close-auth']")) {
      authModal.hidden = true;
      pendingPlan = null;
    }
  });

  authModal.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-tier='view']");
    if (!btn || authSubmitting) return;
    authView = btn.dataset.view;
    formError = "";
    render();
    authModal.querySelector(authView === "signup" ? "#se-auth-first" : "#se-auth-email")?.focus();
  });

  async function upgrade(planKey) {
    if (!auth.token) {
      pendingPlan = planKey;
      openAuth();
      return;
    }
    upgrading = planKey;
    upgradeError = "";
    render();
    try {
      const res = await fetch(apiPath("/api/billing/demo-upgrade"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ plan: planKey }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Upgrade failed");
      if (data.token) auth.token = data.token;
      const user = data.user || {};
      auth.plan = normalizePlan(user.plan || planKey);
      auth.email = user.email || auth.email;
      auth.firstName = user.firstName || auth.firstName;
      auth.lastName = user.lastName || auth.lastName;
      searchMode = auth.plan === "max" ? "agent" : "pro";
      pendingPlan = null;
      pricing.hidden = true;
    } catch (err) {
      upgradeError = err.message || "Upgrade failed";
    } finally {
      upgrading = null;
      render();
    }
  }

  authModal.querySelector("[data-tier='auth-form']").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const email = form.email.value.trim();
    const password = form.password.value;
    const firstName = form.firstName.value.trim();
    const lastName = form.lastName.value.trim();
    if (authView === "signup" && (!firstName || !lastName)) {
      formError = "First name and last name are required.";
      render();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      formError = "Enter a valid email address.";
      render();
      return;
    }
    if (!password || (authView === "signup" && password.length < 4)) {
      formError = authView === "signup" ? "Password must be at least 4 characters." : "Enter your password.";
      render();
      return;
    }
    formError = "";
    authSubmitting = true;
    render();
    try {
      const path = authView === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const body =
        authView === "signup"
          ? { email, password, firstName, lastName, client_id: clientId }
          : { email, password, client_id: clientId };
      const authUrl = apiPath(path);
      let res;
      try {
        res = await fetch(authUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch (netErr) {
        throw new Error(
          "Could not reach the sign-in server. Open Rochester from http://localhost:3001/company-sites/rocelec.html and ensure npm start is running on port 3001."
        );
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data.error || "Sign in failed";
        if (/invalid email or password/i.test(msg) && !authUrl.startsWith("/")) {
          throw new Error(
            `${msg} (Request went to ${new URL(authUrl).origin} — use localhost:3001 or :5174 with the local backend running.)`
          );
        }
        throw new Error(msg);
      }
      const user = data.user || {};
      auth.token = data.token || "";
      auth.email = user.email || email;
      auth.userId = user.id || auth.userId || "";
      auth.firstName = user.firstName || firstName;
      auth.lastName = user.lastName || lastName;
      auth.plan = normalizePlan(user.plan);
      authSubmitting = false;
      authModal.hidden = true;
      window.dispatchEvent(new CustomEvent("se-auth-changed"));
      form.reset();
      render();
      if (pendingPlan && pendingPlan !== "free") await upgrade(pendingPlan);
    } catch (err) {
      authSubmitting = false;
      formError = err.message || "Sign in failed";
      render();
    }
  });

  if (siteLogin) {
    siteLogin.addEventListener("click", () => {
      window.__seWidgetOpen?.();
      if (auth.token) openPricing();
      else openAuth();
    });
  }

  async function refreshProfile() {
    if (!auth.token) return;
    try {
      // client_id: sites with their own accounts reject tokens from other sites (401 → signed out).
      const res = await fetch(`${apiPath("/api/auth/me")}?client_id=${encodeURIComponent(clientId)}`, {
        headers: { Authorization: `Bearer ${auth.token}` },
      });
      if (res.status === 401) {
        auth = {
        token: "",
        email: "",
        userId: "",
        firstName: "",
        lastName: "",
        plan: "free",
        mode: "standard",
      };
        searchMode = "standard";
        save();
        // Expired / other-site token: NOT a user sign-out, so the widget keeps
        // this device's threads; they show (and sync) again at the next sign-in.
        window.dispatchEvent(new CustomEvent("se-auth-changed", { detail: { signedOut: true, expired: true } }));
        render();
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      const user = data.user || {};
      auth.plan = normalizePlan(user.plan);
      auth.email = user.email || auth.email;
      auth.userId = user.id || auth.userId || "";
      auth.firstName = user.firstName || auth.firstName;
      auth.lastName = user.lastName || auth.lastName;
      if (!canAccess(searchMode, auth.plan)) searchMode = "standard";
      save();
      window.dispatchEvent(new CustomEvent("se-auth-changed"));
      render();
    } catch {
      /* keep the saved demo session */
    }
  }

  function notifyWidgetAuthReady() {
    if (auth.token) {
      window.dispatchEvent(new CustomEvent("se-auth-changed"));
    }
  }

  render();
  notifyWidgetAuthReady();
  refreshProfile();
})();

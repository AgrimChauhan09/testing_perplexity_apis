/**
 * LLM Usage & Cost dashboard — shared by the Advanced Energy admin portal
 * (React, src/components/admin) and the company-site admin portal (Rochester).
 *
 *   const ud = window.UsageDashboard.mount(containerEl, {
 *     apiOrigin: "",            // "" = same origin
 *     token: "<admin JWT>",
 *     brand: "Rochester Electronics",
 *     onUnauthorized: () => {},
 *   });
 *   ud.destroy();
 *
 * Data: /api/admin/usage/* (server/usage/usageRoutes.js). No dependencies;
 * charts are inline SVG.
 */
(function () {
  if (window.UsageDashboard) return;

  // Fixed order of the validated categorical palette: OpenAI, Perplexity, Serper.
  // Anything else (Groq, OpenRouter — not used in the current tiers) is "other" gray.
  const PROVIDER_COLORS = { openai: "#3987e5", perplexity: "#d95926", serper: "#199e70" };
  const PURPOSE_LABEL = {
    query_rewrite: "Query rewrite",
    intent: "Intent check",
    answer: "Answer (synthesis)",
    web_search: "Web search",
    deep_research: "Deep research",
    orchestrator: "Orchestrator",
    embedding: "Embedding",
    helper: "Helper call",
  };
  /** Older rows have no `purpose`; infer it the same way the server does. */
  const purposeOf = (r) =>
    r.purpose || (r.endpoint === "search" ? "web_search" : r.endpoint === "agent" ? "deep_research" : r.stream ? "answer" : "helper");
  const OTHER_COLOR = "#8b93a1";
  const INPUT_COLOR = "#9085e9";
  const OUTPUT_COLOR = "#c98500";
  const TOTAL_COLOR = "#7c8db5";
  const PROVIDER_LABEL = { openai: "OpenAI", perplexity: "Perplexity", serper: "Serper", groq: "Groq", openrouter: "OpenRouter" };
  const DAY = 86400000;

  const CSS = `
.ud-root{--ud-bg:#090d16;--ud-card:#111827;--ud-card2:#1a2332;--ud-line:rgba(255,255,255,.08);--ud-grid:rgba(255,255,255,.06);--ud-t1:#f3f4f6;--ud-t2:#c3c7cf;--ud-t3:#8b93a1;--ud-accent:#fe5000;color:var(--ud-t2);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:13px;background:var(--ud-bg)}
.ud-root *{box-sizing:border-box}
.ud-head{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap;margin-bottom:18px}
.ud-head h2{margin:0;font-size:20px;color:var(--ud-t1);font-weight:700}
.ud-head p{margin:4px 0 0;color:var(--ud-t3);font-size:12px}
.ud-backend{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--ud-t3);border:1px solid var(--ud-line);border-radius:999px;padding:3px 9px}
.ud-backend i{width:7px;height:7px;border-radius:50%;background:#22c55e;display:inline-block}
.ud-backend.mem i{background:#f59e0b}
.ud-filters{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end;background:var(--ud-card);border:1px solid var(--ud-line);border-radius:12px;padding:12px 14px;margin-bottom:16px}
.ud-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.ud-field label{font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--ud-t3)}
.ud-field select,.ud-field input{background:#1f2937;color:var(--ud-t1);border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:7px 9px;font-size:12px;max-width:220px;outline:none}
.ud-field select:focus,.ud-field input:focus{border-color:var(--ud-accent)}
.ud-convsearch{display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;margin:4px 0 12px}
.ud-convsearch .ud-field{flex:1 1 320px}.ud-convsearch .ud-field input{max-width:none;width:100%;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.ud-convsearch-hint{font-size:12px;padding-bottom:8px}
.ud-seg{display:inline-flex;background:#1f2937;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:2px}
.ud-seg button{background:transparent;border:0;color:var(--ud-t3);padding:5px 10px;border-radius:5px;font-size:12px;font-weight:600;cursor:pointer}
.ud-seg button.on{background:var(--ud-accent);color:#fff}
.ud-btn{background:rgba(255,255,255,.08);color:var(--ud-t1);border:1px solid rgba(255,255,255,.15);padding:7px 12px;border-radius:7px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}
.ud-btn:hover{border-color:var(--ud-accent)}
.ud-btn.primary{background:var(--ud-accent);border-color:var(--ud-accent);color:#fff}
.ud-spacer{flex:1}
.ud-tabs{display:flex;gap:4px;border-bottom:1px solid var(--ud-line);margin-bottom:16px;overflow-x:auto}
.ud-tabs button{background:transparent;border:0;border-bottom:2px solid transparent;color:var(--ud-t3);padding:10px 14px;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap}
.ud-tabs button.on{color:var(--ud-t1);border-bottom-color:var(--ud-accent)}
.ud-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin-bottom:16px}
.ud-card{background:var(--ud-card);border:1px solid var(--ud-line);border-radius:12px;padding:14px 16px;min-width:0}
.ud-card .k{font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--ud-t3);display:flex;align-items:center;gap:6px}
.ud-card .k i{width:8px;height:8px;border-radius:2px;display:inline-block}
.ud-card .v{font-size:22px;font-weight:800;color:var(--ud-t1);margin-top:6px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ud-card .s{font-size:11px;color:var(--ud-t3);margin-top:4px}
.ud-periods{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:16px}
.ud-period{background:var(--ud-card2);border:1px solid var(--ud-line);border-radius:12px;padding:12px 16px;display:flex;justify-content:space-between;align-items:baseline;gap:10px}
.ud-period .k{font-size:12px;color:var(--ud-t3);font-weight:600}
.ud-period .v{font-size:18px;color:var(--ud-t1);font-weight:800;font-variant-numeric:tabular-nums}
.ud-period .s{font-size:11px;color:var(--ud-t3)}
.ud-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:14px;margin-bottom:16px}
.ud-panel{background:var(--ud-card);border:1px solid var(--ud-line);border-radius:12px;padding:14px 16px;min-width:0;position:relative}
.ud-panel h3{margin:0 0 2px;font-size:14px;color:var(--ud-t1);font-weight:700}
.ud-panel .sub{font-size:11px;color:var(--ud-t3);margin-bottom:10px}
.ud-legend{display:flex;flex-wrap:wrap;gap:12px;margin:0 0 8px;font-size:11px;color:var(--ud-t2)}
.ud-legend span{display:inline-flex;align-items:center;gap:6px}
.ud-legend i{width:10px;height:10px;border-radius:2px;display:inline-block}
.ud-legend i.line{height:2px;width:14px;border-radius:1px}
.ud-svg{width:100%;height:auto;display:block;overflow:visible}
.ud-svg text{fill:var(--ud-t3);font-size:10px;font-family:inherit}
.ud-svg .lbl{fill:var(--ud-t2);font-size:11px}
.ud-svg .val{fill:var(--ud-t1);font-size:11px;font-weight:600}
.ud-tip{position:absolute;pointer-events:none;background:#0b1220;border:1px solid rgba(255,255,255,.18);border-radius:8px;padding:8px 10px;font-size:11px;color:var(--ud-t1);box-shadow:0 8px 24px rgba(0,0,0,.45);z-index:5;min-width:140px;display:none}
.ud-tip b{display:block;margin-bottom:4px;font-size:11px}
.ud-tip div{display:flex;justify-content:space-between;gap:14px;color:var(--ud-t2)}
.ud-tip div span:last-child{color:var(--ud-t1);font-variant-numeric:tabular-nums}
.ud-tip i{width:8px;height:8px;border-radius:2px;display:inline-block;margin-right:6px}
.ud-empty{padding:28px;text-align:center;color:var(--ud-t3)}
.ud-tablewrap{overflow-x:auto}
.ud-table{width:100%;border-collapse:collapse;font-size:12px}
.ud-table th{background:var(--ud-card2);color:var(--ud-t3);font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;text-align:left;padding:9px 12px;border-bottom:1px solid var(--ud-line);white-space:nowrap}
.ud-table th.sortable{cursor:pointer}
.ud-table th.num,.ud-table td.num{text-align:right;font-variant-numeric:tabular-nums}
.ud-table td{padding:9px 12px;border-bottom:1px solid rgba(255,255,255,.05);color:var(--ud-t2);vertical-align:top}
.ud-table tr.click{cursor:pointer}
.ud-table tr.click:hover td{background:rgba(255,255,255,.03)}
.ud-table .strong{color:var(--ud-t1);font-weight:600}
.ud-table td.strong{white-space:nowrap}
.ud-table .muted{color:var(--ud-t3);font-size:11px}
.ud-q{max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ud-id{display:flex;align-items:center;gap:4px;max-width:340px}.ud-id>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ud-copy{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--ud-t3);cursor:pointer}
.ud-copy:hover,.ud-copy:focus-visible{color:var(--ud-t1);background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.15);outline:none}
.ud-copy.done{color:#34d399}
.ud-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid var(--ud-line);color:var(--ud-t2);white-space:nowrap}
.ud-pill i{width:7px;height:7px;border-radius:2px;display:inline-block}
.ud-status{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:700}
.ud-status.ok{color:#34d399}
.ud-status.err{color:#f87171}
.ud-status.est{color:#fbbf24}
.ud-pager{display:flex;justify-content:space-between;align-items:center;padding:10px 4px 0;color:var(--ud-t3);font-size:12px;gap:10px;flex-wrap:wrap}
.ud-split{display:flex;height:10px;border-radius:5px;overflow:hidden;gap:2px;margin:6px 0 4px;background:transparent}
.ud-split span{display:block;height:100%}
.ud-overlay{position:fixed;inset:0;background:rgba(0,0,0,.7);display:flex;justify-content:flex-end;z-index:100002}
.ud-drawer{width:min(980px,100%);height:100%;overflow:auto;background:var(--ud-bg);border-left:1px solid rgba(255,255,255,.12);padding:20px 22px}
.ud-drawer-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px}
.ud-drawer-head h3{margin:0;color:var(--ud-t1);font-size:17px;word-break:break-all}
.ud-drawer-head p{margin:4px 0 0;color:var(--ud-t3);font-size:12px}
.ud-turn{background:var(--ud-card);border:1px solid var(--ud-line);border-radius:10px;padding:12px 14px;margin-bottom:10px}
.ud-turn .q{color:var(--ud-t1);font-weight:600;margin-bottom:6px}
.ud-turn .meta{display:flex;flex-wrap:wrap;gap:12px;color:var(--ud-t3);font-size:11px;margin-bottom:8px}
.ud-note{font-size:11px;color:var(--ud-t3);margin-top:8px;line-height:1.5}
.ud-err{background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.3);color:#fca5a5;padding:10px 12px;border-radius:8px;margin-bottom:12px}
.ud-loading{opacity:.55;pointer-events:none}
@media (max-width:640px){.ud-grid{grid-template-columns:1fr}.ud-field select,.ud-field input{max-width:none}.ud-filters .ud-field{flex:1 1 140px}}
`;

  function injectCss() {
    if (document.getElementById("ud-style")) return;
    const style = document.createElement("style");
    style.id = "ud-style";
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  const COPY_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  /** Conversation ID with a copy button; clicks are handled by one delegated listener. */
  const idWithCopy = (id, cls = "muted") =>
    `<div class="ud-id ${cls}"><span title="${esc(id)}">${esc(id)}</span><button type="button" class="ud-copy" data-copy="${esc(id)}" title="Copy conversation ID" aria-label="Copy conversation ID ${esc(id)}">${COPY_ICON}</button></div>`;
  const esc = (t) =>
    String(t == null ? "" : t)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  function fmtNum(n) {
    n = Number(n) || 0;
    const a = Math.abs(n);
    if (a >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
    if (a >= 1e4) return `${(n / 1e3).toFixed(1)}K`;
    return Math.round(n).toLocaleString("en-US");
  }
  const fmtInt = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");
  const fmtMs = (ms) => {
    ms = Number(ms) || 0;
    return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
  };
  const fmtTime = (ts) =>
    ts ? new Date(ts).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
  const providerColor = (p) => PROVIDER_COLORS[p] || OTHER_COLOR;
  const providerName = (p) => PROVIDER_LABEL[p] || p || "—";
  const toDateInput = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const fromDateInput = (v, endOfDay) => {
    const [y, m, d] = String(v).split("-").map(Number);
    if (!y) return 0;
    return endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999).getTime() : new Date(y, m - 1, d).getTime();
  };
  const bucketLabel = (b, g) => {
    if (g === "month") {
      const [y, m] = b.split("-").map(Number);
      return new Date(y, m - 1, 1).toLocaleDateString("en-IN", { month: "short", year: "2-digit" });
    }
    const [y, m, d] = b.split("-").map(Number);
    const s = new Date(y, m - 1, d).toLocaleDateString("en-IN", { day: "2-digit", month: "short" });
    return g === "week" ? `wk ${s}` : s;
  };

  /* ---------------- charts ---------------- */

  function niceMax(v) {
    if (v <= 0) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / p;
    const n = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
    return n * p;
  }

  function tipHtml(title, rows) {
    return `<b>${esc(title)}</b>${rows
      .map((r) => `<div><span>${r.color ? `<i style="background:${r.color}"></i>` : ""}${esc(r.label)}</span><span>${esc(r.value)}</span></div>`)
      .join("")}`;
  }

  function attachTip(panel, svg, items, xToIndex) {
    const tip = document.createElement("div");
    tip.className = "ud-tip";
    panel.appendChild(tip);
    const move = (ev) => {
      const rect = svg.getBoundingClientRect();
      const vb = svg.viewBox.baseVal;
      const x = ((ev.clientX - rect.left) / rect.width) * vb.width;
      const i = xToIndex(x);
      const guide = svg.querySelector(".ud-guide");
      if (i < 0 || i >= items.length) {
        tip.style.display = "none";
        if (guide) guide.setAttribute("opacity", "0");
        svg.querySelectorAll("[data-i]").forEach((el) => el.removeAttribute("opacity"));
        return;
      }
      tip.innerHTML = items[i].html;
      tip.style.display = "block";
      const pr = panel.getBoundingClientRect();
      let left = ev.clientX - pr.left + 14;
      if (left + tip.offsetWidth > pr.width - 6) left = ev.clientX - pr.left - tip.offsetWidth - 14;
      tip.style.left = `${Math.max(6, left)}px`;
      tip.style.top = `${Math.max(6, ev.clientY - pr.top - tip.offsetHeight / 2)}px`;
      if (guide && items[i].x != null) {
        guide.setAttribute("x1", items[i].x);
        guide.setAttribute("x2", items[i].x);
        guide.setAttribute("opacity", "1");
      }
      svg.querySelectorAll("[data-i]").forEach((el) => {
        if (Number(el.getAttribute("data-i")) === i) el.removeAttribute("opacity");
        else el.setAttribute("opacity", "0.45");
      });
    };
    svg.addEventListener("pointermove", move);
    svg.addEventListener("pointerleave", () => {
      tip.style.display = "none";
      const guide = svg.querySelector(".ud-guide");
      if (guide) guide.setAttribute("opacity", "0");
      svg.querySelectorAll("[data-i]").forEach((el) => el.removeAttribute("opacity"));
    });
  }

  /** Columns over time; `stacks` = [{key,label,color,get(row)}]. Bottom-anchored, 2px gaps. */
  /** Draw at the panel's real pixel width so axis text stays legible (no viewBox scaling). */
  const panelWidth = (panel) => Math.max(300, Math.floor((panel.clientWidth || 640) - 32));

  function columnChart(panel, rows, stacks, { fmt, granularity, ariaLabel }) {
    const W = panelWidth(panel);
    const H = 230;
    const m = { l: 52, r: 8, t: 10, b: 26 };
    const iw = W - m.l - m.r;
    const ih = H - m.t - m.b;
    const totals = rows.map((r) => stacks.reduce((s, st) => s + (st.get(r) || 0), 0));
    const max = niceMax(Math.max(0, ...totals));
    const n = Math.max(1, rows.length);
    const slot = iw / n;
    const bw = Math.max(2, Math.min(28, slot * 0.66));
    const y = (v) => m.t + ih - (v / max) * ih;
    let g = "";
    for (let k = 0; k <= 4; k++) {
      const v = (max / 4) * k;
      g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--ud-grid)"/>`;
      g += `<text x="${m.l - 6}" y="${y(v) + 3}" text-anchor="end">${esc(fmt(v))}</text>`;
    }
    const step = Math.ceil(n / Math.max(3, Math.floor(iw / 70)));
    let bars = "";
    const items = [];
    rows.forEach((r, i) => {
      const cx = m.l + slot * i + slot / 2;
      let base = 0;
      const segs = stacks.map((st) => ({ st, v: st.get(r) || 0 })).filter((s) => s.v > 0);
      segs.forEach((s, si) => {
        const y0 = y(base);
        const y1 = y(base + s.v);
        const top = si === segs.length - 1;
        const h = Math.max(0, y0 - y1 - (si > 0 ? 2 : 0));
        if (h > 0) {
          const x = cx - bw / 2;
          const rad = top ? Math.min(4, bw / 2, h) : 0;
          const yy = y1;
          const yb = yy + h;
          bars += rad
            ? `<path data-i="${i}" fill="${s.st.color}" d="M${x},${yb} L${x},${yy + rad} Q${x},${yy} ${x + rad},${yy} L${x + bw - rad},${yy} Q${x + bw},${yy} ${x + bw},${yy + rad} L${x + bw},${yb} Z"/>`
            : `<rect data-i="${i}" x="${x}" y="${yy}" width="${bw}" height="${h}" fill="${s.st.color}"/>`;
        }
        base += s.v;
      });
      if (i % step === 0) g += `<text x="${cx}" y="${H - 8}" text-anchor="middle">${esc(bucketLabel(r.bucket, granularity))}</text>`;
      items.push({
        x: cx,
        html: tipHtml(bucketLabel(r.bucket, granularity), [
          ...stacks.map((st) => ({ label: st.label, value: fmt(st.get(r) || 0), color: st.color })),
          ...(stacks.length > 1 ? [{ label: "Total", value: fmt(totals[i]) }] : []),
        ]),
      });
    });
    g += `<line x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}" stroke="rgba(255,255,255,.18)"/>`;
    const wrap = document.createElement("div");
    wrap.innerHTML = `<svg class="ud-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}">${g}${bars}<rect x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/></svg>`;
    const svg = wrap.firstChild;
    panel.appendChild(svg);
    attachTip(panel, svg, items, (x) => Math.floor((x - m.l) / slot));
  }

  /** Lines over time with crosshair; `lines` = [{label,color,get(row)}]. */
  function lineChart(panel, rows, lines, { fmt, granularity, ariaLabel }) {
    const W = panelWidth(panel);
    const H = 230;
    const m = { l: 52, r: 12, t: 10, b: 26 };
    const iw = W - m.l - m.r;
    const ih = H - m.t - m.b;
    const max = niceMax(Math.max(0, ...rows.flatMap((r) => lines.map((l) => l.get(r) || 0))));
    const n = rows.length;
    const x = (i) => (n <= 1 ? m.l + iw / 2 : m.l + (iw * i) / (n - 1));
    const y = (v) => m.t + ih - (v / max) * ih;
    let g = "";
    for (let k = 0; k <= 4; k++) {
      const v = (max / 4) * k;
      g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--ud-grid)"/>`;
      g += `<text x="${m.l - 6}" y="${y(v) + 3}" text-anchor="end">${esc(fmt(v))}</text>`;
    }
    const step = Math.ceil(n / Math.max(3, Math.floor(iw / 70)));
    rows.forEach((r, i) => {
      if (i % step === 0) g += `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${esc(bucketLabel(r.bucket, granularity))}</text>`;
    });
    g += `<line x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}" stroke="rgba(255,255,255,.18)"/>`;
    g += `<line class="ud-guide" y1="${m.t}" y2="${m.t + ih}" x1="0" x2="0" stroke="rgba(255,255,255,.35)" stroke-dasharray="3 3" opacity="0"/>`;
    let paths = "";
    for (const l of lines) {
      const pts = rows.map((r, i) => `${x(i)},${y(l.get(r) || 0)}`);
      paths += `<polyline fill="none" stroke="${l.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(" ")}"/>`;
      if (n <= 14) rows.forEach((r, i) => (paths += `<circle cx="${x(i)}" cy="${y(l.get(r) || 0)}" r="3" fill="${l.color}" stroke="var(--ud-card)" stroke-width="2"/>`));
    }
    const items = rows.map((r, i) => ({
      x: x(i),
      html: tipHtml(bucketLabel(r.bucket, granularity), lines.map((l) => ({ label: l.label, value: fmt(l.get(r) || 0), color: l.color }))),
    }));
    const wrap = document.createElement("div");
    wrap.innerHTML = `<svg class="ud-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}">${g}${paths}<rect x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/></svg>`;
    const svg = wrap.firstChild;
    panel.appendChild(svg);
    attachTip(panel, svg, items, (px) => (n <= 1 ? 0 : Math.round(((px - m.l) / iw) * (n - 1))));
  }

  /** Horizontal bars, one per provider, value labels at the bar end. */
  function hbarChart(panel, rows, { fmt, detail, ariaLabel }) {
    const W = panelWidth(panel);
    const rowH = 34;
    const m = { l: 100, r: 120, t: 4, b: 4 };
    const H = m.t + m.b + rowH * Math.max(1, rows.length);
    const iw = W - m.l - m.r;
    const max = niceMax(Math.max(0, ...rows.map((r) => r.value)));
    let g = "";
    const items = [];
    rows.forEach((r, i) => {
      const yy = m.t + i * rowH + 7;
      const w = Math.max(r.value > 0 ? 2 : 0, (r.value / max) * iw);
      const h = rowH - 14;
      const rad = Math.min(4, w / 2, h / 2);
      g += `<text class="lbl" x="${m.l - 10}" y="${yy + h / 2 + 4}" text-anchor="end">${esc(r.label)}</text>`;
      g += `<line x1="${m.l}" x2="${m.l}" y1="${yy - 4}" y2="${yy + h + 4}" stroke="rgba(255,255,255,.18)"/>`;
      if (w > 0)
        g += `<path data-i="${i}" fill="${r.color}" d="M${m.l},${yy} L${m.l + w - rad},${yy} Q${m.l + w},${yy} ${m.l + w},${yy + rad} L${m.l + w},${yy + h - rad} Q${m.l + w},${yy + h} ${m.l + w - rad},${yy + h} L${m.l},${yy + h} Z"/>`;
      g += `<text class="val" x="${m.l + w + 8}" y="${yy + h / 2 + 4}">${esc(fmt(r.value))}</text>`;
      items.push({ html: tipHtml(r.label, detail ? detail(r) : [{ label: "Value", value: fmt(r.value) }]) });
    });
    const wrap = document.createElement("div");
    wrap.innerHTML = `<svg class="ud-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel)}">${g}</svg>`;
    const svg = wrap.firstChild;
    panel.appendChild(svg);
    const tip = document.createElement("div");
    tip.className = "ud-tip";
    panel.appendChild(tip);
    svg.addEventListener("pointermove", (ev) => {
      const rect = svg.getBoundingClientRect();
      const py = ((ev.clientY - rect.top) / rect.height) * H;
      const i = Math.floor((py - m.t) / rowH);
      if (i < 0 || i >= rows.length) return (tip.style.display = "none");
      tip.innerHTML = items[i].html;
      tip.style.display = "block";
      const pr = panel.getBoundingClientRect();
      let left = ev.clientX - pr.left + 14;
      if (left + tip.offsetWidth > pr.width - 6) left = ev.clientX - pr.left - tip.offsetWidth - 14;
      tip.style.left = `${Math.max(6, left)}px`;
      tip.style.top = `${ev.clientY - pr.top + 12}px`;
      svg.querySelectorAll("[data-i]").forEach((el) => (Number(el.getAttribute("data-i")) === i ? el.removeAttribute("opacity") : el.setAttribute("opacity", "0.45")));
    });
    svg.addEventListener("pointerleave", () => {
      tip.style.display = "none";
      svg.querySelectorAll("[data-i]").forEach((el) => el.removeAttribute("opacity"));
    });
  }

  function legend(items, line) {
    return `<div class="ud-legend">${items.map((it) => `<span><i class="${line ? "line" : ""}" style="background:${it.color}"></i>${esc(it.label)}</span>`).join("")}</div>`;
  }

  /* ---------------- dashboard ---------------- */

  function mount(container, opts = {}) {
    injectCss();
    const apiOrigin = opts.apiOrigin || "";
    const state = {
      showAllRates: false,
      tab: "overview",
      preset: "30d",
      from: Date.now() - 29 * DAY,
      to: Date.now(),
      granularity: "day",
      provider: "all",
      model: "all",
      user: "all",
      currency: "USD",
      settings: { usdInrRate: 88 },
      overview: null,
      users: null,
      userSort: { key: "costUsd", dir: -1 },
      records: null,
      page: 1,
      status: "all",
      loading: false,
      error: "",
      pricing: null,
    };
    let destroyed = false;
    let overlay = null;

    const root = document.createElement("div");
    root.className = "ud-root";
    container.innerHTML = "";
    container.appendChild(root);

    function startOfToday() {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    }
    function applyPreset(p) {
      state.preset = p;
      const now = Date.now();
      const sod = startOfToday();
      if (p === "today") [state.from, state.to] = [sod, now];
      else if (p === "7d") [state.from, state.to] = [sod - 6 * DAY, now];
      else if (p === "30d") [state.from, state.to] = [sod - 29 * DAY, now];
      else if (p === "90d") [state.from, state.to] = [sod - 89 * DAY, now];
      else if (p === "month") {
        const d = new Date();
        state.from = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
        state.to = now;
      }
      if (p === "90d" && state.granularity === "day") state.granularity = "week";
    }
    applyPreset("30d");

    function money(usd) {
      const v = Number(usd) || 0;
      if (state.currency === "INR") {
        const inr = v * (Number(state.settings.usdInrRate) || 88);
        const d = inr === 0 ? 2 : inr < 1 ? 4 : 2;
        return `₹${inr.toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
      }
      const d = v === 0 ? 2 : v < 0.01 ? 5 : v < 1 ? 4 : 2;
      return `$${v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
    }
    function moneyAxis(usd) {
      const v = (Number(usd) || 0) * (state.currency === "INR" ? Number(state.settings.usdInrRate) || 88 : 1);
      const sym = state.currency === "INR" ? "₹" : "$";
      if (v === 0) return `${sym}0`;
      if (v < 0.01) return `${sym}${v.toFixed(4)}`;
      if (v < 1) return `${sym}${v.toFixed(2)}`;
      if (v >= 1000) return `${sym}${(v / 1000).toFixed(1)}K`;
      return `${sym}${v.toFixed(v < 10 ? 2 : 0)}`;
    }

    function qs(extra = {}) {
      const p = new URLSearchParams({
        from: String(state.from),
        to: String(state.to),
        granularity: state.granularity,
        provider: state.provider,
        model: state.model,
        user: state.user,
        ...extra,
      });
      return p.toString();
    }

    async function api(path, init = {}) {
      const res = await fetch(`${apiOrigin}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${opts.token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers || {}) },
      });
      if (res.status === 401) {
        if (typeof opts.onUnauthorized === "function") opts.onUnauthorized();
        throw new Error("Session expired — please log in again.");
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      return data;
    }

    async function load() {
      state.loading = true;
      state.error = "";
      root.classList.add("ud-loading");
      try {
        const [ov, us, rec] = await Promise.all([
          api(`/api/admin/usage/overview?${qs()}`),
          state.tab === "users" ? api(`/api/admin/usage/users?${qs()}`) : Promise.resolve(null),
          state.tab === "requests" ? api(`/api/admin/usage/records?${qs({ page: String(state.page), pageSize: "50", status: state.status })}`) : Promise.resolve(null),
        ]);
        state.overview = ov;
        state.settings = ov.settings || state.settings;
        if (us) state.users = us.users;
        if (rec) state.records = rec;
        if (state.tab === "pricing" && !state.pricing) state.pricing = await api("/api/admin/usage/pricing");
      } catch (err) {
        state.error = err.message || String(err);
      } finally {
        state.loading = false;
        root.classList.remove("ud-loading");
        if (!destroyed) render();
      }
    }

    function selectHtml(id, label, value, options) {
      return `<div class="ud-field"><label for="${id}">${esc(label)}</label><select id="${id}">${options
        .map((o) => `<option value="${esc(o.value)}"${o.value === value ? " selected" : ""}>${esc(o.label)}</option>`)
        .join("")}</select></div>`;
    }

    function filtersHtml() {
      const o = state.overview?.options || { providers: [], models: [], users: [], clients: [] };
      const models = o.models.filter((mm) => state.provider === "all" || mm.provider === state.provider);
      return `<div class="ud-filters">
        ${selectHtml("ud-preset", "Date range", state.preset, [
          { value: "today", label: "Today" },
          { value: "7d", label: "Last 7 days" },
          { value: "30d", label: "Last 30 days" },
          { value: "90d", label: "Last 90 days" },
          { value: "month", label: "This month" },
          { value: "custom", label: "Custom…" },
        ])}
        ${
          state.preset === "custom"
            ? `<div class="ud-field"><label for="ud-from">From</label><input id="ud-from" type="date" value="${toDateInput(state.from)}"></div>
               <div class="ud-field"><label for="ud-to">To</label><input id="ud-to" type="date" value="${toDateInput(state.to)}"></div>`
            : ""
        }
        <div class="ud-field"><label>Group by</label><div class="ud-seg" id="ud-gran">${["day", "week", "month"]
          .map((g) => `<button type="button" data-g="${g}" class="${state.granularity === g ? "on" : ""}">${g === "day" ? "Daily" : g === "week" ? "Weekly" : "Monthly"}</button>`)
          .join("")}</div></div>
        ${selectHtml("ud-provider", "Provider", state.provider, [{ value: "all", label: "All providers" }, ...o.providers.map((p) => ({ value: p, label: providerName(p) }))])}
        ${selectHtml("ud-model", "Model", state.model, [{ value: "all", label: "All models" }, ...models.map((mm) => ({ value: mm.model, label: mm.model }))])}
        ${selectHtml("ud-user", "User", state.user, [{ value: "all", label: "All users" }, ...o.users.map((u) => ({ value: u.userId, label: u.userEmail || u.userId }))])}
        <div class="ud-field"><label>Currency</label><div class="ud-seg" id="ud-cur">${["USD", "INR"]
          .map((c) => `<button type="button" data-c="${c}" class="${state.currency === c ? "on" : ""}">${c}</button>`)
          .join("")}</div></div>
        <div class="ud-spacer"></div>
        <button type="button" class="ud-btn" id="ud-export">Export CSV</button>
        <button type="button" class="ud-btn primary" id="ud-refresh">${state.loading ? "Loading…" : "Refresh"}</button>
      </div>`;
    }

    function card(label, value, sub, color) {
      return `<div class="ud-card"><div class="k">${color ? `<i style="background:${color}"></i>` : ""}${esc(label)}</div><div class="v" title="${esc(value)}">${esc(value)}</div>${sub ? `<div class="s">${esc(sub)}</div>` : ""}</div>`;
    }

    function overviewHtml() {
      const ov = state.overview;
      if (!ov) return `<div class="ud-empty">Loading usage…</div>`;
      const s = ov.summary;
      const cp = s.costByProvider || {};
      const other = Object.entries(cp).filter(([p]) => !PROVIDER_COLORS[p]).reduce((n, [, v]) => n + v, 0);
      const per = ov.periods;
      return `
        <div class="ud-cards">
          ${card("Total API requests", fmtInt(s.requests), `${fmtInt(s.userQueries)} user queries · ${fmtInt(s.errors)} failed`)}
          ${card("Input tokens", fmtNum(s.inputTokens), `${fmtNum(s.cachedTokens)} cached`, INPUT_COLOR)}
          ${card("Output tokens", fmtNum(s.outputTokens), "", OUTPUT_COLOR)}
          ${card("Total tokens", fmtNum(s.totalTokens), `${fmtInt(s.distinctUsers)} users · ${fmtInt(s.conversations)} conversations`)}
          ${card("Total API cost", money(s.costUsd), `avg ${money(s.avgCostPerQueryUsd)} / query`)}
          ${card("OpenAI cost", money(cp.openai || 0), "", PROVIDER_COLORS.openai)}
          ${card("Perplexity cost", money(cp.perplexity || 0), "Pro search + Max agent", PROVIDER_COLORS.perplexity)}
          ${card("Serper cost", money(cp.serper || 0), "Standard web search", PROVIDER_COLORS.serper)}
          ${other ? card("Other providers", money(other), "Groq / OpenRouter", OTHER_COLOR) : ""}
          ${card("Avg response time", fmtMs(s.avgResponseTimeMs), `LLM call avg ${fmtMs(s.avgLatencyMs)}`)}
        </div>
        <div class="ud-periods">
          <div class="ud-period"><div><div class="k">Today</div><div class="s">${fmtInt(per.today.requests)} requests · ${fmtNum(per.today.totalTokens)} tokens</div></div><div class="v">${money(per.today.costUsd)}</div></div>
          <div class="ud-period"><div><div class="k">This week</div><div class="s">${fmtInt(per.thisWeek.requests)} requests · ${fmtNum(per.thisWeek.totalTokens)} tokens</div></div><div class="v">${money(per.thisWeek.costUsd)}</div></div>
          <div class="ud-period"><div><div class="k">This month</div><div class="s">${fmtInt(per.thisMonth.requests)} requests · ${fmtNum(per.thisMonth.totalTokens)} tokens</div></div><div class="v">${money(per.thisMonth.costUsd)}</div></div>
        </div>
        ${
          s.requests === 0
            ? `<div class="ud-panel"><div class="ud-empty">No LLM usage recorded for these filters yet. New chat questions in ${esc(opts.brand || "the app")} appear here within a few seconds.</div></div>`
            : `<div class="ud-grid">
          <div class="ud-panel" id="ud-c-tokens"><h3>${state.granularity === "day" ? "Daily" : state.granularity === "week" ? "Weekly" : "Monthly"} token consumption</h3><div class="sub">Input + output tokens across all providers</div></div>
          <div class="ud-panel" id="ud-c-cost"><h3>${state.granularity === "day" ? "Daily" : state.granularity === "week" ? "Weekly" : "Monthly"} API cost</h3><div class="sub">Stacked by provider (${esc(state.currency)})</div></div>
          <div class="ud-panel" id="ud-c-ptokens"><h3>Provider-wise token usage</h3><div class="sub">Total tokens in range</div></div>
          <div class="ud-panel" id="ud-c-pcost"><h3>Provider-wise cost comparison</h3><div class="sub">Total cost in range (${esc(state.currency)})</div></div>
          <div class="ud-panel" id="ud-c-io"><h3>Input vs output tokens</h3><div class="sub">Prompt (incl. retrieved context) vs generated tokens</div></div>
          <div class="ud-panel" id="ud-c-split"><h3>Where the money goes</h3><div class="sub">Cost components in range</div></div>
        </div>
        <div class="ud-panel"><h3>Model-wise usage</h3><div class="sub">Every provider + model seen in range</div>${modelTable(ov.byModel)}</div>`
        }
        ${s.estimatedCalls || s.unpricedCalls ? `<div class="ud-note">${s.estimatedCalls ? `${fmtInt(s.estimatedCalls)} call(s) had no usage in the provider response; their tokens are estimated (~4 characters per token). ` : ""}${s.unpricedCalls ? `${fmtInt(s.unpricedCalls)} call(s) used a model with no rate in the price table (cost counted as 0) — add it via LLM_PRICING_OVERRIDES.` : ""}</div>` : ""}
      `;
    }

    function modelTable(rows) {
      if (!rows?.length) return `<div class="ud-empty">No data</div>`;
      return `<div class="ud-tablewrap"><table class="ud-table"><thead><tr>
        <th>Provider</th><th>Model</th><th class="num">Requests</th><th class="num">Input</th><th class="num">Cached</th><th class="num">Output</th><th class="num">Total tokens</th><th class="num">Cost</th><th class="num">Avg latency</th></tr></thead><tbody>
        ${rows
          .map(
            (r) => `<tr><td><span class="ud-pill"><i style="background:${providerColor(r.provider)}"></i>${esc(providerName(r.provider))}</span></td>
          <td class="strong">${esc(r.model)}</td><td class="num">${fmtInt(r.requests)}</td><td class="num">${fmtNum(r.inputTokens)}</td><td class="num">${fmtNum(r.cachedTokens)}</td>
          <td class="num">${fmtNum(r.outputTokens)}</td><td class="num">${fmtNum(r.totalTokens)}</td><td class="num strong">${money(r.costUsd)}</td><td class="num">${fmtMs(r.avgLatencyMs)}</td></tr>`
          )
          .join("")}
      </tbody></table></div>`;
    }

    function drawOverviewCharts() {
      const ov = state.overview;
      if (!ov || !ov.summary.requests) return;
      const rows = ov.series;
      const g = state.granularity;
      const providers = ov.byProvider.map((p) => p.provider);
      const q = (id) => root.querySelector(id);

      const tokPanel = q("#ud-c-tokens");
      columnChart(tokPanel, rows, [{ key: "t", label: "Total tokens", color: TOTAL_COLOR, get: (r) => r.totalTokens }], { fmt: fmtNum, granularity: g, ariaLabel: "Token consumption over time" });

      const costPanel = q("#ud-c-cost");
      costPanel.insertAdjacentHTML("beforeend", legend(providers.map((p) => ({ label: providerName(p), color: providerColor(p) }))));
      columnChart(
        costPanel,
        rows,
        providers.map((p) => ({ key: p, label: providerName(p), color: providerColor(p), get: (r) => r.byProvider?.[p]?.costUsd || 0 })),
        { fmt: moneyAxis, granularity: g, ariaLabel: "API cost over time by provider" }
      );

      hbarChart(
        q("#ud-c-ptokens"),
        ov.byProvider.map((p) => ({ label: providerName(p.provider), value: p.totalTokens, color: providerColor(p.provider), raw: p })),
        {
          fmt: fmtNum,
          ariaLabel: "Tokens by provider",
          detail: (r) => [
            { label: "Input", value: fmtNum(r.raw.inputTokens), color: INPUT_COLOR },
            { label: "Output", value: fmtNum(r.raw.outputTokens), color: OUTPUT_COLOR },
            { label: "Requests", value: fmtInt(r.raw.requests) },
          ],
        }
      );
      hbarChart(
        q("#ud-c-pcost"),
        ov.byProvider.map((p) => ({ label: providerName(p.provider), value: p.costUsd, color: providerColor(p.provider), raw: p })),
        {
          fmt: money,
          ariaLabel: "Cost by provider",
          detail: (r) => [
            { label: "Input", value: money(r.raw.inputCostUsd) },
            { label: "Cached input", value: money(r.raw.cachedCostUsd) },
            { label: "Output", value: money(r.raw.outputCostUsd) },
            { label: "Request / search fees", value: money(r.raw.requestFeeUsd) },
            { label: "Requests", value: fmtInt(r.raw.requests) },
          ],
        }
      );

      const io = q("#ud-c-io");
      io.insertAdjacentHTML(
        "beforeend",
        legend(
          [
            { label: `Input · ${fmtNum(ov.summary.inputTokens)}`, color: INPUT_COLOR },
            { label: `Output · ${fmtNum(ov.summary.outputTokens)}`, color: OUTPUT_COLOR },
          ],
          true
        )
      );
      lineChart(
        io,
        rows,
        [
          { label: "Input", color: INPUT_COLOR, get: (r) => r.inputTokens },
          { label: "Output", color: OUTPUT_COLOR, get: (r) => r.outputTokens },
        ],
        { fmt: fmtNum, granularity: g, ariaLabel: "Input versus output tokens over time" }
      );

      const s = ov.summary;
      const parts = [
        { label: "Input tokens", v: s.inputCostUsd, color: INPUT_COLOR },
        { label: "Cached input", v: s.cachedCostUsd, color: "#5f56a8" },
        { label: "Output tokens", v: s.outputCostUsd, color: OUTPUT_COLOR },
        { label: "Request / search fees", v: s.requestFeeUsd, color: "#8b93a1" },
      ];
      const tot = parts.reduce((n, p) => n + p.v, 0) || 1;
      q("#ud-c-split").insertAdjacentHTML(
        "beforeend",
        `<div class="ud-split" role="img" aria-label="Cost components">${parts
          .filter((p) => p.v > 0)
          .map((p) => `<span title="${esc(p.label)}: ${esc(money(p.v))}" style="width:${(p.v / tot) * 100}%;background:${p.color}"></span>`)
          .join("")}</div>
        <table class="ud-table" style="margin-top:10px"><tbody>${parts
          .map((p) => `<tr><td><span class="ud-pill"><i style="background:${p.color}"></i>${esc(p.label)}</span></td><td class="num strong">${money(p.v)}</td><td class="num muted">${((p.v / tot) * 100).toFixed(1)}%</td></tr>`)
          .join("")}</tbody></table>`
      );
    }

    function providerCell(bp) {
      const entries = Object.entries(bp || {}).sort((a, b) => b[1].costUsd - a[1].costUsd);
      if (!entries.length) return `<span class="muted">—</span>`;
      return entries
        .map(([p, v]) => `<div style="white-space:nowrap"><span class="ud-pill"><i style="background:${providerColor(p)}"></i>${esc(providerName(p))}</span> <span class="muted">${fmtNum(v.totalTokens)} · ${money(v.costUsd)}</span></div>`)
        .join("");
    }

    function usersHtml() {
      if (!state.users) return `<div class="ud-empty">Loading users…</div>`;
      if (!state.users.length)
        return `<div class="ud-panel">${convSearchHtml("ud-conv-global", "Paste a conversation ID (sess_…) and press Enter")}<div class="ud-empty">No users in this range.</div></div>`;
      const { key, dir } = state.userSort;
      const rows = [...state.users].sort((a, b) => {
        const va = a[key];
        const vb = b[key];
        if (typeof va === "string" || typeof vb === "string") return String(va || "").localeCompare(String(vb || "")) * dir;
        return ((va || 0) - (vb || 0)) * dir;
      });
      const th = (k, label, num) =>
        `<th class="sortable${num ? " num" : ""}" data-sort="${k}" aria-sort="${key === k ? (dir > 0 ? "ascending" : "descending") : "none"}">${esc(label)}${key === k ? (dir > 0 ? " ▲" : " ▼") : ""}</th>`;
      return `<div class="ud-panel"><h3>User-wise usage</h3><div class="sub">Click a user for provider split and per-conversation cost</div>
        ${convSearchHtml("ud-conv-global", "Paste a conversation ID (sess_…) and press Enter")}
        <div class="ud-tablewrap"><table class="ud-table"><thead><tr>
          ${th("userEmail", "User")}${th("conversations", "Conversations", 1)}${th("queries", "Queries", 1)}${th("apiRequests", "API requests", 1)}
          ${th("inputTokens", "Input", 1)}${th("outputTokens", "Output", 1)}${th("totalTokens", "Total tokens", 1)}${th("costUsd", "Total cost", 1)}<th>Providers</th>${th("lastActiveTs", "Last active", 1)}
        </tr></thead><tbody>
        ${rows
          .map(
            (u) => `<tr class="click" data-user="${esc(u.userId)}">
            <td><div class="strong">${esc(u.userEmail || (u.userId === "guest" ? "Guest (not signed in)" : u.userId))}</div>${u.userEmail && u.userEmail !== u.userId ? `<div class="muted">${esc(u.userId)}</div>` : ""}<div class="muted">${esc((u.apps || []).join(", "))}</div></td>
            <td class="num">${fmtInt(u.conversations)}</td><td class="num">${fmtInt(u.queries)}</td><td class="num">${fmtInt(u.apiRequests)}</td>
            <td class="num">${fmtNum(u.inputTokens)}</td><td class="num">${fmtNum(u.outputTokens)}</td><td class="num">${fmtNum(u.totalTokens)}</td>
            <td class="num strong">${money(u.costUsd)}</td><td>${providerCell(u.byProvider)}</td><td class="num muted">${esc(fmtTime(u.lastActiveTs))}</td></tr>`
          )
          .join("")}
        </tbody></table></div></div>`;
    }

    function statusCell(r) {
      if (r.status === "error") return `<span class="ud-status err">✕ Failed${r.httpStatus ? ` (${r.httpStatus})` : ""}</span>`;
      if (r.usageSource === "estimated") return `<span class="ud-status est" title="Provider sent no usage; tokens estimated">≈ Estimated</span>`;
      return `<span class="ud-status ok">✓ Success</span>`;
    }

    function callRows(list, { showUser = true, showQuery = true } = {}) {
      return list
        .map(
          (r) => `<tr>
          <td class="muted" style="white-space:nowrap">${esc(fmtTime(r.ts))}</td>
          ${showUser ? `<td><div class="strong">${esc(r.userEmail || r.userId)}</div>${r.sessionId ? idWithCopy(r.sessionId) : ""}</td>` : ""}
          ${showQuery ? `<td><div class="ud-q" title="${esc(r.query || "")}">${esc(r.query || "—")}</div><div class="muted">${esc(r.clientId)}${r.searchMode ? ` · ${esc(r.searchMode)}` : ""}</div></td>` : ""}
          <td><span class="ud-pill"><i style="background:${providerColor(r.provider)}"></i>${esc(providerName(r.provider))}</span><div class="muted">${esc(r.endpoint)}</div></td>
          <td style="white-space:nowrap">${esc(PURPOSE_LABEL[purposeOf(r)] || purposeOf(r))}</td>
          <td class="strong">${esc(r.model)}</td>
          <td class="num">${fmtInt(r.inputTokens)}${r.cachedTokens ? `<div class="muted">${fmtInt(r.cachedTokens)} cached</div>` : ""}</td>
          <td class="num">${fmtInt(r.outputTokens)}</td>
          <td class="num">${fmtInt(r.totalTokens)}</td>
          <td class="num strong" title="input ${esc(money(r.inputCostUsd))} · cached ${esc(money(r.cachedCostUsd))} · output ${esc(money(r.outputCostUsd))} · fees ${esc(money(r.requestFeeUsd))}">${money(r.totalCostUsd)}</td>
          <td class="num">${fmtMs(r.latencyMs)}</td>
          <td>${statusCell(r)}</td></tr>`
        )
        .join("");
    }

    function callHead({ showUser = true, showQuery = true } = {}) {
      return `<tr><th>Date &amp; time</th>${showUser ? "<th>User / conversation</th>" : ""}${showQuery ? "<th>Query</th>" : ""}<th>Provider</th><th>Purpose</th><th>Model</th><th class="num">Input</th><th class="num">Output</th><th class="num">Total</th><th class="num">Cost</th><th class="num">Latency</th><th>Status</th></tr>`;
    }

    function requestsHtml() {
      const rec = state.records;
      if (!rec) return `<div class="ud-empty">Loading requests…</div>`;
      const pages = Math.max(1, Math.ceil(rec.total / rec.pageSize));
      return `<div class="ud-panel"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-end">
        <div><h3>Detailed usage</h3><div class="sub">One row per upstream API call (classification, rewrite, synthesis, search) — newest first</div></div>
        ${selectHtml("ud-status", "Status", state.status, [
          { value: "all", label: "All" },
          { value: "success", label: "Success" },
          { value: "error", label: "Failed" },
        ])}</div>
        ${
          rec.records.length
            ? `<div class="ud-tablewrap"><table class="ud-table"><thead>${callHead()}</thead><tbody>${callRows(rec.records)}</tbody></table></div>
        <div class="ud-pager"><span>${fmtInt(rec.total)} calls · page ${rec.page} of ${pages}</span><span>
          <button type="button" class="ud-btn" id="ud-prev" ${rec.page <= 1 ? "disabled" : ""}>← Prev</button>
          <button type="button" class="ud-btn" id="ud-next" ${rec.page >= pages ? "disabled" : ""}>Next →</button></span></div>`
            : `<div class="ud-empty">No calls for these filters.</div>`
        }</div>`;
    }

    function pricingHtml() {
      const p = state.pricing;
      const s = state.settings || {};
      return `<div class="ud-grid">
        <div class="ud-panel"><h3>Currency</h3><div class="sub">All costs are stored in USD; INR is shown using this rate</div>
          <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
            <div class="ud-field"><label for="ud-rate">1 USD = ? INR</label><input id="ud-rate" type="number" min="1" step="0.01" value="${esc(s.usdInrRate)}"></div>
            <button type="button" class="ud-btn primary" id="ud-rate-save">Save rate</button>
          </div>
          <div class="ud-note">${s.updatedAt ? `Last changed ${esc(fmtTime(s.updatedAt))}${s.updatedBy ? ` by ${esc(s.updatedBy)}` : ""}.` : "Default from USAGE_USD_INR_RATE (or 88)."}</div>
        </div>
        <div class="ud-panel"><h3>How cost is calculated</h3>
          <div class="ud-note" style="margin-top:4px">
            • <b>OpenAI</b>: (input − cached) × input rate + cached × cached rate + output × output rate. Token counts come from the API's <code>usage</code> field (streams request <code>include_usage</code>).<br>
            • <b>Serper</b> (Standard web search): per credit — 1 per query, 2 when more than 10 results are asked for. Default is the 50K-pack price; set your plan's rate with <code>LLM_PRICING_OVERRIDES</code>.<br>
            • <b>Perplexity Search API</b> (Pro): flat fee per request, no tokens.<br>
            • <b>Perplexity Agent</b> (Max): provider-reported cost; otherwise the routed model's rate + tool fees.<br>
            • Tiers: <b>Standard</b> = Serper + gpt-4.1-mini · <b>Pro</b> = datasheet RAG + Perplexity Search + gpt-4.1-mini + catalogue crawler · <b>Max</b> = Perplexity Agent API.<br>
            • Failed calls are not billed. Rates: USD per 1M tokens, verified ${esc(p?.verifiedAt || "")}. Override with <code>LLM_PRICING_OVERRIDES</code>.
          </div></div>
      </div>
      <div class="ud-panel"><div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-end"><div><h3>Rate card in use</h3><div class="sub">USD per 1M tokens · fees per request${p && !state.showAllRates ? ` · ${p.rates.length - p.rates.filter((r) => r.inUse).length} unused rates hidden` : ""}</div></div>
        <button type="button" class="ud-btn" id="ud-allrates">${state.showAllRates ? "Show only rates in use" : "Show all rates"}</button></div>
      ${
        p
          ? `<div class="ud-tablewrap"><table class="ud-table"><thead><tr><th>Provider</th><th>Model</th><th class="num">Input</th><th class="num">Cached input</th><th class="num">Output</th><th>Request fee (low / med / high)</th><th>Tool fees</th></tr></thead><tbody>
        ${p.rates
          .filter((r) => state.showAllRates || r.inUse)
          .map(
            (r) => `<tr><td><span class="ud-pill"><i style="background:${providerColor(r.provider)}"></i>${esc(providerName(r.provider))}</span></td><td class="strong">${esc(r.model)}</td>
          <td class="num">${r.inputPer1M != null ? `$${r.inputPer1M}` : "—"}</td><td class="num">${r.cachedInputPer1M != null ? `$${r.cachedInputPer1M}` : "—"}</td><td class="num">${r.outputPer1M != null ? `$${r.outputPer1M}` : "—"}</td>
          <td>${r.requestFee ? `$${r.requestFee.low} / $${r.requestFee.medium} / $${r.requestFee.high}` : "—"}</td>
          <td>${r.toolFees ? esc(Object.entries(r.toolFees).map(([k, v]) => `${k} $${v}`).join(", ")) : "—"}</td></tr>`
          )
          .join("")}</tbody></table></div>`
          : `<div class="ud-empty">Loading…</div>`
      }</div>`;
    }

    function render() {
      const ov = state.overview;
      const backend = ov?.backend;
      root.innerHTML = `
        <div class="ud-head"><div><h2>LLM Usage &amp; Cost</h2><p>${esc(opts.brand || "All apps")} · tokens, cost and response time per request, user and conversation${ov?.range?.timezone ? ` · days in ${esc(ov.range.timezone)}` : ""}</p></div>
          ${backend ? `<span class="ud-backend ${backend === "memory" ? "mem" : ""}" title="${backend === "memory" ? "MongoDB not reachable — data is kept in server memory only" : "Stored in MongoDB"}"><i></i>${backend === "memory" ? "Memory only" : "MongoDB"}</span>` : ""}
        </div>
        ${filtersHtml()}
        ${state.error ? `<div class="ud-err">${esc(state.error)}</div>` : ""}
        <div class="ud-tabs" role="tablist">
          ${[
            ["overview", "Overview"],
            ["users", "Users"],
            ["requests", "Requests"],
            ["pricing", "Pricing & settings"],
          ]
            .map(([k, l]) => `<button type="button" role="tab" aria-selected="${state.tab === k}" data-tab="${k}" class="${state.tab === k ? "on" : ""}">${l}</button>`)
            .join("")}
        </div>
        <div id="ud-body">${state.tab === "overview" ? overviewHtml() : state.tab === "users" ? usersHtml() : state.tab === "requests" ? requestsHtml() : pricingHtml()}</div>`;
      if (state.tab === "overview") drawOverviewCharts();
      bind();
    }

    function bind() {
      const on = (sel, ev, fn) => {
        const el = root.querySelector(sel);
        if (el) el.addEventListener(ev, fn);
      };
      on("#ud-preset", "change", (e) => {
        if (e.target.value === "custom") {
          state.preset = "custom";
          render();
          return;
        }
        applyPreset(e.target.value);
        state.page = 1;
        load();
      });
      on("#ud-from", "change", (e) => {
        const v = fromDateInput(e.target.value, false);
        if (v) {
          state.from = v;
          state.page = 1;
          load();
        }
      });
      on("#ud-to", "change", (e) => {
        const v = fromDateInput(e.target.value, true);
        if (v) {
          state.to = v;
          state.page = 1;
          load();
        }
      });
      root.querySelectorAll("#ud-gran button").forEach((b) =>
        b.addEventListener("click", () => {
          state.granularity = b.dataset.g;
          load();
        })
      );
      root.querySelectorAll("#ud-cur button").forEach((b) =>
        b.addEventListener("click", () => {
          state.currency = b.dataset.c;
          render();
        })
      );
      for (const [sel, key] of [
        ["#ud-provider", "provider"],
        ["#ud-model", "model"],
        ["#ud-user", "user"],
      ]) {
        on(sel, "change", (e) => {
          state[key] = e.target.value;
          if (key === "provider") state.model = "all";
          state.page = 1;
          load();
        });
      }
      on("#ud-status", "change", (e) => {
        state.status = e.target.value;
        state.page = 1;
        load();
      });
      on("#ud-refresh", "click", () => load());
      on("#ud-export", "click", exportCsv);
      on("#ud-prev", "click", () => {
        state.page = Math.max(1, state.page - 1);
        load();
      });
      on("#ud-next", "click", () => {
        state.page += 1;
        load();
      });
      root.querySelectorAll("[data-tab]").forEach((b) =>
        b.addEventListener("click", () => {
          state.tab = b.dataset.tab;
          state.page = 1;
          render();
          load();
        })
      );
      root.querySelectorAll("th[data-sort]").forEach((th) =>
        th.addEventListener("click", () => {
          const k = th.dataset.sort;
          state.userSort = { key: k, dir: state.userSort.key === k ? -state.userSort.dir : k === "userEmail" ? 1 : -1 };
          render();
        })
      );
      root.querySelectorAll("tr[data-user]").forEach((tr) => tr.addEventListener("click", () => openUser(tr.dataset.user)));
      bindConvSearch(root, "ud-conv-global", { rows: null, open: (id) => openConversation(id, "") });
      on("#ud-allrates", "click", () => {
        state.showAllRates = !state.showAllRates;
        render();
      });
      on("#ud-rate-save", "click", async () => {
        const v = Number(root.querySelector("#ud-rate")?.value);
        try {
          const out = await api("/api/admin/usage/settings", { method: "PUT", body: JSON.stringify({ usdInrRate: v }) });
          state.settings = out.settings;
          state.error = "";
        } catch (err) {
          state.error = err.message;
        }
        render();
      });
    }

    async function exportCsv() {
      try {
        const res = await fetch(`${apiOrigin}/api/admin/usage/export.csv?${qs()}`, { headers: { Authorization: `Bearer ${opts.token}` } });
        if (!res.ok) throw new Error(`Export failed (${res.status})`);
        const blob = await res.blob();
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `llm-usage-${toDateInput(state.from)}_${toDateInput(state.to)}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      } catch (err) {
        state.error = err.message;
        render();
      }
    }

    /* ---------- drawers ---------- */

    function openOverlay(html) {
      closeOverlay();
      overlay = document.createElement("div");
      overlay.className = "ud-overlay ud-root";
      overlay.innerHTML = `<div class="ud-drawer" role="dialog" aria-modal="true">${html}</div>`;
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) closeOverlay();
      });
      document.body.appendChild(overlay);
      overlay.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeOverlay));
      return overlay;
    }
    function closeOverlay() {
      if (overlay) overlay.remove();
      overlay = null;
    }
    const onKey = (e) => {
      if (e.key === "Escape") closeOverlay();
    };
    document.addEventListener("keydown", onKey);

    async function copyText(text) {
      try {
        if (!navigator.clipboard || !window.isSecureContext) throw new Error("no clipboard api");
        // Some browsers leave the promise pending (unfocused tab); don't wait forever.
        await Promise.race([
          navigator.clipboard.writeText(text),
          new Promise((_, reject) => setTimeout(() => reject(new Error("clipboard timeout")), 800)),
        ]);
        return true;
      } catch {
        // http:// origins have no Clipboard API; fall back to a hidden textarea.
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try {
          ok = document.execCommand("copy");
        } catch {
          ok = false;
        }
        ta.remove();
        return ok;
      }
    }
    // Capture phase: copying must not also open the row the button sits in.
    const onCopyClick = async (e) => {
      const btn = e.target.closest && e.target.closest(".ud-copy[data-copy]");
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const ok = await copyText(btn.dataset.copy);
      btn.classList.toggle("done", ok);
      btn.title = ok ? "Copied!" : "Copy failed — select the ID manually";
      btn.innerHTML = ok ? '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>' : COPY_ICON;
      clearTimeout(btn._t);
      btn._t = setTimeout(() => {
        btn.classList.remove("done");
        btn.title = "Copy conversation ID";
        btn.innerHTML = COPY_ICON;
      }, 1500);
    };
    document.addEventListener("click", onCopyClick, true);
    let resizeTimer = 0;
    let lastWidth = 0;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const w = root.clientWidth;
        if (state.tab === "overview" && state.overview && Math.abs(w - lastWidth) > 24) {
          lastWidth = w;
          render();
        }
      }, 200);
    };
    window.addEventListener("resize", onResize);

    async function openUser(userId) {
      const o = openOverlay(`<div class="ud-empty">Loading user…</div>`);
      try {
        const d = await api(`/api/admin/usage/users/${encodeURIComponent(userId)}?${qs({ user: "all" })}`);
        if (o !== overlay) return;
        const u = d.user;
        const s = d.summary;
        const name = u.userEmail || (u.userId === "guest" ? "Guest (not signed in)" : u.userId);
        o.firstChild.innerHTML = `
          <div class="ud-drawer-head"><div><h3>${esc(name)}</h3><p>${esc(u.userId)} · ${esc((u.apps || []).join(", "))} · last active ${esc(fmtTime(u.lastActiveTs))}</p></div><button type="button" class="ud-btn" data-close>Close ✕</button></div>
          <div class="ud-cards">
            ${card("Conversations", fmtInt(u.conversations))}
            ${card("Queries", fmtInt(s.userQueries))}
            ${card("API requests", fmtInt(s.requests))}
            ${card("Input tokens", fmtNum(s.inputTokens), "", INPUT_COLOR)}
            ${card("Output tokens", fmtNum(s.outputTokens), "", OUTPUT_COLOR)}
            ${card("Total tokens", fmtNum(s.totalTokens))}
            ${card("Total cost", money(s.costUsd), `avg ${money(s.avgCostPerQueryUsd)} / query`)}
          </div>
          <div class="ud-grid">
            <div class="ud-panel" id="ud-u-cost"><h3>Cost over time</h3><div class="sub">By provider</div></div>
            <div class="ud-panel"><h3>Provider-wise usage</h3><div class="sub">Requests, tokens and cost</div>
              <div class="ud-tablewrap"><table class="ud-table"><thead><tr><th>Provider</th><th class="num">Requests</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cost</th></tr></thead><tbody>
              ${d.byProvider
                .map((p) => `<tr><td><span class="ud-pill"><i style="background:${providerColor(p.provider)}"></i>${esc(providerName(p.provider))}</span></td><td class="num">${fmtInt(p.requests)}</td><td class="num">${fmtNum(p.inputTokens)}</td><td class="num">${fmtNum(p.outputTokens)}</td><td class="num strong">${money(p.costUsd)}</td></tr>`)
                .join("")}
              </tbody></table></div>
              <h3 style="margin-top:14px">Models</h3>${modelTable(d.byModel)}
            </div>
          </div>
          <div class="ud-panel"><h3>Conversation-wise cost</h3><div class="sub">Click a conversation to see every question and the LLM calls behind it</div>
            ${convSearchHtml("ud-conv-q", "Filter this user's conversations, or paste a conversation ID and press Enter")}
            ${
              d.conversations.length
                ? `<div class="ud-tablewrap"><table class="ud-table"><thead><tr><th>Conversation</th><th>Started</th><th class="num">Queries</th><th class="num">API requests</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cost</th><th>Providers</th></tr></thead><tbody>
            ${d.conversations
              .map(
                (c) => `<tr class="click" data-conv="${esc(c.sessionId)}" data-find="${esc(`${c.sessionId} ${c.firstQuery || ""}`.toLowerCase())}"><td><div class="strong ud-q" title="${esc(c.firstQuery)}">${esc(c.firstQuery || "(no question text)")}</div>${idWithCopy(c.sessionId)}</td>
              <td class="muted" style="white-space:nowrap">${esc(fmtTime(c.firstTs))}</td><td class="num">${fmtInt(c.queries)}</td><td class="num">${fmtInt(c.apiRequests)}</td>
              <td class="num">${fmtNum(c.inputTokens)}</td><td class="num">${fmtNum(c.outputTokens)}</td><td class="num strong">${money(c.costUsd)}</td><td>${providerCell(c.byProvider)}</td></tr>`
              )
              .join("")}</tbody></table></div>`
                : `<div class="ud-empty">No conversations in range.</div>`
            }
          </div>`;
        o.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeOverlay));
        const providers = d.byProvider.map((p) => p.provider);
        const panel = o.querySelector("#ud-u-cost");
        if (d.series.some((r) => r.costUsd > 0)) {
          panel.insertAdjacentHTML("beforeend", legend(providers.map((p) => ({ label: providerName(p), color: providerColor(p) }))));
          columnChart(
            panel,
            d.series,
            providers.map((p) => ({ label: providerName(p), color: providerColor(p), get: (r) => r.byProvider?.[p]?.costUsd || 0 })),
            { fmt: moneyAxis, granularity: state.granularity, ariaLabel: "User cost over time" }
          );
        } else panel.insertAdjacentHTML("beforeend", `<div class="ud-empty">No cost in range.</div>`);
        o.querySelectorAll("tr[data-conv]").forEach((tr) => tr.addEventListener("click", () => openConversation(tr.dataset.conv, userId)));
        bindConvSearch(o, "ud-conv-q", {
          rows: () => o.querySelectorAll("tr[data-conv]"),
          open: (id) => {
            const own = d.conversations.some((c) => c.sessionId === id);
            openConversation(id, own ? userId : "");
          },
        });
      } catch (err) {
        if (o === overlay) o.firstChild.innerHTML = `<div class="ud-err">${esc(err.message)}</div><button type="button" class="ud-btn" data-close>Close</button>`;
        o.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeOverlay));
      }
    }

    /** Search box: typing filters the rows; Enter (or Open) jumps straight to a pasted conversation ID. */
    function convSearchHtml(id, placeholder) {
      return `<form class="ud-convsearch" data-convsearch="${id}" autocomplete="off">
        <div class="ud-field"><label for="${id}">Search conversation</label>
          <input id="${id}" type="search" spellcheck="false" placeholder="${esc(placeholder)}" aria-describedby="${id}-hint"></div>
        <button type="submit" class="ud-btn primary">Open</button>
        <span class="ud-convsearch-hint muted" id="${id}-hint" role="status"></span>
      </form>`;
    }

    function bindConvSearch(scope, id, { rows, open }) {
      const form = scope.querySelector(`[data-convsearch="${id}"]`);
      if (!form) return;
      const input = form.querySelector("input");
      const hint = form.querySelector(".ud-convsearch-hint");
      const filter = () => {
        const q = input.value.trim().toLowerCase();
        let shown = 0;
        const list = rows ? [...rows()] : [];
        list.forEach((tr) => {
          const hit = !q || (tr.dataset.find || "").includes(q);
          tr.hidden = !hit;
          if (hit) shown++;
        });
        hint.textContent = q && rows ? (shown ? `${shown} match${shown === 1 ? "" : "es"}` : "Not in this list — press Enter to look it up") : "";
      };
      input.addEventListener("input", filter);
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const q = input.value.trim();
        if (!q) return;
        const visible = rows ? [...rows()].filter((tr) => !tr.hidden) : [];
        // Text that narrows the list to one row opens that row; otherwise it is taken as a full ID.
        open(visible.length === 1 ? visible[0].dataset.conv : q);
      });
    }

    async function openConversation(sessionId, userId) {
      const o = openOverlay(`<div class="ud-empty">Loading conversation…</div>`);
      try {
        const d = await api(`/api/admin/usage/conversations/${encodeURIComponent(sessionId)}?${qs({ user: userId || "all" })}`);
        if (o !== overlay) return;
        const s = d.summary;
        o.firstChild.innerHTML = `
          <div class="ud-drawer-head"><div><h3>Conversation</h3>${idWithCopy(sessionId, "muted ud-id-head")}</div>
            <span>${userId ? `<button type="button" class="ud-btn" id="ud-back">← Back to user</button> ` : ""}<button type="button" class="ud-btn" data-close>Close ✕</button></span></div>
          <div class="ud-cards">
            ${card("Queries", fmtInt(s.userQueries))}
            ${card("API requests", fmtInt(s.requests))}
            ${card("Input tokens", fmtNum(s.inputTokens), "", INPUT_COLOR)}
            ${card("Output tokens", fmtNum(s.outputTokens), "", OUTPUT_COLOR)}
            ${card("Total cost", money(s.costUsd))}
            ${card("Avg response time", fmtMs(s.avgResponseTimeMs))}
          </div>
          ${d.turns
            .map(
              (t) => `<div class="ud-turn"><div class="q">${esc(t.query || "(question text not recorded)")}</div>
            <div class="meta"><span>${esc(fmtTime(t.ts))}</span>${t.searchMode ? `<span>mode: ${esc(t.searchMode)}</span>` : ""}<span>response ${fmtMs(t.responseTimeMs)}</span>
              <span title="Why each call was made, in order">${fmtInt(t.apiRequests)} API calls${t.calls.length ? `: ${esc([...t.calls].sort((a, b) => a.ts - b.ts).map((c) => PURPOSE_LABEL[purposeOf(c)] || purposeOf(c)).join(" → "))}` : ""}</span><span>${fmtNum(t.totalTokens)} tokens</span><span class="strong" style="color:var(--ud-t1)">${money(t.costUsd)}</span>
              ${t.status === "error" ? `<span class="ud-status err">✕ error</span>` : ""}</div>
            ${t.calls.length ? `<div class="ud-tablewrap"><table class="ud-table"><thead>${callHead({ showUser: false, showQuery: false })}</thead><tbody>${callRows(t.calls, { showUser: false, showQuery: false })}</tbody></table></div>` : `<div class="muted">No LLM call (answered from cache or rules).</div>`}
            </div>`
            )
            .join("") || `<div class="ud-empty">${s.requests ? "No turns recorded." : "No conversation found with this ID in this app's usage data (check the ID — AE and Rochester are kept separate)."}</div>`}`;
        o.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeOverlay));
        const back = o.querySelector("#ud-back");
        if (back) back.addEventListener("click", () => openUser(userId));
      } catch (err) {
        if (o === overlay) o.firstChild.innerHTML = `<div class="ud-err">${esc(err.message)}</div><button type="button" class="ud-btn" data-close>Close</button>`;
        o.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeOverlay));
      }
    }

    render();
    load();

    return {
      refresh: load,
      destroy() {
        destroyed = true;
        closeOverlay();
        document.removeEventListener("keydown", onKey);
        document.removeEventListener("click", onCopyClick, true);
        window.removeEventListener("resize", onResize);
        container.innerHTML = "";
      },
    };
  }

  window.UsageDashboard = { mount };
})();

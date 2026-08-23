/**
 * dsh-monitor — 悬浮窗 UI（DSH 版本）
 *
 * 由服务端插件注入（/dsh-monitor/ui.js）。UI 与浏览器扩展版完全一致：
 * 280px 毛玻璃深色悬浮窗、48/32px 呼吸状态圈、实时时钟、四卡片、
 * 配额进度条、谷/峰图例、复制报告、可拖拽/折叠/隐藏。
 *
 * 数据：每 2s 轮询 /api/dsh-monitor（服务端插件实时累计）。
 */

(() => {
  "use strict";

  /* =====================================================================
     峰谷判定（本地即时翻转，与服务端同规则）
     ===================================================================== */

  function bjMinutes(ts) {
    const d = new Date(ts + 8 * 3600 * 1000);
    return { md: d.getUTCHours() * 60 + d.getUTCMinutes(), day: d.getUTCDay() };
  }

  function isValleyNow() {
    const p = bjMinutes(Date.now());
    // 周末（周六/周日）全天低谷（官方 2026-08-23 新规）
    if (p.day === 0 || p.day === 6) return true;
    return !((p.md >= 540 && p.md < 720) || (p.md >= 840 && p.md < 1080));
  }

  /* =====================================================================
     工具
     ===================================================================== */

  const $ = (tag, attrs, ...children) => {
    const el = document.createElement(tag);
    for (const k in attrs) {
      const v = attrs[k];
      if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k === "className") el.className = v;
      else if (k === "innerHTML") el.innerHTML = v;
      else if (k === "hidden") { if (v) el.setAttribute("hidden", ""); else el.removeAttribute("hidden"); }
      else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v === true) el.setAttribute(k, "");
      else if (v === false || v === null || v === undefined) { /* skip */ }
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      if (c === null || c === undefined) continue;
      el.append(c);
    }
    return el;
  };

  const fmtInt = (n) => Math.round(n).toLocaleString("en-US");

  function fmtCNY(n) {
    if (n >= 100) return "¥" + n.toFixed(0);
    if (n >= 1) return "¥" + n.toFixed(2);
    if (n >= 0.01) return "¥" + n.toFixed(3);
    return "¥" + n.toFixed(4);
  }

  function fmtCNYShort(n) {
    if (n >= 100) return n.toFixed(0);
    if (n >= 1) return n.toFixed(2);
    return n.toFixed(3);
  }

  const pad2 = (n) => String(n).padStart(2, "0");

  function beijingClock(ts) {
    const d = new Date(ts + 8 * 3600 * 1000);
    return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
  }

  /* =====================================================================
     样式（Shadow DOM 内，与页面隔离）
     ===================================================================== */

  const STYLE = `
    :host{all:initial}
    *{box-sizing:border-box;margin:0;padding:0;font-family:'Inter','PingFang SC','Microsoft YaHei',system-ui,sans-serif}
    .panel{
      position:fixed;top:76px;right:16px;z-index:2147483646;width:280px;color:#eef2ff;
      font-size:13px;line-height:1.5;-webkit-font-smoothing:antialiased;user-select:none;cursor:default;
      background:linear-gradient(155deg,rgba(24,30,50,.88) 0%,rgba(13,17,31,.9) 60%,rgba(9,13,25,.92) 100%);
      -webkit-backdrop-filter:blur(32px) saturate(1.4);backdrop-filter:blur(32px) saturate(1.4);
      border:1px solid rgba(255,255,255,.10);border-radius:28px;padding:16px 16px 14px;
      box-shadow:0 40px 90px -18px rgba(0,0,0,.85),0 0 0 1px rgba(255,255,255,.03) inset,
        0 1px 0 rgba(255,255,255,.06) inset,0 10px 36px rgba(74,222,128,.05);
      animation:dshm-in .45s cubic-bezier(.22,1.2,.36,1);transition:box-shadow .3s ease,transform .3s ease;
    }
    .panel:hover{transform:translateY(-2px);box-shadow:0 50px 110px -16px rgba(0,0,0,.95),
      0 0 0 1px rgba(255,255,255,.05) inset,0 1px 0 rgba(255,255,255,.08) inset,0 12px 44px rgba(74,222,128,.08)}
    @keyframes dshm-in{from{opacity:0;transform:translateY(-10px) scale(.96)}to{opacity:1;transform:none}}

    /* header */
    .hdr{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;cursor:grab}
    .hdr:active{cursor:grabbing}
    .title{font-size:11px;font-weight:700;letter-spacing:.8px;color:rgba(255,255,255,.9);
      text-transform:uppercase;display:flex;align-items:center;gap:7px}
    .title .ico{font-size:13px;opacity:.85}
    .title .dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#4ade80;
      box-shadow:0 0 8px rgba(74,222,128,.6);animation:dshm-breathe 2s ease-in-out infinite}
    .title .dot.peak{background:#f87171;box-shadow:0 0 8px rgba(248,113,113,.6)}
    @keyframes dshm-breathe{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.75)}}
    .hbtns{display:flex;gap:6px}
    .hbtn{width:24px;height:24px;border-radius:8px;border:1px solid rgba(255,255,255,.07);
      background:rgba(255,255,255,.04);color:rgba(255,255,255,.65);font-size:12px;line-height:1;
      display:flex;align-items:center;justify-content:center;cursor:pointer;transition:all .25s ease}
    .hbtn:hover{background:rgba(255,255,255,.12);color:#fff;border-color:rgba(255,255,255,.14)}

    /* status area */
    .status{display:flex;align-items:center;gap:14px;background:rgba(255,255,255,.055);
      border-radius:18px;padding:12px 14px;margin-bottom:12px;border:1px solid rgba(255,255,255,.07);
      box-shadow:inset 0 2px 6px rgba(0,0,0,.25);transition:all .3s ease}
    .status:hover{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.12)}
    .ring{width:48px;height:48px;border-radius:50%;flex-shrink:0;display:flex;align-items:center;justify-content:center;
      position:relative;background:rgba(248,113,113,.13);transition:background .5s ease,box-shadow .5s ease;
      box-shadow:0 0 0 1px rgba(248,113,113,.12) inset}
    .ring.valley{background:rgba(74,222,128,.12);box-shadow:0 0 0 1px rgba(74,222,128,.14) inset}
    .ring-inner{width:32px;height:32px;border-radius:50%;background:#f87171;
      box-shadow:0 0 18px rgba(248,113,113,.35),0 0 54px rgba(248,113,113,.06);
      transition:all .5s ease;animation:dshm-ringbreathe 2.4s ease-in-out infinite}
    .ring.valley .ring-inner{background:#4ade80;
      box-shadow:0 0 24px rgba(74,222,128,.4),0 0 70px rgba(74,222,128,.08)}
    @keyframes dshm-ringbreathe{0%,100%{transform:scale(1)}50%{transform:scale(1.09)}}
    .pulse{position:absolute;inset:-5px;border-radius:50%;border:1.5px solid rgba(248,113,113,.09);pointer-events:none}
    .ring.valley .pulse{border-color:rgba(74,222,128,.14)}
    .pulse.p1{animation:dshm-expand 2.4s ease-out infinite}
    .pulse.p2{inset:-12px;border-width:1px;animation:dshm-expand 2.4s ease-out .8s infinite}
    @keyframes dshm-expand{0%{transform:scale(.85);opacity:.9}100%{transform:scale(1.45);opacity:0}}
    .sinfo{flex:1;min-width:0}
    .clock{font-size:21px;font-weight:600;letter-spacing:.5px;color:#fff;white-space:nowrap;
      font-family:'JetBrains Mono','Cascadia Mono','SF Mono',Consolas,monospace;font-variant-numeric:tabular-nums}
    .clock .sec{opacity:.65;font-size:16px}
    .clock .dow{opacity:.7;font-size:11px;margin-left:7px;font-family:'Inter',system-ui,sans-serif;font-weight:500}
    .tier{display:flex;align-items:center;gap:7px;margin-top:4px}
    .badge{display:inline-block;font-size:10px;font-weight:700;padding:2px 9px;border-radius:100px;
      background:rgba(248,113,113,.16);color:#f87171;letter-spacing:.4px;border:1px solid rgba(248,113,113,.08);white-space:nowrap}
    .ring.valley ~ .sinfo .badge{background:rgba(74,222,128,.14);color:#4ade80;border-color:rgba(74,222,128,.09)}
    .tier .ttext{font-size:11px;color:rgba(255,255,255,.72);white-space:nowrap}
    .tier .bj{font-size:10px;color:rgba(255,255,255,.4);margin-left:auto;white-space:nowrap;font-family:'JetBrains Mono',monospace}

    /* stat cards */
    .cards{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px}
    .card{background:rgba(255,255,255,.05);border-radius:12px;padding:10px 12px;
      border:1px solid rgba(255,255,255,.07);transition:all .28s ease;min-width:0}
    .card:hover{background:rgba(255,255,255,.09);border-color:rgba(255,255,255,.16);
      transform:translateY(-2px);box-shadow:0 6px 18px rgba(0,0,0,.25)}
    .cl{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:rgba(255,255,255,.62)}
    .cv{font-size:19px;font-weight:700;margin-top:3px;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
      font-family:'JetBrains Mono','Cascadia Mono','SF Mono',Consolas,monospace;font-variant-numeric:tabular-nums;
      text-shadow:0 0 26px rgba(255,255,255,.06)}
    .card:nth-child(1) .cv{color:#a78bfa}
    .card:nth-child(2) .cv{color:#34d399}
    .card:nth-child(3) .cv{color:#60a5fa}
    .card:nth-child(4) .cv{color:#fbbf24}
    .cs{font-size:10px;color:rgba(255,255,255,.5);margin-top:2px}

    /* quota */
    .quota{background:rgba(255,255,255,.04);border-radius:12px;padding:10px 12px;margin-bottom:12px;
      border:1px solid rgba(255,255,255,.06)}
    .qh{display:flex;justify-content:space-between;align-items:center;font-size:10.5px;color:rgba(255,255,255,.7);
      font-weight:600;letter-spacing:.4px;text-transform:uppercase;margin-bottom:6px}
    .qh .val{color:rgba(255,255,255,.95);font-family:'JetBrains Mono',monospace}
    .qbar{height:8px;border-radius:100px;background:rgba(255,255,255,.07);overflow:hidden;
      box-shadow:inset 0 1px 3px rgba(0,0,0,.3)}
    .qfill{display:block;height:100%;width:0;border-radius:100px;
      background:linear-gradient(90deg,#4ade80,#22d3ee);
      transition:width .6s cubic-bezier(.34,1.56,.64,1),background .4s ease}
    .qfill.warn{background:linear-gradient(90deg,#fbbf24,#fb923c)}
    .qfill.danger{background:linear-gradient(90deg,#f87171,#fb7185)}
    .qsub{display:flex;justify-content:space-between;font-size:10px;color:rgba(255,255,255,.45);margin-top:6px;margin-bottom:0;
      text-transform:none;font-weight:400;letter-spacing:0}

    /* legend */
    .legend{display:flex;flex-direction:column;gap:4px;background:rgba(255,255,255,.03);
      border-radius:12px;padding:8px 12px;margin-bottom:12px;border:1px solid rgba(255,255,255,.05)}
    .lg{display:flex;align-items:center;gap:7px;font-size:10px;color:rgba(255,255,255,.6);letter-spacing:.2px}
    .lg .dot{width:8px;height:8px;border-radius:3px;flex-shrink:0}
    .lg .dot.valley{background:#4ade80;box-shadow:0 0 6px rgba(74,222,128,.5)}
    .lg .dot.peak{background:#f87171;box-shadow:0 0 6px rgba(248,113,113,.5)}
    .lg b{color:rgba(255,255,255,.85);font-weight:600}

    /* actions */
    .actions{display:flex;gap:8px;margin-bottom:10px}
    .act{flex:1;padding:9px 0;border:none;border-radius:12px;background:rgba(255,255,255,.045);
      color:rgba(255,255,255,.72);font-size:12px;font-weight:600;cursor:pointer;
      border:1px solid rgba(255,255,255,.05);transition:all .25s ease;letter-spacing:.3px;
      display:flex;align-items:center;justify-content:center;gap:6px}
    .act:hover{background:rgba(255,255,255,.1);color:#fff;border-color:rgba(255,255,255,.12);
      transform:translateY(-1px);box-shadow:0 4px 14px rgba(0,0,0,.2)}
    .act.primary{background:rgba(74,222,128,.08);color:#4ade80;border-color:rgba(74,222,128,.09)}
    .act.primary:hover{background:rgba(74,222,128,.16);border-color:rgba(74,222,128,.18);
      box-shadow:0 4px 18px rgba(74,222,128,.1)}

    /* foot */
    .foot{font-size:9.5px;color:rgba(255,255,255,.45);text-align:center;letter-spacing:.2px;line-height:1.7}
    .foot .src{color:rgba(255,255,255,.6)}

    /* collapsed pill */
    .pill{position:fixed;top:76px;right:16px;z-index:2147483646;display:flex;align-items:center;gap:8px;
      padding:10px 14px;border-radius:100px;cursor:pointer;color:#eef2ff;
      background:linear-gradient(155deg,rgba(24,30,50,.92),rgba(13,17,31,.95));
      -webkit-backdrop-filter:blur(24px);backdrop-filter:blur(24px);
      border:1px solid rgba(255,255,255,.12);font-size:12px;font-weight:600;
      box-shadow:0 16px 44px rgba(0,0,0,.6);animation:dshm-in .4s cubic-bezier(.22,1.2,.36,1);
      transition:transform .25s ease;font-family:'JetBrains Mono',monospace}
    .pill:hover{transform:translateY(-2px)}
    .pill .pdot{width:9px;height:9px;border-radius:50%;background:#f87171;box-shadow:0 0 10px rgba(248,113,113,.7);
      animation:dshm-breathe 2s ease-in-out infinite}
    .pill.valley .pdot{background:#4ade80;box-shadow:0 0 10px rgba(74,222,128,.7)}
    .pill .pcost{color:#fff}
    .pill[hidden]{display:none}
  `;

  /* =====================================================================
     面板构建
     ===================================================================== */

  function buildPanel(root) {
    const style = document.createElement("style");
    style.textContent = STYLE;
    root.appendChild(style);

    const panel = document.createElement("div");
    panel.className = "panel";
    root.appendChild(panel);

    /* header */
    const dot = $("span", { className: "dot" });
    const title = $("div", { className: "title" },
      $("span", { className: "ico" }, "✦"),
      dot,
      "DEEPSEEK · 监控");
    const minBtn = $("button", { className: "hbtn", title: "折叠", innerHTML: "–", onclick: collapse });
    const closeBtn = $("button", { className: "hbtn", title: "隐藏", innerHTML: "✕", onclick: hidePanel });
    const hdr = $("div", { className: "hdr" }, title, $("div", { className: "hbtns" }, minBtn, closeBtn));
    panel.appendChild(hdr);

    /* status */
    const ringInner = $("div", { className: "ring-inner" });
    const ring = $("div", { className: "ring" }, ringInner, $("div", { className: "pulse p1" }), $("div", { className: "pulse p2" }));
    const hh = $("span", {}, "00"), mm = $("span", {}, "00"), ss = $("span", { className: "sec" }, "00");
    const dow = $("span", { className: "dow" }, "");
    const clock = $("div", { className: "clock", title: "" }, hh, ":", mm, ":", ss, dow);
    const badge = $("span", { className: "badge" }, "…");
    const ttext = $("span", { className: "ttext" }, "");
    const bj = $("span", { className: "bj" }, "");
    const status = $("div", { className: "status" },
      ring,
      $("div", { className: "sinfo" }, clock, $("div", { className: "tier" }, badge, ttext, bj)));
    status.addEventListener("click", poll);
    panel.appendChild(status);

    /* cards */
    const cardDefs = [
      ["🧾 Token", "今日消耗"],
      ["💰 费用", "今日预估"],
      ["💬 交互", "今日会话"],
      ["📈 平均", "Token / 次"],
    ];
    const cards = [];
    for (const [label, sub] of cardDefs) {
      const cv = $("div", { className: "cv" }, "0");
      const card = $("div", { className: "card" },
        $("div", { className: "cl" }, label),
        cv,
        $("div", { className: "cs" }, sub));
      card._cv = cv;
      cards.push(card);
    }
    const grid = $("div", { className: "cards" });
    for (const c of cards) grid.appendChild(c);
    panel.appendChild(grid);

    /* quota */
    const qPct = $("span", { className: "val" }, "0%");
    const qFill = $("i", { className: "qfill" });
    const qUsed = $("span", {}, "¥0.00");
    const qLimit = $("span", {}, "配额 ¥0");
    const quota = $("div", { className: "quota" },
      $("div", { className: "qh" }, $("span", {}, "今日配额使用率"), qPct),
      $("div", { className: "qbar" }, qFill),
      $("div", { className: "qsub" }, qUsed, qLimit));
    panel.appendChild(quota);

    /* legend */
    const legend = $("div", { className: "legend" },
      $("div", { className: "lg" }, $("i", { className: "dot valley" }),
        $("span", {}, "谷 ", $("b", {}, "0.5×"), " · 工作日其余时段 + 周末全天")),
      $("div", { className: "lg" }, $("i", { className: "dot peak" }),
        $("span", {}, "峰 ", $("b", {}, "1.0×"), " · 工作日 09:00-12:00 / 14:00-18:00")));
    panel.appendChild(legend);

    /* actions */
    const copyBtn = $("button", { className: "act", onclick: copyReport }, "📋 复制报告");
    const refreshBtn = $("button", { className: "act primary", onclick: poll }, "🔄 刷新");
    panel.appendChild($("div", { className: "actions" }, copyBtn, refreshBtn));

    /* foot */
    const foot = $("div", { className: "foot" });
    panel.appendChild(foot);

    /* collapsed pill */
    const pill = $("div", { className: "pill", hidden: true },
      $("span", { className: "pdot" }),
      $("span", {}, "¥0.00"),
      $("span", { className: "ptier" }, ""));
    pill.addEventListener("click", expand);
    root.appendChild(pill);

    /* =================================================================
       状态与数据
       ================================================================= */

    let data = null;
    let collapsed = false;
    let pollTimer = null;
    let clockTimer = null;
    let prevVals = [0, 0, 0, 0];
    let pos = null;

    /* clock */
    function tickClock() {
      const now = new Date();
      hh.textContent = pad2(now.getHours());
      mm.textContent = pad2(now.getMinutes());
      ss.textContent = pad2(now.getSeconds());
      const days = ["日", "一", "二", "三", "四", "五", "六"];
      dow.textContent = "周" + days[now.getDay()];
      clock.title = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ` +
        `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
      // 峰谷状态即时刷新（北京时区）
      const valley = isValleyNow();
      ring.classList.toggle("valley", valley);
      dot.className = "dot" + (valley ? "" : " peak");
      badge.textContent = valley ? "● 谷时段" : "● 高峰";
      badge.style.color = valley ? "#4ade80" : "#f87171";
      ttext.textContent = valley ? "半价 0.5×" : "全价 1.0×";
      bj.textContent = "北京 " + beijingClock(Date.now());
    }

    /* drag */
    hdr.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".hbtn")) return;
      pos = { ox: e.clientX - panel.offsetLeft, oy: e.clientY - panel.offsetTop };
      panel.setPointerCapture(e.pointerId);
    });
    hdr.addEventListener("pointermove", (e) => {
      if (!pos) return;
      const left = Math.min(Math.max(4, e.clientX - pos.ox), window.innerWidth - panel.offsetWidth - 4);
      const top = Math.min(Math.max(4, e.clientY - pos.oy), window.innerHeight - panel.offsetHeight - 4);
      panel.style.left = left + "px";
      panel.style.top = top + "px";
      panel.style.right = "auto";
      pill.style.left = left + "px";
      pill.style.top = top + "px";
      pill.style.right = "auto";
    });
    const endDrag = () => { pos = null; };
    hdr.addEventListener("pointerup", endDrag);
    hdr.addEventListener("pointercancel", endDrag);

    /* collapse / expand / hide */
    function collapse() {
      collapsed = true;
      panel.style.display = "none";
      pill.hidden = false;
      pill.style.display = "";
      if (data) {
        pill.querySelector(".pcost").textContent = fmtCNYShort(data.stats.cost);
        pill.querySelector(".ptier").textContent = (isValleyNow() ? "谷" : "峰") + " · 北京 " + beijingClock(Date.now());
        pill.classList.toggle("valley", isValleyNow());
      }
    }
    function expand() {
      collapsed = false;
      panel.style.display = "";
      pill.hidden = true;
      pill.style.display = "none";
    }
    function hidePanel() {
      panel.style.display = "none";
      pill.hidden = true;
      pill.style.display = "none";
      try { localStorage.setItem("dshm_panel_hidden", "1"); } catch { /* ignore */ }
    }

    /* poll：轮询 DSH 服务端 API */
    async function poll() {
      try {
        const res = await fetch("/api/dsh-monitor", { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const payload = await res.json();
        if (!payload || !payload.ok || !payload.stats) throw new Error("bad payload");
        data = payload;
        render();
      } catch {
        /* 面板保留，等待下次轮询 */
      }
    }

    /* number animation */
    function animateValue(el, from, to, formatter, dur) {
      const start = performance.now();
      const d = dur || 600;
      const step = (t) => {
        const k = Math.min(1, (t - start) / d);
        const eased = 1 - Math.pow(1 - k, 3);
        el.textContent = formatter(from + (to - from) * eased);
        if (k < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    }

    /* render */
    function render() {
      const d = data;
      if (!d || !d.stats) return;

      const valley = isValleyNow();
      const s = d.stats;

      animateValue(cards[0]._cv, prevVals[0], s.tokens, fmtInt);
      animateValue(cards[1]._cv, prevVals[1], s.cost, fmtCNY);
      animateValue(cards[2]._cv, prevVals[2], s.sessions, fmtInt);
      animateValue(cards[3]._cv, prevVals[3], s.avgPerSession, fmtInt);
      prevVals = [s.tokens, s.cost, s.sessions, s.avgPerSession];

      /* quota */
      const q = d.quota || { used: 0, limit: 0, pct: 0 };
      qPct.textContent = q.pct + "%";
      qFill.style.width = q.pct + "%";
      qFill.className = "qfill" + (q.pct >= 90 ? " danger" : q.pct >= 70 ? " warn" : "");
      qUsed.textContent = fmtCNY(q.used);
      qLimit.textContent = "配额 " + fmtCNY(q.limit);

      /* foot */
      const src = d.demoMode ? "演示数据" : "实时捕获";
      foot.innerHTML = "";
      foot.append(
        $("span", {}, `更新 ${pad2(new Date(d.updatedAt).getHours())}:${pad2(new Date(d.updatedAt).getMinutes())}:${pad2(new Date(d.updatedAt).getSeconds())}`),
        $("span", { className: "src" }, ` · 数据源 ${src}`),
        $("span", {}, ` · ${valley ? "谷" : "峰"} ${fmtCNYShort(s.cost)}`),
      );

      if (collapsed) {
        pill.querySelector(".pcost").textContent = fmtCNYShort(s.cost);
        pill.querySelector(".ptier").textContent = (valley ? "谷" : "峰") + " · 北京 " + beijingClock(Date.now());
        pill.classList.toggle("valley", valley);
      }
    }

    /* copy report */
    async function copyReport() {
      if (!data) return;
      const d = data;
      const s = d.stats;
      const p = d.prices || {};
      const price = (d.tier === "peak" ? p.peak : p.offpeak) || {};
      const lines = [
        "【DEEPSEEK 用量报告】" + s.date + " · " + (d.isValley ? "谷时段·半价" : "高峰时段·全价"),
        "今日 Token: " + fmtInt(s.tokens) + "（输入 " + fmtInt(s.inputTokens) + " / 缓存命中 " + fmtInt(s.cacheReadTokens ?? 0) + " / 输出 " + fmtInt(s.outputTokens) + "）",
        "今日费用: " + fmtCNY(s.cost) + "（高峰 " + fmtCNY(s.peakCost) + " / 谷时 " + fmtCNY(s.valleyCost) + "）",
        "交互次数: " + fmtInt(s.sessions) + " 次",
        "平均消耗: " + fmtInt(s.avgPerSession) + " Token/次",
        "配额使用: " + d.quota.pct + "%（" + fmtCNY(d.quota.used) + " / " + fmtCNY(d.quota.limit) + "）",
        "",
        "峰谷规则: 峰 工作日 09:00-12:00/14:00-18:00 ×1.0 | 谷 工作日其余时段 + 周末全天 ×0.5（2026-08-23 官方新规）",
        "模型: " + (p.model || "deepseek-v4-flash") + " · 单价(当前时段): 缓存命中 ¥" + (price.cached ?? "?") +
          "/1M · 未命中 ¥" + (price.uncached ?? "?") + "/1M · 输出 ¥" + (price.output ?? "?") + "/1M",
      ];
      const text = lines.join("\n");
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = "✅ 已复制";
      } catch {
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
        copyBtn.textContent = "✅ 已复制";
      }
      setTimeout(() => { copyBtn.textContent = "📋 复制报告"; }, 1500);
    }

    /* start */
    tickClock();
    clockTimer = setInterval(tickClock, 1000);
    pollTimer = setInterval(poll, 2000);
    poll();

    return { collapse, expand, hide: hidePanel };
  }

  /* =====================================================================
     入口（等待 DOM 就绪）
     ===================================================================== */

  function boot() {
    if (document.getElementById("dshm-host")) return;
    const host = document.createElement("div");
    host.id = "dshm-host";
    document.documentElement.appendChild(host);
    const root = host.attachShadow({ mode: "closed" });
    const api = buildPanel(root);

    try {
      if (localStorage.getItem("dshm_panel_hidden") === "1") api.hide();
    } catch { /* ignore */ }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();

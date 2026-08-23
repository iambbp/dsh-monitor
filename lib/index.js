/**
 * dsh-monitor — DEEPSEEK 监控插件（峰谷时段版）服务端
 *
 * 职责：
 *   - 监听会话事件（assistant/message 携带 TokenUsage），累计今日用量
 *   - 官方峰谷判定（北京时区）+ 官方价格表费用计算
 *   - 每日 00:00 自动滚存（保留 90 天历史）
 *   - 通过 /api/dsh-monitor 暴露 JSON 数据（前端悬浮窗轮询）
 *   - 通过 tapIndex 向 DSH 页面注入悬浮窗 UI 脚本（/dsh-monitor/ui.js）
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import z from "@deepseek-ai/schemastery";

const name = "dsh-monitor";
const inject = ["webServer"];

/** 插件配置（cordis.patch.yml 中 config 字段传入，例如：config: { quotaLimit: 50 }） */
const Config = z.object({
  /** 今日配额上限（元），悬浮窗配额进度条的分母 */
  quotaLimit: z.number().min(0).default(10),
});

/* =====================================================================
   常量：官方定价（元 / 百万 tokens）
   来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
   ===================================================================== */

const PRICING = {
  "deepseek-v4-flash": {
    peak:    { cached: 0.10, uncached: 3.0,  output: 9.0 },
    offpeak: { cached: 0.05, uncached: 1.5,  output: 4.5 },
  },
  "deepseek-v4-pro": {
    peak:    { cached: 0.30, uncached: 9.0,  output: 27.0 },
    offpeak: { cached: 0.15, uncached: 4.5,  output: 13.5 },
  },
};

/* =====================================================================
   北京时区工具
   ===================================================================== */

function bjParts(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    date: d.getUTCDate(),
    hours: d.getUTCHours(),
    minutes: d.getUTCMinutes(),
    seconds: d.getUTCSeconds(),
    md: d.getUTCHours() * 60 + d.getUTCMinutes(),
    // 北京时间星期：0=周日 … 6=周六
    day: d.getUTCDay(),
  };
}

function dateKey(ts) {
  const p = bjParts(ts);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.date).padStart(2, "0")}`;
}

/**
 * 官方峰谷规则（2026-08-23 起生效）：
 *   - 工作日（周一至周五）：高峰 = 北京 9:00-12:00、14:00-18:00；其余低谷
 *   - 周末（周六、周日）：全天统一按低谷价，不再区分峰谷
 */
function isPeakAt(ts) {
  const p = bjParts(ts);
  // 周末全天低谷
  if (p.day === 0 || p.day === 6) return false;
  const m = p.md;
  return (m >= 540 && m < 720) || (m >= 840 && m < 1080);
}

function emptyDay() {
  return {
    tokens: 0, cost: 0, sessions: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    peakCost: 0, valleyCost: 0,
  };
}

/* =====================================================================
   状态与持久化
   ===================================================================== */

function storagePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, "dsh-monitor.json");
}

let state = {
  ...emptyDay(),
  date: dateKey(Date.now()),
  history: {},
};

function loadState() {
  try {
    const p = storagePath();
    if (!existsSync(p)) return;
    const raw = JSON.parse(readFileSync(p, "utf8"));
    if (raw && typeof raw === "object" && raw.date) {
      state = { ...emptyDay(), ...raw };
      // sessions 直接随持久化文件恢复（自然日累计，与 Token 口径一致）
      if (raw.history && typeof raw.history === "object") state.history = raw.history;
    }
  } catch { /* 损坏则忽略 */ }
}

function persist() {
  try {
    const p = storagePath();
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(state));
  } catch { /* 持久化失败不阻断 */ }
}

/** 每日滚存：日期变化时把昨日数据存入历史，重置今日 */
function maybeRollover() {
  const today = dateKey(Date.now());
  if (state.date === today) return;
  if (state.date) {
    state.history[state.date] = { ...state, history: undefined };
  }
  // 裁剪历史（保留 90 天）
  const keys = Object.keys(state.history).sort();
  while (keys.length > 90) {
    delete state.history[keys.shift()];
  }
  state = { ...emptyDay(), date: today, history: state.history };
  persist();
}

/** 累计一次真实用量事件 */
function accumulate(usage, ts) {
  maybeRollover();
  const input     = Number(usage.inputTokens) || 0;
  const output    = Number(usage.outputTokens) || 0;
  const cacheRead = Number(usage.cacheReadTokens) || 0;
  const model = (typeof usage.model === "string" && PRICING[usage.model]) ? usage.model : "deepseek-v4-flash";
  const p = PRICING[model];
  const peak = isPeakAt(ts);
  const price = peak ? p.peak : p.offpeak;
  const cost =
    (cacheRead / 1e6) * price.cached +
    (input / 1e6) * price.uncached +
    (output / 1e6) * price.output;

  state.tokens += input + output + cacheRead;
  state.cost += cost;
  state.inputTokens += input;
  state.outputTokens += output;
  state.cacheReadTokens += cacheRead;
  if (peak) state.peakCost += cost;
  else state.valleyCost += cost;
  persist();
}

/* =====================================================================
   数据载荷（前端悬浮窗轮询）
   ===================================================================== */

/** 今日配额上限（元），由插件 config 提供，默认 10 */
let quotaLimit = 10;

function buildPayload() {
  const now = Date.now();
  const peak = isPeakAt(now);
  const model = "deepseek-v4-flash";
  const p = PRICING[model];
  const avgPerSession = state.sessions ? Math.round(state.tokens / state.sessions) : 0;
  return {
    ok: true,
    isValley: !peak,
    tier: peak ? "peak" : "valley",
    stats: {
      date: state.date,
      tokens: state.tokens,
      cost: state.cost,
      sessions: state.sessions,
      avgPerSession,
      inputTokens: state.inputTokens,
      outputTokens: state.outputTokens,
      cacheReadTokens: state.cacheReadTokens,
      peakCost: state.peakCost,
      valleyCost: state.valleyCost,
    },
    quota: {
      used: state.cost,
      limit: quotaLimit,
      pct: Math.min(100, Math.round(state.cost / quotaLimit * 100)),
    },
    prices: {
      model,
      peak: p.peak,
      offpeak: p.offpeak,
    },
    demoMode: false,
    updatedAt: now,
    peakHours: "工作日北京 9:00-12:00、14:00-18:00（周末全天低谷）",
    valleyHours: "工作日其余时段 + 周末全天（半价 0.5×）",
    // 周末全天低谷标记（悬浮窗/API 均可直接展示）
    isWeekend: bjParts(now).day === 0 || bjParts(now).day === 6,
  };
}

/* =====================================================================
   UI 脚本注入
   ===================================================================== */

let uiSource = null;
function getUiSource() {
  if (uiSource === null) {
    try {
      const url = new URL("./ui.js", import.meta.url);
      uiSource = readFileSync(fileURLToPath(url), "utf8");
    } catch {
      uiSource = "";
    }
  }
  return uiSource;
}

/* =====================================================================
   插件入口
   ===================================================================== */

function apply(ctx, config) {
  loadState();
  // 从插件配置读取配额上限（cordis.patch.yml 的 config 字段），未配置时用默认值
  if (config && typeof config.quotaLimit === "number" && config.quotaLimit >= 0) {
    quotaLimit = config.quotaLimit;
  }

  // 诊断计数器
  let diag = { eventsSeen: 0, assistantMessages: 0, withUsage: 0, accumulated: 0, eventTypes: {} };

  // 1. 监听会话事件：
  //    - turn/start（agent-loop 每次用户交互开启一个 turn）→ 交互次数 +1
  //    - assistant/message（携带 TokenUsage）→ 累计 Token / 费用
  //    user/message 事件仅 agent-loop 决策后触发，web 直连消息不走该路径，
  //    不可靠；turn/start 每次交互必触发且不含工具 step，作为交互口径。
  ctx.on("session/event", (session, event) => {
    diag.eventsSeen++;
    if (!event) return;
    // 事件类型分布（诊断）
    diag.eventTypes[event.type] = (diag.eventTypes[event.type] || 0) + 1;

    if (event.type === "turn/start") {
      diag.turnStarts = (diag.turnStarts || 0) + 1;
      maybeRollover();
      state.sessions += 1;
      persist();
      return;
    }

    if (event.type === "user/message") {
      // user/message 的 data 直接是 UserMessage 对象（source 在顶层，非包裹）
      // 仅作诊断参考，不再作为交互计数（触发不可靠）
      diag.userMessages = (diag.userMessages || 0) + 1;
      const src = event.data?.source;
      if (src && src.kind === "user") diag.userMessagesCounted = (diag.userMessagesCounted || 0) + 1;
      return;
    }

    if (event.type !== "assistant/message") return;
    diag.assistantMessages++;
    const data = event.data;
    if (!data || data.usage === undefined) return;
    diag.withUsage++;
    try {
      accumulate(data.usage, event.time ?? Date.now());
      diag.accumulated++;
    } catch { /* 单条事件失败不影响会话流 */ }
  });

  // 2. 数据 API：GET /api/dsh-monitor
  ctx.webServer.register({
    kind: "exact",
    path: "/api/dsh-monitor",
    handler: (req, res) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ...buildPayload(), _diag: diag }));
    },
  });

  // 3. 悬浮窗 UI 脚本：GET /dsh-monitor/ui.js
  ctx.webServer.register({
    kind: "exact",
    path: "/dsh-monitor/ui.js",
    handler: (req, res) => {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(getUiSource());
    },
  });

  // 4. 向 index.html 注入悬浮窗脚本（幂等）
  ctx.webServer.tapIndex((html) => {
    if (html.includes("dsh-monitor/ui.js")) return html;
    return html.replace("</body>", '<script src="/dsh-monitor/ui.js"></script></body>');
  });

  // 5. 每日滚存定时器（30 秒检查一次）
  const timer = setInterval(maybeRollover, 30000);
  ctx.effect(() => () => clearInterval(timer));

  ctx.logger?.info?.("[dsh-monitor] 已启动：/api/dsh-monitor + 悬浮窗注入");
}

export { apply, inject, name, Config };
export default { apply, inject, name, Config };

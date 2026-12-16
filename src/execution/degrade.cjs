/**
 * ============================================================
 *  作者：UltimateREN
 *  日期：2026-10-30
 *  版权声明：本代码归 UltimateREN 所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 内容拦截降级状态机：按 Node 形态重写，状态机以「中立 prompt 重试一次 → 标记 content_blocked → 走同账号退避重试」为约束，禁止把上游原文转给客户端。
//
// ── 它解决什么 ───────────────────────────────────────────────
// 出站伪装 mimic / passthrough 模式下，请求体被上游内容策略逐字命中（HTTP 400 + 审核
// 文案，或上游网关带 SENSITIVE / blocked 关键词的 400/403）时，绝大多数是指纹误报：
// 客户端注入的 system 模板句被逐字匹配拦下，而账号本身健康（余额够、没限流、session
// 没死）。此时的动作是：
//
//   ① 本次请求立刻换最小中性提示词（NEUTRAL_PROMPT）同账号重发一次；
//   ② 同时触发降级：之后一段时间里，mimic / passthrough 模式的请求直接带着中性提示词
//      出门，不再先撞一次 400 再补救。
//
// ── 降级期到**次日 00:00（UTC+8）**结束 ──────────────────────
// 与官方案例同一个重置口径：内容拦截窗口通常与「当天」绑定（上游侧的风控按天统计），
// 次日零点是一次天然的重置点 —— 「无限期降级」会让用户在问题早就消失之后仍然拿不到
// 自己的 system 提示词。
//
// ── 状态放内存、重启清零 ──────────────────────────────────────
// 它是运行期状态而不是配置：进程重启等于一次人工介入（用户多半正是因为撞了 400 才
// 重启），把降级带过去没有意义。落盘还会引入「什么时候该清」的第二套判据（跨天？
// 跨版本？），得不偿失。
//
// ── 触发不续期 ───────────────────────────────────────────────
// 降级期内再次触发**不延长**截止时间（保持最早那个零点）：否则一条持续报错的客户端
// 会把降级期无限推后，等于永久降级。
//
// ── 状态按**渠道**分格，不是模块级一个变量 ────────────────────
// 改造前是单个 `let untilMs`：内容拦截的判定与处置都是**这一家**的事（拦的是它的
// 审核器、要避的也是它的审核器），共用一格会产生两种错：
//   · A 家撞了审核 → 降级中 → B 家的请求也带着中性提示词出门：用户在 B 家
//     莫名其妙丢了 system，而 B 家从来没拦过；
//   · B 家一次正常触发把 A 家**已经快到期**的窗口顶到明天（不续期只保最早零点，
//     跨渠道时这条保护恰好失效 —— 先触发的那个反而被后来者续了命）。
// 键缺失时用 `GLOBAL_KEY`：单渠道插件与既有调用（不传 scope）行为与改造前逐字一致。
//
// ── 接入点 ─────────────────────────────────────────────────
//   · src/execution/content-remediation.cjs 的 withContentRemediation()：首次尝试前问
//     `active(scope)`（降级中直接用 `NEUTRAL_PROMPT` 换掉 system）；
//     撞上内容拦截（未产出内容 + replay safe + 400/403/451 + `isContentBlock`）后调
//     `trigger(scope)` 并用 `neutralize(input)` 同链路重发一次；
//   · 没有「撤销」按钮：aligned 官方案例没有（重启即恢复），保持语义一致。
"use strict";

/** UTC+8 的固定偏移（毫秒）。中国标准时间没有夏令时，Asia/Shanghai 恒为 +08:00。 */
const CST_OFFSET_MS = 8 * 3600 * 1000;
/** 一天的毫秒数 */
const DAY_MS = 86_400_000;
/** 未给渠道时的兜底格：与改造前的模块级单变量语义等价（单渠道调用零迁移成本） */
const GLOBAL_KEY = "*";

/** 渠道 → 降级截止时刻（UTC 毫秒）；不在表里 = 未触发 */
const windows = new Map();

/** 归一格键：接受渠道 id / { channel } / undefined 三种形态，脏值一律落到 GLOBAL_KEY。
 *  不做「未知渠道就当没降级」的乐观解释：那会让传错 scope 的调用静默共享全局格。 */
function keyOf(scope) {
  if (scope == null) return GLOBAL_KEY;
  if (typeof scope === "string") return scope.trim() || GLOBAL_KEY;
  if (typeof scope === "object") {
    const id = scope.channel || scope.channelId || scope.providerId;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return GLOBAL_KEY;
}

/** 最小中性提示词：内容降级时把原本的 system 提示词整体替换为它。
 *  保持短、不携带任何指纹特征，正文本身不参与风控字面匹配。 */
const NEUTRAL_PROMPT = "You are a helpful assistant.";

/** 该渠道处于降级期返回 true；不在降级期或已到点自动恢复返回 false */
function active(scope) {
  const key = keyOf(scope);
  const untilAt = windows.get(key) || 0;
  if (!untilAt) return false;
  if (untilAt <= Date.now()) { windows.delete(key); return false; }
  return true;
}

/** 该渠道的降级截止时刻（毫秒）；不在降级期返回 0 */
function until(scope) {
  const untilAt = windows.get(keyOf(scope)) || 0;
  return untilAt > Date.now() ? untilAt : 0;
}

/** 触发某渠道的降级：返回本次生效的截止时刻。
 *  已在降级期内**不续期**：保持最早那个零点，直接返回原值 */
function trigger(scope) {
  const key = keyOf(scope);
  const now = Date.now();
  const cur = windows.get(key) || 0;
  if (cur > now) return cur;
  const untilAt = nextMidnightCst(now);
  setWindow(key, untilAt);
  return untilAt;
}

/** 手动解除降级（设置页「立即恢复」用；非官方配套，但语义上合理 —— 用户当场改提示词后
 *  不该还要等到零点）。重启同样的恢复效果，所以只是交互上的便利。
 *  **不传 scope = 全清**（与改造前的 clear() 等价），传则只解这一家。 */
function clear(scope) {
  if (scope == null) { windows.clear(); return; }
  windows.delete(keyOf(scope));
}

/** 键数量上限：渠道数量是个位数到几十，这个上限只防「调用方误把会话 id / 请求 id
 *  当 scope 传进来」——那种写法会让这张表随流量线性增长且永不过期（唯一的键泄漏面）。 */
const WINDOW_MAX_KEYS = 256;

function setWindow(key, untilMs) {
  if (windows.size >= WINDOW_MAX_KEYS && !windows.has(key)) {
    // 满了先清已过期的；仍满就淘汰最早到期的（宁可少记一家的降级，不可无界增长）
    const now = Date.now();
    for (const [k, u] of windows) if (u <= now) windows.delete(k);
    if (windows.size >= WINDOW_MAX_KEYS) {
      let oldestKey = null, oldest = Infinity;
      for (const [k, u] of windows) if (u < oldest) { oldest = u; oldestKey = k; }
      if (oldestKey !== null) windows.delete(oldestKey);
    }
  }
  windows.set(key, untilMs);
}

/** 全部渠道的降级窗口（诊断/日志页用；已过期的一并剔除） */
function view(now = Date.now()) {
  const out = {};
  for (const [key, untilAt] of windows) if (untilAt > now) out[key] = untilAt;
  return out;
}

/** `now` 之后最近的 UTC+8 零点（毫秒）。
 *  边界语义与官方逐条一致：
 *    · 23:59 → 次日 00:00；
 *    · 恰好 00:00 → **次日** 00:00（刚过零点，下个零点是明天）。
 *  实现：平移到 CST 视角（+8h），当天零点 = floor(shifted / DAY) * DAY，再加一天。 */
function nextMidnightCst(nowMs) {
  const shifted = nowMs + CST_OFFSET_MS;
  // floor 用 Math.floor 而非 Math.trunc：负数时刻也要落在正确整天边界上（1970 前不重要，
  // 但语义还是要对）
  const startOfToday = Math.floor(shifted / DAY_MS) * DAY_MS;
  return startOfToday + DAY_MS - CST_OFFSET_MS;
}

/** 命中这条文案即按「内容拦截」处理。
 *  摘自官方判定来源：上游对 system / user 正文做逐字匹配，命中即 400 / 403 + 审核文案；
 *  措辞不固定，但必含 SENSITIVE / blocked / review / 审核 之一。
 *  注意：只认 upstream 4xx（400/403/451）上的错误文案；其它错误的英文文本里若凑巧出现
 *  这些词不触发 —— 调用方先判 status 再进这里。 */
const BLOCK_MARKERS = [
  "content_policy",
  "content policy",
  "content_policy_violation",
  /sensitive_word|敏感词/,
  /content.*(review|审核|moderat|filter)/i,
  /unsafe.*content|content.*unsafe/i,
  /policy.*(violation|breach)|violate.*policy/i,
  /content.*(blocked|拒绝|违规)/i,
  /review.*(flag|触发)/i,
  // 中文审核直词（上游中文网关常见：您的请求包含违规内容 / 内容审核不通过 / 触发安全规则）
  /违规|审[核察]不通过|触发安全|安全.*(规则|策略)|内容.*(违规|不通过|审核)/,
  // 英文字面拒绝（policy / moderation）在「上游 4xx 分类文案」里带得广，
  // 但配额 / credit / 429 不会被这条链命中（调用方先判 status === 400/403/451）
  /moderation|request.?refus|disallowed/,
];

/** 判定错误文案是否属于内容拦截（status 在外层判过，这里只看文案关键词） */
function isContentBlock(errText) {
  const s = String(errText || "");
  if (!s) return false;
  for (const m of BLOCK_MARKERS) {
    if (typeof m === "string") {
      if (s.includes(m)) return true;
    } else if (m.test(s)) {
      return true;
    }
  }
  return false;
}

module.exports = {
  active,
  until,
  trigger,
  clear,
  view,
  isContentBlock,
  NEUTRAL_PROMPT,
  GLOBAL_KEY,
};

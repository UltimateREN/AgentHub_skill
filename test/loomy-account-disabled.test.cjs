"use strict";
// 账号停用与登录过期的归因分界自测。
//
// 为什么专门钉这一组：停用（永久、人工处理前不自愈）与登录过期（可刷新自愈）都从
// 同一个 HTTP 403 入口进来，判定顺序错一位，行为就完全反转：
//   · 误判成过期 → 号池反复刷一个永久失效的凭据，号既不冷却也不出池；
//   · 误判成停用 → 可恢复的号被人工介入前一直锁着。
// 两类错误的代价都不小，而症状都只体现在"这个号怎么老不行"上，看代码很容易看漏，
// 所以用入参组合直接钉死判据。

const assert = require("node:assert");
const { errorFor, accountDisabled } = require("../src/providers/loomy/provider.cjs");

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

// ── 1. 停用码本身 ──────────────────────────────────────────────
check("1 业务码 100003 判为停用", () => assert.strictEqual(accountDisabled("100003"), true));
check("1 数字形态 100003 也判为停用", () => assert.strictEqual(accountDisabled(100003), true));
check("1 文案『账号已被停用』判为停用", () => assert.strictEqual(accountDisabled("", "您的账号已被停用，请联系管理员"), true));
check("1 已知鉴权码不误判为停用", () => assert.strictEqual(accountDisabled("100002"), false));
check("1 空值不误判为停用", () => assert.strictEqual(accountDisabled(undefined, ""), false));
check("1 普通限流码不误判为停用", () => assert.strictEqual(accountDisabled("429", "too many requests"), false));

// ── 2. HTTP 403 + 停用码：必须归停用，且状态码保持 403 ───────────
check("2 403+100003 → ACCOUNT_DISABLED", () => {
  const e = errorFor(403, "100003", "账号已被停用");
  assert.strictEqual(e.code, "ACCOUNT_DISABLED");
});
check("2 状态码保持 403（不得改写成 401 伪装成过期）", () => {
  const e = errorFor(403, "100003", "账号已被停用");
  assert.strictEqual(e.status, 403);
});
check("2 作用域为账号（触发号池按账号处置，而非安排重登）", () => {
  const e = errorFor(403, "100003", "");
  assert.strictEqual(e.scope, "account");
  assert.strictEqual(e.category, "account");
});
check("2 replay 为 safe（换号无副作用）", () => {
  assert.strictEqual(errorFor(403, "100003", "").replay, "safe");
});

// ── 3. 对照：403 无停用码时仍按鉴权处理（放宽没有过头）────────────
check("3 403 无停用码 → 仍是 AUTH_REQUIRED", () => {
  const e = errorFor(403, "999999", "forbidden");
  assert.strictEqual(e.code, "AUTH_REQUIRED");
});
check("3 401 → AUTH_REQUIRED 且状态码归一为 401", () => {
  const e = errorFor(401, "100002", "");
  assert.strictEqual(e.code, "AUTH_REQUIRED");
  assert.strictEqual(e.status, 401);
  assert.strictEqual(e.category, "auth");
});
check("3 已知鉴权码在任意状态下都归 auth", () => {
  const e = errorFor(502, "020002", "");
  assert.strictEqual(e.code, "AUTH_REQUIRED");
});

// ── 4. 流内形态（HTTP 200 + 业务码）同样识别停用 ─────────────────
check("4 200 + 100003 → ACCOUNT_DISABLED", () => {
  const e = errorFor(200, "100003", "账号已被停用");
  assert.strictEqual(e.code, "ACCOUNT_DISABLED");
  assert.strictEqual(e.status, 403);
});
check("4 仅文案命中（无业务码）也判停用", () => {
  const e = errorFor(200, "", "很抱歉，您的账号已被停用");
  assert.strictEqual(e.code, "ACCOUNT_DISABLED");
});

// ── 5. 判定优先级：停用必须先于内容拦截 ─────────────────────────
// 二者同时命中时，"号被停了"是唯一可信结论；若先判拦截，一个永不自愈的号会被
// 记成"本次提问被拒"，从而既不冷却也不出池。
check("5 停用码与拦截文案同时命中 → 停用优先", () => {
  const e = errorFor(403, "100003", "内容安全策略拒绝该请求");
  assert.strictEqual(e.code, "ACCOUNT_DISABLED");
});
check("5 无停用码、仅拦截文案 → 仍按内容拦截（拦截路径未被削弱）", () => {
  const e = errorFor(400, "", " violates our content policy 抱歉 无法回答此类问题");
  assert.strictEqual(e.code, "CONTENT_REJECTED");
});
check("5 限流仍照旧归 rate", () => {
  const e = errorFor(429, "888888", "rate limited");
  assert.strictEqual(e.code, "RATE_LIMITED");
  assert.strictEqual(e.status, 429);
  assert.strictEqual(e.scope, "account-model");
});
check("5 未知错误兜底为 invocation（不冷却任何号）", () => {
  const e = errorFor(500, "", "internal error");
  assert.strictEqual(e.code, "UPSTREAM_FAILED");
  assert.strictEqual(e.scope, "invocation");
});

// ── 6. 主程序侧处置链路必须认得这个码 ───────────────────────────
// 这两个模块属于主仓库。插件单独 clone / 单仓 CI 里没有兄弟目录，按本仓库既有约定
// （见 packaging-feed.test.cjs）跳过并说明，不能让自测硬依赖两个本地仓库的相对位置。
const fs = require("node:fs");
const path = require("node:path");
const hostRoot = path.join(__dirname, "..", "..", "AgentHub");
const retryFile = path.join(hostRoot, "electron", "backend", "localgw", "retry-policy.cjs");
const routeFile = path.join(hostRoot, "electron", "backend", "localgw", "route-assist.cjs");
if (fs.existsSync(retryFile) && fs.existsSync(routeFile)) {
  const retryPolicy = require(retryFile);
  const routeAssist = require(routeFile);
  check("6 主程序把 ACCOUNT_DISABLED 归一到账号风控档（与既有 3012 类同路径）", () => {
    assert.strictEqual(retryPolicy.normalizeCode("ACCOUNT_DISABLED"), "account_blocked");
  });
  check("6 归一后走垫底处置（会出池让位），而不是无动作", () => {
    assert.strictEqual(routeAssist.failureAction("ACCOUNT_DISABLED", "account"), "sunk");
  });
  check("6 非账号作用域下仍然不罚号（不受本次新增影响）", () => {
    assert.strictEqual(routeAssist.failureAction("ACCOUNT_DISABLED", "service"), "none");
  });
} else {
  console.log("SKIP ⑥ 未找到兄弟主仓库 AgentHub（插件单独 clone / 单仓 CI 属正常），宿主处置链路断言跳过");
}

// ── 7. 私有响应体不外泄（沿用既有约定）─────────────────────────
check("7 对外字段里不带原始响应体", () => {
  const e = errorFor(403, "100003", "内部诊断信息 token=abc.secret");
  const outward = JSON.stringify({ code: e.code, message: e.message, category: e.category, scope: e.scope, replay: e.replay, status: e.status });
  assert.ok(!outward.includes("abc.secret"), "原始响应体泄漏到对外字段");
  assert.ok(!String(e.message).includes("abc.secret"), "停用文案里不应带上游原文");
});

console.log(`  ✓ loomy 停用/鉴权分界：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }

"use strict";
/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-08
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 错误码形状校验与流帧判据自测。
//
// 两个真实故障形状：
//   ① 上游把请求 id / trace id 塞进 code 字段，不经校验就拼进对外文案，用户看到一串
//      无语义十六进制、运维误当新业务码去查码表，并且它还会进 oplog 的 err_code 列，
//      把按错误码聚合的统计打散成每行唯一。
//   ② 流内出现"没有事件名、但带非零业务码"的错误帧时，旧实现把它当作不认识的事件跳过，
//      流结束后统一报 empty response —— 真实原因（额度用尽/模型不可用/会话失效）被完全丢掉，
//      于是既不冷却也不换号，只剩一条误导性的日志。

const assert = require("node:assert");
const fs = require("node:fs");
const { isSafeErrorCode, pickErrorCode } = require("../src/execution/error-redact.cjs");
const { classifyTrae } = require("../src/providers/trae/provider.cjs");

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

// ── 1. 随机标识必须被拒（这是本项存在的理由）──────────────────
const ID_LIKE = [
  "550e8400-e29b-41d4-a716-446655440000",         // UUID
  "a1b2c3d4e5f60718293a4b5c6d7e8f90",              // 32 位 hex
  "0123456789abcdef0123456789abcdef-0123",         // hex + 连字符
  "f47ac10b58cc4372a5670e02b2c3d479",
];
for (const v of ID_LIKE) {
  check(`1 随机标识形状被拒：${v.slice(0, 12)}…`, () => assert.strictEqual(isSafeErrorCode(v), false));
}
check("1 纯数字时间戳/状态码不是业务码", () => {
  assert.strictEqual(isSafeErrorCode("1735689600000"), false);
  assert.strictEqual(isSafeErrorCode("500"), false);
});
check("1 空与脏值一律拒", () => {
  for (const v of ["", "   ", null, undefined, 0, "0", {}, []]) assert.strictEqual(isSafeErrorCode(v), false);
});
check("1 含空格或标点的是文案不是码", () => {
  assert.strictEqual(isSafeErrorCode("quota exhausted"), false);
  assert.strictEqual(isSafeErrorCode("code:1005"), false);
  assert.strictEqual(isSafeErrorCode("rate.limit"), false);
});
check("1 超长（>40）判为不可信", () => assert.strictEqual(isSafeErrorCode("A".repeat(41)), false));

// ── 2. 真实业务码必须放行（过严会丢失排障信息）─────────────────
for (const v of ["RATE_LIMITED", "PlanLimit", "quota-exhausted", "InvalidParameter", "Throttling", "model_not_found", "X-Err-1"]) {
  check(`2 业务码放行：${v}`, () => assert.strictEqual(isSafeErrorCode(v), true));
}
check("2 渠道本地伪码前缀可按参数拒", () => {
  assert.strictEqual(isSafeErrorCode("trae_internal_500", { denyPrefixes: ["trae_"] }), false);
  assert.strictEqual(isSafeErrorCode("trae_internal_500"), true);   // 未传参数时按形状仍合法
});
check("2 明确排除值可参数化拒绝", () => {
  assert.strictEqual(isSafeErrorCode("local_precondition", { denyValues: ["local_precondition"] }), false);
});
check("2 短于 id 判阈的十六进制不误拒（否则误伤真码）", () => {
  assert.strictEqual(isSafeErrorCode("deadbeef"), true);
});

// ── 3. 多路径取码：取第一个安全的，不安全继续找 ────────────────
const PATHS = ["/ResponseMetadata/Error/Code", "/error/code", "/code", "/Code"];
check("3 命中云 API 风格路径", () => {
  assert.strictEqual(pickErrorCode({ ResponseMetadata: { Error: { Code: "Throttling" } } }, PATHS), "Throttling");
});
check("3 命中嵌套 error.code", () => assert.strictEqual(pickErrorCode({ error: { code: "PlanLimit" } }, PATHS), "PlanLimit"));
check("3 code 是 trace id 时不误取", () => {
  assert.strictEqual(pickErrorCode({ code: "550e8400-e29b-41d4-a716-446655440000" }, PATHS), "");
});
check("3 前一路径脏值时回落到下一可用路径", () => {
  const body = { error: { code: "1234567890abcdef1234567890abcdef" }, Code: "InvalidParameter" };
  assert.strictEqual(pickErrorCode(body, PATHS), "InvalidParameter");
});
check("3 非字符串码不参与取用", () => assert.strictEqual(pickErrorCode({ code: 1005 }, PATHS), ""));
check("3 畸形 body 安全", () => {
  assert.strictEqual(pickErrorCode(null, PATHS), "");
  assert.strictEqual(pickErrorCode("string", PATHS), "");
  assert.strictEqual(pickErrorCode({}, []), "");
});
check("3 深层路径缺中间层不抛", () => assert.strictEqual(pickErrorCode({ a: 1 }, ["/x/y/z"]), ""));

// ── 4. 分类：形状校验只影响回显，不得削弱分类能力 ──────────────
check("4 数字码分类保持原样（plan 额度）", () => {
  const e = classifyTrae(200, 1005, "plan used up");
  assert.strictEqual(e.code, "PLAN_LIMIT");
  assert.strictEqual(e.scope, "account");
});
check("4 超大输入被判请求级、不冷却账号", () => {
  const e = classifyTrae(200, 0, "context length exceeded");
  assert.strictEqual(e.code, "INPUT_TOO_LARGE");
  assert.strictEqual(e.scope, "invocation");
});
check("4 413 优先于文案匹配（顺序敏感）", () => {
  assert.strictEqual(classifyTrae(413, 0, "1005 plan").code, "INPUT_TOO_LARGE");
});
check("4 未知码兜底不抛且不冒充具体错误", () => {
  const e = classifyTrae(200, 999999, "some brand new upstream text");
  assert.strictEqual(e.code, "UPSTREAM_FAILED");
});

// ── 5. 流帧判据结构断言（在生成器内，无法直接喂帧，用源码守）───
const src = fs.readFileSync(require.resolve("../src/providers/trae/provider.cjs"), "utf8");
check("5 坏帧不再无脑静默丢弃（有计数并可归因）", () => {
  assert.ok(/catch \{ badFrames \+= 1; continue; \}/.test(src), "仍是 catch { continue; }");
  assert.ok(/badFrames\s*\?\s*classifyTrae/.test(src), "计数未参与最终归因");
});
check("5 非对象帧单独识别（不冒充一次成功解析）", () => {
  assert.ok(/typeof data !== "object"/.test(src));
});
check("5 无事件名但带非零业务码的帧被当作错误（不再漏判成空响应）", () => {
  assert.ok(/if \(!event\) \{/.test(src));
  assert.ok(/data\.code \?\? data\.error_code/.test(src));
  // 200 与 0 都不算错误（部分上游把成功也写成 code:200）
  assert.ok(/bareCode !== 200/.test(src));
});
check("5 空响应与协议不匹配区分开报（否则运维会被引向换号）", () => {
  assert.ok(/无法解析/.test(src) && /empty response/.test(src));
});
check("5 错误码回显经过形状校验（trace id 不再冒充业务码）", () => {
  assert.ok(/isSafeErrorCode\(trimmed/.test(src));
  assert.ok(/require\("\.\.\/\.\.\/execution\/error-redact\.cjs"\)/.test(src), "未复用公共判据（各写一份必漂移）");
});
check("5 文案不被重复包裹同一前缀", () => {
  assert.ok(/alreadyPrefixed/.test(src));
});
check("5 分类入参未被形状校验改变（第二参仍固定 0）", () => {
  assert.ok(/return classifyTrae\(status, 0, `/.test(src),
    "回显校验顺带改变了分类行为，属越界修改");
});

console.log(`  ✓ 错误码形状与流帧判据：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }

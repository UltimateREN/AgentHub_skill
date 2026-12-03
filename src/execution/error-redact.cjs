/**
 * ============================================================
 *  作者：UltimateREN
 *  日期：2026-12-03
 *  版权声明：本代码归 UltimateREN 所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 *  ============================================================
 */
// 对外错误文案里的凭据剔除（各渠道共用，**不要在 provider 里各写一份**）
//
// ── 为什么要有这一层 ─────────────────────────────────────────
// 各家把上游错误构造给客户端时，习惯写法是 `… 上游返回 <status>：<上游原文>`。
// 而上游回显请求内容是最常见的事（网关排障最喜欢"把你发过来的东西打回来"），
// 那一刻 `Authorization: Bearer <token>` / refreshToken / Cookie 就顺着错误文案
// 进了宿主 oplog、进了请求详情界面、进了插件自己的诊断文件。
// 这条链路平时完全正常，只有**出错那一次**才泄露，是典型的"查不到根因"类事故。
//
// ── 机制对齐示例，落点不同 ───────────────────────────────────
// 示例 `wasm/workbuddy/src/errors.rs:102-110` 的 `clean(msg, [accessToken, refreshToken])`
// 是在渠道内部各调一次；这里抽成公共模块，理由与本项目其它公共层一致：
// **词表/顺序/掩码只要有两份，就一定会有渠道漏改**（本项目此前已经因为
// 错误分类抄了两份而吃过口径漂移，见 src/execution/upstream-errors.cjs 的说明）。
"use strict";

/** 替换标记。刻意用中文：上游原文里出现它的概率为零，不会出现"把原文的正常词也打掉"的误伤，
 *  并且日志里一眼能看出这里曾经有过一个凭据（而不是以为上游本来就写了这么一句）。 */
const SECRET_MASK = "[已隐藏]";

/** 短于这个长度的值不参与替换。
 *  防的是"把普通词当凭据"：真实 token 至少几十字符，而 6 位以下的值很可能恰好是
 *  上游文案里的常见片段（例如 token 恰好是 "ok" 之类的脏数据），全量替换会把错误
 *  说明改成谁也看不懂的样子，反而失去排障价值。 */
const MIN_SECRET_LEN = 6;

/** 输出上限（字符）。与示例同款 2000：文案再长也不是排障需要的信息，
 *  而且要防"上游回吐整份请求体"把日志撑爆。 */
const MAX_TEXT_LEN = 2000;

/**
 * 把 `value` 里出现过的凭据值替换成掩码。
 *
 * 按**长度倒序**替换是必须的，不是风格问题：refreshToken 常常与 accessToken
 * 共享前缀甚至互为子串，先替换短的会把长的打断成残片，导致长的那个原样留下。
 *
 * @param {unknown} value   待洗的文案（非字符串按 String() 处理，null/undefined → 空串）
 * @param {string[]} secrets 已知凭据值集合（调用方只传真实凭据，别把版本号/签名塞进来）
 * @returns {string}
 */
function redactSecrets(value, secrets) {
  let text = String(value == null ? "" : value);
  if (!text) return text;
  const list = (Array.isArray(secrets) ? secrets : [])
    .map(item => String(item == null ? "" : item).trim())
    .filter(item => item.length >= MIN_SECRET_LEN)
    // 去重后再排序：同一个值传两遍会做两遍 split/join，纯浪费
    .filter((item, index, all) => all.indexOf(item) === index)
    .sort((a, b) => b.length - a.length);
  for (const secret of list) {
    // `split("")` 会在每个字符间插入掩码 —— 空串必须挡在外面（上游 secrets 里空字段很常见）
    if (secret && text.includes(secret)) text = text.split(secret).join(SECRET_MASK);
  }
  return text.length > MAX_TEXT_LEN ? text.slice(0, MAX_TEXT_LEN) : text;
}

/**
 * 从凭据对象里挑出「绝不能外泄」的字段值。
 * 白名单制而不是「把对象所有字符串值都算上」：`identity`/`provider`/`uid` 这类
 * 稳定标识出现在文案里是有用的排障线索，全打掉会让日志失去意义。
 *
 * @param {object|null|undefined} secrets
 * @returns {string[]}
 */
function secretValues(secrets) {
  if (!secrets || typeof secrets !== "object") return [];
  return ["token", "accessToken", "access_token", "refreshToken", "refresh_token", "idToken",
    "authorization", "cookie", "cookies", "apiKey", "api_key", "ticket", "stoken", "sToken"]
    .map(key => secrets[key])
    .filter(value => typeof value === "string" && value.trim());
}

module.exports = { SECRET_MASK, MIN_SECRET_LEN, MAX_TEXT_LEN, redactSecrets, secretValues };

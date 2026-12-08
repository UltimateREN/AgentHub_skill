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
// ── 机制来源与落点 ───────────────────────────────────────────
// 上游渠道普遍是在各自错误处理里内联做一次凭据剔除；这里抽成公共模块，理由与本项目
// 其它公共层一致：**词表/顺序/掩码只要有两份，就一定会有渠道漏改**（本项目此前已经因为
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

/** 错误码可回显的最大长度：真实业务码都很短，超长的"码"基本是被塞进来的原文或 id。 */
const MAX_CODE_LEN = 40;
/** 达到这个长度且全由十六进制字符与连字符组成时，判定为随机标识（请求 id / trace id 的形状），
 *  而不是业务错误码。32 位 UUID 去掉连字符后正好落在这条线之上。 */
const ID_SHAPED_MIN_LEN = 24;

/**
 * 判断一个值是否可以**当作错误码对外回显**。
 *
 * 为什么必须判：上游经常把请求 id / trace id 塞进错误体的 `code` 字段（或干脆把它拼进 message）。
 * 不经形状校验就回显，用户在界面上会看到一串无语义十六进制，运维排查时误以为那是一个新的业务码、
 * 去查一张根本不存在的码表；更糟的是这个字符串还会进 oplog 的 err_code 列，
 * 让按错误码聚合的统计被成千上万个"唯一码"打散，等于统计功能失效。
 *
 * 判据是白名单式的形状约束：必须有字母、只含码类字符、长度受限、且不能是随机 id 的形状。
 *
 * @param {unknown} value 候选错误码
 * @param {object} [opts]
 * @param {string[]} [opts.denyPrefixes] 渠道专属的本地伪码前缀（如某些渠道用 `xxx_` 表示本地校验失败，
 *                                       它不是上游业务码，回显出去同样只会造成误解）
 * @param {string[]} [opts.denyValues]   明确不该回显的具体值
 * @returns {boolean}
 */
function isSafeErrorCode(value, opts = {}) {
  const s = typeof value === "string" ? value : String(value == null ? "" : value);
  if (!s || s.length > MAX_CODE_LEN) return false;
  if (s === "0") return false;                       // 0 通常表示"成功"，作为错误码回显只会误导
  const denyValues = opts.denyValues || [];
  if (denyValues.includes(s)) return false;
  const denyPrefixes = opts.denyPrefixes || [];
  if (denyPrefixes.some(prefix => s.startsWith(prefix))) return false;
  if (!/[A-Za-z]/.test(s)) return false;             // 纯数字/纯符号不是业务码（多为 http 状态或时间戳）
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return false;     // 含空格与标点说明它其实是句文案，不是码
  // 全为十六进制与连字符且足够长 → 是随机标识的形状。必须排在"含字母"之后，
  // 否则会把 `deadbeef` 这类看起来像 hex 的短码也一并拒掉（那种长度不足以构成 id 特征）。
  if (s.length >= ID_SHAPED_MIN_LEN && /^[0-9a-fA-F-]+$/.test(s)) return false;
  return true;
}

/**
 * 从错误体里按候选路径取第一个**可安全回显**的业务码。
 * 各家的错误结构不统一（云 API 风格把码藏在 `ResponseMetadata/Error/Code`，
 * 有的用 `error.code`，有的直接 `code`/`Code`），所以给的是路径列表而不是单一字段。
 *
 * @param {unknown} body 已解析的错误体
 * @param {string[]} paths 取值路径（`/a/b/c` 形式），按优先级排列
 * @param {object} [opts] 透传给 isSafeErrorCode
 * @returns {string} 命中则返回 trim 后的码，否则空串
 */
function pickErrorCode(body, paths, opts = {}) {
  if (!body || typeof body !== "object") return "";
  for (const path of paths || []) {
    let node = body;
    for (const seg of String(path).split("/").filter(Boolean)) {
      if (node && typeof node === "object" && seg in node) node = node[seg];
      else { node = undefined; break; }
    }
    if (typeof node !== "string") continue;
    const value = node.trim();
    if (isSafeErrorCode(value, opts)) return value;
  }
  return "";
}

module.exports = { SECRET_MASK, MIN_SECRET_LEN, MAX_TEXT_LEN, redactSecrets, secretValues,
  MAX_CODE_LEN, ID_SHAPED_MIN_LEN, isSafeErrorCode, pickErrorCode };

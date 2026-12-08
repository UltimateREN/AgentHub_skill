/**
 * ============================================================
 *  作者：UltimateREN
 *  日期：2026-10-21
 *  版权声明：本代码归 UltimateREN 所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
"use strict";
const { descriptor } = require("../../model-descriptor.cjs");
// Loomy model execution only. Login, parsing, balance, check-in and refresh stay
// in the original host management chain. No host source/store imports here.
const images = require("./images.cjs");
const { forwardError } = require("../../../sdk/runtime/provider.cjs");
const { hasContent } = require("../../../sdk/provider-protocol.cjs");
const { withContentRemediation } = require("../../execution/content-remediation.cjs");
const { isContentBlock } = require("../../execution/degrade.cjs");

const authCode = code => new Set(["020002", "100002"]).has(String(code || ""));
// 账号被上游停用的业务码。停用与"登录态过期"是两件事，必须分开：
//   · 过期可以刷新凭据自愈 → 归 auth，号池安排重新登录是对的；
//   · 停用在人工处理前永不自愈 → 若误归 auth，号池会反复刷一个永久失效的凭据，
//     号既不冷却也不出池，用户侧表现为"这号一直提示重新登录"。
// 停用回执常伴随 HTTP 403，所以判定的**顺序**必须让停用先于鉴权，否则被 status 抢先收成 auth。
const ACCOUNT_DISABLED_CODE = "100003";
function accountDisabled(code, detail = "") {
  return String(code || "") === ACCOUNT_DISABLED_CODE || String(detail || "").includes("账号已被停用");
}
function errorFor(status, code, detail = "") {
  // 顺序：停用 → 内容拦截 → 鉴权 → 限流。
  // 停用必须先判：它是硬业务码，而拦截判定依赖文案匹配（易碎）。二者同时命中时，
  // "这个号被停了"是唯一可信结论——若先判拦截，会把一个永不自愈的号记成"本次提问被拒"。
  const disabled = accountDisabled(code, detail);
  const content = !disabled && [400, 403, 451].includes(status) && isContentBlock(detail);
  const auth = !disabled && !content && (status === 401 || status === 403 || authCode(code));
  const rate = status === 429;
  const error = forwardError({
    code: content ? "CONTENT_REJECTED" : disabled ? "ACCOUNT_DISABLED" : auth ? "AUTH_REQUIRED" : rate ? "RATE_LIMITED" : "UPSTREAM_FAILED",
    message: disabled ? "Loomy 账号已被上游停用，请更换账号"
      : auth ? "Loomy 登录态已失效，请在号池重新登录" : rate ? "Loomy 上游请求受限" : "Loomy 模型上游返回错误",
    category: disabled ? "account" : auth ? "auth" : rate ? "rate" : "upstream",
    scope: disabled || auth ? "account" : rate ? "account-model" : "invocation",
    // 停用类的对外状态码保持 403 原义，不改写成 401——改写成 401 就等于把"停用"重新伪装成"过期"
    replay: content || disabled || auth || rate ? "safe" : "unknown",
    status: content ? status : disabled ? 403 : auth ? 401 : rate ? 429 : 502,
  });
  // Classification detail stays inside the plugin; SDK serializes only the
  // validated, redacted forwardError fields, never this private response body.
  Object.defineProperty(error, "privateDetail", { value: detail });
  return error;
}

function parseModels(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const seen = new Set();
  return rows.flatMap(row => {
    const id = String(row?.id || "").trim();
    if (!id || id.length > 160 || seen.has(id.toLowerCase())) return [];
    const protocol = String(row?.protocol || "openai").trim().toLowerCase();
    if (["anthropic", "anthropic_messages"].includes(protocol) || row?.type === "image"
      || (Array.isArray(row?.output_modalities) && row.output_modalities.includes("image"))) return [];
    seen.add(id.toLowerCase());
    const rawName = String(row?.name || id).trim();
    const suffix = /\s*[（(]\s*x([0-9]+(?:\.[0-9]+)?)\s*[）)]\s*$/i.exec(rawName);
    const caps = row?.capabilities && typeof row.capabilities === "object" ? row.capabilities : {};
    const modalities = Array.isArray(caps.input_modalities) ? caps.input_modalities.map(value => String(value).toLowerCase()) : [];
    const capabilities = {
      tools: caps.function_calling === true || row?.capabilities === undefined,
      reasoning: caps.reasoning === true || /spark-x/i.test(id),
      images: caps.vision === true || modalities.includes("image"),
      video: modalities.includes("video"),
    };
    const positive = (...values) => values.map(Number).find(value => Number.isSafeInteger(value) && value > 0);
    return [descriptor({
      id,
      name: suffix ? rawName.slice(0, suffix.index).trim() || id : rawName,
      ...(suffix ? { rate: Number(suffix[1]) } : {}),
      capabilities,
      contextLength: positive(row.context_length, row.context_window, row.input_token_limit, row.max_input_tokens, row.maxInputTokens),
      maxOutputTokens: positive(row.max_output_tokens, row.max_completion_tokens, row.max_tokens, row.maxOutputTokens),
    })];
  });
}

async function refreshModels(ctx, settings) {
  const credentials = await ctx.pool.credentials();
  const token = String(credentials?.token || "").trim();
  if (!token) throw errorFor(401);
  const base = String(settings.modelBase || "https://loomyad.xunfei.cn/api/v1").replace(/\/+$/, "");
  let response;
  try {
    response = await ctx.pool.network().fetch(`${base}/models`, { method: "GET", redirect: "error", signal: ctx.signal,
      headers: { token, Authorization: `Bearer ${token}`, Accept: "application/json" } });
  } catch { throw forwardError({ code: "CATALOG_REFRESH_FAILED", message: "Loomy 上游模型目录请求失败", category: "network", scope: "service", replay: "safe", status: 502 }); }
  if (!response.ok) throw errorFor(response.status);
  let payload;
  try { payload = await response.json(); }
  catch { throw forwardError({ code: "INVALID_CATALOG_RESPONSE", message: "Loomy 模型目录格式无法解析", category: "protocol", scope: "service", replay: "safe", status: 502 }); }
  const code = String(payload?.code ?? "");
  if (code && code !== "000000") throw errorFor(["020002", "100002", "20002"].includes(code) ? 401 : 502, code);
  const models = parseModels(payload);
  if (!models.length) throw forwardError({ code: "EMPTY_CATALOG", message: "Loomy 上游模型目录为空或没有可用的对话模型", category: "protocol", scope: "service", replay: "safe", status: 502 });
  return models;
}

async function errorDetail(response) {
  if (!response.body) return "";
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 64 * 1024) throw new Error("Upstream error response exceeds limit");
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
}

async function* sse(response, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", data = [];
  try {
    while (true) {
      signal.throwIfAborted();
      const read = await reader.read();
      buffer += read.done ? decoder.decode() : decoder.decode(read.value, { stream: true });
      if (Buffer.byteLength(buffer, "utf8") > 1024 * 1024) throw new Error("SSE buffer exceeds limit");
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (!line) {
          if (data.length) { yield data.join("\n"); data = []; }
        } else if (line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
          if (Buffer.byteLength(data.join("\n"), "utf8") > 1024 * 1024) throw new Error("SSE event exceeds limit");
        }
      }
      if (read.done) break;
    }
    if (buffer.startsWith("data:")) data.push(buffer.slice(5).replace(/^ /, ""));
    if (data.length) yield data.join("\n");
  } finally {
    try { await reader.cancel(); } catch { /* Already closed/aborted. */ }
    reader.releaseLock();
  }
}

function createLoomy(settings = {}) {
  return {
    id: "loomy", channels: ["loomy"],
    async listModels(request, ctx) {
      const context = request.grantId ? await ctx.pool.context() : {};
      if (request.force === true) return refreshModels(ctx, settings);
      return (context.models || settings.models || []).map(descriptor);
    },
    async *invoke(request, ctx) {
      const secrets = await ctx.pool.credentials();
      const token = String(secrets.token || "").trim();
      if (!token) throw errorFor(401);
      const requestedModel = String(request.input.model || request.model);
      const execute = async function* (input) {
        let body = { ...input, model: request.model, stream: true };
        if (images.prefersTagFormat(requestedModel)) body = images.rewriteToTag(body).body;
        const base = String(settings.modelBase || "https://loomyad.xunfei.cn/api/v1").replace(/\/+$/, "");
        const payload = JSON.stringify(body);
        // Same prompt-sensitive first-event budget shape as the original channel.
        const estimate = Math.ceil(payload.length / 3);
        const timeoutSetting = (key, fallback) => Number.isFinite(Number(settings[key])) && Number(settings[key]) > 0 ? Math.round(Number(settings[key])) : fallback;
        const firstMs = Math.min(timeoutSetting("firstByteMaxMs", 180000), timeoutSetting("firstByteBaseMs", 30000) + Math.floor(estimate / 10000) * 1000);
        const firstController = new AbortController();
        const signal = AbortSignal.any([ctx.signal, firstController.signal]);
        const timer = setTimeout(() => firstController.abort(new Error("First model event timed out")), Math.min(firstMs, Math.max(1, ctx.deadlineAt - Date.now())));
        let response;
        try {
          // SDK egress integration will supply proxy/TLS configuration; the plain
          // fetch path is kept inside this external plugin, never in the host.
        response = await ctx.pool.network().fetch(`${base}/chat/completions`, {
            method: "POST", redirect: "error", signal,
            headers: { "Content-Type": "application/json", token, Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
            body: payload,
          });
          if (!response.ok) {
            const detail = await errorDetail(response);
            let parsed;
            try { parsed = JSON.parse(detail); } catch { /* Plain text errors are also classified privately. */ }
            const data = parsed?.error || parsed;
            throw errorFor(response.status, data?.code || data?.error_code, detail);
          }
          let finishReason = "", contentSeen = false;
          let error = null;
          for await (const raw of sse(response, signal)) {
            clearTimeout(timer);
            if (!raw || raw === "[DONE]") continue;
            let chunk;
            try { chunk = JSON.parse(raw); } catch { continue; }
            if (!chunk || typeof chunk !== "object") continue;
            const errBody = chunk.error || chunk;
            const code = errBody.code || errBody.error_code;
            const message = errBody.message || errBody.error_msg || errBody.msg;
            // 流内业务码与 HTTP 侧必须同判据：停用若只走 code 而不走 detail，
            // 就只在"错误在 HTTP 层返回"时生效，一旦上游把停用塞进流里就又会被误收成普通故障
            const streamDisabled = accountDisabled(code || chunk.code, message);
            if ((code && message) || authCode(chunk.code) || streamDisabled) {
              error = errorFor(streamDisabled ? 403 : authCode(chunk.code) ? 401 : 502, code || chunk.code, String(message || ""));
              continue;
            }
            if (error) continue;
            const choice = Array.isArray(chunk.choices) && chunk.choices[0];
            if (choice?.delta && Object.keys(choice.delta).length) {
              contentSeen ||= hasContent(choice.delta);
              yield { type: "delta", delta: choice.delta };
            }
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (chunk.usage) yield { type: "usage", mode: "snapshot", usage: {
              ...chunk.usage,
              prompt_tokens: Number(chunk.usage.prompt_tokens) || 0,
              completion_tokens: Number(chunk.usage.completion_tokens) || 0,
              total_tokens: Number(chunk.usage.total_tokens) || 0,
            } };
          }
          if (error) throw error;
          if (!contentSeen) throw errorFor(502);
          yield { type: "finish", reason: finishReason };
        } finally {
          clearTimeout(timer);
          try { await response?.body?.cancel(); } catch { /* Reader may own lock. */ }
        }
      };
      yield* withContentRemediation({ input: request.input, execute, signal: ctx.signal,
        // 显式声明降级窗口的归属：loomy 撞的审核只属于 loomy。
        // 现在 degrade 已按渠道分格，不传会退回全局格 —— 单渠道时行为相同，
        // 但多渠道接入后这一格就是互相污染的源头，宁可在此写死。
        scope: "loomy",
        async reserveAttempt() {
          // No legacy local counter fallback: a second send is permitted only
          // by the host's shared gateway-request budget.
          if (!ctx.attempts) return false;
          await ctx.attempts.next("content-remediation");
          return true;
        } });
    },
  };
}
// errorFor / accountDisabled 一并导出仅供判据自测使用（与 parseModels 同一动机）：
// 停用与鉴权共用一个 403 入口，判定顺序若被改乱，只有直接喂组合入参才能稳定发现。
module.exports = { createLoomy, parseModels, errorFor, accountDisabled };

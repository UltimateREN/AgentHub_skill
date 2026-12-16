"use strict";
const crypto = require("node:crypto");
const { descriptor } = require("../../model-descriptor.cjs");
const { sseEvents } = require("../../network/sse.cjs");
const { forwardError, hasContent } = require("../../../sdk/provider-protocol.cjs");
// 错误码形状校验走公共模块：各渠道共用同一判据（含"随机标识不得被当成业务码"这一条），
// 写在各 provider 里迟早漂移成"某几家认、某几家不认"。
const { isSafeErrorCode } = require("../../execution/error-redact.cjs");
const catalog = require("./catalog.cjs");
const payload = require("./payload.cjs");
const catalogs = new Map();

const DEFAULTS = Object.freeze({
  chatUrl: "https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat",
  modelsUrl: "https://trae-api-cn.mchost.guru/api/ide/v1/get_detail_param",
  batchModelsUrl: "https://trae-api-cn.mchost.guru/api/ide/v1/batch_get_detail_param",
  userAgent: "TraeClient/TTNet", appId: "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
  ideVersion: "0.1.50", ideVersionCode: "20260811", deviceBrand: "CREFG-XX",
  osVersion: "Windows 11 Home China",
});

function ids(account) {
  const seed = String(account?.accountId || account?.uid || "anon");
  const hash = crypto.createHash("sha256").update(`agenthub:device:${seed}`).digest();
  let deviceId = String((hash[0] % 9) + 1);
  for (let i = 1; i < 15; i++) deviceId += String(hash[i] % 10);
  return { deviceId, machineId: crypto.createHash("sha256").update(`agenthub:machine:${seed}`).digest("hex") };
}
function norm(value) { return String(value).toLowerCase().replace(/_/g, "-"); }
function setting(settings, key, fallback) { return settings?.[key] === undefined ? fallback : settings[key]; }
function mapModel(model, settings) {
  const map = settings.modelMap || {};
  const key = Object.keys(map).find(item => item === model || norm(item) === norm(model));
  const value = key ? map[key] : null;
  return Array.isArray(value) && value.length >= 2 ? { configName: String(value[0]), modelName: String(value[1]) } : { configName: String(model), modelName: String(model) };
}
function headers(account, secrets, settings, url) {
  const c = { ...DEFAULTS, ...settings }; const { deviceId, machineId } = ids(account);
  const token = String(secrets?.token || ""); const trace = crypto.randomBytes(16).toString("hex");
  return { "content-type": "application/json", accept: "text/event-stream", "user-agent": c.userAgent,
    authorization: `Cloud-IDE-JWT ${token}`, "x-ide-token": token, "x-cloudide-token": token,
    "x-app-id": c.appId, "x-app-version": "default", "x-app-version-code": c.ideVersionCode,
    "x-ide-version": c.ideVersion, "x-ide-version-code": c.ideVersionCode, "x-ide-version-type": "stable",
    "x-device-type": "windows", "x-device-brand": c.deviceBrand, "x-device-cpu": "Intel", "x-device-id": deviceId,
    "x-machine-id": machineId, "x-os-version": c.osVersion, "request-traffic-type": "prod", "package-type": "stable_cn",
    "x-lgw-req-sdk-type": "3", "x-lscbd-aid": "787976", "x-lscbd-platform": "windows", "x-ss-dp": "787976",
    "app-version": c.ideVersion, "x-custom-trace-id": trace, "x-request-id": `req_${crypto.randomUUID().replace(/-/g, "")}`,
    ...(account?.uid ? { "x-uid": String(account.uid) } : {}), referer: url };
}
function rewrite(model, input, account, settings, route) {
  const c = { ...DEFAULTS, ...settings };
  const target = route || mapModel(model, settings);
  const { deviceId, machineId } = ids(account);
  // 白名单信封 + 五处工具整形全在 payload.cjs 里（原样透传会把 OpenAI 通用字段
  // 一起塞给上游，Trae 对多带的字段是**拒绝**而不是忽略）。
  return payload.prepareBody(input, {
    ...target,
    function: target.function || settings.functionMap?.[model] || "solo_work_lite",
    maxWindow: Number(input.context_length) || 168000,
  }, {
    sessionId: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    fields: {
      conversation_id: crypto.randomUUID(),
      user_id: String(account?.uid || ""),
      device_id: deviceId,
      machine_id: machineId,
      project_id: crypto.randomUUID(),
      workspace_id: "e04cdd",
      mode: "FunctionCall",
      ide_version: c.ideVersion,
      ide_version_code: c.ideVersionCode,
      app_id: c.appId,
      package_type: "stable_cn",
    },
  });
}
async function requestCatalog(url, body, account, token, settings, ctx) {
  const requestHeaders = headers(account, { token }, settings, url);
  requestHeaders.accept = "application/json";
  const response = await ctx.pool.network().fetch(url, { method: "POST", headers: requestHeaders, body: JSON.stringify(body), signal: ctx.signal, redirect: "error" });
  const raw = await response.text();
  if (Buffer.byteLength(raw, "utf8") > 4 * 1024 * 1024) throw new Error("Trae catalog response exceeds limit");
  if (!response.ok) throw Object.assign(new Error("Trae catalog request failed"), { status: response.status });
  try { return JSON.parse(raw); } catch { throw new Error("Trae catalog response is invalid JSON"); }
}
async function fetchCatalog(account, token, settings, ctx) {
  const config = { ...DEFAULTS, ...settings };
  const batchBody = { functions: catalog.FUNCTIONS, agent_type: "", current_config_info: { config_name: "", is_custom_model: false },
    mode_type: 0, access_type: 0, ab_force_vids: "", ab_autotest_advanced_mode: 0, show_custom_model: true };
  let groups = [];
  try {
    const payload = await requestCatalog(config.batchModelsUrl, batchBody, account, token, settings, ctx);
    const rows = payload?.function_configs || payload?.data?.function_configs;
    if (Array.isArray(rows)) groups = rows;
  } catch { /* Per-function requests below recover from older or partial batch endpoints. */ }
  const listed = new Set(groups.map(group => String(group?.function || "")));
  const missing = catalog.FUNCTIONS.filter(name => !listed.has(name));
  const replies = await Promise.all(missing.map(async name => {
    const url = config.modelsUrl;
    const body = { function: name, config_names: null, need_prompt: false, current_config_info: null,
      poly_prompt: true, mode_type: null, agent_type: null };
    try {
      const payload = await requestCatalog(url, body, account, token, settings, ctx);
      const rows = payload?.config_info_list || payload?.data?.config_info_list;
      return Array.isArray(rows) ? { function: name, config_info_list: rows } : null;
    } catch { return null; }
  }));
  groups.push(...replies.filter(Boolean));
  const models = catalog.normalize({ function_configs: groups });
  const key = crypto.createHash("sha256").update(`${account.uid || account.accountId || ""}:${token}`).digest("hex");
  catalogs.delete(key); catalogs.set(key, { models, expiresAt: Date.now() + 60 * 60 * 1000 });
  while (catalogs.size > 256) catalogs.delete(catalogs.keys().next().value);
  return models;
}
/**
 * 「输入过大」词表（大小写不敏感；中文原样匹配）。
 *
 * 这条判定的意义不是文案好看，而是**别冷却健康账号**：同一个超大 body 换任何
 * 账号都会被拒，把它算成账号错误会连着拖垮整条链。
 */
const INPUT_TOO_LARGE_MARKERS = Object.freeze([
  "too long", "too many tokens", "context length", "maximum context", "context window",
  "request entity too large", "input too large", "输入过长", "内容过长", "上下文过长",
  "上下文长度", "超出模型上限",
]);

function tooLarge(message) {
  const lower = String(message || "").toLowerCase();
  return INPUT_TOO_LARGE_MARKERS.some((marker) => lower.includes(marker));
}

/**
 * Trae 的错误分类（HTTP 状态 + 流内业务码统一走这张表）。
 *
 * 码表来自真实错误响应取证（按码值逐一验证过处置面）：
 *   · 1005 / 4008  → 套餐或模型额度用尽（换账号，冷却）
 *   · 4001 / 4023  → 模型在当前 function 通道不可用（换通道 / 换号，不算账号坏）
 *   · 1001 / 401 / 20101 → 会话失效（重新登录）
 *   · 4011         → 软限流
 *   · 413 / 过大文案 → **请求级**，绝不冷却账号
 *
 * 顺序敏感：413 与「过大」判定必须在 plan 匹配之前 —— 否则一个恰好带
 * "1005…plan" 字样的超大请求会被判成 12 小时硬冷却。
 */
function classifyTrae(status, code, message, seen = false) {
  const text = String(message || "").slice(0, 1024);
  const replay = seen ? "unsafe" : "safe";
  if (status === 413 || tooLarge(text)) return forwardError({ code: "INPUT_TOO_LARGE", message: "请求内容超出 Trae 上游上限，请缩短上下文或附件", category: "upstream", scope: "invocation", replay, retryable: false, status: 413 });
  if ([1005, 4008].includes(code)) return forwardError({ code: "PLAN_LIMIT", message: "Trae 套餐或该模型额度已用尽", category: "quota", scope: "account", replay, retryable: true, status: 429 });
  if ([4001, 4023].includes(code)) return forwardError({ code: "MODEL_UNAVAILABLE", message: "该模型在当前 Trae 通道不可用", category: "upstream", scope: "account-model", replay, retryable: false, status: 404 });
  if ([1001, 401, 20101].includes(code) || status === 401) return forwardError({ code: "AUTH_REQUIRED", message: "Trae 登录态无效，请在号池检查凭据", category: "auth", scope: "account", replay, retryable: false, status: 401 });
  if (code === 4011 || status === 429) return forwardError({ code: "RATE_LIMITED", message: "Trae 上游请求受限", category: "rate", scope: "account", replay, retryable: true, status: 429 });
  if (status === 404) return forwardError({ code: "MODEL_NOT_FOUND", message: "Trae 上游没有该模型", category: "model", scope: "account-model", replay, retryable: false, status: 404 });
  if (status >= 500) return forwardError({ code: "UPSTREAM_FAILED", message: "Trae 上游服务异常", category: "upstream", scope: "invocation", replay, retryable: true, status: 502 });
  return forwardError({ code: "UPSTREAM_FAILED", message: text || "Trae 上游请求失败", category: "upstream", scope: "invocation", replay, retryable: false, status: status >= 400 && status <= 599 ? status : 502 });
}

/** 兼容旧调用点：只给 HTTP 状态 / 插件码的路径按同一张表分类。
 *
 * 这里的 code **只用于回显**，不参与分类（第二参固定传 0）——分类继续按 HTTP 状态与原文走，
 * 保持与既有调用点完全一致的行为。之所以要校验形状：上游会把请求 id / trace id 塞进
 * code 字段，不校验就会出现三种坏结果——用户看到一串无语义十六进制、运维误把它当新业务码
 * 去查不存在的码表、以及它进入 oplog 的 err_code 后把按错误码聚合的统计打散成每行唯一。
 */
function error(status, code, message) {
  const text = String(message || "");
  const trimmed = String(code == null ? "" : code).trim();
  const prefix = trimmed ? `[${trimmed}] ` : "";
  // 已带同一前缀就不再拼第二次：链式调用会重复包裹，出现 `[1005] [1005] …` 这种既不真实
  // 又会被当成"发生了两次错误"的文案。
  const alreadyPrefixed = text.startsWith(prefix);
  const shown = !alreadyPrefixed && isSafeErrorCode(trimmed, { denyPrefixes: ["trae_"], denyValues: ["local_precondition"] })
    ? prefix
    : "";
  return classifyTrae(status, 0, `${shown}${text}`);
}

/** 该错误是否值得换一条目录路由（同模型在别的 function 通道）再试一次 */
function worthAnotherRoute(cause) {
  return cause?.code === "MODEL_UNAVAILABLE" || cause?.code === "PLAN_LIMIT";
}

function createTrae(settings = {}) {
  return { id: "trae", channels: ["trae"], requiredFeatures: ["explicit-retry-policy@1", "attempt-reservation@1"],
    async listModels(request, ctx) {
      const context = request.grantId ? await ctx.pool.context() : {};
      if (request.force !== true) return (context.models || []).map(descriptor);
      const credentials = await ctx.pool.credentials(), token = String(credentials?.token || "").trim();
      if (!token) throw classifyTrae(401, 0, "no token");
      return (await fetchCatalog(context, token, settings, ctx)).map(descriptor);
    },
    async *invoke(request, ctx) {
      let secrets = await ctx.pool.ensureCredentials("preflight");
      if (!secrets?.token) throw classifyTrae(401, 0, "no token");
      const account = await ctx.pool.context();
      const c = { ...DEFAULTS, ...settings };
      const url = c.chatUrl;
      const cacheKey = crypto.createHash("sha256").update(`${account.uid || account.accountId || ""}:${secrets.token}`).digest("hex");
      let currentCatalog = catalogs.get(cacheKey);
      if (currentCatalog?.expiresAt <= Date.now()) { catalogs.delete(cacheKey); currentCatalog = null; }
      if (!currentCatalog) {
        try { currentCatalog = { models: await fetchCatalog(account, secrets.token, settings, ctx), expiresAt: Date.now() + 60 * 60 * 1000 }; }
        catch { currentCatalog = null; }
      }
      const modelEntry = catalog.findModel(currentCatalog?.models, request.model);
      // 候选路由：Max 变体只认它自己那条；普通模型按目录顺序把所有 function 通道都试一遍。
      // 上游的 4001/4023 是「这个模型在这条通道不可用」而不是「账号坏了」——只试第一条
      // 会把一次可救的调用报成失败，故按候选路由逐条重试。
      const routes = modelEntry
        ? (modelEntry.maxOf ? [modelEntry.route] : (Array.isArray(modelEntry.routes) && modelEntry.routes.length ? modelEntry.routes : []))
        : [];
      const candidates = routes.length ? routes : [undefined];
      let lastError, refreshed = false;
      for (const route of candidates) {
        const body = JSON.stringify(rewrite(request.model, request.input || {}, account, settings, route));
        let response;
        try {
          response = await ctx.pool.network().fetch(url, { method: "POST", headers: headers(account, secrets, settings, url), body, signal: ctx.signal, redirect: "error" });
        } catch (cause) {
          if (ctx.signal?.aborted) throw classifyTrae(504, 0, "cancelled");
          lastError = classifyTrae(502, 0, String(cause?.message || "network"));
          break;
        }
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          let data = {}; try { data = JSON.parse(detail); } catch { /* 非 JSON 错误体 */ }
          const code = Number(data?.code ?? data?.error?.code ?? data?.data?.code) || 0;
          const failure = classifyTrae(response.status, code, String(data?.message || data?.msg || detail || ""));
          // 401：手里这份 accessToken 多半是「服务端已吊销」而不是「过期」，不重发就白丢一次调用。
          // ensureCredentials 的 upstream-auth-expired 分支有 1 次预算，且宿主侧 single-flight。
          if (response.status === 401 && !refreshed) {
            refreshed = true;
            const next = await ctx.pool.ensureCredentials("upstream-auth-expired").catch(() => null);
            if (next?.token && next.token !== secrets.token) { secrets = next; lastError = failure; continue; }
          }
          lastError = failure;
          if (worthAnotherRoute(failure)) continue;
          throw failure;
        }
        let seen = false, finish = "stop", badFrames = 0;
        try {
          for await (const frame of sseEvents(response, ctx.signal)) {
            const raw = frame.data;
            if (!raw || raw === "[DONE]") continue;
            let data; try { data = JSON.parse(raw); } catch { badFrames += 1; continue; }
            // 非对象帧（裸字符串/数字/null）没有 event 可言，直接跳过而不是让它冒充一次成功解析；
            // 例外：裸字符串是 [DONE]/哨兵形态，已在上一行过滤。
            if (!data || typeof data !== "object") { badFrames += 1; continue; }
            // 事件名以 SSE 帧头 `event:` 为准（命名事件型上游的协议约定），
            // 仅当帧头缺名时才回落 JSON 自带的 event/type，载荷值不覆盖帧头名。
            const event = frame.event || data.event || data.type || "";
            // 没有事件名、却带着非零业务码与文案的帧，就是被塞进流里的错误响应。
            // 早先它会被当作"不认识的事件"一路跳过，最终在流结束时报成 empty response ——
            // 真实原因（额度用尽 / 模型不可用 / 会话失效）被完全丢掉，既没冷却也没换号的正确依据。
            if (!event) {
              const bareCode = Number(data.code ?? data.error_code ?? 0);
              const bareText = String(data.message || data.msg || data.error_msg || "");
              if (bareCode && bareCode !== 200 && (bareText || data.error)) {
                throw classifyTrae(200, bareCode, bareText || "Trae 流内返回错误", seen);
              }
              continue;
            }
            const delta = {};
            if (event === "output" || event === "thought") {
              if (typeof data.response === "string") delta.content = data.response;
              if (typeof data.reasoning_content === "string") delta.reasoning_content = data.reasoning_content;
            }
            if (data.tool_calls) delta.tool_calls = data.tool_calls;
            if (hasContent(delta)) { seen = true; yield { type: "delta", delta }; }
            if (event === "token_usage") yield { type: "usage", mode: "snapshot", usage: { prompt_tokens: Number(data.prompt_tokens || 0), completion_tokens: Number(data.completion_tokens || 0), total_tokens: Number(data.total_tokens || 0) } };
            if (event === "done" || event === "turn_completion") finish = data.finish_reason || data.finishReason || "stop";
            if (event === "error") {
              // 首帧前的错误仍可换通道/换号；已经吐过内容就只能如实报错（replay=unsafe）
              throw classifyTrae(200, Number(data.code) || 0, String(data.message || data.msg || "Trae 上游返回错误"), seen);
            }
          }
        } finally { try { await response.body?.cancel(); } catch { /* 流可能已关闭 */ } }
        if (!seen) {
          // 一条有效内容都没有、期间还出现过无法解析的帧：这不是"上游返回空"，而是协议对不上
          // （上游改版或返回了非流式内容）。分开报才能让运维知道该去看协议而不是去换号。
          lastError = badFrames
            ? classifyTrae(502, 0, `Trae 流式响应无法解析（${badFrames} 个事件帧不符合预期格式）`)
            : classifyTrae(502, 0, "empty response");
          if (worthAnotherRoute(lastError)) continue; throw lastError;
        }
        yield { type: "finish", reason: finish };
        return;
      }
      throw lastError || classifyTrae(502, 0, "Trae 没有可用通道");
    } };
}
module.exports = { createTrae, rewrite, mapModel, fetchCatalog, classifyTrae, INPUT_TOO_LARGE_MARKERS };

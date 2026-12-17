"use strict";
// OpenCode 插件 ↔ AgentHub 事件桥（CommonJS）。
// 用插件 auth.loader 产出的 {baseURL,fetch}（fetch 内已带鉴权）发上游请求，
// 解析 SSE/JSON，产出经 sdk/provider-protocol.cjs validateEvent 校验的事件序列。
// 事件形状：delta(content/reasoning_content/tool_calls)、usage(prompt_tokens/…)、
// finish(reason)、error(code/category/scope/replay/status/retryable/retryAfterMs)。
//
// 取消（signal.abort）不产事件；非 2xx → 已分类 error；本模块不发网络之外的副作用。
// 本模块是 CommonJS，__dirname / module.require / await 皆原生，无需 createRequire。
// dynamic import() 留给 plugin-runtime 用（加载 ESM 插件入口），此处不涉及。
const { errorDetail } = require("../network/sse.cjs");
const { forwardError } = require("../../sdk/provider-protocol.cjs");

const DEFAULT_NPM_BASE = {
  "@ai-sdk/anthropic": "https://api.anthropic.com/v1",
  "@ai-sdk/openai": "https://api.openai.com/v1",
  "@ai-sdk/openai-compatible": "",
  "@ai-sdk/google": "https://generativelanguage.googleapis.com/v1beta",
};

function joinBase(base, suffix) { return (base || "").replace(/\/+$/, "") + suffix; }

function upstreamApi(npm, baseURL) {
  if (npm === "@ai-sdk/anthropic") return "anthropic";
  if (npm === "@ai-sdk/google") return "gemini";
  const u = (baseURL || "").toLowerCase();
  if (u.includes("anthropic.com")) return "anthropic";
  if (u.includes("generativelanguage")) return "gemini";
  return "openai";
}

function statusError(status, body) {
  const msg = String(body || "").slice(0, 300);
  if (status === 401 || status === 403)
    return forwardError({ code: "AUTH", message: msg || "上游拒绝授权", category: "auth", scope: "account", replay: "safe", status });
  if (status === 429)
    return forwardError({ code: "RATE", message: msg || "上游限流", category: "rate", scope: "service", replay: "safe", status, retryable: true });
  return forwardError({ code: "UPSTREAM_FAILED", message: msg || ("上游返回 " + status), category: "upstream", scope: "invocation", replay: "unknown", status });
}

function toAnthropicContent(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content;
  return [{ type: "text", text: String(content == null ? "" : content) }];
}
function toAnthropicMessages(messages) {
  return messages.filter(m => m && m.role !== "system").map(m => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: toAnthropicContent(m.content),
  }));
}
function buildGeminiContents(messages) { return messages.filter(m => m && m.role !== "system").map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: typeof m.content === "string" ? m.content : String(m.content == null ? "" : m.content) }] })); }

function buildRequest(upApi, model, input) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  if (upApi === "anthropic") {
    const system = messages.filter(m => m && m.role === "system").map(m => typeof m.content === "string" ? m.content : "").join("\n").slice(0, 200000);
    const body = { model: model.apiId || model.id, max_tokens: input.max_tokens || 8192, stream: true, messages: toAnthropicMessages(messages) };
    if (system) body.system = system;
    if (input.temperature !== undefined) body.temperature = input.temperature;
    if (Array.isArray(input.tools) && input.tools.length) body.tools = input.tools;
    return { path: "/messages", body, headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" } };
  }
  if (upApi === "gemini") {
    const body = { contents: buildGeminiContents(messages) };
    const sys = messages.find(m => m && m.role === "system");
    if (sys) body.systemInstruction = { parts: [{ text: typeof sys.content === "string" ? sys.content : String(sys.content == null ? "" : sys.content) }] };
    const cfg = {}; if (input.temperature !== undefined) cfg.temperature = input.temperature;
    if (Object.keys(cfg).length) body.generationConfig = cfg;
    return { path: `/models/${encodeURIComponent(model.apiId || model.id)}:streamGenerateContent?alt=sse`, body, headers: { "content-type": "application/json" } };
  }
  const body = { model: model.apiId || model.id, messages, stream: true, stream_options: { include_usage: true } };
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (Array.isArray(input.tools) && input.tools.length) body.tools = input.tools;
  if (input.max_tokens) body.max_tokens = input.max_tokens;
  return { path: "/chat/completions", body, headers: { "content-type": "application/json" } };
}

function mapChunk(upApi, data, state, emit) {
  let json; try { json = JSON.parse(data); } catch { return; }
  if (upApi === "anthropic") {
    if (json.type === "content_block_delta") {
      const d = json.delta || {};
      if (d.type === "text_delta") { state.text += d.text || ""; emit({ type: "delta", delta: { content: d.text || "" } }); return; }
      if (d.type === "thinking_delta") { state.reasoning += d.thinking || ""; emit({ type: "delta", delta: { reasoning_content: d.thinking || "" } }); return; }
      if (d.type === "input_json_delta" && d.partial_json) { state.toolArgs += d.partial_json; emit({ type: "delta", delta: { tool_calls: [{ index: (json.index || 0), function: { arguments: d.partial_json } }] } }); return; }
    }
    if (json.type === "content_block_start" && json.content_block && json.content_block.type === "tool_use") { state.toolName = json.content_block.name || ""; }
    if (json.type === "message_delta" && json.usage) { state.usedUsage = true; const u = json.usage; emit({ type: "usage", usage: { prompt_tokens: u.input_tokens || 0, completion_tokens: u.output_tokens || 0, total_tokens: (u.input_tokens || 0) + (u.output_tokens || 0) }, mode: "snapshot" }); }
    return;
  }
  if (upApi === "gemini") {
    const cand = json.candidates && json.candidates[0];
    const txt = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts.map(p => p.text || "").join("") : "";
    if (txt) { state.text += txt; emit({ type: "delta", delta: { content: txt } }); }
    return;
  }
  if (json.usage && typeof json.usage === "object") {
    state.usedUsage = true;
    emit({ type: "usage", usage: { prompt_tokens: json.usage.prompt_tokens || 0, completion_tokens: json.usage.completion_tokens || 0, total_tokens: json.usage.total_tokens || 0 }, mode: "snapshot" });
    return;
  }
  const choices = json.choices; if (!Array.isArray(choices) || choices.length === 0) return;
  const d = choices[0].delta || {}; const out = { type: "delta", delta: {} };
  if (typeof d.content === "string" && d.content) { out.delta.content = d.content; state.text += d.content; }
  if (typeof d.reasoning_content === "string" && d.reasoning_content) { out.delta.reasoning_content = d.reasoning_content; state.reasoning += d.reasoning_content; }
  if (Array.isArray(d.tool_calls) && d.tool_calls.length) out.delta.tool_calls = d.tool_calls.map(tc => ({ index: tc.index != null ? tc.index : 0, id: tc.id, type: tc.type || "function", function: { name: tc.function && tc.function.name, arguments: tc.function && tc.function.arguments } }));
  if (out.delta.content || out.delta.reasoning_content || out.delta.tool_calls) emit(out);
}

// async generator，yield {type,delta|usage|finish|error}（不补 invocationId/generation/seq，由适配器补全）。
async function* runAccountCall({ loader, model, input, signal }) {
  const getAuth = loader && loader._getAuth || (async () => null);
  let loaded = loader;
  if (typeof loader === "function") loaded = await loader(getAuth);
  const base = (loaded && loaded.baseURL) || DEFAULT_NPM_BASE[loaded && loaded.npm] || "";
  if (!base) throw forwardError({ code: "MODEL", message: "插件 loader 未提供 baseURL", category: "model", scope: "service", replay: "safe" });
  const upApi = upstreamApi(loaded && loaded.npm, base);
  // v1 loader 产出 fetch；v2 loader 常只给 baseURL+apiKey（@ai-sdk 语义），此处合成带凭据的 fetch。
  let doFetch = loaded && typeof loaded.fetch === "function" ? loaded.fetch.bind(loaded) : null;
  const v2Key = loaded && (loaded.apiKey || (loaded.options && loaded.options.apiKey));
  if (!doFetch) {
    doFetch = (url, init) => {
      const h = { ...(init && init.headers) };
      if (v2Key) {
        if (upApi === "anthropic" && !h["x-api-key"]) h["x-api-key"] = v2Key;
        else if (!h.authorization && !h.Authorization) h.authorization = "Bearer " + v2Key;
      }
      return fetch(url, { ...init, headers: h });
    };
  }
  const { path: p, body, headers } = buildRequest(upApi, model, input);
  const url = joinBase(base, p);
  const init = { method: "POST", headers: { ...headers, ...(loaded && loaded.headers ? loaded.headers : {}) }, body: JSON.stringify(body) };
  if (signal) init.signal = signal;
  let res;
  try {
    res = await doFetch(url, init);
  } catch (e) {
    // 取消：Node 的 AbortError 可能没有 name="AbortError"（undici 用 code=20/ABORT_ERR），
    // 统一用 signal.aborted 判定，不抛、不产事件。
    if (signal && signal.aborted) return;
    if (e && (e.name === "AbortError" || e.code === "ABORT_ERR" || e.code === 20)) return;
    throw forwardError({ code: "UPSTREAM_FAILED", message: "上游请求异常", category: "network", scope: "invocation", replay: "unknown" });
  }
  if (!res || res.status >= 400) { const text = await errorDetail(res); throw statusError(res ? res.status : 0, text); }

  // 缓冲上游事件 → 同步产出 AgentHub delta/usage；每个产出即 yield。
  // 取消（signal.aborted）：停止产出，且丢弃尚未 yield 的缓冲事件。
  const state = { text: "", reasoning: "", toolArgs: "", toolName: "", usedUsage: false };
  const pending = [];
  const emit = (ev) => { if (signal && signal.aborted) return; pending.push(ev); };
  let doneSeen = false;
  const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  if (reader) {
    // 取消在 fetch 返回与消费之间到达 → 直接静默退出，不抛（pre-abort 时 signal 已 aborted，
    // throwIfAborted 会抛 AbortError，但这条流是"取消即结束"，与已开始的请求不同）。
    if (signal && signal.aborted) { try { reader.releaseLock(); } catch {} return; }
    // 自己管 SSE 行解析以保留 [DONE] 检测与早停（sseEvents 不含 [DONE] 语义）。
    const decoder = new TextDecoder("utf-8"); let buf = "";
    try {
      while (!doneSeen) {
        if (signal) signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, ""); buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") { doneSeen = true; break; }
          mapChunk(upApi, data, state, emit);
        }
      }
    } catch (e) { if (!(e && (e.name === "AbortError" || signal && signal.aborted))) throw forwardError({ code: "UPSTREAM_FAILED", message: "上游流读取中断", category: "network", scope: "invocation", replay: "unknown" }); }
    finally { try { reader.releaseLock(); } catch {} }
  } else {
    const text = await res.text().catch(() => "");
    try {
      const json = JSON.parse(text);
      const content = ((json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || json.content) || "";
      if (content) emit({ type: "delta", delta: { content } });
      if (json.usage) { state.usedUsage = true; emit({ type: "usage", usage: { prompt_tokens: json.usage.prompt_tokens || 0, completion_tokens: json.usage.completion_tokens || 0, total_tokens: json.usage.total_tokens || 0 }, mode: "snapshot" }); }
    } catch {}
  }
  for (const ev of pending) yield ev;
  if (signal) signal.throwIfAborted();
  if (!state.usedUsage) { const est = Math.ceil((state.text.length + state.reasoning.length) / 4); yield { type: "usage", usage: { prompt_tokens: 0, completion_tokens: est, total_tokens: est }, mode: "snapshot" }; }
  yield { type: "finish", reason: "stop" };
}

function upstreamApiOf(npm, baseURL) { return upstreamApi(npm, baseURL); }

module.exports = { runAccountCall, upstreamApi, upstreamApiOf, statusError, buildRequest };

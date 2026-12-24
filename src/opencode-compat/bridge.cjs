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
const { forwardError } = require("../../sdk/provider-protocol.cjs");

const DEFAULT_NPM_BASE = {
  "@ai-sdk/anthropic": "https://api.anthropic.com/v1",
  "@ai-sdk/openai": "https://api.openai.com/v1",
  "@ai-sdk/openai-compatible": "",
  "@ai-sdk/google": "https://generativelanguage.googleapis.com/v1beta",
};
const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_SSE_LINE_BYTES = 1024 * 1024;

function joinBase(base, suffix) { return (base || "").replace(/\/+$/, "") + suffix; }

// OpenCode/Magpie 的 package/npm 可能带 aisdk:/npm: 前缀及 @version（含 @ai-v6 标签）。
function canonicalNpm(value) {
  let name = typeof value === "string" ? value.trim() : "";
  if (!name) return "";
  name = name.replace(/^(?:aisdk|npm):/i, "");
  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    const at = name.indexOf("@", slash + 1);
    if (slash > 0 && at > slash) name = name.slice(0, at);
  } else {
    const at = name.indexOf("@");
    if (at > 0) name = name.slice(0, at);
  }
  return name.trim();
}

function upstreamApi(npm, baseURL) {
  const pkg = canonicalNpm(npm);
  if (pkg === "@ai-sdk/anthropic") return "anthropic";
  if (pkg === "@ai-sdk/google") return "gemini";
  // OpenCode/Magpie uses the official OpenAI SDK package for Responses.
  // Chat Completions providers declare @ai-sdk/openai-compatible instead.
  if (pkg === "@ai-sdk/openai") return "responses";
  const u = (baseURL || "").toLowerCase();
  if (u.includes("anthropic.com")) return "anthropic";
  if (u.includes("generativelanguage")) return "gemini";
  return "openai";
}

function explicitModelApi(model) {
  for (const raw of [model?.protocol, model?.apiProtocol, model?.apiType, model?.transport]) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const value = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (["responses", "openai_responses", "openai.responses", "responses_api"].includes(value)) return "responses";
    if (["anthropic", "anthropic_messages", "messages", "claude"].includes(value)) return "anthropic";
    if (["gemini", "google", "google_gemini", "generatecontent", "generate_content"].includes(value)) return "gemini";
    if (["openai", "chat", "chat_completions", "openai_chat_completions", "openai_compatible", "completions"].includes(value)) return "openai";
  }
  return "";
}

function isResponsesTransport(loaded, model) {
  const values = [
    loaded?.protocol, loaded?.apiProtocol, loaded?.apiType, loaded?.transport,
    loaded?.responses === true ? "responses" : "", loaded?.pluginName, loaded?.packageName,
    model?.protocol, model?.apiProtocol, model?.apiType, model?.transport,
    model?.responses === true ? "responses" : "", canonicalNpm(model?.package), canonicalNpm(model?.npm),
  ].map(value => String(value || "").toLowerCase());
  // AStudio's current Magpie plugin is deliberately an OpenAI Responses
  // provider while retaining npm: "@ai-sdk/openai" in its config. Match only
  // its explicit package name, not every package containing "astudio".
  return values.some(value => value === "responses" || value.includes("openai.responses") || value.includes("opencode-astudio-auth"));
}

function retryAfterMs(headers) {
  if (!headers || typeof headers.get !== "function") return undefined;
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) return Math.min(86400000, Math.round(numeric * 1000));
  const parsed = Date.parse(raw) - Date.now();
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(86400000, Math.round(parsed)) : undefined;
}

function statusError(status, headers) {
  // Do not forward arbitrary provider error bodies: they may echo credentials,
  // request content, or private account identifiers into UI and logs.
  const msg = "";
  const kept = headers && typeof headers.get === "function" && String(headers.get("x-magpie-sign-in") || "").toLowerCase() === "kept";
  const retry = retryAfterMs(headers);
  // Magpie explicitly marks an account as kept when a provider returns 401/403
  // for a transient or plan-specific refusal. Keep the failure invocation
  // scoped so the gateway does not revoke/cool the credential automatically.
  if (kept && (status === 401 || status === 403)) return forwardError({ code: "AUTH_KEPT", message: msg || "上游拒绝本次请求，账号保持登录", category: "upstream", scope: "invocation", replay: "safe", status, ...(retry ? { retryable: true, retryAfterMs: retry } : {}) });
  if (status === 401 || status === 403)
    return forwardError({ code: "AUTH", message: msg || "上游拒绝授权", category: "auth", scope: "account", replay: "safe", status, ...(retry ? { retryable: true, retryAfterMs: retry } : {}) });
  if (status === 429)
    return forwardError({ code: "RATE", message: msg || "上游限流", category: "rate", scope: "service", replay: "safe", status, retryable: true, ...(retry ? { retryAfterMs: retry } : {}) });
  return forwardError({ code: "UPSTREAM_FAILED", message: msg || ("上游返回 " + status), category: "upstream", scope: "invocation", replay: "unknown", status, ...(retry ? { retryAfterMs: retry } : {}) });
}

function nestedErrorValue(error, keys, depth = 0) {
  if (!error || typeof error !== "object" || depth > 3) return undefined;
  for (const key of keys) {
    const value = error[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  for (const key of ["error", "details", "data", "response"]) {
    const value = nestedErrorValue(error[key], keys, depth + 1);
    if (value !== undefined) return value;
  }
  return undefined;
}

function upstreamPayloadError(error, headers) {
  if (error && typeof error === "object") {
    const signIn = String(nestedErrorValue(error, ["signIn", "signin", "sign_in"]) || "").toLowerCase();
    if (signIn === "expired") return statusError(401, headers);
    if (signIn === "kept") {
      const retry = retryAfterMs(headers);
      const keptStatus = Number(nestedErrorValue(error, ["status", "statusCode", "statusCodeValue", "httpStatus", "status_code"])) || 401;
      return forwardError({ code: "AUTH_KEPT", message: "上游拒绝本次请求，账号保持登录", category: "upstream", scope: "invocation", replay: "safe", status: keptStatus, ...(retry ? { retryable: true, retryAfterMs: retry } : {}) });
    }
  }
  const status = Number(nestedErrorValue(error, ["status", "statusCode", "statusCodeValue", "httpStatus", "status_code", "code"])) || 502;
  const kind = String(nestedErrorValue(error, ["type", "code", "reason", "category"]) || "").toLowerCase();
  if (status === 401 || status === 403 || /auth|api.?key|permission/.test(kind)) return statusError(status === 502 ? 401 : status, headers);
  if (status === 429 || /rate|quota|resource_exhausted/.test(kind)) return statusError(429, headers);
  return statusError(status >= 400 && status <= 599 ? status : 502, headers);
}

function toAnthropicContent(content) {
  if (content === undefined || content === null || content === "") return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.map(part => {
    if (part?.type === "image_url") {
      const image = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (typeof image === "string" && image.startsWith("data:")) {
        const match = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+=*)$/i.exec(image);
        if (match) return { type: "image", source: { type: "base64", media_type: match[1].toLowerCase(), data: match[2] } };
      }
      if (typeof image === "string" && /^https:\/\//i.test(image)) return { type: "image", source: { type: "url", url: image } };
    }
    if (part?.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
    return part;
  });
  return [{ type: "text", text: String(content == null ? "" : content) }];
}

function toolArguments(value) {
  if (typeof value === "string") { try { return JSON.parse(value); } catch { return {}; } }
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function geminiFunctionResponse(value) {
  let parsed = value;
  if (typeof parsed === "string") { try { parsed = JSON.parse(parsed); } catch { parsed = null; } }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { result: value ?? "" };
}

function anthropicPromptTokens(usage) {
  return (Number(usage?.input_tokens) || 0)
    + (Number(usage?.cache_creation_input_tokens) || 0)
    + (Number(usage?.cache_read_input_tokens) || 0);
}

function toAnthropicMessages(messages) {
  const out = [];
  const append = (role, blocks) => {
    if (!blocks.length) return;
    const previous = out[out.length - 1];
    if (previous?.role === role) previous.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const message of messages) {
    if (!message || message.role === "system" || message.role === "developer") continue;
    if (message.role === "tool" || message.role === "function") {
      append("user", [{ type: "tool_result", tool_use_id: String(message.tool_call_id || message.name || "tool"), content: typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "") }]);
      continue;
    }
    const role = message.role === "assistant" ? "assistant" : "user";
    const blocks = toAnthropicContent(message.content);
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      const fn = call?.function || {};
      blocks.push({ type: "tool_use", id: String(call.id || "tool_call"), name: String(fn.name || "tool"), input: toolArguments(fn.arguments) });
    }
    append(role, blocks);
  }
  return out;
}

function toAnthropicTools(tools) {
  return (Array.isArray(tools) ? tools : []).map(tool => {
    const fn = tool?.function || tool;
    if (!fn || typeof fn.name !== "string") return null;
    return { name: fn.name, ...(typeof fn.description === "string" ? { description: fn.description } : {}), input_schema: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} } };
  }).filter(Boolean);
}

function anthropicToolChoice(choice) {
  if (choice === "auto" || choice === "none") return { type: choice };
  if (choice === "required") return { type: "any" };
  if (choice?.type === "function" && typeof choice.function?.name === "string") return { type: "tool", name: choice.function.name };
  if (choice?.type === "tool" && typeof choice.name === "string") return { type: "tool", name: choice.name };
  return undefined;
}

function buildGeminiContents(messages) {
  const out = [];
  const callsById = new Map();
  for (const message of messages) if (message?.role === "assistant" && Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) if (call?.id && call.function?.name) callsById.set(call.id, call);
  }
  for (const message of messages) {
    if (!message || message.role === "system" || message.role === "developer") continue;
    const role = message.role === "assistant" ? "model" : "user";
    const parts = [];
    if (typeof message.content === "string" && message.content) parts.push({ text: message.content });
    else if (Array.isArray(message.content)) for (const part of message.content) {
      if (part?.type === "text" && typeof part.text === "string") parts.push({ text: part.text });
      else if (part?.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
        const match = typeof url === "string" && /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+=*)$/i.exec(url);
        if (match) parts.push({ inlineData: { mimeType: match[1].toLowerCase(), data: match[2] } });
        else if (typeof url === "string" && /^https:\/\//i.test(url)) parts.push({ fileData: { mimeType: "image/*", fileUri: url } });
      }
    }
    for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
      const fn = call?.function || {};
      if (typeof fn.name === "string") parts.push({ functionCall: { ...(call.id ? { id: String(call.id) } : {}), name: fn.name, args: toolArguments(fn.arguments) } });
    }
    if (message.role === "tool" || message.role === "function") {
      parts.length = 0;
      const prior = callsById.get(message.tool_call_id);
      parts.push({ functionResponse: { ...(prior?.id ? { id: String(prior.id) } : {}), name: String(message.name || prior?.function?.name || message.tool_call_id || "tool"), response: geminiFunctionResponse(message.content) } });
    }
    if (parts.length) {
      const previous = out[out.length - 1];
      if (previous?.role === role) previous.parts.push(...parts);
      else out.push({ role, parts });
    }
  }
  return out;
}

function toGeminiTools(tools) {
  const functionDeclarations = (Array.isArray(tools) ? tools : []).map(tool => {
    const fn = tool?.function || tool;
    if (!fn || typeof fn.name !== "string") return null;
    return { name: fn.name, ...(typeof fn.description === "string" ? { description: fn.description } : {}), parameters: geminiSchema(fn.parameters) };
  }).filter(Boolean);
  return functionDeclarations.length ? [{ functionDeclarations }] : undefined;
}

function geminiSchema(schema) {
  const input = schema && typeof schema === "object" && !Array.isArray(schema) ? schema : { type: "object", properties: {} };
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "additionalProperties" || key === "$schema" || key === "$id") continue;
    if (key === "type" && typeof value === "string") out.type = value.toUpperCase();
    else if (key === "properties" && value && typeof value === "object" && !Array.isArray(value)) {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, geminiSchema(child)]));
    } else if (key === "items") out.items = geminiSchema(value);
    else if (["anyOf", "oneOf"].includes(key) && Array.isArray(value)) out[key] = value.map(geminiSchema);
    else out[key] = value;
  }
  if (!out.type) out.type = "OBJECT";
  if (out.type === "OBJECT" && !out.properties) out.properties = {};
  return out;
}

function geminiToolConfig(choice) {
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (choice === "required") return { functionCallingConfig: { mode: "ANY" } };
  if (choice?.type === "function" && typeof choice.function?.name === "string") return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [choice.function.name] } };
  return choice === "auto" ? { functionCallingConfig: { mode: "AUTO" } } : undefined;
}

function stopList(value) {
  return (typeof value === "string" ? [value] : Array.isArray(value) ? value : [])
    .filter(item => typeof item === "string" && item).slice(0, 8);
}

function buildRequest(upApi, model, input) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  if (upApi === "anthropic") {
    const system = messages.filter(m => m && (m.role === "system" || m.role === "developer")).map(m => typeof m.content === "string" ? m.content : "").join("\n").slice(0, 200000);
    const requestedMax = Number(input.max_completion_tokens ?? input.max_tokens);
    const body = { model: model.apiId || model.id, max_tokens: Number.isFinite(requestedMax) && requestedMax > 0 ? Math.floor(requestedMax) : 8192, stream: true, messages: toAnthropicMessages(messages) };
    if (system) body.system = system;
    if (input.temperature !== undefined) body.temperature = input.temperature;
    if (input.top_p !== undefined) body.top_p = input.top_p;
    if (input.stop !== undefined) { const stop = stopList(input.stop); if (stop.length) body.stop_sequences = stop; }
    const tools = toAnthropicTools(input.tools);
    if (tools.length) body.tools = tools;
    const choice = anthropicToolChoice(input.tool_choice);
    if (choice) body.tool_choice = choice;
    return { path: "/messages", body, headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" } };
  }
  if (upApi === "gemini") {
    const body = { contents: buildGeminiContents(messages) };
    const systemText = messages.filter(m => m && (m.role === "system" || m.role === "developer"))
      .map(m => typeof m.content === "string" ? m.content : String(m.content == null ? "" : m.content)).filter(Boolean).join("\n");
    if (systemText) body.systemInstruction = { parts: [{ text: systemText }] };
    const cfg = {};
    if (input.temperature !== undefined) cfg.temperature = input.temperature;
    if (input.top_p !== undefined) cfg.topP = input.top_p;
    if (input.max_completion_tokens !== undefined) cfg.maxOutputTokens = input.max_completion_tokens;
    else if (input.max_tokens !== undefined) cfg.maxOutputTokens = input.max_tokens;
    if (input.stop !== undefined) { const stop = stopList(input.stop); if (stop.length) cfg.stopSequences = stop; }
    if (Object.keys(cfg).length) body.generationConfig = cfg;
    const tools = toGeminiTools(input.tools);
    if (tools) body.tools = tools;
    const toolConfig = geminiToolConfig(input.tool_choice);
    if (toolConfig) body.toolConfig = toolConfig;
    return { path: `/models/${encodeURIComponent(model.apiId || model.id)}:streamGenerateContent?alt=sse`, body, headers: { "content-type": "application/json" } };
  }
  if (upApi === "responses") {
    const body = { model: model.apiId || model.id, stream: true, store: false, input: [], instructions: "" };
    const contentText = content => typeof content === "string" ? content : Array.isArray(content)
      ? content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("") : "";
    const inputParts = content => {
      if (typeof content === "string") return content ? [{ type: "input_text", text: content }] : [];
      if (!Array.isArray(content)) return [];
      return content.flatMap(part => {
        if (part?.type === "text" && typeof part.text === "string") return [{ type: "input_text", text: part.text }];
        if (part?.type === "image_url") {
          const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
          return typeof url === "string" && url ? [{ type: "input_image", image_url: url }] : [];
        }
        return [];
      });
    };
    const instructions = [];
    for (const message of messages) {
      if (!message || typeof message !== "object") continue;
      const role = String(message.role || "");
      if (role === "system" || role === "developer") {
        const text = contentText(message.content); if (text) instructions.push(text);
        continue;
      }
      if (role === "tool" || role === "function") {
        body.input.push({ type: "function_call_output", call_id: String(message.tool_call_id || message.toolCallId || ""), output: contentText(message.content) });
        continue;
      }
      if (role === "assistant") {
        const text = contentText(message.content);
        if (text) body.input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
        for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          const fn = call?.function && typeof call.function === "object" ? call.function : {};
          body.input.push({ type: "function_call", call_id: String(call?.id || ""), name: String(fn.name || ""), arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments || {}) });
        }
        continue;
      }
      const parts = inputParts(message.content);
      body.input.push({ type: "message", role: "user", content: parts.length ? parts : [{ type: "input_text", text: "" }] });
    }
    if (instructions.length) body.instructions = instructions.join("\n\n");
    if (!body.instructions) delete body.instructions;
    if (Array.isArray(input.tools) && input.tools.length) {
      body.tools = input.tools.map(tool => {
        const fn = tool?.type === "function" && tool.function && typeof tool.function === "object" ? tool.function : tool;
        if (!fn || typeof fn.name !== "string" || !fn.name) return null;
        return { type: "function", name: fn.name, description: typeof fn.description === "string" ? fn.description : "", parameters: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} } };
      }).filter(Boolean);
      if (!body.tools.length) delete body.tools;
    }
    const max = Number(input.max_completion_tokens ?? input.max_tokens);
    if (Number.isFinite(max) && max > 0) body.max_output_tokens = Math.floor(max);
    if (typeof input.reasoning_effort === "string" && input.reasoning_effort) body.reasoning = { effort: input.reasoning_effort };
    if (input.temperature !== undefined) body.temperature = input.temperature;
    if (input.top_p !== undefined) body.top_p = input.top_p;
    if (input.tool_choice !== undefined) {
      if (["auto", "none", "required"].includes(input.tool_choice)) body.tool_choice = input.tool_choice;
      else if (input.tool_choice?.type === "function" && typeof input.tool_choice.function?.name === "string")
        body.tool_choice = { type: "function", name: input.tool_choice.function.name };
    }
    if (typeof input.parallel_tool_calls === "boolean") body.parallel_tool_calls = input.parallel_tool_calls;
    return { path: "/responses", body, headers: { "content-type": "application/json" } };
  }
  const body = { model: model.apiId || model.id, messages, stream: true, stream_options: { include_usage: true } };
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.top_p !== undefined) body.top_p = input.top_p;
  if (Array.isArray(input.tools) && input.tools.length) body.tools = input.tools;
  if (input.tool_choice !== undefined) body.tool_choice = input.tool_choice;
  if (input.max_completion_tokens !== undefined) body.max_tokens = input.max_completion_tokens;
  else if (input.max_tokens) body.max_tokens = input.max_tokens;
  if (input.stop !== undefined) { const stop = stopList(input.stop); if (stop.length) body.stop = stop; }
  return { path: "/chat/completions", body, headers: { "content-type": "application/json" } };
}

function mapChunk(upApi, data, state, emit) {
  let json; try { json = JSON.parse(data); } catch { return; }
  if (json.error) throw upstreamPayloadError(json.error, state.responseHeaders);
  if (upApi === "anthropic") {
    if (json.type === "message_start" && json.message?.usage) {
      state.promptTokens = anthropicPromptTokens(json.message.usage);
      state.usedUsage = true;
      emit({ type: "usage", usage: { prompt_tokens: state.promptTokens, completion_tokens: state.completionTokens || 0, total_tokens: state.promptTokens + (state.completionTokens || 0) }, mode: "snapshot" });
    }
    if (json.type === "content_block_delta") {
      const d = json.delta || {};
      if (d.type === "text_delta") { if (d.text) { state.text += d.text; emit({ type: "delta", delta: { content: d.text } }); } return; }
      if (d.type === "thinking_delta") { if (d.thinking) { state.reasoning += d.thinking; emit({ type: "delta", delta: { reasoning_content: d.thinking } }); } return; }
      if (d.type === "input_json_delta" && d.partial_json) {
        const index = state.toolIndexByBlock.get(json.index) ?? 0;
        emit({ type: "delta", delta: { tool_calls: [{ index, function: { arguments: d.partial_json } }] } }); return;
      }
    }
    if (json.type === "content_block_start" && json.content_block?.type === "tool_use") {
      const blockIndex = Number.isSafeInteger(json.index) ? json.index : state.nextToolIndex;
      const toolIndex = state.nextToolIndex++;
      state.toolIndexByBlock.set(blockIndex, toolIndex);
      state.hasToolCalls = true;
      emit({ type: "delta", delta: { tool_calls: [{ index: toolIndex, id: String(json.content_block.id || `call_${toolIndex}`), type: "function", function: { name: String(json.content_block.name || "tool"), arguments: "" } }] } });
    }
    if (json.type === "message_delta" && json.delta?.stop_reason) {
      state.finishReason = anthropicStopReason(json.delta.stop_reason, state.hasToolCalls);
    }
    if (json.type === "message_stop" && !state.finishReason) {
      state.finishReason = state.hasToolCalls ? "tool_calls" : "stop";
    }
    if (json.type === "message_delta" && json.usage) {
      state.usedUsage = true;
      const u = json.usage;
      if (Number.isFinite(u.input_tokens) || Number.isFinite(u.cache_creation_input_tokens) || Number.isFinite(u.cache_read_input_tokens)) state.promptTokens = anthropicPromptTokens(u);
      if (Number.isFinite(u.output_tokens)) state.completionTokens = u.output_tokens;
      emit({ type: "usage", usage: { prompt_tokens: state.promptTokens || 0, completion_tokens: state.completionTokens || 0, total_tokens: (state.promptTokens || 0) + (state.completionTokens || 0) }, mode: "snapshot" });
    }
    return;
  }
  if (upApi === "gemini") {
    const cand = json.candidates && json.candidates[0];
    const parts = cand?.content?.parts;
    if (Array.isArray(parts)) for (const [partIndex, part] of parts.entries()) {
      if (typeof part.text === "string" && part.text) { state.text += part.text; emit({ type: "delta", delta: { content: part.text } }); }
      if (part.functionCall && typeof part.functionCall.name === "string") {
        let index = state.geminiToolIndexByPart.get(partIndex);
        if (index === undefined) { index = state.nextToolIndex++; state.geminiToolIndexByPart.set(partIndex, index); }
        const callId = String(part.functionCall.id || `call_gemini_${index}`);
        state.geminiCallsByPart.set(partIndex, { index, id: callId, name: part.functionCall.name, args: toolArguments(part.functionCall.args) });
        state.hasToolCalls = true;
      }
    }
    if (cand?.finishReason) state.finishReason = cand.finishReason === "MAX_TOKENS" ? "length" : ["SAFETY", "RECITATION"].includes(cand.finishReason) ? "content_filter" : state.hasToolCalls ? "tool_calls" : "stop";
    if (json.usageMetadata) {
      state.usedUsage = true;
      const u = json.usageMetadata;
      const prompt = Number(u.promptTokenCount) || 0, completion = Number(u.candidatesTokenCount) || 0;
      emit({ type: "usage", usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.totalTokenCount) || prompt + completion }, mode: "snapshot" });
    }
    return;
  }
  if (upApi === "responses") {
    const type = String(json.type || "");
    if (type === "response.output_text.delta") { if (typeof json.delta === "string" && json.delta) { state.text += json.delta; emit({ type: "delta", delta: { content: json.delta } }); } return; }
    if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") { if (typeof json.delta === "string" && json.delta) { state.reasoning += json.delta; emit({ type: "delta", delta: { reasoning_content: json.delta } }); } return; }
    if (type === "response.output_item.added") {
      const item = json.item || {}; if (item.type !== "function_call") return;
      const key = Number.isFinite(Number(json.output_index)) ? Number(json.output_index) : state.nextToolIndex;
      const index = state.nextToolIndex++;
      const call = { index, id: String(item.call_id || item.id || `call_${index}`), name: String(item.name || ""), arguments: typeof item.arguments === "string" ? item.arguments : "" };
      state.responsesToolByKey.set(key, call); if (item.id) state.responsesToolByKey.set(String(item.id), call);
      state.hasToolCalls = true;
      emit({ type: "delta", delta: { tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }] } });
      return;
    }
    if (type === "response.function_call_arguments.delta") {
      const key = json.output_index != null ? Number(json.output_index) : String(json.item_id || "");
      const call = state.responsesToolByKey.get(key) || state.responsesToolByKey.get(String(json.item_id || ""));
      if (call && typeof json.delta === "string" && json.delta) emit({ type: "delta", delta: { tool_calls: [{ index: call.index, function: { arguments: json.delta } }] } });
      return;
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const response = json.response || {};
      if (!state.text || !state.reasoning || !state.hasToolCalls) {
        emitResponsesOutput(response, state, emit, { text: !state.text, reasoning: !state.reasoning, tools: !state.hasToolCalls });
      }
      if (response.usage) {
        const u = response.usage || {}; const prompt = Number(u.input_tokens) || 0; const completion = Number(u.output_tokens) || 0;
        emit({ type: "usage", usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.total_tokens) || prompt + completion }, mode: "snapshot" }); state.usedUsage = true;
      }
      state.finishReason = type === "response.incomplete" ? "length" : state.hasToolCalls ? "tool_calls" : "stop";
      return;
    }
    if (type === "response.failed" || type === "error") throw upstreamPayloadError((json.response && json.response.error) || json.error || {}, state.responseHeaders);
    return;
  }
  if (json.usage && typeof json.usage === "object") {
    state.usedUsage = true;
    const prompt = Number(json.usage.prompt_tokens) || 0, completion = Number(json.usage.completion_tokens) || 0;
    emit({ type: "usage", usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(json.usage.total_tokens) || prompt + completion }, mode: "snapshot" });
  }
  const choices = json.choices; if (!Array.isArray(choices) || choices.length === 0) return;
  const choice = choices[0];
  if (choice.finish_reason) {
    // 部分上游把失败包装成 HTTP 200 + finish_reason=error 的正常结束帧；
    // 必须转成错误事件，否则调用方会把半截内容当成功响应。
    if (String(choice.finish_reason).toLowerCase() === "error") {
      throw forwardError({ code: "UPSTREAM_FAILED", message: "上游以错误结束本次响应", category: "upstream", scope: "invocation", replay: "unknown" });
    }
    state.finishReason = choice.finish_reason === "function_call" ? "tool_calls" : choice.finish_reason;
  }
  const d = choice.delta || choice.message || {}; const out = { type: "delta", delta: {} };
  if (typeof d.content === "string" && d.content) { out.delta.content = d.content; state.text += d.content; }
  const reasoning = typeof d.reasoning_content === "string" && d.reasoning_content ? d.reasoning_content
    : typeof d.reasoning === "string" ? d.reasoning : "";
  if (reasoning) { out.delta.reasoning_content = reasoning; state.reasoning += reasoning; }
  if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
    state.hasToolCalls = true;
    out.delta.tool_calls = d.tool_calls.map(tc => {
      const index = tc.index != null ? tc.index : 0;
      return { index, ...(tc.id ? { id: tc.id } : {}), type: tc.type || "function", function: { ...(tc.function && tc.function.name ? { name: tc.function.name } : {}), ...(tc.function && tc.function.arguments !== undefined ? { arguments: tc.function.arguments } : {}) } };
    });
  }
  if (out.delta.content || out.delta.reasoning_content || out.delta.tool_calls) emit(out);
}

function sanitizeHeaders(value) {
  const out = [];
  if (!value || typeof value !== "object") return out;
  let entries;
  if (Array.isArray(value)) entries = value.slice(0, 128);
  else if (typeof value.entries === "function") {
    try { entries = [...value.entries()]; } catch { return out; }
  } else entries = Object.entries(value);
  if (!entries) return out;
  for (const [name, raw] of entries.slice(0, 128)) {
    if (typeof name !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(name)) continue;
    if (typeof raw !== "string" || raw.length > 8192 || /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw)) continue;
    out.push([name, raw]);
  }
  return out;
}

function mergeHeaders(...sources) {
  const merged = new Map();
  for (const source of sources) {
    for (const [name, value] of sanitizeHeaders(source)) merged.set(name.toLowerCase(), [name, value]);
  }
  return Object.fromEntries(merged.values());
}

function anthropicStopReason(reason, hasToolCalls) {
  if (!reason) return hasToolCalls ? "tool_calls" : "stop";
  if (reason === "tool_use") return "tool_calls";
  if (reason === "max_tokens") return "length";
  if (["end_turn", "stop_sequence", "pause_turn"].includes(reason)) return "stop";
  if (reason === "refusal") return "content_filter";
  return reason;
}

function emitResponsesOutput(response, state, emit, include = {}) {
  const wantText = include.text !== false;
  const wantReasoning = include.reasoning !== false;
  const wantTools = include.tools !== false;
  for (const item of Array.isArray(response?.output) ? response.output : []) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "message" && wantText) for (const part of Array.isArray(item.content) ? item.content : []) {
      if (part?.type === "output_text" && typeof part.text === "string" && part.text) { state.text += part.text; emit({ type: "delta", delta: { content: part.text } }); }
    }
    else if (item.type === "reasoning" && wantReasoning) for (const part of Array.isArray(item.summary) ? item.summary : []) {
      if (part && typeof part.text === "string" && part.text) { state.reasoning += part.text; emit({ type: "delta", delta: { reasoning_content: part.text } }); }
    }
    else if (item.type === "function_call" && wantTools) {
      state.hasToolCalls = true;
      const index = state.nextToolIndex++;
      emit({ type: "delta", delta: { tool_calls: [{ index, id: String(item.call_id || item.id || `call_${index}`), type: "function", function: { name: String(item.name || ""), arguments: String(item.arguments || "{}") } }] } });
    }
  }
}

function consumeJsonResponse(root, upApi, state, emit, headers) {
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    throw forwardError({ code: "UPSTREAM_FAILED", message: "上游返回了非对象 JSON 响应", category: "upstream", scope: "invocation", replay: "unknown" });
  }
  if (root.error) throw upstreamPayloadError(root.error, headers);
  if (root.type === "response.failed" || root.type === "error") {
    throw upstreamPayloadError((root.response && root.response.error) || root.error || {}, headers);
  }
  if (upApi === "responses") {
    emitResponsesOutput(root, state, emit);
    if (root.usage) {
      state.usedUsage = true;
      const u = root.usage || {}; const prompt = Number(u.input_tokens) || 0; const completion = Number(u.output_tokens) || 0;
      emit({ type: "usage", usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.total_tokens) || prompt + completion }, mode: "snapshot" });
    }
    state.finishReason = state.hasToolCalls ? "tool_calls" : root.status === "incomplete" ? "length" : "stop";
    return;
  }
  if (upApi === "anthropic") {
    for (const block of Array.isArray(root.content) ? root.content : []) {
      if (block?.type === "text" && block.text) { state.text += block.text; emit({ type: "delta", delta: { content: block.text } }); }
      else if ((block?.type === "thinking" || block?.type === "reasoning") && (block.thinking || block.text)) {
        const thinking = block.thinking || block.text; state.reasoning += thinking; emit({ type: "delta", delta: { reasoning_content: thinking } });
      }
      else if (block?.type === "tool_use") {
        state.hasToolCalls = true;
        const index = state.nextToolIndex++;
        emit({ type: "delta", delta: { tool_calls: [{ index, id: String(block.id || `call_${index}`), type: "function", function: { name: String(block.name || "tool"), arguments: JSON.stringify(toolArguments(block.input)) } }] } });
      }
    }
    if (root.usage) {
      state.usedUsage = true;
      state.promptTokens = anthropicPromptTokens(root.usage);
      state.completionTokens = Number(root.usage.output_tokens) || 0;
      emit({ type: "usage", usage: { prompt_tokens: state.promptTokens, completion_tokens: state.completionTokens, total_tokens: state.promptTokens + state.completionTokens }, mode: "snapshot" });
    }
    state.finishReason = anthropicStopReason(root.stop_reason, state.hasToolCalls);
    return;
  }
  if (upApi === "gemini") {
    const candidate = root.candidates?.[0];
    for (const [index, part] of (candidate?.content?.parts || []).entries()) {
      if (part?.text) { state.text += part.text; emit({ type: "delta", delta: { content: part.text } }); }
      if (part?.functionCall?.name) {
        state.hasToolCalls = true;
        emit({ type: "delta", delta: { tool_calls: [{ index, id: String(part.functionCall.id || `call_gemini_${index}`), type: "function", function: { name: part.functionCall.name, arguments: JSON.stringify(toolArguments(part.functionCall.args)) } }] } });
      }
    }
    if (root.usageMetadata) {
      state.usedUsage = true;
      const u = root.usageMetadata;
      const prompt = Number(u.promptTokenCount) || 0, completion = Number(u.candidatesTokenCount) || 0;
      emit({ type: "usage", usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(u.totalTokenCount) || prompt + completion }, mode: "snapshot" });
    }
    state.finishReason = candidate?.finishReason === "MAX_TOKENS" ? "length" : ["SAFETY", "RECITATION"].includes(candidate?.finishReason) ? "content_filter" : state.hasToolCalls ? "tool_calls" : "stop";
    return;
  }
  const choice = root.choices?.[0];
  const message = choice?.message || {};
  if (typeof message.content === "string" && message.content) { state.text += message.content; emit({ type: "delta", delta: { content: message.content } }); }
  const reasoning = typeof message.reasoning_content === "string" && message.reasoning_content ? message.reasoning_content
    : typeof message.reasoning === "string" ? message.reasoning : "";
  if (reasoning) { state.reasoning += reasoning; emit({ type: "delta", delta: { reasoning_content: reasoning } }); }
  if (Array.isArray(message.tool_calls)) {
    state.hasToolCalls = message.tool_calls.length > 0;
    emit({ type: "delta", delta: { tool_calls: message.tool_calls.map((call, index) => ({ index: call.index != null ? call.index : index, id: call.id, type: call.type || "function", function: { name: call.function?.name, arguments: typeof call.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call.function?.arguments || {}) } })) } });
  }
  if (root.usage) {
    state.usedUsage = true;
    const prompt = Number(root.usage.prompt_tokens) || 0, completion = Number(root.usage.completion_tokens) || 0;
    emit({ type: "usage", usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: Number(root.usage.total_tokens) || prompt + completion }, mode: "snapshot" });
  }
  if (String(choice?.finish_reason || "").toLowerCase() === "error") {
    throw forwardError({ code: "UPSTREAM_FAILED", message: "上游以错误结束本次响应", category: "upstream", scope: "invocation", replay: "unknown" });
  }
  state.finishReason = choice?.finish_reason === "function_call" ? "tool_calls" : String(choice?.finish_reason || (state.hasToolCalls ? "tool_calls" : "stop"));
}

// async generator，yield {type,delta|usage|finish|error}（不补 invocationId/generation/seq，由适配器补全）。
async function* runAccountCall({ loader, model, input, signal }) {
  const getAuth = loader && loader._getAuth || (async () => null);
  let loaded = loader;
  if (typeof loader === "function") loaded = await loader(getAuth);
  const base = model?.providerApi || model?.api?.url || model?.api?.baseURL
    || (loaded && loaded.baseURL) || DEFAULT_NPM_BASE[loaded && loaded.npm] || "";
  if (!base) throw forwardError({ code: "MODEL", message: "插件 loader 未提供 baseURL", category: "model", scope: "service", replay: "safe" });
  const modelNpm = model?.npm || model?.api?.npm || loaded?.npm;
  const upApi = explicitModelApi(model) || (isResponsesTransport(loaded, model) ? "responses" : upstreamApi(modelNpm, base));
  // v1 loader 产出 fetch；v2 loader 常只给 baseURL+apiKey（@ai-sdk 语义），此处合成带凭据的 fetch。
  let doFetch = loaded && typeof loaded.fetch === "function" ? loaded.fetch.bind(loaded) : null;
  if (!doFetch) doFetch = (url, init) => fetch(url, init);
  const { path: p, body, headers: requestHeaders } = buildRequest(upApi, model, input);
  const url = joinBase(base, p);
  // 统一净化并合并 loader/model 请求头；模型级 headers 覆盖 provider 级，避免 CRLF 注入。
  const headers = mergeHeaders(requestHeaders, loaded?.headers, model?.headers);
  const hasHeader = name => Object.keys(headers).some(key => key.toLowerCase() === name);
  const v2Key = loaded && typeof loaded.apiKey === "string" ? loaded.apiKey.trim() : "";
  if (v2Key) {
    // OpenCode 2 wrapper 的 sdk hook 会把 apiKey 设为占位符并返回 wrapFetch；
    // 请求头里必须出现该占位符，wrapFetch 才会替换成当前账号的真实凭据。
    if (upApi === "anthropic") {
      if (!hasHeader("x-api-key") && !hasHeader("authorization")) headers["x-api-key"] = v2Key;
    } else if (upApi === "gemini") {
      if (!hasHeader("x-goog-api-key") && !hasHeader("authorization")) headers["x-goog-api-key"] = v2Key;
    } else if (!hasHeader("authorization")) headers.authorization = "Bearer " + v2Key;
  }
  const init = { method: "POST", headers, body: JSON.stringify(body) };
  if (signal) init.signal = signal;
  let res;
  try {
    res = await doFetch(url, init);
  } catch (e) {
    // 取消：Node 的 AbortError 可能没有 name="AbortError"（undici 用 code=20/ABORT_ERR），
    // 统一用 signal.aborted 判定，不抛、不产事件。
    if (signal && signal.aborted) return;
    if (e && (e.name === "AbortError" || e.code === "ABORT_ERR" || e.code === 20)) return;
    // Magpie plugins use signIn:"expired" for a credential that the provider
    // explicitly rejected during a custom fetch/refresh step. Preserve that
    // account-scoped meaning instead of flattening it into a network error.
    if (e?.forwardError) throw e;
    if (e?.signIn === "expired" || Number(e?.status) === 401 || Number(e?.statusCode) === 401)
      throw statusError(401, e?.headers);
    throw forwardError({ code: "UPSTREAM_FAILED", message: "上游请求异常", category: "network", scope: "invocation", replay: "unknown" });
  }
  if (!res || res.status >= 400) {
    try { await res?.body?.cancel(); } catch {}
    throw statusError(res ? res.status : 502, res?.headers);
  }

  // 缓冲上游事件 → 同步产出 AgentHub delta/usage；每个产出即 yield。
  // 取消（signal.aborted）：停止产出，且丢弃尚未 yield 的缓冲事件。
  const state = { text: "", reasoning: "", toolArgs: "", toolName: "", usedUsage: false, promptTokens: 0, completionTokens: 0, finishReason: "", hasToolCalls: false, nextToolIndex: 0, toolIndexByBlock: new Map(), geminiToolIndexByPart: new Map(), geminiCallsByPart: new Map(), responsesToolByKey: new Map(), responseHeaders: res.headers };
  const pending = [];
  const emit = (ev) => { if (signal && signal.aborted) return; pending.push(ev); };
  let doneSeen = false;
  const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
  let mode = contentType.includes("text/event-stream") ? "sse" : contentType.includes("json") ? "json" : "auto";
  const sse = { eventData: [] };
  const processLine = line => {
    if (line === "") {
      if (!sse.eventData.length) return;
      const data = sse.eventData.join("\n"); sse.eventData = [];
      if (Buffer.byteLength(data, "utf8") > MAX_SSE_LINE_BYTES) throw new Error("Upstream SSE event exceeds 1 MiB");
      if (data.trim() === "[DONE]") { doneSeen = true; return; }
      mapChunk(upApi, data, state, emit);
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) {
      sse.eventData.push(line.slice(5).replace(/^ /, ""));
      if (Buffer.byteLength(sse.eventData.join("\n"), "utf8") > MAX_SSE_LINE_BYTES) throw new Error("Upstream SSE event exceeds 1 MiB");
    }
  };
  const consumeJsonText = (text) => {
    if (Buffer.byteLength(text, "utf8") > MAX_STREAM_BYTES) {
      throw forwardError({ code: "UPSTREAM_FAILED", message: "上游响应超过 32 MiB 限制", category: "upstream", scope: "invocation", replay: "unknown" });
    }
    let json;
    try { json = JSON.parse(text.replace(/^\uFEFF/, "")); } catch {
      throw forwardError({ code: "UPSTREAM_FAILED", message: "上游返回了无法解析的响应", category: "upstream", scope: "invocation", replay: "unknown" });
    }
    consumeJsonResponse(json, upApi, state, emit, res.headers);
  };
  if (reader) {
    // 取消在 fetch 返回与消费之间到达 → 直接静默退出，不抛（pre-abort 时 signal 已 aborted，
    // throwIfAborted 会抛 AbortError，但这条流是"取消即结束"，与已开始的请求不同）。
    if (signal && signal.aborted) { try { await reader.cancel(); } catch {} try { reader.releaseLock(); } catch {} return; }
    const readRestText = async (initialChunks, initialBytes) => {
      const chunks = initialChunks.slice();
      let total = initialBytes;
      while (true) {
        if (signal) signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_STREAM_BYTES) throw new Error("Upstream stream exceeds 32 MiB");
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks).toString("utf8");
    };
    let prefetched = [];
    let initialTotal = 0;
    try {
      if (mode === "auto") {
        // Node 的 Response 总是带 body reader；某些 OpenAI 兼容上游会无视
        // stream:true 直接返回 JSON，因此先按首个非空白字节判断响应形态。
        while (true) {
          if (signal) signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          initialTotal += value.byteLength;
          if (initialTotal > MAX_STREAM_BYTES) throw new Error("Upstream stream exceeds 32 MiB");
          prefetched.push(Buffer.from(value));
          const combined = Buffer.concat(prefetched);
          let index = 0;
          if (combined.length >= 3 && combined[0] === 0xef && combined[1] === 0xbb && combined[2] === 0xbf) index = 3;
          while (index < combined.length && [0x20, 0x0a, 0x0d, 0x09].includes(combined[index])) index += 1;
          if (index < combined.length) { mode = combined[index] === 0x7b || combined[index] === 0x5b ? "json" : "sse"; break; }
          if (combined.length >= 4096) { mode = "sse"; break; }
        }
      }
      if (mode === "json") {
        consumeJsonText(await readRestText(prefetched, initialTotal));
      } else {
        const decoder = new TextDecoder("utf-8"); let buf = ""; let streamBytes = initialTotal;
        if (prefetched.length) buf = decoder.decode(Buffer.concat(prefetched), { stream: true });
        const abortReader = () => { reader.cancel().catch(() => {}); };
        signal?.addEventListener("abort", abortReader, { once: true });
        try {
          while (!doneSeen) {
            if (signal) signal.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) { buf += decoder.decode(); break; }
            streamBytes += value.byteLength;
            if (streamBytes > MAX_STREAM_BYTES) throw new Error("Upstream stream exceeds 32 MiB");
            buf += decoder.decode(value, { stream: true });
            if (Buffer.byteLength(buf, "utf8") > MAX_SSE_LINE_BYTES && !buf.includes("\n")) throw new Error("Upstream SSE line exceeds 1 MiB");
            let nl;
            while ((nl = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, nl).replace(/\r$/, ""); buf = buf.slice(nl + 1);
              if (Buffer.byteLength(line, "utf8") > MAX_SSE_LINE_BYTES) throw new Error("Upstream SSE line exceeds 1 MiB");
              processLine(line);
              if (doneSeen) break;
              while (pending.length) { if (signal && signal.aborted) return; yield pending.shift(); }
            }
          }
          if (!doneSeen && buf) processLine(buf.replace(/\r$/, ""));
          if (!doneSeen && sse.eventData.length) processLine("");
          if (!doneSeen && !(signal && signal.aborted) && !state.finishReason) {
            while (pending.length) { if (signal && signal.aborted) return; yield pending.shift(); }
            throw forwardError({ code: "UPSTREAM_FAILED", message: "上游流意外中断，未收到结束事件", category: "network", scope: "invocation", replay: "unknown" });
          }
        } finally {
          signal?.removeEventListener("abort", abortReader);
        }
      }
    } catch (e) {
      if (e?.forwardError) throw e;
      if (signal?.aborted || (e && e.name === "AbortError")) return;
      throw forwardError({ code: "UPSTREAM_FAILED", message: mode === "json" ? "上游 JSON 响应读取中断" : "上游流读取中断", category: "network", scope: "invocation", replay: "unknown" });
    } finally {
      try { await reader.cancel(); } catch {}
      try { reader.releaseLock(); } catch {}
    }
  } else {
    const text = await res.text().catch(() => "");
    if (Buffer.byteLength(text, "utf8") > MAX_STREAM_BYTES) throw forwardError({ code: "UPSTREAM_FAILED", message: "上游响应超过 32 MiB 限制", category: "upstream", scope: "invocation", replay: "unknown" });
    if (mode === "auto") {
      const starter = text.replace(/^\uFEFF/, "").trimStart()[0];
      mode = starter === "{" || starter === "[" ? "json" : "sse";
    }
    if (mode === "json") {
      consumeJsonText(text);
    } else {
      if (signal && signal.aborted) return;
      for (const line of text.split(/\r?\n/)) {
        processLine(line);
        if (doneSeen) break;
      }
      if (!doneSeen) {
        if (sse.eventData.length) processLine("");
        if (!state.finishReason && !(signal && signal.aborted)) {
          throw forwardError({ code: "UPSTREAM_FAILED", message: "上游流意外中断，未收到结束事件", category: "network", scope: "invocation", replay: "unknown" });
        }
      }
    }
  }
  // Gemini may repeat or revise a candidate part across SSE chunks. Emit one
  // complete function call per final part so consumers never append snapshots twice.
  if (upApi === "gemini" && state.geminiCallsByPart.size) {
    for (const call of [...state.geminiCallsByPart.values()].sort((a, b) => a.index - b.index)) {
      emit({ type: "delta", delta: { tool_calls: [{ index: call.index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] } });
    }
  }
  while (pending.length) yield pending.shift();
  if (signal) signal.throwIfAborted();
  if (!state.usedUsage) { const est = Math.ceil((state.text.length + state.reasoning.length) / 4); yield { type: "usage", usage: { prompt_tokens: 0, completion_tokens: est, total_tokens: est }, mode: "snapshot" }; }
  yield { type: "finish", reason: state.finishReason || "stop" };
}

function upstreamApiOf(npm, baseURL) { return upstreamApi(npm, baseURL); }

module.exports = { runAccountCall, upstreamApi, upstreamApiOf, explicitModelApi, statusError, buildRequest, canonicalNpm };

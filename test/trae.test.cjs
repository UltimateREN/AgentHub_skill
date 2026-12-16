"use strict";
const assert = require("node:assert/strict");
const { rewrite, mapModel, createTrae } = require("../src/providers/trae/provider.cjs");
const { normalize, findModel } = require("../src/providers/trae/catalog.cjs");
const { ReadableStream } = require("node:stream/web");
assert.deepEqual(mapModel("DeepSeek_V4", { modelMap: { "deepseek-v4": ["DeepSeek-V4", "deepseek_v4__dev"] } }), { configName: "DeepSeek-V4", modelName: "deepseek_v4__dev" });
const body = rewrite("deepseek-v4", { messages: [{ role: "user", content: "hi" }], tool_choice: "none" }, { uid: "u", accountId: "a" }, { modelMap: { "deepseek-v4": ["DeepSeek-V4", "deepseek_v4__dev"] } });
assert.equal(body.config_name, "DeepSeek-V4"); assert.equal(body.messages[0].content[0].text, "hi"); assert.equal(body.tools, undefined);
assert.equal(createTrae().id, "trae");
const remote = normalize({ function_configs: [
  { function: "solo_work_lite", config_info_list: [
    { config_name: "glm-live", display_name: "GLM Live", config_switch: true, usage: "chat_completion",
      context_window_tokens: { dev: 128000, max: 512000 }, multimodal: true,
      model_detail_list: [{ model_name: "glm-live__dev", max_tokens: 8192 }, { model_name: "glm-live__max", max_tokens: 32768 }] },
    { config_name: "hidden-agent", hidden: true, model_detail_list: [{ model_name: "hidden-agent__dev" }] },
  ] },
  { function: "solo_coder", config_info_list: [
    { config_name: "glm-live", display_name: "GLM Live", config_switch: true, usage: "chat_completion",
      model_detail_list: [{ model_name: "glm-live-coder__dev", max_tokens: 4096 }] },
  ] },
] });
assert.deepEqual(remote.map(row => row.id), ["glm-live", "glm-live-max"]);
assert.equal(remote[0].contextLength, 128000);
assert.equal(remote[0].maxOutputTokens, 8192);
assert.equal(remote[0].routes.length, 2, "same public model retains per-function execution candidates");
assert.equal(remote[1].route.function, "solo_work_lite");
assert.equal(findModel(remote, "GLM LIVE").id, "glm-live");
const routed = rewrite("glm-live", { messages: [{ role: "user", content: "hi" }], max_tokens: 10000 }, { uid: "u" }, {}, remote[0].routes[0]);
assert.equal(routed.function, "solo_work_lite");
assert.equal(routed.model_name, "glm-live__dev");
assert.equal(routed.max_tokens, 8192);
// 端到端：Trae 上游的命名事件型 SSE（`event: output` + `data: {"response":"…"}`）必须被识别为 output 帧、
// 整条流正常吐字、不再误报 empty response。该 case 锁死解析器不再丢 `event:` 帧头。
async function invokeOnce(body, events) {
  const provider = createTrae();
  const account = { uid: "u", models: [{ id: "glm-live" }] };
  const stream = new ReadableStream({ start(c){ for (const text of events) c.enqueue(new TextEncoder().encode(text)); c.close(); } });
  const response = { ok: true, status: 200, headers: { get: () => "text/event-stream" }, body: stream };
  const ctx = {
    signal: AbortSignal.timeout(5000),
    pool: { credentials: async () => ({ token: "token-1" }), ensureCredentials: async () => ({ token: "token-1" }), context: async () => account,
      network: () => ({ fetch: async () => response }) },
    attempts: { report: async () => {} },
  };
  const out = [];
  for await (const item of provider.invoke({ model: "glm-live", input: { messages: [{ role: "user", content: "hi" }], tools: [] } }, ctx)) out.push(item);
  return out;
}
(async () => {
  const namedFrames = ['event: output\r\ndata: {"response":"Hi"}\r\n\r\n', 'event: token_usage\r\ndata: {"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}\r\n\r\n', 'event: done\r\ndata: {"finish_reason":"stop"}\r\n\r\n'];
  const events = await invokeOnce({}, namedFrames);
  const texts = events.filter(e => e.type === "delta").map(e => e.delta.content);
  assert.ok(texts.includes("Hi"), "命名事件型 output 帧必须吐出内容");
  const usage = events.find(e => e.type === "usage");
  assert.equal(usage?.usage.total_tokens, 7, "token_usage 事件必须产出 usage");
  const finish = events.at(-1);
  assert.equal(finish?.type, "finish", "流末必须 yield finish");
})().then(() => {
  console.log("trae provider tests passed");
}).catch(error => {
  console.error("trae 命名事件 SSE 端到端失败:", error && error.message || error);
  process.exit(1);
});

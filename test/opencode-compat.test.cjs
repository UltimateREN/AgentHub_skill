"use strict";
// opencode-compat 地基自测（可离线跑：node test/opencode-compat.test.cjs）。
// 目的：钉住 bridge.cjs 产出的事件 **确实通过** AgentHub 的 provider-protocol validateEvent，
// 且取消/错误分类正确。这是整个兼容层最关键的契约——事件若过不了宿主校验，下游全废。
// 不用 import()/网络：用注入的假 loader.fetch 直接喂 Response。
const assert = require("node:assert");
const path = require("node:path");
const protocol = require(path.join(__dirname, "..", "sdk", "provider-protocol.cjs"));
const bridge = require(path.join(__dirname, "..", "src", "opencode-compat", "bridge.cjs"));
const runtime = require(path.join(__dirname, "..", "src", "opencode-compat", "plugin-runtime.cjs"));
const entries = require(path.join(__dirname, "..", "src", "opencode-compat", "entries.cjs"));

let pass = 0; const fails = [];
async function check(name, fn) { try { await fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); } }

function sseResponse(text) {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}
function jsonStream(obj) { return sseResponse("data: " + JSON.stringify(obj) + "\n\n"); }

// 收集 bridge 产出的全部事件，并逐条过 validateEvent（补全 invocationId/generation/seq）。
async function collect(loader, model, input, signal) {
  const out = [];
  let seq = 0;
  for await (const ev of bridge.runAccountCall({ loader, model, input, signal })) {
    const full = { ...ev, invocationId: "inv-test", generation: 1, seq: ++seq };
    protocol.validateEvent(full); // 抛错即用例失败
    out.push(ev);
  }
  return out;
}

(async () => {
  await check("1 OpenAI chat 流式 → delta/usage/finish 全通过 validateEvent", async () => {
    const loader = { baseURL: "https://x.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async () => sseResponse(
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: {"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\ndata: [DONE]\n\n') };
    const evs = await collect(loader, { id: "m1", apiId: "m1" }, { messages: [{ role: "user", content: "hi" }] });
    assert.ok(evs.some(e => e.type === "delta" && e.delta.content === "Hel"));
    assert.ok(evs.some(e => e.type === "usage" && e.usage.completion_tokens === 2));
    assert.strictEqual(evs.at(-1).type, "finish");
  });

  await check("2 Anthropic 流式 content + thinking 映射为 delta.reasoning_content", async () => {
    const loader = { baseURL: "https://api.anthropic.com/v1", npm: "@ai-sdk/anthropic", fetch: async () => sseResponse(
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7,"output_tokens":1}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"um"}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n') };
    const evs = await collect(loader, { id: "claude-x", apiId: "claude-x" }, { messages: [{ role: "user", content: "hi" }] });
    assert.ok(evs.some(e => e.delta && e.delta.reasoning_content === "um"));
    assert.ok(evs.some(e => e.delta && e.delta.content === "ok"));
    assert.ok(evs.some(e => e.type === "usage" && e.usage.prompt_tokens === 7 && e.usage.completion_tokens === 4));
  });

  await check("3 Anthropic 请求正确转换工具定义、工具调用历史和工具结果", async () => {
    const request = bridge.buildRequest("anthropic", { id: "claude" }, {
      messages: [
        { role: "system", content: "rules" },
        { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }] },
        { role: "tool", tool_call_id: "call-1", content: "found" },
      ],
      tools: [{ type: "function", function: { name: "lookup", description: "search", parameters: { type: "object", properties: { q: { type: "string" } } } } }],
      tool_choice: "required",
    });
    assert.deepStrictEqual(request.body.tools[0], { name: "lookup", description: "search", input_schema: { type: "object", properties: { q: { type: "string" } } } });
    assert.deepStrictEqual(request.body.tool_choice, { type: "any" });
    assert.equal(request.body.messages[0].content[0].type, "tool_use");
    assert.deepStrictEqual(request.body.messages[0].content[0].input, { q: "x" });
    assert.deepStrictEqual(request.body.messages[1].content[0], { type: "tool_result", tool_use_id: "call-1", content: "found" });
  });

  await check("4 Gemini 工具定义、函数调用、usage 与工具结束原因映射完整", async () => {
    let sent;
    const loader = { baseURL: "https://generativelanguage.googleapis.com/v1beta", npm: "@ai-sdk/google", fetch: async (_url, init) => { sent = JSON.parse(init.body); return sseResponse(
      'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"lookup","args":{"q":"x"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1,"totalTokenCount":3}}\n\ndata: [DONE]\n\n'); } };
    const evs = await collect(loader, { id: "gemini-tool" }, { messages: [{ role: "user", content: "search" }], tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: { q: { type: "string" } } } } }], tool_choice: "required" });
    assert.equal(sent.tools[0].functionDeclarations[0].parameters.type, "OBJECT");
    assert.equal(sent.toolConfig.functionCallingConfig.mode, "ANY");
    assert.ok(evs.some(e => e.type === "delta" && e.delta.tool_calls?.[0]?.function?.name === "lookup"));
    assert.ok(evs.some(e => e.type === "usage" && e.usage.prompt_tokens === 2));
    assert.equal(evs.at(-1).reason, "tool_calls");
  });

  await check("5 Gemini 重复函数调用流片只发最终参数，历史响应保留函数 id 与对象形状", async () => {
    const loader = { baseURL: "https://generativelanguage.googleapis.com/v1beta", npm: "@ai-sdk/google", fetch: async () => sseResponse(
      'data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"g-call-1","name":"lookup","args":{"q":""}}}]}}]}\n\ndata: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"g-call-1","name":"lookup","args":{"q":"x"}}}]},"finishReason":"STOP"}]}\n\ndata: [DONE]\n\n') };
    const evs = await collect(loader, { id: "gemini-tool" }, { messages: [{ role: "user", content: "search" }] });
    const calls = evs.flatMap(e => e.delta?.tool_calls || []);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].id, "g-call-1");
    assert.deepStrictEqual(JSON.parse(calls[0].function.arguments), { q: "x" });
    const request = bridge.buildRequest("gemini", { id: "gemini-tool" }, { messages: [
      { role: "assistant", content: "", tool_calls: [{ id: "g-call-1", function: { name: "lookup", arguments: '{"q":"x"}' } }] },
      { role: "tool", tool_call_id: "g-call-1", content: '{"found":true}' },
    ] });
    assert.equal(request.body.contents[0].parts[0].functionCall.id, "g-call-1");
    assert.deepStrictEqual(request.body.contents[1].parts[0].functionResponse.response, { found: true });
  });

  await check("6 OpenAI 兼容非流式回退保留工具调用、usage 与 finish reason", async () => {
    const loader = { baseURL: "https://x.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async () => ({ status: 200, body: null, text: async () => JSON.stringify({
      choices: [{ message: { tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }] }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    }) }) };
    const evs = await collect(loader, { id: "m" }, { messages: [] });
    assert.ok(evs.some(e => e.delta?.tool_calls?.[0]?.id === "call-1"));
    assert.ok(evs.some(e => e.type === "usage" && e.usage.prompt_tokens === 2));
    assert.equal(evs.at(-1).reason, "tool_calls");
  });

  await check("7 上游 429 → error.category=rate & retryable & status=429", async () => {
    const loader = { baseURL: "https://x.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async () => new Response("slow down", { status: 429 }) };
    let threw = null;
    try { for await (const _ of bridge.runAccountCall({ loader, model: { id: "m" }, input: { messages: [] } })) void _; }
    catch (e) { threw = e; }
    assert.ok(threw && threw.forwardError, "应抛已分类 forwardError");
    assert.strictEqual(threw.forwardError.category, "rate");
    assert.strictEqual(threw.forwardError.status, 429);
    assert.strictEqual(threw.forwardError.retryable, true);
  });

  await check("8 取消（AbortSignal）→ 0 事件，无 error 抛出（SDK 负责补发 finish 事件）", async () => {
    const ctrl = new AbortController(); ctrl.abort();
    const loader = { baseURL: "https://x.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async () => sseResponse('data: {"choices":[{"delta":{"content":"x"}}]}\n\n') };
    let threw = null, count = 0;
    try { for await (const _ of bridge.runAccountCall({ loader, model: { id: "m" }, input: { messages: [] }, signal: ctrl.signal })) count++; }
    catch (e) { threw = e; }
    assert.ok(!threw, "取消不应抛：" + (threw && threw.message));
    assert.strictEqual(count, 0, "取消应 0 事件（buffer 丢弃），实得 " + count);
    // SDK 在 signal.aborted 后调用 iterator.return()，bridge 正常收尾，不补 finish/error。
  });

  await check("9 usage 缺省 → 合成估算 usage，事件仍通过校验", async () => {
    const loader = { baseURL: "https://x.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async () => sseResponse('data: {"choices":[{"delta":{"content":"abcdef"}}]}\n\ndata: [DONE]\n\n') };
    const evs = await collect(loader, { id: "m" }, { messages: [] });
    assert.ok(evs.some(e => e.type === "usage" && e.usage.completion_tokens >= 0));
  });

  await check("10 plugin-runtime.normalizeModel 处理 limit.context 与 apiId", async () => {
    const m = runtime.normalizeModel("p", "k1", { id: "api-1", name: "N", limit: { context: 200000, output: 8000 }, reasoning: true }, "@ai-sdk/openai-compatible", "https://b/v1");
    assert.strictEqual(m.apiId, "api-1");
    assert.strictEqual(m.context, 200000);
    assert.strictEqual(m.reasoning, true);
    assert.strictEqual(m.npm, "@ai-sdk/openai-compatible");
  });

  await check("11 npm SRI 支持多个算法并拒绝无匹配摘要", async () => {
    const bytes = Buffer.from("package archive");
    const sha256 = require("node:crypto").createHash("sha256").update(bytes).digest("base64");
    const sha512 = require("node:crypto").createHash("sha512").update(bytes).digest("base64");
    assert.deepStrictEqual(entries.verifyIntegrity(bytes, `sha1-unsupported sha512-${sha512} sha256-${sha256}`), { ok: true });
    assert.strictEqual(entries.verifyIntegrity(bytes, `sha512-${"A".repeat(88)}`).ok, false);
    assert.strictEqual(entries.verifyIntegrity(bytes, "sha1-unsupported").ok, false);
  });

  await check("12 plugin-runtime.resolveEntryRoot 优先 exports[\"./server\"]", async () => {
    const dir = path.join(__dirname, "__fixture__");
    require("node:fs").mkdirSync(dir, { recursive: true });
    require("node:fs").writeFileSync(path.join(dir, "srv.mjs"), "export const X=1;");
    const found = runtime.resolveEntryRoot(dir, { name: "x", exports: { "./server": "./srv.mjs" } });
    assert.ok(found && found.endsWith("srv.mjs"), "应命中 server 入口，实得 " + found);
    require("node:fs").rmSync(dir, { recursive: true, force: true });
  });

  await check("13 模型级显式协议覆盖 provider npm 默认协议", async () => {
    assert.strictEqual(bridge.explicitModelApi({ npm: "@ai-sdk/openai", protocol: "chat_completions" }), "openai");
    assert.strictEqual(bridge.explicitModelApi({ npm: "@ai-sdk/openai-compatible", protocol: "openai_responses" }), "responses");
    assert.strictEqual(bridge.explicitModelApi({ protocol: "anthropic_messages" }), "anthropic");
    assert.strictEqual(bridge.explicitModelApi({ protocol: "gemini" }), "gemini");
  });

  await check("14 模型级 providerApi 覆盖 provider 默认 endpoint", async () => {
    let requestedUrl = "";
    const loader = { baseURL: "https://provider.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async url => {
      requestedUrl = String(url);
      return sseResponse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    } };
    await collect(loader, { id: "m", apiId: "m", providerApi: "https://model.example/v2" }, { messages: [{ role: "user", content: "hi" }] });
    assert.ok(requestedUrl.startsWith("https://model.example/v2/chat/completions"), requestedUrl);
  });

  console.log(`opencode-compat.test.cjs: ${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log("  FAIL " + f); process.exit(1); }
})();

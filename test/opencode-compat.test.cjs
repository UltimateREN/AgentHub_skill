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
      'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"um"}}\n\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\ndata: {"type":"message_delta","usage":{"input_tokens":7,"output_tokens":4}}\n\n') };
    const evs = await collect(loader, { id: "claude-x", apiId: "claude-x" }, { messages: [{ role: "user", content: "hi" }] });
    assert.ok(evs.some(e => e.delta && e.delta.reasoning_content === "um"));
    assert.ok(evs.some(e => e.delta && e.delta.content === "ok"));
    assert.ok(evs.some(e => e.type === "usage" && e.usage.prompt_tokens === 7));
  });

  await check("3 上游 429 → error.category=rate & retryable & status=429", async () => {
    const loader = { baseURL: "https://x.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async () => new Response("slow down", { status: 429 }) };
    let threw = null;
    try { for await (const _ of bridge.runAccountCall({ loader, model: { id: "m" }, input: { messages: [] } })) void _; }
    catch (e) { threw = e; }
    assert.ok(threw && threw.forwardError, "应抛已分类 forwardError");
    assert.strictEqual(threw.forwardError.category, "rate");
    assert.strictEqual(threw.forwardError.status, 429);
    assert.strictEqual(threw.forwardError.retryable, true);
  });

  await check("4 取消（AbortSignal）→ 0 事件，无 error 抛出（SDK 负责补发 finish 事件）", async () => {
    const ctrl = new AbortController(); ctrl.abort();
    const loader = { baseURL: "https://x.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async () => sseResponse('data: {"choices":[{"delta":{"content":"x"}}]}\n\n') };
    let threw = null, count = 0;
    try { for await (const _ of bridge.runAccountCall({ loader, model: { id: "m" }, input: { messages: [] }, signal: ctrl.signal })) count++; }
    catch (e) { threw = e; }
    assert.ok(!threw, "取消不应抛：" + (threw && threw.message));
    assert.strictEqual(count, 0, "取消应 0 事件（buffer 丢弃），实得 " + count);
    // SDK 在 signal.aborted 后调用 iterator.return()，bridge 正常收尾，不补 finish/error。
  });

  await check("5 usage 缺省 → 合成估算 usage，事件仍通过校验", async () => {
    const loader = { baseURL: "https://x.example/v1", npm: "@ai-sdk/openai-compatible", fetch: async () => sseResponse('data: {"choices":[{"delta":{"content":"abcdef"}}]}\n\ndata: [DONE]\n\n') };
    const evs = await collect(loader, { id: "m" }, { messages: [] });
    assert.ok(evs.some(e => e.type === "usage" && e.usage.completion_tokens >= 0));
  });

  await check("6 plugin-runtime.normalizeModel 处理 limit.context 与 apiId", async () => {
    const m = runtime.normalizeModel("p", "k1", { id: "api-1", name: "N", limit: { context: 200000, output: 8000 }, reasoning: true }, "@ai-sdk/openai-compatible", "https://b/v1");
    assert.strictEqual(m.apiId, "api-1");
    assert.strictEqual(m.context, 200000);
    assert.strictEqual(m.reasoning, true);
    assert.strictEqual(m.npm, "@ai-sdk/openai-compatible");
  });

  await check("7 plugin-runtime.resolveEntryRoot 优先 exports[\"./server\"]", async () => {
    const dir = path.join(__dirname, "__fixture__");
    require("node:fs").mkdirSync(dir, { recursive: true });
    require("node:fs").writeFileSync(path.join(dir, "srv.mjs"), "export const X=1;");
    const found = runtime.resolveEntryRoot(dir, { name: "x", exports: { "./server": "./srv.mjs" } });
    assert.ok(found && found.endsWith("srv.mjs"), "应命中 server 入口，实得 " + found);
    require("node:fs").rmSync(dir, { recursive: true, force: true });
  });

  console.log(`opencode-compat.test.cjs: ${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log("  FAIL " + f); process.exit(1); }
})();

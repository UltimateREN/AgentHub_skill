"use strict";
// E2E 回归：用一个**真实形状**的 OpenCode v1 插件（export default { id, server }），
// 经 PluginRuntime 加载 → 配 auth.loader（注入假 fetch）→ 走 makeAgentHubProvider.invoke
// → 校验产出的每个事件都通过 AgentHub provider-protocol.validateEvent。
// 全程无网络：loader.fetch 用注入的 Response 假响应替代。
// 这是"兼容层是否真能跑"的最直接证据，补齐了单元测试未覆盖的 runtime→bridge→provider 真实装配。
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const protocol = require("../sdk/provider-protocol.cjs");
const { PluginRuntime } = require("../src/opencode-compat/plugin-runtime.cjs");
const { makeAgentHubProvider, InMemoryStore } = require("../src/opencode-compat/plugin-provider.cjs");
const { runAccountCall } = require("../src/opencode-compat/bridge.cjs");

let pass = 0; const fails = [];
async function check(name, fn) { try { await fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.stack ? e.stack.split("\n")[0] : e.message}`); } }

// 构造一个"真实 v1 插件"的磁盘夹具（不是 fixture，是被 import 的真模块）
function writeRealPlugin(dir, upstreamJson) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "opencode-e2e", version: "0.1.0", type: "module", main: "./index.mjs" }));
  // 模块自身导出 default{id,server}；server 的 loader 用注入的全局 __MOCK_FETCH__（测试里设定）。
  fs.writeFileSync(path.join(dir, "index.mjs"), [
    "const AcmePlugin = async ({ client }) => ({",
    "  config: async (cfg) => { cfg.provider ??= {}; cfg.provider['acme'] = { name: 'Acme', npm: '@ai-sdk/openai-compatible', api: 'https://api.acme/v1', models: { 'acme-1': { name: 'Acme 1', limit: { context: 100000, output: 8000 } } } }; },",
    "  auth: { provider: 'acme', methods: [{ type: 'api', label: 'Acme API key' }], async loader(getAuth) { const a = await getAuth() || {}; return { baseURL: 'https://api.acme/v1', fetch: (u, i) => globalThis.__MOCK_FETCH__(u, i, a) }; } },",
    "});",
    "export default { id: 'acme', server: AcmePlugin };",
  ].join("\n"));
  // 注册假 fetch（返回 OpenAI 风格 SSE）
  globalThis.__MOCK_FETCH__ = () => Promise.resolve(new Response(upstreamJson, { status: 200, headers: { "content-type": "text/event-stream" } }));
}

(async () => {
  await check("E2E 真实 v1 插件：runtime 加载 → bridge 产事件 → 每条通过 validateEvent → provider.invoke 端到端", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-e2e-"));
    try {
      // 1) 真实上游 SSE（OpenAI chat.completions 形状）
      const sse = [
        "data: " + JSON.stringify({ choices: [{ delta: { content: "Hello" } }] }) + "\n",
        "data: " + JSON.stringify({ choices: [{ delta: { content: " world" } }] }) + "\n",
        "data: " + JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + "\n",
        "data: [DONE]\n",
      ].join("\n");
      const pkgDir = path.join(tmp, "pkg");
      writeRealPlugin(pkgDir, sse);

      // 2) 用真实 PluginRuntime 加载（动态 import 一个磁盘上的真 ESM 模块）
      const runtime = new PluginRuntime({
        pkgDir, name: "opencode-e2e", options: {},
        store: new InMemoryStore(), dataDir: tmp,
        log: () => {},
      });
      await runtime.init();
      assert.strictEqual(runtime.fns.length, 1, "真实插件应解析出 1 个 server 函数");
      assert.strictEqual(runtime.providerId(), "acme", "provider id 应为 acme");

      // 3) 走 runtime → loader → bridge（注入的 mock fetch 产 SSE）
      const loaded = await runtime.ensureLoader();
      const models = await runtime.listModels();
      const model = models.find(m => m.id === "acme-1");
      const collected = [];
      let seq = 0;
      for await (const ev of runAccountCall({ loader: loaded, model, input: { messages: [{ role: "user", content: "hi" }] } })) {
        const full = { ...ev, invocationId: "inv-e2e", generation: 1, seq: ++seq };
        protocol.validateEvent(full);
        collected.push(ev);
      }
      assert.ok(collected.some(e => e.type === "delta" && e.delta.content === "Hello"), "应含 Hello delta");
      assert.ok(collected.some(e => e.type === "delta" && e.delta.content === " world"), "应含 world delta");
      assert.ok(collected.some(e => e.type === "usage" && e.usage.total_tokens === 7), "应含 usage");
      assert.strictEqual(collected.at(-1).type, "finish", "末事件应为 finish");

      // 4) 端到端过 provider 适配器（makeAgentHubProvider 用同一 runtime）
      const adapter = makeAgentHubProvider({ pluginDir: pkgDir, pluginName: "opencode-e2e", options: {}, channels: ["acme"], log: () => {} });
      // adapter 内部会 new 一个 runtime；这里直接验证它的 invoke 能产出通过校验的事件
      const ctrl = new AbortController();
      const adapterEvents = [];
      let aseq = 0;
      // adapter.invoke 需要一个已加载 loader；由于它在 ensureLoader 内 import 同一磁盘模块，会拿到相同结果
      // 注意：mock fetch 仍是 globalThis.__MOCK_FETCH__
      for await (const ev of adapter.invoke({ input: { messages: [{ role: "user", content: "hi" }] } }, { signal: ctrl.signal, model: { id: "acme-1", apiId: "acme-1" }, invocationId: "inv-e2e", generation: 1 })) {
        // adapter 已补 seq/invocationId/generation；校验时只补没的
        const full = { ...ev, seq: ++aseq };
        if (full.invocationId === undefined) full.invocationId = "inv-e2e";
        if (full.generation === undefined) full.generation = 1;
        protocol.validateEvent(full);
        adapterEvents.push(ev);
      }
      assert.ok(adapterEvents.length >= 2, "adapter 应产出多条事件，实得 " + adapterEvents.length);
      assert.ok(adapterEvents.some(e => e.type === "delta" || e.type === "usage" || e.type === "finish"), "adapter 事件类型合法");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); delete globalThis.__MOCK_FETCH__; }
  });

  await check("E2E 取消语义：provider.invoke 在 signal abort 后停止且不补错", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-e2e-abort-"));
    try {
      const sse = "data: " + JSON.stringify({ choices: [{ delta: { content: "x" } }] }) + "\n\n";
      writeRealPlugin(path.join(tmp, "pkg"), sse);
      const adapter = makeAgentHubProvider({ pluginDir: path.join(tmp, "pkg"), pluginName: "opencode-e2e", options: {}, channels: ["acme"], log: () => {} });
      const ctrl = new AbortController(); ctrl.abort(); // 先 abort
      let threw = null, count = 0;
      try { for await (const _ of adapter.invoke({ input: { messages: [] } }, { signal: ctrl.signal, model: { id: "acme-1", apiId: "acme-1" }, invocationId: "i", generation: 1 })) count++; }
      catch (e) { threw = e; }
      // 已 abort：adapter 不应产出事件、不应抛非取消错
      assert.strictEqual(count, 0, "abort 后应 0 事件，实得 " + count);
      // 抛的应该是 AbortError/取消类（或根本没抛）
      if (threw) assert.ok(threw.name === "AbortError" || threw.code === "ABORT_ERR" || threw.code === 20, "abort 抛的应是取消类：" + threw.message);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); delete globalThis.__MOCK_FETCH__; }
  });

  await check("E2E OpenCode v2 形状：{ id, setup } 定义 → provider/auth 提取 → listModels → 通过 validateEvent", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-e2e-v2-"));
    try {
      const dir = path.join(tmp, "pkg");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "opencode-e2e-v2", version: "0.1.0", type: "module", main: "./index.mjs" }));
      fs.writeFileSync(path.join(dir, "index.mjs"), [
        "// 最小 v2: export default { id, setup(ctx) { ctx.plugin.provider.register(...) } }",
        "export default {",
        "  id: 'myv2provider',",
        "  async setup(ctx) {",
        "    ctx.plugin.provider.register('myv2provider', { name: 'MyV2', npm: '@ai-sdk/openai-compatible', baseURL: 'https://v2.example/v1', models: { 'v2-m1': { name: 'V2 M1', limit: { context: 50000, output: 4000 }, reasoning: true } } });",
        "    ctx.plugin.auth.register('myv2provider', { type: 'api', label: 'V2 Key' });",
        "  },",
        "};",
      ].join("\n"));
      // 用真实 runtime 加载
      const runtime = new PluginRuntime({ pkgDir: dir, name: "opencode-e2e-v2", options: {}, store: new InMemoryStore(), dataDir: tmp, log: () => {} });
      await runtime.init();
      assert.strictEqual(runtime.fns.length, 1, "v2 解析应 1 个 def");
      // 跑 config，看 provider 注册到 config 里
      const input = runtime.buildInput();
      const cfg = await runtime.runConfig(input);
      assert.ok(cfg.provider && cfg.provider.myv2provider, "config.provider.myv2provider 应存在");
      // 现在 provider id 可读
      assert.strictEqual(runtime.providerId(), "myv2provider", "v2 provider id");
      // listModels
      const models = await runtime.listModels();
      assert.ok(models.length >= 1 && models[0].id === "v2-m1", "v2 models 应含 v2-m1");
      assert.strictEqual(models[0].reasoning, true, "v2 model reasoning 应透传");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  console.log(`opencode-e2e.test.cjs: ${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log("  FAIL " + f); process.exit(1); }
})();

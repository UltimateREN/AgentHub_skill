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
const { PluginRuntime, resolveEntryRoot } = require("../src/opencode-compat/plugin-runtime.cjs");
const { makeAgentHubProvider, InMemoryStore } = require("../src/opencode-compat/plugin-provider.cjs");
const { isolatedProvider, userLocationEnv } = require("../src/opencode-compat/isolated-provider.cjs");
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
    "  'chat.headers': async (_input, output) => { output.headers['x-e2e-hook'] = 'enabled'; },",
    "});",
    "export default { id: 'acme', server: AcmePlugin };",
  ].join("\n"));
  // 注册假 fetch（返回 OpenAI 风格 SSE）
  globalThis.__MOCK_FETCH__ = (_url, init) => {
    if (init?.headers?.["x-e2e-hook"] !== "enabled") throw new Error("chat.headers hook was not forwarded to the request");
    return Promise.resolve(new Response(upstreamJson, { status: 200, headers: { "content-type": "text/event-stream" } }));
  };
}

(async () => {
  await check("脚本 worker 只获得系统用户目录定位变量，不继承任意凭据环境变量", async () => {
    const env = userLocationEnv({ HOME: "/c/Users/wrong", USERPROFILE: "C:\\Users\\demo", APPDATA: "C:\\Users\\demo\\AppData\\Roaming", PATH: "C:\\Users\\demo\\bin", TEMP: "C:\\Users\\demo\\Temp", AWS_SECRET_ACCESS_KEY: "must-not-pass" }, "win32", "C:\\Users\\fallback");
    assert.equal(env.HOME, "C:\\Users\\demo");
    assert.equal(env.APPDATA, "C:\\Users\\demo\\AppData\\Roaming");
    assert.equal(env.LOCALAPPDATA, "C:\\Users\\demo\\AppData\\Local");
    assert.equal(env.PATH, "C:\\Users\\demo\\bin");
    assert.equal(env.TEMP, "C:\\Users\\demo\\Temp");
    assert.equal(Object.hasOwn(env, "AWS_SECRET_ACCESS_KEY"), false);
  });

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
      const loaded = { ...await runtime.ensureLoader(), headers: await runtime.chatHeaders("acme", { id: "acme-1" }) };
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
        "    ctx.plugin.auth.register('myv2provider', { method: { type: 'oauth', label: 'V2 OAuth' }, authorize: async () => ({ url: 'https://auth.example.test/v2', instructions: 'Authorize', method: 'code', callback: async (code) => ({ type: 'oauth', methodID: 'v2', access: code, refresh: 'refresh-token', expires: 0 }) }) });",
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
      const store = runtime.store;
      assert.equal(runtime.methods()[0].type, "oauth", "v2 登录方式元数据应保留");
      const started = await runtime.loginStart({ methodId: "method-0", inputs: {} });
      assert.equal(new URL(started.url).protocol, "https:", "v2 OAuth URL 必须为 HTTPS");
      const login = await runtime.loginPoll({ loginId: started.loginId, input: { code: "v2-code" } });
      assert.equal(login.done, true, "v2 OAuth callback 应完成登录");
      assert.equal((await store.get()).access, "v2-code", "v2 OAuth 凭据应写入私有存储");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("Magpie 双入口：不兼容的 exports[.] v2 wrapper 回退到 main v1 provider，忽略具名辅助函数", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-dual-entry-"));
    try {
      const dir = path.join(tmp, "pkg"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
        name: "opencode-dual-entry", version: "1.0.0", type: "module", main: "./legacy.mjs",
        exports: { ".": "./wrapper.mjs" },
      }));
      fs.writeFileSync(path.join(dir, "wrapper.mjs"), [
        "export function helper() { throw new Error('helper must not run'); }",
        "export default { id: 'kiro-wrapper', async setup(ctx) { await ctx.integration.connection.active(); } };",
      ].join("\n"));
      fs.writeFileSync(path.join(dir, "legacy.mjs"), [
        "export default async () => ({",
        "  config: async cfg => { cfg.provider.kiro = { npm: '@ai-sdk/openai-compatible', api: 'https://kiro.example/v1', models: { 'kiro-model': { name: 'Kiro' } } }; },",
        "  auth: { provider: 'kiro', methods: [{ type: 'api' }, { type: 'oauth', prompts: [{ type: 'select', key: 'loginMethod', options: [{ label: 'Organization', value: 'enterprise' }, { label: 'Builder ID', value: 'builderid' }] }, { type: 'text', key: 'startUrl', condition: inputs => inputs.loginMethod === 'enterprise' }, { type: 'text', key: 'region', when: { key: 'loginMethod', op: 'eq', value: 'enterprise' }, validate: value => value ? undefined : '' }, { type: 'text', key: 'builderRegion', when: { key: 'loginMethod', op: 'neq', value: 'enterprise' } }] }], loader: async () => ({ baseURL: 'https://kiro.example/v1', apiKey: 'key' }) },",
        "});",
      ].join("\n"));
      const runtime = new PluginRuntime({ pkgDir: dir, name: "kiro", options: {}, store: new InMemoryStore(), dataDir: tmp, log: () => {} });
      await runtime.ensureConfigured();
      assert.equal(path.basename(runtime.entryPath), "legacy.mjs");
      assert.equal(runtime.providerId(), "kiro");
      assert.equal((await runtime.listModels())[0].id, "kiro-model");
      assert.deepEqual(runtime.loginFields({ methodId: "method-1", inputs: {} }).map(field => field.key), ["loginMethod"]);
      const enterpriseFields = runtime.loginFields({ methodId: "method-1", inputs: { loginMethod: "enterprise" } });
      assert.deepEqual(enterpriseFields.map(field => field.key), ["loginMethod", "startUrl", "region"]);
      assert.equal(enterpriseFields.find(field => field.key === "region").required, false);
      assert.deepEqual(runtime.loginFields({ methodId: "method-1", inputs: { loginMethod: "builderid" } }).map(field => field.key), ["loginMethod", "builderRegion"]);
      await runtime.buildInput().client.auth.set({ path: { id: "kiro" }, body: { type: "oauth", access: "renewed" } });
      assert.deepEqual(await runtime.store.get(), { type: "oauth", access: "renewed" }, "OpenCode auth.set request body should be stored as the credential");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("Magpie 双入口：exports wrapper 导入失败时仍回退到 main v1 provider", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-import-fallback-"));
    try {
      const dir = path.join(tmp, "pkg"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
        name: "opencode-import-fallback", version: "1.0.0", type: "module", main: "./legacy.mjs",
        exports: { ".": "./wrapper.mjs" },
      }));
      fs.writeFileSync(path.join(dir, "wrapper.mjs"), "import '@missing-opencode-v2-host-api'; export default {};\n");
      fs.writeFileSync(path.join(dir, "legacy.mjs"), [
        "export default async () => ({",
        "  config: async cfg => { cfg.provider.recovered = { npm: '@ai-sdk/openai-compatible', api: 'https://recovered.example/v1', models: { recovered: { name: 'Recovered' } } }; },",
        "  auth: { provider: 'recovered', methods: [], loader: async () => ({ baseURL: 'https://recovered.example/v1', apiKey: 'key' }) },",
        "});",
      ].join("\n"));
      const runtime = new PluginRuntime({ pkgDir: dir, name: "opencode-import-fallback", options: {}, store: new InMemoryStore(), dataDir: tmp, log: () => {} });
      await runtime.ensureConfigured();
      assert.equal(path.basename(runtime.entryPath), "legacy.mjs");
      assert.equal(runtime.providerId(), "recovered");
      assert.equal((await runtime.listModels())[0].id, "recovered");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("多渠道 Magpie 包按当前 channel 选择 models 与 loader provider", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-multi-channel-"));
    try {
      const dir = path.join(tmp, "pkg"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "opencode-multi-channel", version: "1.0.0", type: "module", main: "./index.mjs" }));
      fs.writeFileSync(path.join(dir, "index.mjs"), [
        "export default async () => ({",
        "  config: async cfg => { cfg.provider.alpha = { npm: '@ai-sdk/openai-compatible', api: 'https://alpha.example/v1', models: { alpha: { name: 'Alpha' } } }; cfg.provider.beta = { npm: '@ai-sdk/openai-compatible', api: 'https://beta.example/v1', models: { beta: { name: 'Beta' } } }; },",
        "  auth: { provider: 'alpha', methods: [], loader: async (getAuth, provider) => ({ baseURL: provider.api, apiKey: (await getAuth())?.key || provider.id }) },",
        "});",
      ].join("\n"));
      const store = new InMemoryStore({ multiChannel: true });
      await store.setForChannel("alpha", { type: "api", key: "alpha-secret" });
      await store.setForChannel("beta", { type: "api", key: "beta-secret" });
      const runtime = new PluginRuntime({ pkgDir: dir, name: "opencode-multi-channel", options: {}, store, dataDir: tmp, log: () => {} });
      await runtime.ensureConfigured(); // 与其它用例一致：runConfig 依赖 init/ensureConfigured 装载的 this.fns
      const models = await runtime.listModels("beta");
      assert.equal(models[0].id, "beta");
      assert.equal(models[0].providerApi, undefined, "模型只携带模型级显式 URL，不复制 provider 级 baseURL");
      const loader = await runtime.ensureLoader("beta");
      assert.equal(loader.baseURL, "https://beta.example/v1");
      assert.equal(loader.apiKey, "beta-secret", "beta 请求只能读取 beta 的凭据");
      assert.equal((await runtime.ensureLoader("alpha")).apiKey, "alpha-secret", "alpha 请求只能读取 alpha 的凭据");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("OpenCode v2 provider transforms、integration auth、storage 与 SDK 请求 hook 接入桥接", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-v2-host-api-"));
    try {
      const dir = path.join(tmp, "pkg"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "opencode-v2-host-api", version: "1.0.0", type: "module", main: "./index.mjs" }));
      fs.writeFileSync(path.join(dir, "index.mjs"), [
        "export default { id: 'v2-host-api', async setup(ctx) {",
        "  await ctx.storage.set('host-state', { ready: true });",
        "  ctx.provider.transform(editor => { editor.add({ info: { id: 'v2-host-api', name: 'V2 Host API', package: '@ai-sdk/openai-compatible', settings: { baseURL: 'https://v2.example/v1' } }, models: { 'v2-model': { id: 'v2-model', name: 'V2 Model' } } }); editor.add({ info: { id: 'v2-secondary', name: 'V2 Secondary', package: '@ai-sdk/openai-compatible', settings: { baseURL: 'https://secondary.example/v1' } }, models: { 'secondary-model': { id: 'secondary-model', name: 'Secondary Model' } } }); });",
        "  ctx.model.transform(editor => editor.add({ providerID: 'v2-secondary', id: 'transformed-model', name: 'Transformed Model', limit: { context: 32000, output: 4000 } }));",
        "  ctx.integration.transform(draft => { draft.add({ id: 'v2-host-api', methods: [{ id: 'api-key', method: { type: 'api', label: 'API Key' } }] }); draft.add({ id: 'v2-secondary', methods: [{ id: 'secondary-key', method: { type: 'key', label: 'Secondary Key' } }] }); });",
        "  ctx.aisdk.hook('sdk', ({ model, options }) => { options.apiKey = 'hook-key-' + model.providerID; options.headers = { ...options.headers, 'x-v2-hook': model.providerID }; });",
        "  ctx.aisdk.hook('sdk', ({ options }) => { options.headers['x-v2-secondary-only'] = 'secondary'; }, { providerID: 'v2-secondary' });",
        "  ctx.aisdk.hook('headers', ({ model, headers }) => { headers['x-v2-final'] = model.providerID; });",
        "  ctx.aisdk.hook('headers', ({ headers }) => { headers['x-v2-secondary-header'] = 'secondary'; }, { providerID: 'v2-secondary' });",
        "} };",
      ].join("\n"));
      const store = new InMemoryStore({ multiChannel: true });
      await store.setForChannel("v2-host-api", { type: "api", key: "saved-key" });
      await store.setForChannel("v2-secondary", { type: "api", key: "secondary-saved-key" });
      const runtime = new PluginRuntime({ pkgDir: dir, name: "opencode-v2-host-api", options: {}, store, dataDir: tmp, log: () => {} });
      await runtime.ensureConfigured();
      assert.deepEqual(JSON.parse(await store.getItem("host-state")), { ready: true });
      assert.equal(runtime.methods()[0].type, "api");
      assert.equal(runtime.methods("v2-secondary")[0].type, "api", "OpenCode key login method should map to the API credential flow");
      assert.equal((await runtime.loginStart({ channel: "v2-secondary", methodId: "method-0", inputs: { key: "new-secondary-key" } })).authenticated, true);
      assert.equal((await store.getForChannel("v2-host-api")).key, "saved-key", "beta login should preserve alpha credentials");
      assert.equal((await store.getForChannel("v2-secondary")).key, "new-secondary-key");
      await assert.rejects(
        () => runtime.withChannel("v2-secondary", () => runtime.buildInput().client.auth.set({ path: { id: "v2-host-api" }, body: { type: "api", key: "wrong-channel" } })),
        /当前 provider 外保存凭据/,
      );
      assert.deepEqual((await runtime.listModels("v2-secondary")).map(model => model.id).sort(), ["secondary-model", "transformed-model"]);
      const loader = await runtime.ensureLoader("v2-host-api");
      assert.equal(loader.baseURL, "https://v2.example/v1");
      assert.equal(loader.apiKey, "hook-key-v2-host-api");
      assert.equal(loader.headers["x-v2-hook"], "v2-host-api");
      assert.equal(loader.headers["x-v2-secondary-only"], undefined, "provider-specific SDK hook should not affect alpha");
      assert.equal((await runtime.chatHeaders("v2-secondary", { id: "secondary-model" }))["x-v2-final"], "v2-secondary");
      assert.equal((await runtime.chatHeaders("v2-host-api", { id: "v2-model" }))["x-v2-secondary-header"], undefined, "provider-specific header hook should not affect alpha");
      assert.equal((await runtime.chatHeaders("v2-secondary", { id: "secondary-model" }))["x-v2-secondary-header"], "secondary");
      const secondary = await runtime.ensureLoader("v2-secondary");
      assert.equal(secondary.baseURL, "https://secondary.example/v1");
      assert.equal(secondary.apiKey, "hook-key-v2-secondary");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("插件入口 realpath 越界被拒绝", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-entry-path-"));
    try {
      const root = path.join(tmp, "pkg"); fs.mkdirSync(root);
      const outside = path.join(tmp, "outside.mjs"); fs.writeFileSync(outside, "export default () => ({})");
      assert.equal(resolveEntryRoot(root, { exports: { ".": "../outside.mjs" } }), null);
      fs.writeFileSync(path.join(root, "conditional.mjs"), "export default () => ({})");
      assert.ok(resolveEntryRoot(root, { exports: { ".": { node: { import: ["../outside.mjs", "./conditional.mjs"] } } } }).endsWith("conditional.mjs"));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("E2E API key 与 OAuth 登录回调：登录方式、HTTPS URL、凭据保存、取消/轮询状态", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-e2e-login-"));
    try {
      const dir = path.join(tmp, "pkg"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "opencode-login-test", version: "1.0.0", type: "module", main: "./index.mjs" }));
      fs.writeFileSync(path.join(dir, "index.mjs"), [
        "export default async ({ client }) => ({",
        "  auth: { provider: 'login-test', methods: [",
        "    { type: 'api', label: 'API Key', placeholder: 'secret' },",
        "    { type: 'oauth', label: 'Browser', authorize: async () => ({ url: 'https://auth.example.test/start', instructions: 'Authorize', method: 'code', callback: async (code) => ({ done: true, auth: { type: 'oauth', access: code } }) }) },",
        "    { type: 'oauth', label: 'Unavailable account', authorize: async () => ({ method: 'auto', callback: async () => ({ type: 'failed', error: 'No local account' }) }) },",
        "    { type: 'oauth', label: 'No cancel hook', authorize: async () => ({ method: 'auto', callback: async () => ({ type: 'failed', error: 'cancelled in fixture' }) }) },",
        "    { type: 'api', label: 'Custom token field', prompts: [{ type: 'text', key: 'account.token', message: 'Token' }] },",
        "    { type: 'api-key', label: 'API Key alias' },",
        "  ], loader: async (getAuth) => ({ baseURL: 'https://api.example.test/v1', apiKey: (await getAuth())?.key }) },",
        "});",
      ].join("\n"));
      const store = new InMemoryStore();
      const runtime = new PluginRuntime({ pkgDir: dir, name: "opencode-login-test", options: {}, store, dataDir: tmp, log: () => {} });
      await runtime.ensureConfigured();
      const configResult = await runtime.buildInput().client.config.get();
      assert.deepEqual(configResult, { data: runtime._mergedConfig }, "OpenCode client methods return a response envelope");
      assert.deepEqual(runtime.methods().map(method => method.id), ["method-0", "method-1", "method-2", "method-3", "method-4", "method-5"]);
      await assert.rejects(runtime.loginStart({ methodId: "method-0", inputs: { key: { nested: true } } }), /登录表单字段无效/);
      const apiForm = await runtime.loginStart({ methodId: "method-0", inputs: {} });
      assert.equal(apiForm.fields[0].name, "key");
      const saved = await runtime.loginStart({ methodId: "method-0", inputs: { key: "demo-key" } });
      assert.equal(saved.authenticated, true); assert.equal((await store.get()).key, "demo-key");
      assert.equal(runtime.methods()[4].hasPrompts, true);
      assert.deepEqual(runtime.loginFields({ methodId: "method-4" }).map(field => field.key), ["key", "account.token"]);
      await runtime.loginStart({ methodId: "method-4", inputs: { "account.token": "custom-key" } });
      assert.equal((await store.get()).key, "custom-key");
      assert.equal((await store.get())["account.token"], "custom-key");
      await runtime.loginStart({ methodId: "method-5", inputs: { key: "alias-key" } });
      assert.equal((await store.get()).key, "alias-key");
      const oauth = await runtime.loginStart({ methodId: "method-1", inputs: {} });
      assert.equal(new URL(oauth.url).protocol, "https:");
      const complete = await runtime.loginPoll({ loginId: oauth.loginId, input: { code: "oauth-code" } });
      assert.equal(complete.done, true); assert.equal((await store.get()).access, "oauth-code");
      const unavailable = await runtime.loginStart({ methodId: "method-2", inputs: {} });
      await assert.rejects(runtime.loginPoll({ loginId: unavailable.loginId }), /No local account/);
      const noCancel = await runtime.loginStart({ methodId: "method-3", inputs: {} });
      assert.deepEqual(await runtime.loginCancel({ loginId: noCancel.loginId }), { cancelled: false, supported: false, message: "插件没有提供授权取消回调；当前授权监听会按插件自身超时结束" });
      assert.equal((await runtime.loginPoll({ loginId: "missing" })).expired, true);
      runtime._logins.set("stale", { createdAt: Date.now() - 15 * 60 * 1000 - 1, callback: async () => ({ done: false }) });
      assert.equal((await runtime.loginPoll({ loginId: "stale" })).expired, true, "过期登录会话应在轮询时被清理");
      assert.equal(runtime._logins.has("stale"), false, "过期会话不得继续占用运行时状态");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("E2E 未签名脚本在独立 worker 进程运行：握手、模型、流事件与停机", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-isolated-worker-"));
    const pkgDir = path.join(tmp, "script-packages", "demo");
    let worker;
    try {
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "demo-worker", version: "1.0.0", type: "module", main: "./index.mjs" }));
      fs.writeFileSync(path.join(pkgDir, "index.mjs"), [
        "export default async () => ({",
        "  config: async cfg => { cfg.provider.demo = { npm: '@ai-sdk/openai-compatible', api: 'https://example.test/v1', models: { 'demo-model': { name: 'Demo Model' } } }; },",
        "  auth: { provider: 'demo', methods: [{ type: 'api', label: 'Demo Key' }], loader: async () => ({ baseURL: 'https://example.test/v1', fetch: async () => new Response('data: {\\\"choices\\\":[{\\\"delta\\\":{\\\"content\\\":\\\"isolated\\\"}}]}\\n\\ndata: [DONE]\\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }) }) },",
        "});",
      ].join("\n"));
      worker = isolatedProvider({ pkg: { name: "demo-worker", destDir: pkgDir, providers: ["demo"], runtimeProviderId: "opencode-demo-worker" }, dataDir: tmp });
      const models = await worker.listModels({});
      assert.equal(models[0].id, "demo-model");
      const events = [];
      for await (const event of worker.invoke({ input: { messages: [{ role: "user", content: "hi" }] } }, {
        signal: new AbortController().signal, model: { id: "demo-model", apiId: "demo-model" }, invocationId: "isolated-e2e", generation: 7,
      })) events.push(event);
      assert.ok(events.some(event => event.type === "delta" && event.delta.content === "isolated"));
      assert.equal(events.at(-1).type, "finish");
    } finally { await worker?.stop(); fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  console.log(`opencode-e2e.test.cjs: ${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log("  FAIL " + f); process.exit(1); }
})();

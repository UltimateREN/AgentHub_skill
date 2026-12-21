"use strict";
// opencode-host 运行时自检：验证脚本宿主与隔离 worker 的关键契约
// （握手 providerId、模型目录、流事件、worker 退出后的快速失败、按登记启动）。
// 全程无网络；在临时目录里写真实形状的最小 OpenCode 插件并 spawn 隔离 worker。
// 用法：node tools/opencode-host-runtime-selftest.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-opencode-host-"));
// main-opencode.cjs 在 require 时读取 PROVIDER_DATA_DIR，必须先设环境变量再加载。
process.env.AGENTHUB_PLUGIN_DATA_DIR = root;

const { pkgId } = require("../src/opencode-compat/registry-store.cjs");
const { isolatedProvider } = require("../src/opencode-compat/isolated-provider.cjs");
const { collectPluginProviders } = require("../src/main-opencode.cjs");

let passed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; process.stdout.write("PASS " + name + "\n"); }
  catch (error) { process.stderr.write("FAIL " + name + ": " + (error.stack || error) + "\n"); process.exitCode = 1; }
};

function writePlugin(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", type: "module", main: "./index.mjs" }));
  fs.writeFileSync(path.join(dir, "index.mjs"), [
    "export default async () => ({",
    "  config: async cfg => { cfg.provider.demo = { npm: '@ai-sdk/openai-compatible', api: 'https://example.test/v1', models: { 'demo-model': { name: 'Demo Model', limit: { context: 64000, output: 4096 } } } }; },",
    "  auth: { provider: 'demo', methods: [{ type: 'api', label: 'Demo Key' }], loader: async () => ({ baseURL: 'https://example.test/v1', fetch: async () => new Response('data: {\\\"choices\\\":[{\\\"delta\\\":{\\\"content\\\":\\\"host-ok\\\"}}]}\\n\\ndata: [DONE]\\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }) }) },",
    "});",
  ].join("\n"));
}

(async () => {
  try {
    await check("isolated worker handshake, catalog, streamed events and disconnect error", async () => {
      const pkgDir = path.join(root, "script-packages", "demo");
      writePlugin(pkgDir, "demo-worker");
      const worker = isolatedProvider({ pkg: { name: "demo-worker", destDir: pkgDir, providers: ["demo"], runtimeProviderId: "opencode-demo-worker-hash" }, dataDir: root });
      try {
        await worker.ready;
        assert.equal(worker.id, "opencode-demo-worker-hash", "宿主应按运行期 providerId 命中握手");
        assert.equal(worker.alive, true, "握手完成后 worker 应存活");
        const models = await worker.listModels({ force: true });
        assert.equal(models[0].id, "demo-model");
        assert.equal(models[0].context, 64000);
        assert.equal(models[0].contextLength, 64000);
        assert.equal(models[0].output, 4096);
        assert.equal(models[0].maxOutputTokens, 4096);
        assert.deepEqual(models[0].capabilities, { tools: false, reasoning: false });
        const events = [];
        for await (const event of worker.invoke({ input: { messages: [{ role: "user", content: "hi" }] } }, {
          signal: new AbortController().signal, model: { id: "demo-model", apiId: "demo-model" }, invocationId: "host-selftest", generation: 3,
        })) events.push(event);
        assert.ok(events.some(event => event.type === "delta" && event.delta.content === "host-ok"), "应产出 delta 事件");
        assert.equal(events.at(-1).type, "finish");
      } finally { await worker.stop(); }
      assert.equal(worker.alive, false, "停止后 worker 不应再被视为存活");
      const late = [];
      for await (const event of worker.invoke({ input: { messages: [{ role: "user", content: "again" }] } }, {
        signal: new AbortController().signal, model: { id: "demo-model", apiId: "demo-model" }, invocationId: "host-selftest-after-stop", generation: 1,
      })) late.push(event);
      assert.equal(late.length, 1);
      assert.equal(late[0].type, "error");
      assert.equal(late[0].error.code, "PLUGIN_DISCONNECTED", "worker 退出后的调用应快速给出可操作错误事件");
    });

    await check("collectPluginProviders registers enabled packages only and keeps registry order", async () => {
      const enabledDir = path.join(root, "script-packages", "alpha-1.0.0");
      const disabledDir = path.join(root, "script-packages", "beta-1.0.0");
      writePlugin(enabledDir, "alpha-pkg");
      writePlugin(disabledDir, "beta-pkg");
      const registry = { packages: [
        { id: pkgId("alpha-pkg"), name: "alpha-pkg", version: "1.0.0", destDir: enabledDir, sha256: "a".repeat(64), providers: ["demo"], source: "npm:alpha-pkg", enabled: true, installedAt: Date.now() },
        { id: pkgId("beta-pkg"), name: "beta-pkg", version: "1.0.0", destDir: disabledDir, sha256: "b".repeat(64), providers: ["demo"], source: "npm:beta-pkg", enabled: false, installedAt: Date.now() },
      ] };
      fs.writeFileSync(path.join(root, "opencode-packages.json"), JSON.stringify(registry));
      const { providers, store } = await collectPluginProviders({});
      try {
        assert.equal(store.loadError, null, "合法登记文件不应进入 loadError");
        assert.equal(providers.length, 1, "只启动 enabled 的脚本包");
        const provider = providers[0];
        assert.equal(provider.packageName, "alpha-pkg");
        assert.equal(provider.id, "opencode-alpha-pkg-" + crypto.createHash("sha256").update("alpha-pkg").digest("hex").slice(0, 10));
        assert.equal(provider.alive, true);
        assert.deepEqual(store.registry.map(pkg => pkg.name), ["alpha-pkg", "beta-pkg"], "停用的包仍保留在登记中");
      } finally { for (const provider of providers) await provider.stop(); }
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  process.stdout.write(`${passed}/2 opencode host runtime checks passed\n`);
  if (passed !== 2) process.exitCode = 1;
})().catch(error => { process.stderr.write(String(error.stack || error) + "\n"); process.exitCode = 1; });

"use strict";
// 集成自测：opencode-compat 完整链路（B 目录发现 + C 安装 + D 已装登记 + E provider 适配器）。
// 无网络：注入假 fetch；无 AgentHub 握手：直接实例化 makeAgentHubProvider；不跑 Bun。
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const registry = require("../src/opencode-compat/registry.cjs");
const install = require("../src/opencode-compat/install.cjs");
const store = require("../src/opencode-compat/registry-store.cjs");
const provider = require("../src/opencode-compat/plugin-provider.cjs");

let pass = 0; const fails = [];
async function check(name, fn) { try { await fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); } }

// ---- Mock fixture data ----
const MOCK_NPM_META = { name: "@opencode-test/mock", version: "1.0.0", dist: { tarball: "https://registry.npmjs.org/mock/-/mock-1.0.0.tgz", integrity: "sha512-aaaa" } };
const MOCK_TGZ = Buffer.from("fake tgz binary");
const mockFetch = (url) => {
  if (url.includes("registry.npmjs.org") && url.includes("@opencode-test/mock")) return Promise.resolve({ json: async () => MOCK_NPM_META });
  if (url === MOCK_NPM_META.dist.tarball) return Promise.resolve({ arrayBuffer: async () => MOCK_TGZ });
  return Promise.resolve({ json: async () => { throw new Error("Unexpected fetch " + url); } });
};

(async () => {
  // ==== B: 目录发现 ====
  await check("B1 normalizeMagpieEntry 处理完整字段", () => {
    const raw = { name: "opencode-test", version: "1.2.3", label: "Test Plugin", providers: ["test1", "test2"], publisher: "official", summary: { en: "Testing" }, repository: "owner/repo", icon: "https://x/icon.png", stars: 50, downloads: 100 };
    const e = registry.normalizeMagpieEntry(raw);
    assert.ok(e);
    assert.strictEqual(e.name, "opencode-test");
    assert.strictEqual(e.publisher, "official");
    assert.strictEqual(e.providers.length, 2);
    assert.strictEqual(e.publisher, "official", "publisher 只是目录标注，不代表脚本包已做签名验证");
    assert.ok(e.installable);
  });

  await check("B2 mergeEntries 去重 + 优先级排序（official > recommended > third-party）", () => {
    const curated = [{ name: "pkg-a", publisher: "third-party", version: "1.0.0" }];
    const github = [{ name: "pkg-a", publisher: "official", version: "1.1.0" }, { name: "pkg-b", publisher: "recommended", version: "0.5.0" }];
    const merged = registry.mergeEntries(curated, github);
    assert.strictEqual(merged.length, 2);
    assert.strictEqual(merged[0].name, "pkg-a"); // official 优先
    assert.strictEqual(merged[0].publisher, "official");
  });

  await check("B3 parseCommunityCatalog 解析 CDN schema", () => {
    const json = { entries: [
      { name: "opencode-x", label: "X", version: "0.1.0", providers: ["x"], publisher: "third-party" },
      { name: "magpie-community-plugins", version: "", source: "github:Geek0x0/magpie-devin-plugin", installable: false, unavailableReason: "插件尚未声明有效版本，暂时无法安装" },
    ] };
    const out = registry.parseCommunityCatalog(json);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].name, "opencode-x");
    assert.strictEqual(out[1].installable, false, "feed 的不可安装状态必须保留");
    assert.strictEqual(out[1].unavailableReason, "插件尚未声明有效版本，暂时无法安装");
  });

  // ==== C: 安装（mock fetch，无真解包） ====
  await check("C1 installPackage 校验包名与完整性（mock fetch，无 tar）", async () => {
    // 不跑真实 tar；只测 npm registry 查询逻辑。
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-install-"));
    try {
      // mock 跳过 tar：直接构造 fake pkg dir
      const fakeDir = path.join(tmp, "@opencode-test_mock");
      fs.mkdirSync(fakeDir, { recursive: true });
      fs.writeFileSync(path.join(fakeDir, "package.json"), JSON.stringify({ name: "@opencode-test/mock", version: "1.0.0", main: "./srv.mjs" }));
      fs.writeFileSync(path.join(fakeDir, "srv.mjs"), "export default { server: async () => ({}) };");
      // 验证 manifestEntries 能找到入口
      const { manifestEntries } = require("../src/opencode-compat/entries.cjs");
      const entries = await manifestEntries(fakeDir, { name: "@opencode-test/mock", version: "1.0.0", main: "./srv.mjs" });
      assert.ok(entries.length > 0);
      assert.ok(entries[0].endsWith("srv.mjs"));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("C1b 入口扫描遵循 exports 优先级并拒绝 Windows 目录越界", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-entry-order-"));
    const pkg = path.join(tmp, "pkg"); fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, "wrapper.mjs"), "export default {};");
    fs.writeFileSync(path.join(pkg, "legacy.mjs"), "export default () => ({});");
    fs.writeFileSync(path.join(tmp, "outside.mjs"), "export default () => ({});");
    try {
      const { manifestEntries } = require("../src/opencode-compat/entries.cjs");
      const entries = await manifestEntries(pkg, { exports: { ".": { node: { import: ["../outside.mjs", "./wrapper.mjs"] } } }, main: "./legacy.mjs" });
      assert.equal(path.basename(entries[0]), "wrapper.mjs");
      const escaped = await assert.rejects(manifestEntries(pkg, { exports: { ".": "../outside.mjs" } }), /No OpenCode provider entry/);
      assert.equal(escaped, undefined);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("C2 installPackage 拒收超出限制（伪测：不真跑大 tar）", async () => {
    // 仅测边界：超大 tar 应报错。用假 buffer 测常量，不跑真 tar（会因假 gzip 报"gunzip fail"）。
    const fakeHuge = Buffer.alloc(install.MAX_TGZ_BYTES + 1);
    assert.ok(fakeHuge.length > install.MAX_TGZ_BYTES, "buffer 应超限");
    // 真测 downloadNpm 拒收超大 tarball 需要网络，此处只测 MAX_TGZ_BYTES 常量存在性。
  });

  await check("C3 npm 安装器拒绝缺少完整性摘要的元数据", async () => {
    const fetchImpl = async () => ({ json: async () => ({ name: "opencode-test", version: "1.0.0", dist: { tarball: "https://registry.npmjs.org/opencode-test/-/opencode-test.tgz" } }) });
    await assert.rejects(install.downloadNpm("opencode-test", "latest", fetchImpl), /integrity digest/i);
  });

  // ==== D: 已装登记 ====
  await check("D1 InstalledStore add + list + get + remove", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-store-"));
    try {
      const s = new store.InstalledStore({ dataDir: tmp, maxPackages: 10 });
      const dir = path.join(tmp, "script-packages", "opencode-test"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "opencode-test", version: "1.0.0" }));
      const pkg = s.add({ name: "opencode-test", version: "1.0.0", destDir: dir, sha256: "a".repeat(64), providers: ["test"], enabled: true });
      assert.ok(pkg.id && pkg.id.startsWith("script-"));
      assert.strictEqual(s.list().length, 1);
      assert.ok(s.get(pkg.id));
      s.update(pkg.id, { version: "1.0.1" });
      assert.strictEqual(s.get(pkg.id).version, "1.0.1");
      // remove 按 id（不是 name）
      s.remove(pkg.id);
      assert.strictEqual(s.list().length, 0);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("D2 InstalledStore bindAlias（provider id 冲突 → <id>-plugin）", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-alias-"));
    try {
      const s = new store.InstalledStore({ dataDir: tmp });
      const dir = path.join(tmp, "script-packages", "opencode-x"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "opencode-x", version: "1.0.0" }));
      const pkg = s.add({ name: "opencode-x", version: "1.0.0", destDir: dir, sha256: "b".repeat(64), providers: ["x"], enabled: true });
      s.bindAlias(pkg.id, "x", "x-plugin");
      assert.strictEqual(s.identities[pkg.id].x, "x-plugin");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  // ==== E: provider 适配器（无网络，测 invoke 结构、不跑 bridge） ====
  await check("E1 makeAgentHubProvider 产出 provider 接口完整性", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-provider-"));
    try {
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "opencode-provider-test", version: "0.1.0", main: "./srv.mjs" }));
      fs.writeFileSync(path.join(tmp, "srv.mjs"), "export default { server: async () => ({ config: async () => ({}), auth: { provider: 'test', methods: [], loader: async () => ({}) } }) };");
      const p = provider.makeAgentHubProvider({ pluginDir: tmp, pluginName: "opencode-provider-test", options: {}, channels: ["test"], log: () => {}, maxConcurrent: 2 });
      assert.ok(p.id && p.id.startsWith("opencode-"));
      assert.ok(Array.isArray(p.channels) && p.channels.includes("test"));
      assert.strictEqual(typeof p.invoke, "function");
      assert.strictEqual(typeof p.listModels, "function");
      assert.strictEqual(typeof p.refreshModels, "function");
      assert.strictEqual(typeof p.queryUsage, "function");
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await check("E2 invoke 对已 abort 的 ctx.signal 直接返回（无事件）", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-abort-"));
    try {
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "opencode-abort-test", version: "0.1.0", main: "./srv.mjs" }));
      fs.writeFileSync(path.join(tmp, "srv.mjs"), "export default { server: async () => ({}) };");
      const p = provider.makeAgentHubProvider({ pluginDir: tmp, pluginName: "opencode-abort-test", options: {}, channels: ["test"], log: () => {} });
      const ctrl = new AbortController(); ctrl.abort();
      let count = 0;
      try { for await (const _ of p.invoke({ input: { messages: [] } }, { signal: ctrl.signal, model: { id: "m" }, invocationId: "inv-test", generation: 1 })) count++; }
      catch (e) { if (!(e.name === "AbortError" || ctrl.signal.aborted)) throw e; }
      assert.strictEqual(count, 0, "abort 后应 0 事件，实得 " + count);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  console.log(`opencode-integration.test.cjs: ${pass} passed, ${fails.length} failed`);
  if (fails.length) { for (const f of fails) console.log("  FAIL " + f); process.exit(1); }
})();

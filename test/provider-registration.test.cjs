"use strict";
// provider 注册隔离性自测。
//
// 钉住两件事：
//   ① 单家故障不外溢——一个渠道的 require 或构造抛错，只摘掉这一家，其余照常可用。
//      改造前是 24 个顶层 require + 一个数组字面量，任何一处炸掉整个插件起不来，
//      用户"没在用的渠道"能连带打死"正在用的渠道"。
//   ② 注册表与 manifest 声明必须逐一对齐——宿主按清单校验，注册了未声明的渠道
//      会导致**整包被拒收**，那比少一个渠道严重得多。这条是本文件最重要的断言。
//
// 另外把"失败清单必须可被宿主看见"也钉住：只打 stderr 等于把明显故障变隐蔽故障。

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const main = require("../src/main.cjs");
const { PROVIDERS, registerProviders, reportFailures, reasonOf } = main;
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));
const template = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.template.json"), "utf8"));

let pass = 0; const fails = [];
function check(name, fn) {
  try { fn(); pass += 1; } catch (e) { fails.push(`${name} —— ${e.message}`); }
}

const declared = manifest.contributes.providers.map(p => p.id);
const declaredTpl = template.contributes.providers.map(p => p.id);

// ── 1. 导入本文件不应抛错（隔离性的最直接体现）───────────────────
check("1 require 入口模块本身不抛错", () => assert.ok(Array.isArray(PROVIDERS)));

// ── 2. 注册表与两份 manifest 声明严格对齐（防整包被拒收）──────────
// 注意约束的准确对象是"实际会被注册的那一组"，而不是表的全部条目：
// 表里允许存在 enabled:false 的记录（那是数据驱动的显式关闭，宿主看不到它），
// 若按条目数对齐，就会把"用表表达关闭"这一正当写法误判成违规。
const activeIds = PROVIDERS.filter(e => e.enabled !== false).map(e => e.id);
check("2 实际注册条目数 = manifest 声明数", () =>
  assert.strictEqual(activeIds.length, declared.length, `${activeIds.length} vs ${declared.length}`));
check("2 实际注册 id 集合 = manifest 声明 id 集合（无多注册、无漏注册）", () => {
  const reg = new Set(activeIds);
  const dec = new Set(declared);
  const extra = [...reg].filter(x => !dec.has(x));
  const missing = [...dec].filter(x => !reg.has(x));
  assert.deepStrictEqual(extra, [], `注册了 manifest 未声明的渠道（会致整包被拒收）: ${extra}`);
  assert.deepStrictEqual(missing, [], `manifest 声明了但未注册: ${missing}`);
});
check("2 manifest 与 template 的 provider 声明完全一致", () =>
  assert.deepStrictEqual(declared, declaredTpl));
check("2 注册表 id 无重复（含被显式关闭的条目）", () => {
  const ids = PROVIDERS.map(p => p.id);
  assert.strictEqual(new Set(ids).size, ids.length, ids.join(","));
});
check("2 被关闭的渠道不得出现在 manifest 声明里（否则等于声明了一个永不注册的渠道）", () => {
  const off = PROVIDERS.filter(e => e.enabled === false).map(e => e.id);
  const leaked = off.filter(id => declared.includes(id));
  assert.deepStrictEqual(leaked, [], `manifest 声明了被关闭的渠道: ${leaked}`);
});
check("2 每条都有可用工厂函数", () => {
  for (const e of PROVIDERS) assert.strictEqual(typeof e.make, "function", e.id);
});

// ── 3. 单家故障只摘掉这一家 ─────────────────────────────────────
check("3 一家构造抛错：其余全部注册成功，失败清单只有一条", () => {
  const list = [
    { id: "ok1", make: () => ({ id: "ok1" }) },
    { id: "boom", make: () => { throw new Error("构造失败"); } },
    { id: "ok2", make: () => ({ id: "ok2" }) },
  ];
  const { providers, failures } = registerProviders({}, list);
  assert.strictEqual(providers.length, 2, `成功数应为 2，实际 ${providers.length}`);
  assert.deepStrictEqual(providers.map(p => p.id), ["ok1", "ok2"], "顺序必须保持声明顺序");
  assert.strictEqual(failures.length, 1);
  assert.strictEqual(failures[0].id, "boom");
});
check("3 全部构造失败：providers 为空且失败清单齐全（此时进程应显式退出）", () => {
  const list = [{ id: "a", make: () => { throw new Error("x"); } }, { id: "b", make: () => { throw new Error("y"); } }];
  const { providers, failures } = registerProviders({}, list);
  assert.strictEqual(providers.length, 0);
  assert.deepStrictEqual(failures.map(f => f.id), ["a", "b"]);
});
check("3 require 阶段失败（模块不存在）同样只摘一家", () => {
  const list = [
    { id: "ok", make: () => ({ id: "ok" }) },
    { id: "missing", make: () => require("../src/__no_such_module__.cjs") },
  ];
  const { providers, failures } = registerProviders({}, list);
  assert.strictEqual(providers.length, 1);
  assert.strictEqual(failures[0].id, "missing");
});
check("3 抛出的不是 Error 对象（字符串/null）也不会把注册循环打断", () => {
  const list = [
    { id: "s", make: () => { throw "字符串异常"; } },
    { id: "n", make: () => { throw null; } },
    { id: "ok", make: () => ({ id: "ok" }) },
  ];
  const { providers, failures } = registerProviders({}, list);
  assert.strictEqual(providers.length, 1, "异常形态不该外溢影响其它渠道");
  assert.strictEqual(failures.length, 2);
  assert.ok(failures.every(f => typeof f.reason === "string" && f.reason.length > 0));
});

// ── 4. enabled:false 是"显式关闭"，不是失败 ─────────────────────
check("4 显式关闭的渠道既不注册、也不进失败清单", () => {
  const list = [{ id: "on", make: () => ({ id: "on" }) }, { id: "off", enabled: false, make: () => { throw new Error("不该被调用"); } }];
  const { providers, failures } = registerProviders({}, list);
  assert.deepStrictEqual(providers.map(p => p.id), ["on"]);
  assert.strictEqual(failures.length, 0, `显式关闭不应记为失败：${JSON.stringify(failures)}`);
});
check("4 生产表里被关闭的渠道当前只有 qwen_office_intl（宿主侧开关对应）", () => {
  const off = PROVIDERS.filter(e => e.enabled === false).map(e => e.id);
  assert.deepStrictEqual(off, ["qwen_office_intl"], `实际关闭项: ${off}`);
});

// ── 5. 失败原因不得回显凭据 ─────────────────────────────────────
check("5 Bearer token 被剔除", () => {
  const r = reasonOf(new Error("auth failed Authorization: Bearer abcDEF123456.ghi"));
  assert.ok(!/abcDEF123456/.test(r), r);
});
check("5 配置项形态的 token/secret/key 被剔除", () => {
  const r = reasonOf({ message: 'boom accessToken="super-secret-value-123" apiKey: AKID-9f8e7d6c' });
  assert.ok(!/super-secret-value-123/.test(r), r);
  assert.ok(!/AKID-9f8e7d6c/.test(r), r);
});
check("5 超长原因被收敛（清单要能安全落盘与展示）", () => {
  assert.ok(reasonOf({ message: "x".repeat(5000) }).length <= 300);
});
check("5 空 message 也有可读兜底而不是空串", () => {
  assert.ok(reasonOf(null).length > 0);
});

// ── 6. 失败清单落盘与自清理（宿主靠这个文件显示，不能只靠 stderr）──
check("6 写入与读取往返一致；无失败时文件被清除", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-reg-"));
  try {
    const file = path.join(dir, "provider-load-errors.json");
    process.env.AGENTHUB_PLUGIN_DATA_DIR = dir;
    reportFailures([{ id: "boom", reason: "构造失败" }]);
    assert.ok(fs.existsSync(file), "宿主将无法看到失败清单");
    const back = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.strictEqual(back.failures[0].id, "boom");
    assert.ok(Number.isFinite(back.at));
    reportFailures([]);
    assert.ok(!fs.existsSync(file), "恢复后残留旧清单会让宿主长期显示假故障");
  } finally {
    delete process.env.AGENTHUB_PLUGIN_DATA_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
check("6 未设插件数据目录时静默跳过，不抛错打断启动", () => {
  delete process.env.AGENTHUB_PLUGIN_DATA_DIR;
  reportFailures([{ id: "x", reason: "y" }]);
});
check("6 落盘失败（目录不可写）不得影响可用渠道继续服务", () => {
  process.env.AGENTHUB_PLUGIN_DATA_DIR = path.join(os.tmpdir(), "ah-definitely-missing-dir", "nested");
  try { reportFailures([{ id: "x", reason: "y" }]); } finally { delete process.env.AGENTHUB_PLUGIN_DATA_DIR; }
});

// ── 7. 生产表全量装配：任何一家都不该拖垮整体 ────────────────────
check("7 真实装配下 failures 与 providers 之和等于应注册数", () => {
  const expected = PROVIDERS.filter(e => e.enabled !== false).length;
  const { providers, failures } = registerProviders({});
  assert.strictEqual(providers.length + failures.length, expected,
    `providers=${providers.length} failures=${failures.length} expected=${expected}`);
  if (failures.length) {
    // 允许本机因缺依赖而少几家，但必须报得出来，不能静默消失
    assert.ok(failures.every(f => f.id && f.reason), "失败项必须带 id 与原因");
  }
});

console.log(`  ✓ provider 注册隔离：断言 ${pass + fails.length} 项，通过 ${pass}，失败 ${fails.length}`);
if (fails.length) { fails.forEach(f => console.log("  ✗ " + f)); process.exit(1); }

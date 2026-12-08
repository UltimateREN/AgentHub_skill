"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { runStdio } = require("../sdk/runtime/provider.cjs");

// ── provider 注册：逐个隔离，不做"一损俱损"的顶层装配 ──────────────────────
//
// 原实现在是 24 个顶层 require + 一个数组字面量里逐个 create*()。那种写法下只要
// 任意一家在 require 阶段（原生依赖缺失、文件损坏）或构造阶段（该渠道配置非法、
// 内部前置校验抛错）出问题，**整个插件进程起不来**：一个用户根本没在用的渠道，
// 配置写错就能把另外三十一个渠道一起带走，而且既没有降级也没有可读原因。
//
// 现在每家是一条自描述记录：工厂函数延迟到循环内 require，require 与构造都各自
// 被 try/catch 包住，失败只摘掉这一家，并把原因收进清单。
//
// 两条硬约束必须守住：
//   ① **只注册 manifest 已声明的渠道**——宿主按清单校验，注册未声明渠道会让整包被拒收
//      （宁可从表里去掉一行，也不要多注册一个）。
//   ② 顺序保持与原实现一致：路由与默认选择对注册次序有依赖，重排是行为变更。
//
// 顺序与清单见下表；新增渠道 = 加一行 + 在 manifest 与 manifest.template.json 同步声明。
const PROVIDERS = [
  { id: "loomy", make: (c) => req("./providers/loomy/provider.cjs").createLoomy(c.loomy || {}) },
  { id: "trae", make: (c) => req("./providers/trae/provider.cjs").createTrae(c.trae || {}) },
  { id: "raccoon", make: (c) => req("./providers/raccoon/provider.cjs").createRaccoon(c.raccoon || {}) },
  { id: "cline_free", make: (c) => req("./providers/cline/provider.cjs").createCline("cline_free", c.cline || {}) },
  { id: "cline_pass", make: (c) => req("./providers/cline/provider.cjs").createCline("cline_pass", c.cline || {}) },
  { id: "autoclaw", make: (c) => req("./providers/autoclaw/provider.cjs").createAutoClaw("autoclaw", c.autoclaw || {}) },
  { id: "autoclaw_intl", make: (c) => req("./providers/autoclaw/provider.cjs").createAutoClaw("autoclaw_intl", c.autoclaw_intl || {}) },
  { id: "catpaw", make: (c) => req("./providers/catpaw/provider.cjs").createCatPaw(c.catpaw || {}) },
  { id: "monkeycode", make: (c) => req("./providers/monkeycode/provider.cjs").createMonkeyCode("monkeycode", c.monkeycode || {}) },
  { id: "monkeycode_intl", make: (c) => req("./providers/monkeycode/provider.cjs").createMonkeyCode("monkeycode_intl", c.monkeycode_intl || {}) },
  { id: "kuku", make: (c) => req("./providers/kuku/provider.cjs").createKuku(c.kuku || {}) },
  { id: "accio", make: (c) => req("./providers/accio/provider.cjs").createAccio("accio", c.accio || {}) },
  { id: "accio_cn", make: (c) => req("./providers/accio/provider.cjs").createAccio("accio_cn", c.accio_cn || {}) },
  { id: "codearts", make: (c) => req("./providers/codearts/provider.cjs").createCodeArts(c.codearts || {}) },
  { id: "modelscope", make: (c) => req("./providers/modelscope/provider.cjs").createModelScope(c.modelscope || {}) },
  { id: "modelscope_intl", make: (c) => req("./providers/modelscope/provider.cjs").createModelScope(c.modelscope_intl || {}, "modelscope_intl") },
  { id: "lobster", make: (c) => req("./providers/lobster/provider.cjs").createLobster(c.lobster || {}) },
  { id: "workbuddy", make: (c) => req("./providers/workbuddy/provider.cjs").createWorkBuddy(c.workbuddy || {}) },
  { id: "qoder", make: (c) => req("./providers/qoder/provider.cjs").createQoder("qoder", c.qoder || {}) },
  { id: "qoder_intl", make: (c) => req("./providers/qoder/provider.cjs").createQoder("qoder_intl", c.qoder_intl || {}) },
  { id: "qwen_office", make: (c) => req("./providers/qoder/provider.cjs").createQoder("qwen_office", c.qwen_office || {}) },
  // 千问办公国际版：宿主侧 QWEN_OFFICE_INTL_ENABLED=false，manifest 也未声明它。
  // 用 enabled:false 表达而不是留一段注释掉的代码——恢复时把此处置 true 并同步两份 manifest 声明，
  // 不需要改动装配逻辑本身。
  { id: "qwen_office_intl", enabled: false, make: (c) => req("./providers/qoder/provider.cjs").createQoder("qwen_office_intl", c.qwen_office_intl || {}) },
  { id: "commandcode", make: (c) => req("./providers/commandcode/provider.cjs").createCommandCode(c.commandcode || {}) },
  { id: "officeace", make: (c) => req("./providers/officeace/provider.cjs").createOfficeAce(c.officeace || {}) },
  { id: "atomcode", make: (c) => req("./providers/atomcode/provider.cjs").createAtomCode(c.atomcode || {}) },
  { id: "orcaterm", make: (c) => req("./providers/orcaterm/provider.cjs").createOrcaTerm(c.orcaterm || {}) },
  { id: "astudio", make: (c) => req("./providers/astudio/provider.cjs").createAStudio(c.astudio || {}) },
  { id: "doubaowork", make: (c) => req("./providers/doubaowork/provider.cjs").createDoubaoWork(c.doubaowork || {}) },
  { id: "kiro", make: (c) => req("./providers/kiro/provider.cjs").createKiro(c.kiro || {}) },
  { id: "antigravity", make: (c) => req("./providers/antigravity/provider.cjs").createAntigravity(c.antigravity || {}) },
  { id: "zcode", make: (c) => req("./providers/zcode/provider.cjs").createZcode(c.zcode || {}) },
  { id: "zcode_intl", make: (c) => req("./providers/zcode/provider.cjs").createZcode(c.zcode_intl || {}, "zcode_intl") },
  { id: "minimax", make: (c) => req("./providers/minimax/provider.cjs").createMinimax(c.minimax || {}) },
];

/** 延迟加载：把 require 也纳入隔离范围（原生依赖缺失是在这一步炸的） */
function req(spec) { return require(spec); }

function settings() {
  const directory = process.env.AGENTHUB_PLUGIN_DATA_DIR;
  if (!directory) return {};
  const filename = path.join(directory, "settings.json");
  try {
    const stat = fs.statSync(filename);
    if (stat.size > 1024 * 1024) throw new Error("Plugin settings exceed limit");
    return JSON.parse(fs.readFileSync(filename, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

/** 失败原因里不能带凭据：渠道配置常含 token，抛错的 message 可能把它们回显出来。
 *  这里只做长度收敛与明显的密钥形态剔除，完整脱敏仍由出向统一模块负责。 */
function reasonOf(error) {
  const raw = String((error && error.message) || error || "未知错误");
  return raw.replace(/(Bearer\s+)[A-Za-z0-9._\-]{6,}/gi, "$1[已剔除]")
    .replace(/([A-Za-z0-9_\-]*(?:token|secret|password|api_?key|authorization)[A-Za-z0-9_\-]*["']?\s*[:=]\s*["']?)[^"',\s}]{6,}/gi, "$1[已剔除]")
    .slice(0, 300);
}

/** 注册 provider。返回 { providers, failures }，两者都必须被调用方消费。
 *  `list` 可注入以便自测在不真实构造全部渠道的前提下验证隔离性（默认用生产表）。 */
function registerProviders(config, list) {
  const entries = Array.isArray(list) ? list : PROVIDERS;
  const providers = [];
  const failures = [];
  for (const entry of entries) {
    if (entry.enabled === false) continue;               // 显式关闭，不算失败
    try {
      providers.push(entry.make(config || {}));
    } catch (error) {
      failures.push({ id: entry.id, reason: reasonOf(error) });
    }
  }
  return { providers, failures };
}

/** 把失败清单落盘到插件数据目录，供宿主在插件状态里显示"N 个渠道加载失败"。
 *  刻意写文件而不是只打 stderr：宿主的 stderr 通道按既有约定只统计字节数、不落内容，
 *  只发 stderr 等于让故障从「明显」变「隐蔽」，那是本次修复要消除的东西。 */
function reportFailures(failures) {
  const directory = process.env.AGENTHUB_PLUGIN_DATA_DIR;
  if (!directory) return;
  const filename = path.join(directory, "provider-load-errors.json");
  try {
    if (!failures.length) { if (fs.existsSync(filename)) fs.rmSync(filename, { force: true }); return; }
    fs.writeFileSync(filename, JSON.stringify({ at: Date.now(), failures }, null, 2), "utf8");
  } catch { /* 诊断落盘失败不得影响可用渠道继续服务 */ }
}

const config = settings();
const { providers, failures } = registerProviders(config);

// 自动启动只发生在"被直接执行"时（宿主按 manifest 的 runtime.entry 以 spawn 方式拉起本文件）。
// 收进这个守卫是为了让注册与隔离逻辑可被自测导入——否则 require 本文件就会挂上 stdio 服务，
// "一个渠道炸掉是否只摘掉这一家"这种关键判据根本无法验证。
if (require.main === module) {
  reportFailures(failures);
  if (failures.length) {
    // 部分失败：照常起服务，把没起来的渠道报出来即可。
    process.stderr.write(`[agenthub-forwarding] ${providers.length} 个渠道可用，${failures.length} 个加载失败：`
      + failures.map(f => `${f.id}`).join(", ") + "\n");
  }
  if (!providers.length) {
    // 一个都起不来才算插件不可用——此时必须显式失败，不能让宿主面对一个"活着但什么都不认"的空 runtime。
    process.stderr.write("[agenthub-forwarding] 没有任何渠道加载成功，插件退出\n");
    process.exit(1);
  }
  runStdio({ providers });
}

module.exports = { PROVIDERS, registerProviders, reportFailures, reasonOf, settings };

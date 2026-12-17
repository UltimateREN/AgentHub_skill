"use strict";
// OpenCode/Magpie 脚本宿主插件主入口（main-opencode.cjs）。
// AgentHub 加载时，此模块注册已装的 OpenCode 插件列表作为 provider；
// 每个 provider 由 plugin-provider.cjs 的 makeAgentHubProvider 产出。
// 运行流程：启动 → 读 opencode-packages.json → 逐个插件 init → 注册到 SDK runtime。
//
// 本文件**不**直接改 AgentHub 主仓签名信任；而是假设宿主已按 manifest-opencode.json
// （capability ai.opencode-host@1）把 com.agenthub.opencode-host 加进官方 pluginIds。
// 宿主侧接线见 docs/反代插件/接线点清单.md（待撰写）。
const fs = require("node:fs");
const path = require("node:path");
const { runStdio } = require("../sdk/runtime/provider.cjs");
const { InstalledStore } = require("./opencode-compat/registry-store.cjs");
const { makeAgentHubProvider } = require("./opencode-compat/plugin-provider.cjs");
const { PluginRuntime } = require("./opencode-compat/plugin-runtime.cjs");

const PROVIDER_DATA_DIR = process.env.AGENTHUB_PLUGIN_DATA_DIR || path.join(__dirname, ".opencode-data");

function loadSettings() {
  const file = path.join(PROVIDER_DATA_DIR, "settings.json");
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { if (e.code === "ENOENT") return {}; throw e; }
}

function collectPluginProviders() {
  const store = new InstalledStore({ dataDir: PROVIDER_DATA_DIR, maxPackages: 64 });
  const settings = loadSettings();
  const log = (level, service, message) => { process.stderr.write(`[${service}] ${level}: ${message}\n`); };
  const providers = [];
  for (const pkg of store.list()) {
    try {
      if (!fs.existsSync(pkg.destDir)) throw new Error("Package directory missing: " + pkg.destDir);
      const options = settings[pkg.name] || pkg.options || {};
      const channels = Array.isArray(pkg.providers) && pkg.providers.length ? pkg.providers : [pkg.name];
      const provider = makeAgentHubProvider({ pluginDir: pkg.destDir, pluginName: pkg.name, options, channels, log, maxConcurrent: pkg.maxConcurrency || 4 });
      providers.push(provider);
      log("info", "opencode-loader", `Registered plugin provider ${provider.id} (${pkg.name} ${pkg.version}) for channels: ${channels.join(", ")}`);
    } catch (e) {
      log("warn", "opencode-loader", `Failed to load plugin ${pkg.name}: ${e.message}`);
    }
  }
  return { providers, store, log };
}

if (require.main === module) {
  const { providers, store, log } = collectPluginProviders();
  if (providers.length === 0) {
    log("warn", "opencode-main", "No OpenCode plugins installed; stdio runtime exits gracefully");
    // 仍然启动空 runStdio 让 AgentHub 的握手逻辑正常走完（capabilities=["ai.opencode-host@1"]）。
  }
  runStdio({ providers });
}

module.exports = { collectPluginProviders };

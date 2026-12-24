"use strict";
// OpenCode/Magpie 脚本宿主插件主入口（main-opencode.cjs）。
// AgentHub 加载时，此模块把每个已装脚本包放进独立 worker，再注册为动态 provider。
// 运行流程：启动 → 读 opencode-packages.json → worker 隔离加载 → 注册到 SDK runtime。
//
// 本文件**不**直接改 AgentHub 主仓签名信任；而是假设宿主已按 manifest-opencode.json
// （capability ai.opencode-host@1）把 com.agenthub.opencode-host 加进官方 pluginIds。
// 宿主侧接线见 AgentHub 主仓 docs/反代插件/接线点清单-接入OpenCode脚本插件-20261216.md。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { runStdio } = require("../sdk/runtime/provider.cjs");
const { InstalledStore } = require("./opencode-compat/registry-store.cjs");
const { isolatedProvider } = require("./opencode-compat/isolated-provider.cjs");
const { ScriptMarket, MAX_ACTIVE_PACKAGES } = require("./opencode-compat/script-market.cjs");

const PROVIDER_DATA_DIR = process.env.AGENTHUB_PLUGIN_DATA_DIR || path.join(__dirname, ".opencode-data");

/** 为每个脚本包派生独立凭据密钥；主密钥只留在签名宿主进程。 */
function packageStoreKey(masterKey, packageName) {
  const key = Buffer.from(String(masterKey || ""), "base64");
  if (key.length !== 32 || typeof packageName !== "string" || !packageName) return undefined;
  return crypto.createHmac("sha256", key).update("AgentHub OpenCode package store v1\0", "utf8").update(packageName, "utf8").digest("base64");
}

function decryptStoreEnvelope(envelope, key) {
  if (!envelope || envelope.version !== 1) throw new Error("Unsupported private store format");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
  JSON.parse(plain.toString("utf8"));
  return plain;
}

/** 将旧版共享主密钥凭据迁移到该包的派生密钥；失败时保留原文件。 */
function migratePackageStoreKey({ dataDir, packageName, masterKey, log = () => {} }) {
  const derived = packageStoreKey(masterKey, packageName);
  if (!derived) return undefined;
  const fileId = crypto.createHash("sha256").update(packageName).digest("hex").slice(0, 32);
  const file = path.join(dataDir, "script-auth", fileId + ".json");
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw new Error("Credential file is not a bounded regular file");
    const envelope = JSON.parse(fs.readFileSync(file, "utf8"));
    const master = Buffer.from(masterKey, "base64");
    try {
      const plain = decryptStoreEnvelope(envelope, master);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(derived, "base64"), iv);
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
      const updated = JSON.stringify({ version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: encrypted.toString("base64") });
      const temporary = file + ".migrate-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
      try { fs.writeFileSync(temporary, updated, { encoding: "utf8", mode: 0o600, flag: "wx" }); fs.renameSync(temporary, file); }
      finally { try { fs.rmSync(temporary, { force: true }); } catch {} }
    } catch {
      // 已迁移文件可由派生密钥解开；否则保留并让存储层明确报告解密失败。
      try { decryptStoreEnvelope(envelope, Buffer.from(derived, "base64")); }
      catch { log("warn", "opencode-store", "脚本包凭据迁移失败，原文件已保留；该包凭据暂不可用"); }
    }
  } catch (error) {
    if (error.code !== "ENOENT") log("warn", "opencode-store", "脚本包凭据文件不可迁移，原文件已保留；该包凭据暂不可用");
  }
  return derived;
}

async function collectPluginProviders({ privateStoreKey } = {}) {
  const store = new InstalledStore({ dataDir: PROVIDER_DATA_DIR, maxPackages: 64 });
  const log = (level, service, message) => { process.stderr.write(`[${service}] ${level}: ${message}\n`); };
  const providers = [];
  const enabledPackages = store.list();
  if (store.loadError) log("warn", "opencode-loader", "脚本包登记文件读取失败，已禁止覆盖或变更：" + String(store.loadError.message || store.loadError));
  if (enabledPackages.length > MAX_ACTIVE_PACKAGES) log("warn", "opencode-loader", `Enabled script packages exceed the ${MAX_ACTIVE_PACKAGES} worker limit; remaining packages are not started`);
  // 并行启动各包 worker：串行 await 时包越多宿主 initialize 越慢，多包时很容易
  // 超过主仓的握手等待时限。结果按登记顺序回填，保证 provider 列表顺序稳定。
  const started = await Promise.all(enabledPackages.slice(0, MAX_ACTIVE_PACKAGES).map(async pkg => {
    try {
      if (!fs.existsSync(pkg.destDir)) throw new Error("Package directory missing: " + pkg.destDir);
      const declaredChannels = Array.isArray(pkg.providers) && pkg.providers.length ? pkg.providers : [pkg.name];
      const channels = declaredChannels.filter(channel => !(pkg.channelEnabled && pkg.channelEnabled[channel] === false));
      if (!channels.length) {
        log("info", "opencode-loader", `Skipped plugin ${pkg.name}: all declared channels are disabled`);
        return null;
      }
      const slug = pkg.name.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase().slice(0, 100);
      const runtimeProviderId = "opencode-" + slug + "-" + crypto.createHash("sha256").update(pkg.name).digest("hex").slice(0, 10);
      const packageKey = migratePackageStoreKey({ dataDir: PROVIDER_DATA_DIR, packageName: pkg.name, masterKey: privateStoreKey, log });
      const provider = isolatedProvider({ pkg: { ...pkg, providers: channels, runtimeProviderId }, dataDir: PROVIDER_DATA_DIR, privateStoreKey: packageKey, log });
      await provider.ready;
      log("info", "opencode-loader", `Registered plugin provider ${provider.id} (${pkg.name} ${pkg.version}) for channels: ${channels.join(", ")}`);
      return provider;
    } catch (e) {
      log("warn", "opencode-loader", `Failed to load plugin ${pkg.name}: ${e.message}`);
      return null;
    }
  }));
  for (const provider of started) if (provider) providers.push(provider);
  return { providers, store, log };
}

if (require.main === module) {
  (async () => {
    const privateStoreKey = process.env.AGENTHUB_PLUGIN_STORE_KEY;
    delete process.env.AGENTHUB_PLUGIN_STORE_KEY;
    const { providers, store, log } = await collectPluginProviders({ privateStoreKey });
    const market = new ScriptMarket({ dataDir: PROVIDER_DATA_DIR, store });
    const hostManage = async (method, payload = {}, ctx) => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) payload = {};
      try {
        if (method === "catalog") return { ok: true, entries: await market.catalog({ source: payload.source, query: payload.query, force: payload.force === true, signal: ctx.signal }) };
        if (method === "list") {
          const listed = market.list();
          if (!listed.ok) return listed;
          const activeIndex = new Map(store.list().map((pkg, index) => [pkg.name, index]));
          listed.packages = listed.packages.map(pkg => {
            // 对象还在不等于 worker 还活着：单包 worker 崩溃/退出后必须如实报 failed，
            // 前端才会给出「重试加载」入口，而不是把调用错误显示成上游失败。
            const declared = Array.isArray(pkg.providers) && pkg.providers.length ? pkg.providers : [pkg.name];
            const enabledChannels = declared.filter(channel => !(pkg.channelEnabled && pkg.channelEnabled[channel] === false));
            const loaded = providers.some(provider => provider.packageName === pkg.name && provider.alive !== false);
            const index = activeIndex.get(pkg.name);
            const runtimeStatus = pkg.enabled === false ? "disabled"
              : !enabledChannels.length ? "channels-disabled"
                : loaded ? "running"
                  : (Number.isInteger(index) && index >= MAX_ACTIVE_PACKAGES) ? "capacity" : "failed";
            return { ...pkg, enabledChannels, runtimeLoaded: loaded, runtimeStatus };
          });
          return listed;
        }
        if (method === "install") return await market.installOne({ name: payload.name, source: payload.source, selector: payload.selector, providers: payload.providers, signal: ctx.signal });
        if (method === "update") return await market.updateOne({ id: payload.id, name: payload.name, selector: payload.selector, signal: ctx.signal });
        if (method === "reinstall") return await market.reinstallOne({ id: payload.id, name: payload.name, selector: payload.selector, signal: ctx.signal });
        if (method === "uninstall") return market.uninstallOne({ id: payload.id, name: payload.name });
        if (method === "setEnabled") return market.setEnabled({ id: payload.id, name: payload.name, enabled: payload.enabled });
        if (method === "setChannelEnabled") return market.setChannelEnabled({ id: payload.id, name: payload.name, channel: payload.channel, enabled: payload.enabled });
        if (method === "updateMeta") return market.updateMeta({ id: payload.id, name: payload.name, providers: payload.providers, options: payload.options });
        if (method === "auth") {
          const actions = { start: "loginStart", poll: "loginPoll", cancel: "loginCancel", usage: "queryUsage", checkin: "checkin", claim: "claim", claimStatus: "claimStatus" };
          const hook = actions[payload.action];
          if (!hook) return { ok: false, message: "脚本渠道或操作不支持" };
          // 多个脚本包可能声明同一渠道：优先按包名路由，避免登录/额度/领取落到别的包。
          const packageName = typeof payload.name === "string" ? payload.name : "";
          const provider = packageName
            ? providers.find(item => item.packageName === packageName && item.channels.includes(payload.channel))
            : providers.find(item => item.channels.includes(payload.channel));
          const installed = store.registry.find(pkg => (packageName
            ? pkg.name === packageName
            : (provider?.packageName === pkg.name) || (Array.isArray(pkg.providers) && pkg.providers.includes(payload.channel))));
          if (provider && (!installed || installed.channelEnabled?.[payload.channel] !== false)) {
            return { ok: true, result: await provider[hook]({ channel: payload.channel, payload: payload.request || {} }) };
          }
          if (installed && installed.channelEnabled && installed.channelEnabled[payload.channel] === false) {
            return { ok: false, message: "该脚本渠道已单独停用，请先在已安装列表或修改配置中启用该渠道" };
          }
          // 已安装但未加载（停用/加载失败/超容量）的包给出可操作提示，避免被误报成「渠道不支持」。
          return { ok: false, message: installed ? "该脚本渠道对应的脚本包尚未启用或加载失败，请先在已安装列表启用或重试加载" : "脚本渠道或操作不支持" };
        }
        return { ok: false, message: "Unknown script host operation" };
      } catch (error) {
        return { ok: false, message: String(error?.message || error).slice(0, 500) };
      }
    };
    if (providers.length === 0) log("warn", "opencode-main", "No OpenCode plugins installed; stdio runtime exits gracefully");
    // 宿主停止或信号退出时先通知各 worker 关闭，避免留下孤儿进程；重复调用共享同一 Promise。
    let stopping = null;
    const stopAll = () => {
      if (stopping) return stopping;
      stopping = (async () => {
        const tasks = providers.map(provider => Promise.resolve().then(() => provider.stop?.()).catch(() => {}));
        await Promise.race([
          Promise.allSettled(tasks),
          new Promise(resolve => { const timer = setTimeout(resolve, 3000); timer.unref?.(); }),
        ]);
      })();
      return stopping;
    };
    let shuttingDown = false;
    const shutdown = async code => {
      if (shuttingDown) return;
      shuttingDown = true;
      try { await stopAll(); } finally { process.exit(code); }
    };
    // 宿主被停止（容器/Linux 下主仓只杀父进程）时先通知各 worker 关闭，避免留下孤儿进程。
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => { void shutdown(0); });
    }
    const runtime = runStdio({ providers, capabilities: ["ai.opencode-host@1"], hostManage });
    runtime?.peer?.once("closed", () => {
      void stopAll().finally(() => process.exit(0));
    });
  })().catch(error => { process.stderr.write("[opencode-main] error: " + String(error?.message || error).slice(0, 500) + "\n"); process.exitCode = 1; });
}

module.exports = { collectPluginProviders, packageStoreKey, decryptStoreEnvelope, migratePackageStoreKey };

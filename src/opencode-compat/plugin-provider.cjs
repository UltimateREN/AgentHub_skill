"use strict";
// AgentHub provider 桥接适配器（plugin-provider.cjs）。
// 把已加载的 OpenCode/Magpie 插件包装成 AgentHub SDK runtime 期望的 provider 接口，
// 负责：invoke(params, ctx) → {runAccountCall 产出的事件流}、listModels、账号凭据读写、管理层钩子。
// ctx.pool: AgentHub 的号池 grant（脚本宿主用 storage.private 私有 KV，与 pool.forward-scoped 物理隔离）。
// 事件形状已由 bridge.cjs 通过 validateEvent；此文件仅转发、补全元字段（seq/invocationId/generation）。
const { PluginRuntime } = require("./plugin-runtime.cjs");
const { runAccountCall } = require("./bridge.cjs");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function abortError() { const e = new Error("Invocation cancelled"); e.name = "AbortError"; throw e; }
function validStoreChannel(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(value)
    && !["__proto__", "prototype", "constructor"].includes(value.toLowerCase());
}
function validStoreKey(key) {
  return typeof key === "string" && key.length > 0 && key.length <= 512
    && !/[\x00-\x1f\x7f]/.test(key)
    && !["__proto__", "prototype", "constructor"].includes(key.toLowerCase());
}
function cloneValue(value, field = "脚本凭据") {
  try {
    if (value === null) return null;
    if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
    return JSON.parse(JSON.stringify(value));
  } catch {
    throw new Error(field + "必须是可序列化对象");
  }
}
function serializeStoreValue(value) {
  if (value === undefined || typeof value === "function" || typeof value === "symbol")
    throw new Error("脚本私有存储值无效");
  let text;
  if (typeof value === "string") text = value;
  else {
    try { text = JSON.stringify(value); } catch { throw new Error("脚本私有存储值无法序列化"); }
  }
  if (typeof text !== "string") throw new Error("脚本私有存储值无法序列化");
  if (Buffer.byteLength(text, "utf8") > 256 * 1024) throw new Error("脚本私有存储单项超过 256 KiB");
  return text;
}

// ---- 加密私有存储：密钥由 AgentHub safeStorage 封装，凭据使用 AES-256-GCM ----
class PersistentStore {
  constructor({ dataDir, name = "default", privateStoreKey, legacyChannel, multiChannel = false } = {}) {
    this.dataDir = dataDir; this.file = dataDir && path.join(dataDir, "script-auth", crypto.createHash("sha256").update(name).digest("hex").slice(0, 32) + ".json");
    this.legacyChannel = validStoreChannel(legacyChannel) ? legacyChannel : "";
    this.multiChannel = multiChannel === true;
    this.key = Buffer.from(privateStoreKey || process.env.AGENTHUB_PLUGIN_STORE_KEY || "", "base64");
    if (this.key.length !== 32) this.key = null;
    this._auth = null; this._accounts = Object.create(null); this._data = Object.create(null); this.loadError = null; this._revision = 0; this._lockChain = Promise.resolve();
    this._load();
  }
  _load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const stat = fs.lstatSync(this.file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Credential store is not a regular file");
      if (stat.size > 2 * 1024 * 1024) throw new Error("Credential store exceeds 2 MiB");
      if (!this.key) throw new Error("AgentHub OS-backed credential key unavailable");
      const envelope = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (envelope.version !== 1) throw new Error("Unsupported credential store version");
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, Buffer.from(envelope.iv, "base64"));
      decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
      const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]).toString("utf8");
      const value = JSON.parse(plain);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid credential store payload");
      this._auth = value.auth && typeof value.auth === "object" && !Array.isArray(value.auth) ? value.auth : null;
      this._accounts = Object.create(null);
      if (value.accounts && typeof value.accounts === "object" && !Array.isArray(value.accounts)) {
        for (const [channel, auth] of Object.entries(value.accounts)) {
          if (validStoreChannel(channel) && (!auth || (typeof auth === "object" && !Array.isArray(auth)))) this._accounts[channel] = auth;
        }
      }
      this._data = Object.create(null);
      if (value.data && typeof value.data === "object" && !Array.isArray(value.data)) {
        let count = 0;
        for (const [key, entry] of Object.entries(value.data)) {
          if (++count > 4096) break;
          if (validStoreKey(key) && typeof entry === "string" && Buffer.byteLength(entry, "utf8") <= 256 * 1024) {
            Object.defineProperty(this._data, key, { value: entry, enumerable: true, configurable: true, writable: true });
          }
        }
      }
    } catch (error) { this.loadError = error; }
  }
  _save() {
    if (!this.file) return;
    if (this.loadError) throw new Error("已有脚本凭据无法解密，已拒绝覆盖：" + this.loadError.message);
    if (!this.key) throw new Error("系统安全存储不可用，脚本凭据未保存");
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const plain = Buffer.from(JSON.stringify({ auth: this._auth, accounts: this._accounts, data: this._data }), "utf8");
    if (plain.length > 1024 * 1024) throw new Error("脚本私有存储超过 1 MiB 上限");
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const envelope = JSON.stringify({ version: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: encrypted.toString("base64") });
    const tmp = this.file + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
    try { fs.writeFileSync(tmp, envelope, { encoding: "utf8", mode: 0o600, flag: "wx" }); fs.renameSync(tmp, this.file); }
    finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
    try { fs.chmodSync(this.file, 0o600); } catch {}
  }
  get() {
    if (this.loadError) return Promise.reject(new Error("脚本凭据无法解密：" + this.loadError.message));
    if (this.multiChannel) return Promise.resolve(null);
    return Promise.resolve(this._auth ? JSON.parse(JSON.stringify(this._auth)) : null);
  }
  getForChannel(channel) {
    if (this.loadError) return Promise.reject(new Error("脚本凭据无法解密：" + this.loadError.message));
    const key = validStoreChannel(channel) ? channel : "";
    if (key && Object.hasOwn(this._accounts, key)) return Promise.resolve(this._accounts[key] ? JSON.parse(JSON.stringify(this._accounts[key])) : null);
    if (key && key !== this.legacyChannel) return Promise.resolve(null);
    if (key && Object.keys(this._accounts).length) return Promise.resolve(null);
    if (key && this.multiChannel && this._auth) return Promise.resolve(JSON.parse(JSON.stringify(this._auth)));
    return this.get();
  }
  set(value) {
    const previous = this._auth;
    try { this._auth = value ? cloneValue(value) : null; } catch (error) { return Promise.reject(error); }
    try { this._save(); this._revision++; return Promise.resolve(); }
    catch (error) { this._auth = previous; return Promise.reject(error); }
  }
  setForChannel(channel, value) {
    if (!validStoreChannel(channel)) {
      if (this.multiChannel) return Promise.reject(new Error("脚本凭据渠道标识无效"));
      return this.set(value);
    }
    const previousAuth = this._auth;
    const hadPrevious = Object.hasOwn(this._accounts, channel);
    const previousAccount = this._accounts[channel];
    try {
      const next = value ? cloneValue(value) : null;
      this._accounts[channel] = next;
      if (next) this._auth = cloneValue(next);
      else {
        const fallback = Object.values(this._accounts).find(account => account && typeof account === "object");
        this._auth = fallback ? cloneValue(fallback) : null;
      }
      this._save();
      this._revision++;
      return Promise.resolve();
    } catch (error) {
      this._auth = previousAuth;
      if (hadPrevious) this._accounts[channel] = previousAccount;
      else delete this._accounts[channel];
      return Promise.reject(error);
    }
  }
  remove() {
    const previousAuth = this._auth;
    const previousAccounts = this._accounts;
    this._accounts = Object.create(null);
    const pending = this.set(null);
    return pending.catch(error => { this._auth = previousAuth; this._accounts = previousAccounts; throw error; });
  }
  removeForChannel(channel) { return this.setForChannel(channel, null); }
  lock(_provider, fn) {
    if (typeof fn !== "function") return Promise.resolve(undefined);
    const task = this._lockChain.then(async () => {
      const current = await this.get(); const before = JSON.stringify(current); const revision = this._revision;
      const result = await fn(current);
      if (this._revision === revision) {
        const mutated = JSON.stringify(current);
        if (mutated !== before) await this.set(current);
        else if (result !== undefined && JSON.stringify(result) !== before) await this.set(result);
      }
      return result;
    });
    this._lockChain = task.then(() => undefined, () => undefined);
    return task;
  }
  lockForChannel(channel, _provider, fn) {
    if (typeof fn !== "function") return Promise.resolve(undefined);
    const task = this._lockChain.then(async () => {
      const current = await this.getForChannel(channel); const before = JSON.stringify(current); const revision = this._revision;
      const result = await fn(current);
      if (this._revision === revision) {
        const mutated = JSON.stringify(current);
        if (mutated !== before) await this.setForChannel(channel, current);
        else if (result !== undefined && JSON.stringify(result) !== before) await this.setForChannel(channel, result);
      }
      return result;
    });
    this._lockChain = task.then(() => undefined, () => undefined);
    return task;
  }
  // KV 扩展（插件 loader 可选；store.get/set/list 数据随凭据文件加密保存）
  getItem(k) {
    if (this.loadError) throw new Error("脚本私有存储无法解密：" + this.loadError.message);
    if (!validStoreKey(k)) throw new Error("脚本私有存储键无效");
    return Object.hasOwn(this._data, k) ? this._data[k] : undefined;
  }
  setItem(k, v) {
    if (this.loadError) throw new Error("已有脚本凭据无法解密，已拒绝覆盖：" + this.loadError.message);
    if (!validStoreKey(k)) throw new Error("脚本私有存储键无效");
    const value = serializeStoreValue(v);
    const hadValue = Object.hasOwn(this._data, k); const previous = this._data[k];
    if (!hadValue && Object.keys(this._data).length >= 256) throw new Error("脚本私有存储键数量已达上限");
    Object.defineProperty(this._data, k, { value, enumerable: true, configurable: true, writable: true });
    try { this._save(); this._revision++; } catch (error) {
      if (hadValue) this._data[k] = previous; else delete this._data[k];
      throw error;
    }
  }
  removeItem(k) {
    if (this.loadError) throw new Error("已有脚本凭据无法解密，已拒绝覆盖：" + this.loadError.message);
    if (!validStoreKey(k)) throw new Error("脚本私有存储键无效");
    if (!Object.hasOwn(this._data, k)) return;
    const previous = this._data[k];
    delete this._data[k];
    try { this._save(); this._revision++; } catch (error) { this._data[k] = previous; throw error; }
  }
  keys() { return Object.keys(this._data); }
}

class InMemoryStore {
  constructor({ multiChannel = false, legacyChannel } = {}) { this._auth = null; this._accounts = Object.create(null); this._data = Object.create(null); this.multiChannel = multiChannel === true; this.legacyChannel = validStoreChannel(legacyChannel) ? legacyChannel : ""; }
  get() { return Promise.resolve(this.multiChannel ? null : this._auth && JSON.parse(JSON.stringify(this._auth))); }
  set(value) { this._auth = value ? JSON.parse(JSON.stringify(value)) : null; return Promise.resolve(); }
  getForChannel(channel) { if (validStoreChannel(channel) && Object.hasOwn(this._accounts, channel)) return Promise.resolve(this._accounts[channel] ? JSON.parse(JSON.stringify(this._accounts[channel])) : null); if (validStoreChannel(channel) && channel !== this.legacyChannel) return Promise.resolve(null); if (validStoreChannel(channel) && Object.keys(this._accounts).length) return Promise.resolve(null); return this.get(); }
  setForChannel(channel, value) {
    if (!validStoreChannel(channel)) {
      if (this.multiChannel) return Promise.reject(new Error("脚本凭据渠道标识无效"));
      return this.set(value);
    }
    this._accounts[channel] = value ? JSON.parse(JSON.stringify(value)) : null;
    if (value) this._auth = JSON.parse(JSON.stringify(value));
    else {
      const fallback = Object.values(this._accounts).find(account => account && typeof account === "object");
      this._auth = fallback ? JSON.parse(JSON.stringify(fallback)) : null;
    }
    return Promise.resolve();
  }
  remove() { this._auth = null; this._accounts = Object.create(null); return Promise.resolve(); }
  removeForChannel(channel) { return this.setForChannel(channel, null); }
  lock(_path, fn) { return Promise.resolve().then(() => fn(this._auth)); }
  lockForChannel(channel, _path, fn) {
    return Promise.resolve().then(async () => {
      const current = await this.getForChannel(channel); const before = JSON.stringify(current); const result = await fn(current);
      if (JSON.stringify(current) !== before) await this.setForChannel(channel, current);
      else if (result !== undefined && JSON.stringify(result) !== before) await this.setForChannel(channel, result);
      return result;
    });
  }
  getItem(key) {
    if (!validStoreKey(key)) throw new Error("脚本私有存储键无效");
    return Object.prototype.hasOwnProperty.call(this._data, key) ? this._data[key] : undefined;
  }
  setItem(key, value) {
    if (!validStoreKey(key)) throw new Error("脚本私有存储键无效");
    const text = serializeStoreValue(value);
    if (!Object.prototype.hasOwnProperty.call(this._data, key) && Object.keys(this._data).length >= 256)
      throw new Error("脚本私有存储键数量已达上限");
    Object.defineProperty(this._data, key, { value: text, enumerable: true, configurable: true, writable: true });
  }
  removeItem(key) {
    if (!validStoreKey(key)) throw new Error("脚本私有存储键无效");
    delete this._data[key];
  }
  keys() { return Object.keys(this._data); }
}

// ---- 创建 AgentHub provider（一个 OpenCode/Magpie 插件对应一个或多个 provider） ----
function makeAgentHubProvider({ pluginDir, pluginName, options, channels, log, maxConcurrent, dataDir, privateStoreKey }) {
  if (!Array.isArray(channels) || channels.length === 0) throw new Error("At least one channel required for plugin provider");
  // 多渠道路径仍优先读取 accounts 分渠道凭据；保留首个声明渠道作为旧版单渠道 _auth 的迁移回落，
  // 避免配置里新增/停用其它渠道后，升级前保存的单渠道凭据突然不可见。
  const runtime = new PluginRuntime({ pkgDir: pluginDir, name: pluginName, options, store: new PersistentStore({ dataDir, name: pluginName, privateStoreKey, legacyChannel: channels[0], multiChannel: channels.length > 1 }), dataDir, log });
  // init() 必须在任何 ensureLoader/listModels 之前 await 一次（动态 import 入口）。
  let initPromise = null;
  const ensureInit = () => { if (!initPromise) initPromise = runtime.init(); return initPromise; };
  const loaderPromises = new Map();
  const ensureLoader = channel => {
    if (!loaderPromises.has(channel)) {
      const pending = ensureInit().then(() => runtime.ensureLoader(channel));
      loaderPromises.set(channel, pending);
      pending.finally(() => { if (loaderPromises.get(channel) === pending) loaderPromises.delete(channel); }).catch(() => {});
    }
    return loaderPromises.get(channel);
  };
  const modelsCache = new Map();
  const modelsExpiry = new Map();
  const refreshModels = channel => {
    const pending = ensureInit().then(() => runtime.listModels(channel));
    modelsCache.set(channel, pending); modelsExpiry.set(channel, Date.now() + 3600000);
    pending.catch(() => {
      // Do not pin a transient auth/network failure in the one-hour catalog
      // cache; the next invocation or refresh can retry after the account is
      // repaired.
      if (modelsCache.get(channel) === pending) {
        modelsCache.delete(channel);
        modelsExpiry.delete(channel);
      }
    });
    return pending;
  };
  const modelForInvocation = async (channel, params, ctx) => {
    if (ctx?.model && typeof ctx.model === "object") return { ...ctx.model };
    const requested = String(params?.model || "");
    let list = modelsCache.get(channel);
    if (!list || Date.now() >= (modelsExpiry.get(channel) || 0)) {
      // Model level npm/apiId/protocol is needed for mixed transports. Populate
      // the cache lazily when an invocation arrives before the catalog screen.
      list = refreshModels(channel);
    }
    try {
      const models = await list;
      const match = (Array.isArray(models) ? models : []).find(model => model
        && (String(model.id || "") === requested || String(model.apiId || "") === requested));
      if (match) return { ...match, id: match.id || requested, apiId: match.apiId || match.id || requested };
    } catch { /* invocation falls back to the requested model id below */ }
    return { id: requested, apiId: requested };
  };
  const active = new Set(); // invocationId 计数
  const invalidateModels = channel => { if (channel) { modelsCache.delete(channel); modelsExpiry.delete(channel); } };
  const provider = {
    id: "opencode-" + pluginName.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase(),
    channels,
    initialize: async () => { await ensureInit(); await runtime.ensureConfigured(); return { id: runtime.providerId(), channels }; },
    invoke: async function* (params, ctx) {
      if (ctx.signal.aborted) return;
      if (active.size >= (maxConcurrent || 8)) {
        yield { type: "error", error: { code: "RATE", message: "脚本插件并发请求已达上限", category: "rate", scope: "service", replay: "safe", retryable: true }, invocationId: ctx.invocationId, generation: ctx.generation, seq: 1 };
        return;
      }
      const channel = params?.channel || channels[0];
      // 并发名额必须在第一个 await 之前占住：放在 modelForInvocation 之后的话，
      // 同时到达的多个调用会在 await 期间都通过上限检查，并发上限形同虚设。
      const invocationId = ctx.invocationId || "inv-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
      active.add(invocationId);
      let loaded, seq = 0;
      try {
        let model;
        try { model = await modelForInvocation(channel, params, ctx); }
        catch { model = { id: String(params?.model || ""), apiId: String(params?.model || "") }; }
        try {
          loaded = await ensureLoader(channel);
          const hookHeaders = await runtime.chatHeaders(channel, model);
          if (Object.keys(hookHeaders).length) loaded = { ...loaded, headers: { ...(loaded.headers || {}), ...hookHeaders } };
        } catch (e) {
          if (ctx.signal.aborted) return;
          // 加载器失败同样走 error 事件：RPC 异常会把具体原因替换成宿主通用文案。
          const err = e && e.forwardError && typeof e.forwardError === "object" ? e.forwardError : {
            code: typeof e?.code === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(e.code) ? e.code : "LOADER_FAILED",
            message: "插件加载器初始化失败：" + String(e?.message || "未知错误").slice(0, 300),
            category: "upstream", scope: "service", replay: "unknown",
          };
          seq++;
          yield { type: "error", error: err, invocationId: ctx.invocationId, generation: ctx.generation, seq };
          return;
        }
        try {
          const generator = runAccountCall({ loader: loaded, model, input: params.input, signal: ctx.signal });
          for await (const ev of generator) {
            if (ctx.signal.aborted) return;
            seq++;
            yield { ...ev, invocationId: ctx.invocationId, generation: ctx.generation, seq };
            if (ctx.signal.aborted) return;
          }
        } catch (e) {
          if (ctx.signal.aborted) { /* 取消由宿主取消链处理，不产生错误事件 */ }
          else if (e && e.forwardError && typeof e.forwardError === "object") {
            // 插件声明的 forwardError 必须走 error 事件通道：RPC 异常帧会丢失
            // forwardError 字段，宿主只能退化成笼统的 UPSTREAM_FAILED，丢掉真实错误。
            seq++;
            yield { type: "error", error: e.forwardError, invocationId: ctx.invocationId, generation: ctx.generation, seq };
          } else {
            const category = ["auth", "rate", "quota", "account", "model", "network", "upstream", "cancelled", "protocol"].includes(e?.category) ? e.category : "upstream";
            const scope = ["invocation", "account", "account-model", "service"].includes(e?.scope) ? e.scope : "invocation";
            const replay = ["safe", "unsafe", "unknown"].includes(e?.replay) ? e.replay : "unknown";
            const status = Number.isInteger(e?.status) && e.status >= 400 && e.status <= 599 ? e.status : undefined;
            const retryable = typeof e?.retryable === "boolean" ? e.retryable : undefined;
            const retryAfterMs = Number.isInteger(e?.retryAfterMs) && e.retryAfterMs >= 0 && e.retryAfterMs <= 86400000 ? e.retryAfterMs : undefined;
            seq++;
            yield { type: "error", error: {
              code: typeof e?.code === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(e.code) ? e.code : "UPSTREAM_FAILED",
              message: String(e?.message || "Unknown plugin error").slice(0, 1024), category, scope, replay,
              ...(status !== undefined ? { status } : {}), ...(retryable !== undefined ? { retryable } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            }, invocationId: ctx.invocationId, generation: ctx.generation, seq };
          }
        }
      } finally {
        active.delete(invocationId);
      }
    },
    listModels: async params => {
      const channel = params?.channel || channels[0];
      // 主仓「刷新模型目录」以 force:true 传入：必须绕开 1 小时缓存真正重新拉取，
      // 否则脚本渠道登录/配置变化后模型清单一直停留在旧缓存。
      if (params?.force === true) { modelsCache.delete(channel); modelsExpiry.delete(channel); }
      let list = modelsCache.get(channel);
      if (!list || Date.now() >= (modelsExpiry.get(channel) || 0)) list = refreshModels(channel);
      const raw = await list;
      // 插件返回值不可信：过滤掉没有合法 id 的条目（id 必须是 1..160 的非空字符串），
      // 否则带 null/非字符串 id 的条目会在宿主目录校验（protocol.identifier）处整批拒绝。
      return (Array.isArray(raw) ? raw : []).filter(m => m && typeof m === "object" && typeof m.id === "string" && m.id.length > 0 && m.id.length <= 160 && !/[\x00-\x1f]/.test(m.id)).map(m => {
        const context = Number.isFinite(m.context) && m.context > 0 ? Math.min(100_000_000, Math.floor(m.context)) : undefined;
        const output = Number.isFinite(m.output) && m.output > 0 ? Math.min(100_000_000, Math.floor(m.output)) : undefined;
        return {
          id: m.id, ...(typeof m.apiId === "string" ? { apiId: m.apiId } : {}), ...(typeof m.name === "string" ? { name: m.name } : {}),
          // AgentHub catalog canonical fields (contextLength/maxOutputTokens/capabilities).
          // 只输出有值字段：同进程直接调用时 jsonValue 会拒绝带 undefined 属性的对象。
          ...(context !== undefined ? { context, contextLength: context } : {}),
          ...(output !== undefined ? { output, maxOutputTokens: output } : {}),
          capabilities: { tools: m.toolCall === true, reasoning: m.reasoning === true },
          ...(typeof m.toolCall === "boolean" ? { toolCall: m.toolCall } : {}),
          ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
          ...(typeof m.free === "boolean" ? { free: m.free } : {}),
          ...(m.rate !== undefined ? { rate: m.rate } : {}),
          ...(typeof m.status === "string" ? { status: m.status } : {}),
          ...(typeof m.npm === "string" ? { npm: m.npm } : {}),
          ...(typeof m.providerApi === "string" ? { providerApi: m.providerApi } : {}),
          ...(m.protocol ? { protocol: m.protocol } : {}), ...(m.responses ? { responses: true } : {}),
        };
      });
    },
    // 管理层钩子（provider-protocol.cjs MANAGEMENT_HOOKS）
    refreshModels: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      modelsCache.delete(channel); modelsExpiry.delete(channel);
      const models = await runtime.listModels(channel);
      modelsCache.set(channel, Promise.resolve(models)); modelsExpiry.set(channel, Date.now() + 3600000);
      return { models: models.map(m => ({ id: m.id, name: m.name })) };
    },
    queryUsage: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      try {
        const u = await runtime.usage(channel);
        if (u.supported === false) return { supported: false };
        const { supported: _supported, ...view } = u;
        return { ...view, windows: Array.isArray(view.windows) ? view.windows : [], ...(view.plan !== undefined ? { plan: view.plan } : {}) };
      }
      catch (e) { throw Object.assign(new Error("Usage query failed: " + e.message), { code: "UPSTREAM_FAILED", category: "upstream", scope: "invocation", replay: "safe" }); }
    },
    checkin: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      try { const r = await runtime.checkin(channel); return r.supported ? r.result : { supported: false }; }
      catch (e) { throw Object.assign(new Error("Check-in failed: " + e.message), { code: "UPSTREAM_FAILED", category: "upstream", scope: "invocation", replay: "safe" }); }
    },
    claim: async ({ channel, payload }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      const r = await runtime.claim(payload, channel); return r.supported ? r.result : { supported: false };
    },
    claimStatus: async ({ channel, payload }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      const r = await runtime.claimStatus(payload, channel); return r.supported ? r.result : { supported: false };
    },
    loginStart: async ({ channel, payload }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      await runtime.ensureConfigured();
      const methods = runtime.methods(channel);
      if (!methods.length) return { supported: false, message: "Plugin has no auth.methods" };
      if (payload?.describeFields === true) return { fields: runtime.loginFields({ channel, methodId: payload.methodId, inputs: payload.inputs || {} }) };
      if (!payload || !payload.start) return { methods };
      const result = await runtime.loginStart({ channel, methodId: payload.methodId, inputs: payload.inputs || {} });
      if (result?.done === true || result?.authenticated === true) invalidateModels(channel);
      return result;
    },
    loginPoll: async ({ channel, payload }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      const result = await runtime.loginPoll(payload || {});
      if (result?.done === true) invalidateModels(channel);
      return result;
    },
    loginCancel: async ({ channel, payload }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); return runtime.loginCancel(payload || {}); },
    accountView: async ({ channel }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); const auth = await runtime.getAuth(channel); return { view: { type: auth && auth.type || "unknown", label: "Plugin account" } }; },
    accountIdentity: async ({ channel }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); const auth = await runtime.getAuth(channel); return { identity: auth && auth.email || auth && auth.id || null }; },
    accountNormalize: async ({ channel }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); const auth = await runtime.getAuth(channel); if (!auth) return { valid: false }; return { valid: true, normalized: auth }; },
    adminAction: async ({ channel, payload }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      if (payload && payload.action === "auth.methods") { await runtime.ensureConfigured(); return { methods: runtime.methods(channel) }; }
      throw Object.assign(new Error("Unknown admin action"), { code: "MODEL" });
    },
  };
  return provider;
}

module.exports = { PersistentStore, InMemoryStore, makeAgentHubProvider };

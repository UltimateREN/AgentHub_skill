"use strict";
// AgentHub provider 桥接适配器（plugin-provider.cjs）。
// 把已加载的 OpenCode/Magpie 插件包装成 AgentHub SDK runtime 期望的 provider 接口，
// 负责：invoke(params, ctx) → {runAccountCall 产出的事件流}、listModels、账号凭据读写、管理层钩子。
// ctx.pool: AgentHub 的号池 grant（脚本宿主用 storage.private 私有 KV，与 pool.forward-scoped 物理隔离）。
// 事件形状已由 bridge.cjs 通过 validateEvent；此文件仅转发、补全元字段（seq/invocationId/generation）。
const { PluginRuntime } = require("./plugin-runtime.cjs");
const { runAccountCall } = require("./bridge.cjs");

function abortError() { const e = new Error("Invocation cancelled"); e.name = "AbortError"; throw e; }

// ---- 内存存储（脚本插件登录态 / KV；无持久化；宿主侧可接 DPAPI） ----
class InMemoryStore {
  constructor() { this._auth = {}; this._data = {}; }
  get() { return Promise.resolve(this._auth); }
  set(value) { this._auth = value ? JSON.parse(JSON.stringify(value)) : null; return Promise.resolve(); }
  remove() { this._auth = null; return Promise.resolve(); }
  lock(_p, fn) { return Promise.resolve().then(() => fn(this._auth)); }
  // KV 扩展（插件 loader 可选；Agent2API store.get/set/list/ledger_*）
  getItem(k) { return this._data[k]; }
  setItem(k, v) { this._data[k] = typeof v === "string" ? v : JSON.stringify(v); }
  removeItem(k) { delete this._data[k]; }
  keys() { return Object.keys(this._data); }
}

// ---- 创建 AgentHub provider（一个 OpenCode/Magpie 插件对应一个或多个 provider） ----
function makeAgentHubProvider({ pluginDir, pluginName, options, channels, log, maxConcurrent }) {
  if (!Array.isArray(channels) || channels.length === 0) throw new Error("At least one channel required for plugin provider");
  const runtime = new PluginRuntime({ pkgDir: pluginDir, name: pluginName, options, store: new InMemoryStore(), log });
  // init() 必须在任何 ensureLoader/listModels 之前 await 一次（动态 import 入口）。
  let initPromise = null;
  const ensureInit = () => { if (!initPromise) initPromise = runtime.init(); return initPromise; };
  let loaderPromise = null;
  const ensureLoader = () => { if (!loaderPromise) loaderPromise = ensureInit().then(() => runtime.ensureLoader()).then(r => { loaderPromise = null; return r; }).catch(e => { loaderPromise = null; throw e; }); return loaderPromise; };
  let modelsCache = null;
  let modelsExpiry = 0;
  const refreshModels = () => { modelsCache = ensureInit().then(() => runtime.listModels()); modelsExpiry = Date.now() + 3600000; return modelsCache; };
  const active = new Set(); // invocationId 计数
  const provider = {
    id: "opencode-" + pluginName.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase(),
    channels,
    invoke: async function* (params, ctx) {
      if (ctx.signal.aborted) return;
      if (active.size >= (maxConcurrent || 8)) throw Object.assign(new Error("Plugin max concurrency reached"), { code: "RATE" });
      const model = ctx.model || (modelsCache && modelsCache.find(m => m.id === params.model)) || { id: params.model, apiId: params.model };
      const invocationId = ctx.invocationId || "inv-" + Date.now();
      active.add(invocationId);
      let loaded, seq = 0;
      try {
        loaded = await ensureLoader();
      } catch (e) {
        active.delete(invocationId);
        if (ctx.signal.aborted) return;
        throw Object.assign(new Error("Plugin loader failed: " + e.message), { code: "UPSTREAM_FAILED", category: "upstream", scope: "service", replay: "unknown" });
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
        if (!ctx.signal.aborted && e && e.forwardError) throw e;
        else if (!ctx.signal.aborted) {
          seq++;
          yield { type: "error", error: { code: e.code || "UPSTREAM_FAILED", message: String(e.message || "Unknown plugin error"), category: e.category || "upstream", scope: e.scope || "invocation", replay: e.replay || "unknown", status: e.status, retryable: e.retryable, retryAfterMs: e.retryAfterMs }, invocationId: ctx.invocationId, generation: ctx.generation, seq };
        }
      } finally {
        active.delete(invocationId);
      }
    },
    listModels: async () => {
      if (modelsCache && Date.now() < modelsExpiry) return modelsCache;
      const list = await (modelsCache || refreshModels());
      return (await list).map(m => ({ id: m.id, name: m.name, context: m.context, output: m.output, toolCall: m.toolCall, reasoning: m.reasoning, free: m.free, rate: m.rate, status: m.status }));
    },
    // 管理层钩子（provider-protocol.cjs MANAGEMENT_HOOKS）
    refreshModels: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      const models = await runtime.listModels();
      return { models: models.map(m => ({ id: m.id, name: m.name })) };
    },
    queryUsage: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      try { const u = await runtime.usage(); return { windows: u.windows || [], plan: u.plan }; }
      catch (e) { throw Object.assign(new Error("Usage query failed: " + e.message), { code: "UPSTREAM_FAILED", category: "upstream", scope: "invocation", replay: "safe" }); }
    },
    checkin: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      try { const r = await runtime.usage(); return { ok: true }; } // 简化：插件 checkin 钩子由 runtime 提供；此处先 stub
      catch (e) { throw Object.assign(new Error("Check-in failed: " + e.message), { code: "UPSTREAM_FAILED", category: "upstream", scope: "invocation", replay: "safe" }); }
    },
    claim: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      throw Object.assign(new Error("Claim not supported by OpenCode plugin"), { code: "MODEL", category: "model", scope: "service", replay: "safe" });
    },
    claimStatus: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      return { available: false };
    },
    loginStart: async ({ channel }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      const methods = runtime.methods();
      if (!methods.length) throw Object.assign(new Error("Plugin has no auth.methods"), { code: "MODEL" });
      return { methods: methods.map(m => ({ type: m.type, label: m.label })) };
    },
    loginPoll: async ({ channel }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); return { done: false, message: "Use provider's login flow (plugin auth.loader fetch + client.auth.set)" }; },
    loginCancel: async ({ channel }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); return { cancelled: true }; },
    accountView: async ({ channel }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); const auth = await runtime.store.get(); return { view: { type: auth && auth.type || "unknown", label: "Plugin account" } }; },
    accountIdentity: async ({ channel }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); const auth = await runtime.store.get(); return { identity: auth && auth.email || auth && auth.id || null }; },
    accountNormalize: async ({ channel }) => { if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" }); const auth = await runtime.store.get(); if (!auth) return { valid: false }; return { valid: true, normalized: auth }; },
    adminAction: async ({ channel, payload }) => {
      if (!channels.includes(channel)) throw Object.assign(new Error("Unknown channel"), { code: "MODEL" });
      if (payload && payload.action === "auth.methods") return { methods: runtime.methods() };
      throw Object.assign(new Error("Unknown admin action"), { code: "MODEL" });
    },
  };
  return provider;
}

module.exports = { InMemoryStore, makeAgentHubProvider };

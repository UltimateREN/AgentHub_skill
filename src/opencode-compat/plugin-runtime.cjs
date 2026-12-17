"use strict";
// 最小 OpenCode / Magpie provider 插件运行时（CommonJS，Node 18+ 运行；本机可 --check）。
// 职责：加载为 magpie/OpenCode 写的 provider 插件（入口 async(input,options)=>hooks），
// 注入 client/$/magpie，调度 config/auth/provider/chat.headers 钩子，产出
// { methods, loader(getAuth)->{baseURL,fetch}, models, usage, refresh } 供 bridge.cjs 组装上游调用。
//
// 入口若是纯 JS，用 dynamic import() 直接加载；若是 .ts，需 Node --experimental-strip-types
// （≥22.6）或预编译，属可选后置能力，这里对取不到函数给出可操作错误而非静默失败。
// 不用 import.meta / 顶层 await / 命名 import，保证本机 Node16 的 `node --check` 可验证。
const { pathToFileURL } = require("node:url");
const fs = require("node:fs");
const path = require("node:path");

const IDENT = /^[a-zA-Z0-9_-]{1,160}$/;
const MAX_ENTRIES = 256;
const EXT = /\.(mjs|cjs|js|ts|mts|cts|tsx|jsx)$/;

function fail(message, code) { const e = new Error(message); e.code = code || "plugin_load"; throw e; }

// 解析插件入口：优先 server 侧（exports["./server"] → main → exports["."] → 兜底文件名）。
function resolveEntryRoot(pkgDir, pkgJson) {
  const exp = pkgJson.exports;
  const tryFile = (...cands) => {
    for (const c of cands) {
      if (typeof c !== "string") continue;
      const p = path.join(pkgDir, c.replace(/^\.?\//, ""));
      if (EXT.test(p) && fs.existsSync(p)) return p;
    }
    return null;
  };
  if (exp && typeof exp === "object") {
    const srv = exp["./server"];
    const a = tryFile(srv, srv && srv.import, srv && srv.require, srv && srv.default); if (a) return a;
    const dot = exp["."];
    const b = tryFile(dot, dot && dot.import, dot && dot.require, dot && dot.default); if (b) return b;
  } else if (typeof exp === "string") {
    const c = tryFile(exp); if (c) return c;
  }
  const byMain = tryFile(pkgJson.main); if (byMain) return byMain;
  return tryFile("server.mjs", "server.js", "server.cjs", "index.mjs", "index.js", "index.cjs");
}

// ---- v2: OpenCode plugin shape with Plugin.define({ id, setup }) ----
// 大量 Magpie / OpenCode 官方插件用 v2（@opencode/plugin 的 Plugin.define）。
// 本最小实现覆盖 provider 与 auth.method 的声明，并合成 loader（返回 {baseURL,apiKey} 供 bridge 发请求）。
// 不实现完整上下文链（session/tool/permission/event/command，634 行的大头）——那些是高级扩展，provider+auth 是 90% 用例。

function isV2Definition(value) {
  return value && typeof value === "object" && typeof value.id === "string" && value.id.trim() && typeof value.setup === "function";
}

// 从 module 收集所有 v2 defs（default + named exports）。
function extractV2Definitions(mod) {
  const found = []; const seen = new Set();
  const add = (item) => { if (isV2Definition(item) && !seen.has(item)) { seen.add(item); found.push(item); } };
  add(mod && mod.default);
  for (const value of Object.values(mod || {})) add(value);
  return found;
}

// 合成 v2 的 setup 上下文（捕获 provider + auth.method 注册）。
function buildV2Context() {
  const state = { providers: new Map(), integrations: new Map() };
  const noopDomain = () => ({ hook: () => ({ dispose: async () => {} }) });
  return {
    state,
    ctx: {
      plugin: {
        provider: {
          register(id, p) { const prev = state.providers.get(id) || {}; state.providers.set(id, { ...prev, ...p }); },
          transform(cb) { /* no-op */ return { dispose: async () => {} }; },
        },
        auth: {
          register(providerID, methodOrEntry) {
            const arr = state.integrations.get(providerID)?.methods || [];
            const m = methodOrEntry && methodOrEntry.method ? methodOrEntry : methodOrEntry && methodOrEntry.authorize ? { method: { type: "oauth" }, authorize: methodOrEntry.authorize } : { method: { type: "api" } };
            arr.push(m);
            state.integrations.set(providerID, { ...(state.integrations.get(providerID) || {}), methods: arr });
          },
        },
      },
      config: noopDomain(), session: noopDomain(), tool: noopDomain(),
      permission: noopDomain(), event: noopDomain(), command: noopDomain(),
    },
  };
}

// 把 v2 provider state → { id, npm, baseURL, models[] } 归一（复用 normalizeModel 逻辑）。
function v2StateToProvider(id, prov, integration) {
  const npm = (prov.npm || (prov.pkg && prov.pkg.includes("anthropic") ? "@ai-sdk/anthropic" : prov.pkg && prov.pkg.includes("google") ? "@ai-sdk/google" : prov.pkg && (prov.pkg.includes("openai-compatible") || prov.pkg.includes("openai")) ? "@ai-sdk/openai-compatible" : "@ai-sdk/openai-compatible")) || "@ai-sdk/openai-compatible";
  const baseURL = prov.baseURL || prov.api || "";
  const rawModels = prov.models && typeof prov.models === "object" ? prov.models : {};
  const models = [];
  let n = 0;
  for (const [key, m] of Object.entries(rawModels)) {
    if (n++ >= MAX_ENTRIES) break;
    const mobj = m && typeof m === "object" ? m : {};
    // OpenCode v2: api:{id,url,npm}, limit:{context,output}, capabilities:{...}, ...
    const idm = mobj.id && typeof mobj.id === "string" ? mobj.id : key;
    models.push(normalizeModel(id, idm, mobj, npm, baseURL));
  }
  return { id, npm, baseURL, models };
}

// v2 setup 钩子包装：把 def 转成 hooks { config, auth, provider }，让 runConfig 与 v1 同路。
// 返回一个"插件函数" async(input,options)=>hooks。
async function invokeV2Definition(def) {
  const { state, ctx } = buildV2Context();
  let cleanups = [];
  try {
    const result = await def.setup(ctx);
    if (typeof result === "function") cleanups.push(result);
    else if (result && typeof result.dispose === "function") cleanups.push(() => result.dispose());
  } catch (e) { throw new Error("v2 setup failed: " + (e && e.message)); }

  // state.providers / state.integrations → 单 provider hooks（多 provider 暂取首条；v2 常单 provider）。
  const entries = [...state.providers.keys()];
  if (!entries.length) { return {}; /* 没注册 provider，当空 */ }
  const pid = entries[0];
  const prov = state.providers.get(pid) || {};
  const integration = state.integrations.get(pid) || { methods: [] };
  const provObj = v2StateToProvider(pid, prov, integration);

  // v2 auth.method → 转 v1 loader（返回 {baseURL, fetch: undefined} 由 bridge 补默认 fetch）
  const loader = async (getAuth) => {
    const auth = getAuth && await getAuth();
    const key = auth && (auth.type === "api" ? auth.key : auth.type === "oauth" ? (auth.access || auth.apiKey || auth.api_key) : undefined) || prov.apiKey || "";
    return { baseURL: provObj.baseURL, apiKey: key };
  };

  const methods = (integration.methods || []).map(m => ({ type: m.type || "api", label: m.label || "API Key" }));

  return {
    config: async (cfg) => { cfg.provider = cfg.provider || {}; cfg.provider[pid] = provObj; },
    auth: { provider: pid, methods, loader },
    provider: { id: pid, models: provObj.models },
  };
}

function collectPluginFunctions(mod, entryPath) {
  const fns = [];
  // v1 默认
  const push = (v) => { if (typeof v === "function") fns.push(v); };
  const exp = mod && mod.default;
  if (exp && typeof exp === "object" && typeof exp.server === "function") fns.push(exp.server);
  else push(exp);
  for (const key of Object.keys(mod || {})) {
    if (key === "default") continue;
    const v = mod[key];
    if (typeof v === "function") fns.push(v);
    else if (v && typeof v === "object" && typeof v.server === "function") fns.push(v.server);
  }
  // v2: { id, setup }
  const v2defs = extractV2Definitions(mod);
  for (const def of v2defs) {
    // 包成一个 async(input)=>hooks
    fns.push(async () => await invokeV2Definition(def));
  }
  if (fns.length === 0) fail("入口未导出任何 OpenCode 插件函数（期望 v1: async(input,options)=>hooks 或 v2: {id,setup}）：" + entryPath);
  return fns;
}

// 把对象里的字符串值中的 {env:NAME} 占位替换为 process.env[NAME]（缺失→空串）。
function expandEnv(obj) {
  if (typeof obj === "string") return obj.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n) => process.env[n] || "");
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    const out = {}; for (const [k, v] of Object.entries(obj)) out[k] = typeof v === "string" ? expandEnv(v) : v; return out;
  }
  return obj;
}

const PROVIDER_DEFAULTS = {
  "@ai-sdk/anthropic": "https://api.anthropic.com/v1",
  "@ai-sdk/openai": "https://api.openai.com/v1",
  "@ai-sdk/openai-compatible": "",
  "@ai-sdk/google": "https://generativelanguage.googleapis.com/v1beta",
};
function npmFor(cfgProvider) {
  if (!cfgProvider) return null;
  const npm = cfgProvider.npm || cfgProvider.sdk; if (npm) return npm;
  const api = (cfgProvider.api || cfgProvider.baseURL || "").toLowerCase();
  if (api.includes("anthropic.com")) return "@ai-sdk/anthropic";
  if (api.includes("generativelanguage")) return "@ai-sdk/google";
  if (api.includes("openai.com")) return "@ai-sdk/openai";
  return "@ai-sdk/openai-compatible";
}

function normalizeModel(pid, key, m, npm, baseURL) {
  const id = (m && typeof m === "object" && typeof m.id === "string" && m.id) ? m.id : key;
  return {
    id, apiId: id, name: (m && m.name) || id, npm, providerApi: baseURL,
    context: (m && m.limit && m.limit.context) || (m && m.context),
    output: (m && m.limit && m.limit.output) || (m && m.output),
    reasoning: !!(m && (m.reasoning || (m.capabilities && m.capabilities.reasoning))),
    toolCall: !!(m && (m.tool_call || m.toolCall || (m.capabilities && m.capabilities.toolcall))),
    rate: m && m.rate, free: m && m.free, status: m && m.status,
    variants: m && m.variants ? Object.keys(m.variants) : undefined,
  };
}

class PluginRuntime {
  constructor({ pkgDir, name, options, account, store, dataDir, log }) {
    if (!IDENT.test(name)) fail("插件名非法", "bad_name");
    Object.assign(this, { pkgDir, name, options: options || {}, account, store, dataDir, log: log || (() => {}) });
  }

  async init() {
    let pkgJson;
    try { pkgJson = JSON.parse(fs.readFileSync(path.join(this.pkgDir, "package.json"), "utf8")); }
    catch { fail("插件缺少可解析的 package.json"); }
    this.pkgJson = pkgJson;
    const entryPath = resolveEntryRoot(this.pkgDir, pkgJson);
    if (!entryPath) fail("未找到 OpenCode 插件入口（exports[\"./server\"] / main / server.* / index.*）");
    this.entryPath = entryPath;
    const mod = await import(pathToFileURL(entryPath).href).catch((e) => {
      if (/\bTS\b|typescript|strip-types|SyntaxError/.test(String(e && e.message)))
        fail("入口是 TypeScript，Node 需 --experimental-strip-types（≥22.6）或预编译为 JS：" + entryPath, "ts_entry");
      fail("import 入口失败：" + (e && e.message), "import_failed");
    });
    this.mod = mod;
    this.fns = collectPluginFunctions(mod, entryPath);
    return this;
  }

  buildInput() {
    const self = this;
    const log = (level, service, message) => { try { self.log(level, service, String(message)); } catch {} };
    const client = {
      auth: {
        get: async () => self.store && await self.store.get(),
        set: async (value) => { if (self.store) await self.store.set(expandEnv(value)); return { data: true }; },
        remove: async () => { if (self.store) await self.store.remove(); return { data: true }; },
        lock: async (_p, fn) => { const cur = self.store && await self.store.get(); return fn ? fn(cur) : undefined; },
      },
      config: { get: async () => self._mergedConfig || undefined },
      app: { log: async (x) => log("info", (x && x.service) || self.name, (x && x.message) || "") },
      tui: { showToast: async (x) => log("info", self.name, (x && x.title) || "") },
    };
    let $ = undefined; // 仅 Bun 有 $.；缺省 undefined，插件按 input.$.? 或不用即可。
    return {
      client, project: { id: "agenthub", worktree: self.dataDir },
      directory: self.dataDir, worktree: self.dataDir, serverUrl: "http://127.0.0.1", $,
      magpie: {
        option: (id, key) => !!(self.options && self.options[key]),
        options: () => (self.options || {}),
        account: () => self.account || "default",
        cardActions: false, checkinActionRequired: false,
      },
    };
  }

  _mergeAuth(a) { this._auth = Object.assign(this._auth || {}, a); }
  _mergeProvider(p) { this._provider = Object.assign(this._provider || {}, p); }

  async runConfig(input) {
    const cfg = { provider: {} };
    for (const fn of this.fns) {
      const hooks = await fn(input, this.options);
      if (!hooks || typeof hooks !== "object") continue;
      if (typeof hooks.config === "function") { const r = await hooks.config(cfg); if (r) Object.assign(cfg, r); }
      if (hooks.auth) this._mergeAuth(hooks.auth);
      if (hooks.provider) this._mergeProvider(hooks.provider);
      if (hooks["chat.headers"]) this._chatHeaders = hooks["chat.headers"];
    }
    this._mergedConfig = cfg; this._config = cfg;
    return cfg;
  }

  // provider id 解析（OpenCode 规范：顶层 default.id，或 auth/provider 子对象里的 id）。
  providerId() {
    if (this._auth && this._auth.provider && IDENT.test(this._auth.provider)) return this._auth.provider;
    if (this._provider && this._provider.id && IDENT.test(this._provider.id)) return this._provider.id;
    // 顶层 default{id,server}（真实插件常见：id 不在 auth 而在包层）
    const top = this.mod && this.mod.default;
    if (top && typeof top === "object" && "server" in top && typeof top.id === "string" && IDENT.test(top.id)) return top.id;
    if (this._auth && typeof this._auth.id === "string" && IDENT.test(this._auth.id)) return this._auth.id;
    if (this._provider && typeof this._provider.id === "string" && IDENT.test(this._provider.id)) return this._provider.id;
    return this.name;
  }

  methods() {
    const list = Array.isArray(this._auth && this._auth.methods) ? this._auth.methods : [];
    return list.map(m => ({ type: m.type, label: m.label || m.name || "", placeholder: m.placeholder, prompt: m.prompt }));
  }

  // loader(getAuth) -> { baseURL, fetch }
  async ensureLoader() {
    const input = this.buildInput();
    if (!this._config) await this.runConfig(input);
    const loader = this._auth && this._auth.loader;
    if (typeof loader !== "function") fail("插件无 auth.loader（无法发请求）", "no_loader");
    const pid = this.providerId();
    const cfgProvider = this._config && this._config.provider && this._config.provider[pid];
    const npm = npmFor(cfgProvider) || "@ai-sdk/openai-compatible";
    const out = await loader(async () => (this.store && await this.store.get()) || null);
    return {
      baseURL: (out && out.baseURL) || (cfgProvider && (cfgProvider.api || cfgProvider.baseURL)) || PROVIDER_DEFAULTS[npm] || "",
      fetch: out && typeof out.fetch === "function" ? out.fetch.bind(out) : undefined,
      npm,
    };
  }

  async usage() {
    const fn = this._auth && this._auth.usage; if (typeof fn !== "function") return { supported: false };
    const r = await fn(async () => (this.store && await this.store.get()) || null);
    return { supported: true, windows: (r && r.windows) || [], plan: r && r.plan };
  }

  async refresh() {
    const fn = this._auth && this._auth.refresh; if (typeof fn !== "function") return { supported: false };
    return await fn(async () => (this.store && await this.store.get()) || null);
  }

  async listModels() {
    const input = this.buildInput();
    if (!this._config) await this.runConfig(input);
    const pid = this.providerId();
    const cfgProvider = (this._config && this._config.provider && this._config.provider[pid]) || {};
    const npm = npmFor(cfgProvider) || "@ai-sdk/openai-compatible";
    const baseURL = cfgProvider.api || cfgProvider.baseURL || PROVIDER_DEFAULTS[npm] || "";
    let models = [];
    if (cfgProvider.models && typeof cfgProvider.models === "object") {
      let n = 0; for (const [key, m] of Object.entries(cfgProvider.models)) { if (n++ >= MAX_ENTRIES) break; models.push(normalizeModel(pid, key, m, npm, baseURL)); }
    }
    const modelsHook = this._provider && this._provider.models;
    if (typeof modelsHook === "function") {
      const auth = await (this.store ? this.store.get() : null);
      const res = await modelsHook({ id: pid, models: cfgProvider.models || {}, baseURL }, { auth: auth && auth.type ? auth : (auth ? { api: auth.api_key || auth.key } : undefined) });
      if (res && typeof res === "object") {
        const merged = []; let n = 0;
        for (const [key, m] of Object.entries(res)) { if (n++ >= MAX_ENTRIES) break; merged.push(normalizeModel(pid, key, m, npm, baseURL)); }
        if (merged.length) models = merged;
      }
    }
    this._models = models;
    return models;
  }
}

module.exports = { PluginRuntime, resolveEntryRoot, collectPluginFunctions, normalizeModel, PROVIDER_DEFAULTS };

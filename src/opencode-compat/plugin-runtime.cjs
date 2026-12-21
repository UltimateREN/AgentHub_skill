"use strict";
// OpenCode / Magpie provider 插件运行时（CommonJS；宿主要求 Node 22.6+）。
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
const { AsyncLocalStorage } = require("node:async_hooks");

const IDENT = /^[a-zA-Z0-9_-]{1,160}$/;
const MAX_ENTRIES = 256;
const LOGIN_SESSION_TTL_MS = 15 * 60 * 1000;
// Node's built-in type stripping does not transpile JSX/TSX.
const EXT = /\.(mjs|cjs|js|ts|mts|cts)$/;

function safeRuntimeName(name) {
  const safe = String(name || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 150);
  if (!safe) fail("插件名非法", "bad_name");
  return safe;
}

function fail(message, code) { const e = new Error(message); e.code = code || "plugin_load"; throw e; }

function entryTargets(value, depth = 0, budget = { remaining: 256 }) {
  if (depth > 8 || budget.remaining-- <= 0) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.slice(0, 32).flatMap(item => entryTargets(item, depth + 1, budget));
  if (!value || typeof value !== "object") return [];
  const preferred = ["import", "node", "default", "require", "bun"];
  const ordered = [
    ...preferred.filter(key => Object.hasOwn(value, key)),
    ...Object.keys(value).filter(key => !preferred.includes(key)).slice(0, 64),
  ];
  return ordered.flatMap(key => entryTargets(value[key], depth + 1, budget));
}

// 解析插件入口：优先 server 侧（exports["./server"] → exports["."] → main → 兜底文件名）。
function resolveEntryRoot(pkgDir, pkgJson) {
  const root = fs.realpathSync(pkgDir);
  const exp = pkgJson.exports;
  const tryFile = (...cands) => {
    for (const c of cands) {
      if (typeof c !== "string") continue;
      const candidate = path.resolve(root, c.replace(/^\.?\//, ""));
      if (!EXT.test(candidate)) continue;
      let file;
      try { file = fs.realpathSync(candidate); } catch { continue; }
      const relative = path.relative(root, file);
      if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) continue;
      try { if (fs.statSync(file).isFile()) return file; } catch {}
    }
    return null;
  };
  if (exp && typeof exp === "object" && !Array.isArray(exp)) {
    const subpathMap = Object.keys(exp).some(key => key.startsWith("."));
    const a = tryFile(...entryTargets(subpathMap ? exp["./server"] : undefined)); if (a) return a;
    const rootExport = subpathMap ? exp["."] : exp;
    const b = tryFile(...entryTargets(rootExport)); if (b) return b;
  } else if (Array.isArray(exp)) {
    const c = tryFile(...entryTargets(exp)); if (c) return c;
  } else if (typeof exp === "string") {
    const c = tryFile(exp); if (c) return c;
  }
  const byMain = tryFile(pkgJson.main); if (byMain) return byMain;
  return tryFile("server.mjs", "server.js", "server.cjs", "server.mts", "server.ts", "server.cts", "index.mjs", "index.js", "index.cjs", "index.mts", "index.ts", "index.cts");
}

function resolveLegacyEntry(pkgDir, pkgJson, currentEntry) {
  if (typeof pkgJson.main !== "string" || !pkgJson.main) return null;
  const root = fs.realpathSync(pkgDir);
  const candidate = path.resolve(root, pkgJson.main.replace(/^\.?\//, ""));
  if (!EXT.test(candidate)) return null;
  try {
    const file = fs.realpathSync(candidate);
    const relative = path.relative(root, file);
    if (file === currentEntry || path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep) || !fs.statSync(file).isFile()) return null;
    return file;
  } catch { return null; }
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

// 合成 v2 的 setup 上下文（provider/auth、加密 storage 与请求配置 hooks）。
function buildV2Context(input = {}) {
  const state = { providers: new Map(), integrations: new Map(), providerTransforms: [], modelTransforms: [], integrationTransforms: [], aisdkHooks: new Map() };
  // Magpie's OpenCode 2.x wrapper uses a small event stream to notice sign-in,
  // sign-out and account switches, then refresh its account-specific model
  // catalog. Keep the bridge bounded and local to this runtime instance.
  const eventSubscribers = new Set();
  const eventBus = {
    emit(event) {
      if (!event || typeof event !== "object") return;
      for (const sub of eventSubscribers) {
        if (sub.closed || sub.types.size && !sub.types.has(event.type)) continue;
        if (sub.queue.length >= 64) sub.queue.shift();
        sub.queue.push(event);
        sub.waiter?.(); sub.waiter = null;
      }
    },
    close() {
      for (const sub of eventSubscribers) { sub.closed = true; sub.waiter?.(); sub.waiter = null; }
      eventSubscribers.clear();
    },
    subscribe(filter = {}) {
      const types = new Set(Array.isArray(filter?.types) ? filter.types.filter(type => typeof type === "string") : []);
      const sub = { types, queue: [], waiter: null, closed: false };
      eventSubscribers.add(sub);
      return {
        async next() {
          if (sub.queue.length) return { value: sub.queue.shift(), done: false };
          if (sub.closed) return { done: true };
          await new Promise(resolve => { sub.waiter = resolve; });
          return this.next();
        },
        async return() {
          sub.closed = true; eventSubscribers.delete(sub); sub.waiter?.(); sub.waiter = null;
          return { done: true };
        },
        [Symbol.asyncIterator]() { return this; },
      };
    },
  };
  // PluginRuntime.setAuth/removeAuth uses this callback after the v2 setup has
  // been created. It is deliberately non-enumerable on the input object so it
  // never becomes part of a plugin-facing request/config payload.
  try {
    const buses = Array.isArray(input.__v2EventBuses) ? input.__v2EventBuses : [];
    buses.push(eventBus);
    Object.defineProperty(input, "__v2EventBuses", { value: buses, configurable: true });
    Object.defineProperty(input, "__v2EventBus", { value: eventBus, configurable: true });
    input.__registerV2EventBus?.(eventBus);
  } catch {}
  state.matchAisdkHooks = (name, providerID) => (state.aisdkHooks.get(name) || [])
    .filter(entry => !entry.providerID || entry.providerID === providerID)
    .map(entry => entry.callback);
  const noopDomain = () => ({ hook: () => ({ dispose: async () => {} }) });
  const applyProviderTransforms = async () => {
    const editor = {
      add(value) {
        const id = value?.info?.id || value?.id;
        if (typeof id === "string" && id) state.providers.set(id, { ...(state.providers.get(id) || {}), ...value });
      },
      update(id, updater) {
        const current = state.providers.get(id) || { id };
        if (typeof updater === "function") { const result = updater(current); if (result && typeof result === "object") state.providers.set(id, result); else state.providers.set(id, current); }
        else if (updater && typeof updater === "object") state.providers.set(id, { ...current, ...updater });
      },
      remove(id) { state.providers.delete(id); }, delete(id) { state.providers.delete(id); },
      get(id) { return state.providers.get(id); }, has(id) { return state.providers.has(id); }, list() { return [...state.providers.values()]; },
    };
    for (const transform of state.providerTransforms) await transform(editor);
  };
  state.applyProviderTransforms = applyProviderTransforms;
  const applyModelTransforms = async () => {
    const editor = {
      add(model) {
        const providerID = model?.providerID || model?.provider;
        const provider = state.providers.get(providerID);
        if (!provider) return;
        const info = provider.info && typeof provider.info === "object" ? provider.info : provider;
        const pkg = model?.package || model?.npm || info.package || info.npm || info.api?.npm || provider.package || provider.npm || provider.pkg || "";
        const npm = sdkNpm(pkg);
        provider.models = provider.models && typeof provider.models === "object" ? provider.models : {};
        const normalized = normalizeModel(providerID, model.id, model, npm);
        if (normalized.id) provider.models[normalized.id] = normalized;
      },
      update(providerID, modelID, updater) {
        const target = state.providers.get(providerID)?.models?.[modelID]; if (!target) return;
        if (typeof updater === "function") updater(target); else if (updater && typeof updater === "object") Object.assign(target, updater);
      },
      remove(providerID, modelID) { const models = state.providers.get(providerID)?.models; if (models) delete models[modelID]; },
      list() { return [...state.providers.entries()].flatMap(([providerID, provider]) => Object.values(provider.models || {}).map(model => ({ ...model, providerID }))); },
    };
    for (const transform of state.modelTransforms) await transform(editor);
  };
  state.applyModelTransforms = applyModelTransforms;
  const applyIntegrationTransforms = async () => {
    const ensure = (id) => {
      if (typeof id !== "string" || !id.trim()) return null;
      let item = state.integrations.get(id);
      if (!item) { item = { id, name: id, methods: [] }; state.integrations.set(id, item); }
      return item;
    };
    const addMethod = (input) => {
      const id = input?.integrationID || input?.providerID || input?.id;
      const item = ensure(id); if (!item) return;
      const method = input?.method && typeof input.method === "object" ? { ...input, ...input.method } : input;
      const key = method?.id || `${method?.type || "api"}:${method?.label || ""}`;
      const index = item.methods.findIndex(entry => entry._key === key);
      const record = { ...method, _key: key };
      if (index >= 0) item.methods[index] = record; else item.methods.push(record);
    };
    const draft = {
      add(integration) { const item = ensure(integration?.id); if (!item) return; if (integration.name) item.name = integration.name; for (const method of integration.methods || []) addMethod({ integrationID: item.id, method }); },
      update(id, updater) {
        const item = ensure(id); if (!item) return;
        const snapshot = { id: item.id, name: item.name, methods: [...item.methods] };
        const returned = typeof updater === "function" ? updater(snapshot) : updater;
        const next = returned && typeof returned === "object" ? returned : typeof updater === "function" ? snapshot : null;
        if (next) {
          if (typeof next.name === "string") item.name = next.name;
          if (Array.isArray(next.methods)) { item.methods = []; for (const method of next.methods) addMethod({ integrationID: id, method }); }
        }
      },
      remove(id) { state.integrations.delete(id); }, get(id) { return state.integrations.get(id); },
      method: {
        add: addMethod, update: addMethod,
        remove(input) { const id = input?.integrationID || input?.providerID || input?.id; const item = state.integrations.get(id); const methodID = input?.methodID || input?.method?.id; if (item && methodID) item.methods = item.methods.filter(method => method._key !== methodID); },
      },
    };
    for (const transform of state.integrationTransforms) {
      const returned = await transform(draft);
      if (Array.isArray(returned)) for (const integration of returned) draft.add(integration);
    }
  };
  state.applyIntegrationTransforms = applyIntegrationTransforms;
  const storage = {
    async get(key) { const value = input.client?.auth?.getItem?.(String(key)); if (value === undefined) return undefined; try { return JSON.parse(value); } catch { return value; } },
    async set(key, value) { input.client?.auth?.setItem?.(String(key), value); },
    async delete(key) { input.client?.auth?.removeItem?.(String(key)); },
    async keys() { return input.client?.auth?.keys?.() || []; },
    async clear() { for (const key of await this.keys()) await this.delete(key); },
  };
  const getAuthForIntegration = async (integrationID) => {
    if (typeof input.client?.auth?.getForChannel === "function" && typeof integrationID === "string" && integrationID)
      return input.client.auth.getForChannel(integrationID);
    return input.client?.auth?.get?.();
  };
  const getAuth = async () => input.client?.auth?.get?.();
  return {
    state,
    ctx: {
      // OpenCode v2 插件（包括 Magpie 的双入口 wrapper）会用 location
      // 把自身的工作目录传给 v1 hook。缺失时它们会误用宿主 cwd，导致
      // 浏览器 profile、相对资源和本地辅助文件落到 AgentHub 根目录。
      location: {
        directory: typeof input.directory === "string" ? input.directory : process.cwd(),
        worktree: typeof input.worktree === "string" ? input.worktree : (typeof input.directory === "string" ? input.directory : process.cwd()),
      },
      directory: typeof input.directory === "string" ? input.directory : process.cwd(),
      worktree: typeof input.worktree === "string" ? input.worktree : (typeof input.directory === "string" ? input.directory : process.cwd()),
      project: input.project && typeof input.project === "object" ? input.project : {},
      serverUrl: typeof input.serverUrl === "string" ? input.serverUrl : undefined,
      client: input.client,
      magpie: input.magpie,
      storage,
      plugin: {
        provider: {
          register(id, p) { const prev = state.providers.get(id) || {}; state.providers.set(id, { ...prev, ...p }); },
          transform(cb) {
            if (typeof cb !== "function") return { dispose: async () => {} };
            state.providerTransforms.push(cb);
            return { dispose: async () => { const index = state.providerTransforms.indexOf(cb); if (index >= 0) state.providerTransforms.splice(index, 1); } };
          },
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
      provider: {
        transform: async (cb) => {
          if (typeof cb !== "function") return { dispose: async () => {} };
          state.providerTransforms.push(cb);
          return { dispose: async () => { const index = state.providerTransforms.indexOf(cb); if (index >= 0) state.providerTransforms.splice(index, 1); } };
        },
        reload: applyProviderTransforms,
      },
      model: {
        transform: async (callback) => {
          if (typeof callback !== "function") return { dispose: async () => {} };
          state.modelTransforms.push(callback);
          return { dispose: async () => { const index = state.modelTransforms.indexOf(callback); if (index >= 0) state.modelTransforms.splice(index, 1); } };
        },
        reload: applyModelTransforms,
      },
      integration: {
        transform: async (callback) => {
          if (typeof callback !== "function") return { dispose: async () => {} };
          state.integrationTransforms.push(callback);
          return { dispose: async () => { const index = state.integrationTransforms.indexOf(callback); if (index >= 0) state.integrationTransforms.splice(index, 1); } };
        },
        reload: applyIntegrationTransforms,
        connection: {
          async active(integrationID) {
            const auth = await getAuthForIntegration(integrationID).catch(() => undefined);
            return auth ? {
              type: "credential",
              id: input.magpie?.account?.() || "default",
              integrationID,
              auth,
            } : undefined;
          },
          async resolve(connection) {
            const auth = connection?.auth ?? await getAuthForIntegration(connection?.integrationID).catch(() => undefined);
            if ((auth?.type === "api" || auth?.type === "key") && typeof auth.key === "string") {
              const { type: _type, key, ...extra } = auth;
              return { type: "key", key, ...(Object.keys(extra).length ? { metadata: extra } : {}) };
            }
            if (auth?.type === "oauth") return { ...auth, type: "oauth" };
            return undefined;
          },
        },
      },
      aisdk: {
        async hook(name, callback, options = {}) {
          if (typeof name !== "string" || typeof callback !== "function") return { dispose: async () => {} };
          const providerID = typeof options?.providerID === "string" && options.providerID ? options.providerID : undefined;
          const entry = { callback, providerID };
          const list = state.aisdkHooks.get(name) || []; list.push(entry); state.aisdkHooks.set(name, list);
          return { dispose: async () => {
            const current = state.aisdkHooks.get(name) || [];
            const index = current.indexOf(entry);
            if (index >= 0) current.splice(index, 1);
          } };
        },
      },
      config: noopDomain(), session: noopDomain(), tool: noopDomain(),
      permission: noopDomain(), event: { subscribe: filter => eventBus.subscribe(filter) }, command: noopDomain(),
    },
  };
}

// 把 v2 provider state → { id, npm, baseURL, models[] } 归一（复用 normalizeModel 逻辑）。
function v2StateToProvider(id, prov, integration) {
  const info = prov.info && typeof prov.info === "object" ? prov.info : prov;
  const settings = info.settings && typeof info.settings === "object" ? info.settings : {};
  const pkg = prov.npm || info.npm || info.package || info.api?.npm || prov.package || prov.npm || prov.pkg || "";
  const npm = sdkNpm(pkg);
  const baseURL = settings.baseURL || info.baseURL || (typeof info.api === "string" ? info.api : info.api?.url) || prov.baseURL || prov.api || "";
  const rawModels = prov.models && typeof prov.models === "object" ? prov.models : info.models && typeof info.models === "object" ? info.models : {};
  const models = [];
  let n = 0;
  for (const [key, m] of Object.entries(rawModels)) {
    if (n++ >= MAX_ENTRIES) break;
    const mobj = m && typeof m === "object" ? m : {};
    // OpenCode v2: api:{id,url,npm}, limit:{context,output}, capabilities:{...}, ...
    const idm = mobj.id && typeof mobj.id === "string" ? mobj.id : key;
    models.push(normalizeModel(id, idm, mobj, npm));
  }
  return { id, npm, baseURL, apiKey: settings.apiKey || prov.apiKey || "", headers: { ...(info.headers || {}), ...(settings.headers || {}), ...(prov.headers || {}) }, models };
}

// v2 setup 钩子包装：把 provider/auth 转成 AgentHub provider hooks。
// 未实现的 OpenCode session/tool/event 生命周期仍由明确的空域承接，不冒充完整宿主。
async function invokeV2Definition(def, input) {
  const { state, ctx } = buildV2Context(input);
  let cleanups = [];
  try {
    const result = await def.setup(ctx);
    if (typeof result === "function") cleanups.push(result);
    else if (result && typeof result.dispose === "function") cleanups.push(() => result.dispose());
  } catch (e) { throw new Error("v2 setup failed: " + (e && e.message)); }

  await state.applyProviderTransforms();
  await state.applyModelTransforms();
  await state.applyIntegrationTransforms();

  // 一个 v2 setup 可能注册多个 provider；全部写入 AgentHub config，loader/models
  // 再按当前请求 channel 对应的 provider id 选择配置。
  const entries = [...new Set([...state.providers.keys(), ...state.integrations.keys()])];
  if (!entries.length) { return {}; /* 没注册 provider，当空 */ }
  const pid = entries[0];
  const providerEntries = new Map(entries.map(id => {
    const raw = state.providers.get(id) || {};
    const integration = state.integrations.get(id) || { methods: [] };
    return [id, { raw, integration, provider: v2StateToProvider(id, raw, integration) }];
  }));

  // v2 auth.method → 转 v1 loader（返回 {baseURL, fetch: undefined} 由 bridge 补默认 fetch）
  const loader = async (getAuth, providerInfo) => {
    const selectedId = typeof providerInfo?.id === "string" && providerEntries.has(providerInfo.id) ? providerInfo.id : pid;
    const selected = providerEntries.get(selectedId);
    const provObj = v2StateToProvider(selectedId, state.providers.get(selectedId) || selected.raw, state.integrations.get(selectedId) || selected.integration);
    const auth = getAuth && await getAuth();
    const key = auth && ((auth.type === "api" || auth.type === "key") ? auth.key : auth.type === "oauth" ? (auth.access || auth.apiKey || auth.api_key) : undefined) || provObj.apiKey || "";
    const options = { baseURL: provObj.baseURL, headers: { ...(provObj.headers || {}) }, apiKey: key };
    const sdkHooks = state.matchAisdkHooks("sdk", selectedId);
    const firstModel = Object.values(provObj.models || {})[0];
    const hookInput = {
      model: { ...(firstModel && typeof firstModel === "object" ? firstModel : {}), providerID: selectedId, id: firstModel?.id || "" },
      package: provObj.npm, options,
    };
    for (const callback of sdkHooks) {
      try { await callback(hookInput); } catch (error) { /* 插件自定义 SDK hook 失败时保留基础认证配置。 */ }
    }
    const finalOptions = hookInput.options && typeof hookInput.options === "object" ? hookInput.options : options;
    return {
      baseURL: typeof finalOptions.baseURL === "string" && finalOptions.baseURL ? finalOptions.baseURL : provObj.baseURL,
      apiKey: typeof finalOptions.apiKey === "string" ? finalOptions.apiKey : key,
      headers: finalOptions.headers && typeof finalOptions.headers === "object" ? finalOptions.headers : provObj.headers,
      fetch: typeof finalOptions.fetch === "function" ? finalOptions.fetch : undefined,
    };
  };

  // 登录回调必须保留在运行时内部；只把安全的展示字段送给 UI。
  // Magpie 的 OpenCode 2.x 适配层会把 OAuth authorize 包成 callback，
  // 丢掉该函数会让用户能点登录、却永远无法完成 OAuth 回调。
  const methods = entries.flatMap(id => (providerEntries.get(id).integration.methods || []).map(method => ({ provider: id, method }))).map(({ provider, method }) => {
    const { _key, refresh: _refresh, ...m } = method;
    return {
    // 在运行时记录登录方式所属 provider，避免多渠道 v2 包把凭据写入错误渠道。
    provider,
    type: m.type || m.method?.type || "api",
    label: m.label || m.method?.label || "API Key",
    placeholder: m.placeholder || m.method?.placeholder,
    prompt: m.prompt || m.method?.prompt,
    prompts: Array.isArray(m.prompts) ? m.prompts : Array.isArray(m.method?.prompts) ? m.method.prompts : undefined,
    form: Array.isArray(m.form) ? m.form : Array.isArray(m.method?.form) ? m.method.form : undefined,
    authorize: typeof m.authorize === "function" ? m.authorize
      : typeof m.method?.authorize === "function" ? m.method.authorize : undefined,
  };
  });
  const chatHeaders = async (input = {}, output = {}) => {
    output.headers = output.headers && typeof output.headers === "object" ? output.headers : {};
    const providerID = input?.model?.providerID || input?.provider?.id || input?.provider?.providerID;
    for (const callback of state.matchAisdkHooks("headers", providerID)) {
      try { await callback({ model: input.model, provider: input.provider, headers: output.headers }, output); }
      catch { /* 可选请求头 hook 失败时继续基础请求。 */ }
    }
  };

  return {
    config: async (cfg) => {
      cfg.provider = cfg.provider || {};
      for (const [id, selected] of providerEntries) {
        const provObj = selected.provider;
        cfg.provider[id] = {
          name: selected.raw.info?.name || selected.raw.name || selected.integration.name || id, npm: provObj.npm, api: provObj.baseURL,
          options: { headers: { ...(provObj.headers || {}) } }, models: provObj.models,
        };
      }
    },
    auth: { provider: pid, methods, loader },
    provider: { id: pid, models: async (input = {}) => {
      const id = providerEntries.has(input.id) ? input.id : pid;
      const selected = providerEntries.get(id);
      return v2StateToProvider(id, state.providers.get(id) || selected.raw, state.integrations.get(id) || selected.integration).models;
    } },
    "chat.headers": chatHeaders,
  };
}

function collectPluginFunctions(mod, entryPath) {
  // v2 模块可以同时导出 setup 的工具函数。只要明确发现 Plugin.define
  // 形态，就只执行这些定义，不能把 arbitrary named exports 当 v1 插件入口。
  const v2defs = extractV2Definitions(mod);
  if (v2defs.length) {
    const fns = v2defs.map(def => async (input) => await invokeV2Definition(def, input));
    return fns;
  }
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
// 去掉 Magpie/OpenCode 的 aisdk:/npm: 前缀和包名后的 @version（含 @ai-v6 之类标签）。
function canonicalNpm(value) {
  let name = typeof value === "string" ? value.trim() : "";
  if (!name) return "";
  name = name.replace(/^(?:aisdk|npm):/i, "");
  if (name.startsWith("@")) {
    const slash = name.indexOf("/");
    const at = name.indexOf("@", slash + 1);
    if (slash > 0 && at > slash) name = name.slice(0, at);
  } else {
    const at = name.indexOf("@");
    if (at > 0) name = name.slice(0, at);
  }
  return name.trim();
}
function sdkNpm(value, fallback = "@ai-sdk/openai-compatible") {
  const pkg = canonicalNpm(value) || canonicalNpm(fallback);
  if (!pkg) return "";
  if (pkg.includes("anthropic")) return "@ai-sdk/anthropic";
  if (pkg.includes("google") || pkg.includes("gemini")) return "@ai-sdk/google";
  if (pkg.includes("@ai-sdk/openai-compatible")) return "@ai-sdk/openai-compatible";
  if (pkg.includes("@ai-sdk/openai")) return "@ai-sdk/openai";
  return pkg;
}
function npmFor(cfgProvider) {
  if (!cfgProvider) return null;
  const npm = cfgProvider.npm || cfgProvider.sdk; if (npm) return sdkNpm(npm);
  const api = (cfgProvider.api || cfgProvider.baseURL || "").toLowerCase();
  if (api.includes("anthropic.com")) return "@ai-sdk/anthropic";
  if (api.includes("generativelanguage")) return "@ai-sdk/google";
  if (api.includes("openai.com")) return "@ai-sdk/openai";
  return "@ai-sdk/openai-compatible";
}

function normalizeModel(pid, key, m, npm) {
  const existingId = m && typeof m === "object" && typeof m.id === "string" && m.id ? m.id : "";
  const modelIdField = m && typeof m === "object" && typeof m.modelID === "string" && m.modelID ? m.modelID : "";
  const id = existingId || modelIdField || key;
  const modelApi = m && typeof m.api === "object" ? m.api : {};
  const modelProvider = m && typeof m.provider === "object" ? m.provider : {};
  const modelNpm = sdkNpm(
    (typeof m?.package === "string" && m.package) || (typeof m?.npm === "string" && m.npm)
    || (typeof modelApi.npm === "string" && modelApi.npm)
    || (typeof modelProvider.npm === "string" && modelProvider.npm)
    || npm,
    npm,
  );
  const explicitBaseURL = (typeof modelApi.url === "string" && modelApi.url)
    || (typeof modelApi.baseURL === "string" && modelApi.baseURL)
    || (typeof m?.settings?.baseURL === "string" && m.settings.baseURL)
    || (typeof modelProvider.api === "string" && modelProvider.api)
    || (typeof m?.baseURL === "string" && m.baseURL)
    || (typeof m?.providerApi === "string" && m.providerApi)
    || "";
  const protocol = typeof m?.protocol === "string" && m.protocol
    ? m.protocol
    : typeof modelApi.protocol === "string" && modelApi.protocol ? modelApi.protocol
      : typeof m?.apiProtocol === "string" && m.apiProtocol ? m.apiProtocol
        : typeof modelApi.apiProtocol === "string" && modelApi.apiProtocol ? modelApi.apiProtocol
          : typeof m?.transport === "string" && m.transport ? m.transport : undefined;
  const responses = m?.responses === true || modelApi.responses === true ? true : undefined;
  const apiId = typeof modelApi.id === "string" && modelApi.id ? modelApi.id
    : modelIdField || (typeof m?.apiId === "string" && m.apiId ? m.apiId : id);
  const rawVariants = m?.variants;
  const variants = Array.isArray(rawVariants)
    ? rawVariants.map(item => item && typeof item === "object" ? String(item.id ?? "") : String(item ?? "")).filter(Boolean).slice(0, 64)
    : rawVariants && typeof rawVariants === "object" ? Object.keys(rawVariants).slice(0, 64) : undefined;
  const headers = {};
  if (m && m.headers && typeof m.headers === "object" && !Array.isArray(m.headers)) {
    for (const [name, value] of Object.entries(m.headers).slice(0, 64)) {
      if (typeof name === "string" && typeof value === "string" && value.length <= 8192) headers[name] = value;
    }
  }
  return {
    id, apiId,
    name: (m && m.name) || id, npm: modelNpm,
    ...(explicitBaseURL ? { providerApi: explicitBaseURL } : {}),
    ...(protocol ? { protocol } : {}), ...(responses ? { responses: true } : {}),
    context: (m && m.limit && m.limit.context) || (m && m.context),
    output: (m && m.limit && m.limit.output) || (m && m.output),
    reasoning: !!(m && (m.reasoning || (m.capabilities && m.capabilities.reasoning))),
    toolCall: !!(m && (m.tool_call || m.toolCall || (m.capabilities && (m.capabilities.toolcall || m.capabilities.tools)))),
    rate: m && m.rate, free: m && m.free, status: m && m.status,
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(variants && variants.length ? { variants } : {}),
  };
}

function credentialFromLoginResult(result) {
  if (result?.auth && typeof result.auth === "object" && !Array.isArray(result.auth)) return normalizeCredential(result.auth);
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (result.type === "success") {
    const { type: _type, provider: _provider, ...saved } = result;
    return Object.hasOwn(saved, "key") ? { type: "api", ...saved } : { type: "oauth", ...saved };
  }
  return result.type === "oauth" || result.type === "api" || result.type === "key" ? normalizeCredential(result) : null;
}

function normalizeCredential(value) {
  return value && value.type === "key" ? { ...value, type: "api" } : value;
}

function validLoginFieldKey(key) {
  return typeof key === "string" && key.length <= 128
    && key.length > 0 && !/[\x00-\x1f\x7f]/.test(key)
    && !["__proto__", "prototype", "constructor"].includes(key.toLowerCase());
}

function normalizeLoginInputs(inputs) {
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) fail("登录表单无效", "bad_login");
  const entries = Object.entries(inputs);
  if (entries.length > 32) fail("登录表单字段超过限制", "bad_login_input");
  const clean = {};
  for (const [key, value] of entries) {
    if (!validLoginFieldKey(key) || typeof value !== "string" || value.length > 8192)
      fail("登录表单字段无效或超出长度限制", "bad_login_input");
    Object.defineProperty(clean, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return clean;
}

function normalizeLoginMethodType(value) {
  const type = String(value || "api").toLowerCase();
  if (["key", "api-key", "apikey", "pat", "token"].includes(type)) return "api";
  if (type === "oauth" || type === "code" || type === "browser") return "oauth";
  return type || "api";
}

function methodPrompts(method) {
  if (!method || typeof method !== "object") return [];
  if (Array.isArray(method.prompts)) return method.prompts.slice(0, 32);
  if (method.method && Array.isArray(method.method.prompts)) return method.method.prompts.slice(0, 32);
  return [];
}

function methodForm(method) {
  if (!method || typeof method !== "object") return [];
  if (Array.isArray(method.form)) return method.form.slice(0, 32);
  if (method.method && Array.isArray(method.method.form)) return method.method.form.slice(0, 32);
  return [];
}

class PluginRuntime {
  constructor({ pkgDir, name, options, account, store, dataDir, log }) {
    name = safeRuntimeName(name);
    Object.assign(this, { pkgDir, name, options: options || {}, account, store, dataDir, log: log || (() => {}), channelContext: new AsyncLocalStorage() });
    this._providerHooks = new Map();
    this._defaultHook = null;
    // 旧版双入口包可能包含多个 provider（如国际站/中国站）的管理钩子；
    // v2 适配层只暴露一个聚合入口，这里按 provider id 分别保存避免串用。
    this._managementHooks = new Map();
  }

  _hookKey(auth, provider) {
    const id = (auth && typeof auth.provider === "string" && auth.provider)
      || (provider && typeof provider.id === "string" && provider.id)
      || (auth && typeof auth.id === "string" && auth.id) || "";
    return id;
  }

  _hooks() {
    return this._providerHooks ? [...this._providerHooks.values()] : [];
  }

  _entryFor(channel) {
    const map = this._providerHooks;
    if (map && map.size) {
      const pid = typeof channel === "string" && channel ? this.providerId(channel) : "";
      if (pid && map.has(pid)) return map.get(pid);
      if (typeof channel === "string" && channel && map.has(channel)) return map.get(channel);
      if (map.size === 1) return [...map.values()][0];
      return this._defaultHook || [...map.values()][0];
    }
    return { auth: this._auth, provider: this._provider, chatHeaders: this._chatHeaders };
  }

  _syncPrimaryHook() {
    const list = this._hooks();
    const primary = list.find(entry => typeof entry.auth?.loader === "function") || list[0] || null;
    this._defaultHook = primary;
    if (primary) {
      this._auth = primary.auth;
      this._provider = primary.provider;
      this._chatHeaders = primary.chatHeaders;
    } else {
      this._auth = undefined;
      this._provider = undefined;
      this._chatHeaders = undefined;
    }
  }

  _hasLoader() {
    return this._hooks().some(entry => typeof entry.auth?.loader === "function")
      || (!this._providerHooks?.size && typeof this._auth?.loader === "function");
  }

  currentChannel() {
    const channel = this.channelContext.getStore();
    return typeof channel === "string" && channel ? channel : undefined;
  }

  withChannel(channel, fn) {
    return typeof channel === "string" && channel ? this.channelContext.run(channel, fn) : fn();
  }

  getAuth(channel) {
    const selected = channel || this.currentChannel();
    if (selected && typeof this.store?.getForChannel === "function") return this.store.getForChannel(selected);
    if (!selected && this.store?.multiChannel) return Promise.resolve(null);
    return this.store?.get?.();
  }

  setAuth(value, channel) {
    const selected = channel || this.currentChannel();
    const credential = normalizeCredential(value);
    if (!selected && this.store?.multiChannel) fail("多渠道插件必须在当前 provider 上下文中保存凭据", "missing_auth_channel");
    const save = selected && typeof this.store?.setForChannel === "function"
      ? this.store.setForChannel(selected, credential)
      : this.store?.set?.(credential);
    return Promise.resolve(save).then(result => {
      for (const bus of this._v2EventBuses || [this._v2EventBus]) bus?.emit({ type: "credential.updated", data: { ...(selected ? { integrationID: selected } : {}) } });
      return result;
    });
  }

  removeAuth(channel) {
    const selected = channel || this.currentChannel();
    if (!selected && this.store?.multiChannel) fail("多渠道插件必须在当前 provider 上下文中删除凭据", "missing_auth_channel");
    const remove = selected && typeof this.store?.removeForChannel === "function"
      ? this.store.removeForChannel(selected)
      : this.store?.remove?.();
    return Promise.resolve(remove).then(result => {
      for (const bus of this._v2EventBuses || [this._v2EventBus]) bus?.emit({ type: "credential.updated", data: { ...(selected ? { integrationID: selected } : {}) } });
      return result;
    });
  }

  async init() {
    let pkgJson;
    try {
      const manifestPath = path.join(this.pkgDir, "package.json");
      const stat = fs.lstatSync(manifestPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) fail("插件 package.json 不是受限的普通文件");
      pkgJson = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, ""));
    }
    catch (error) {
      if (error?.code === "plugin_load") throw error;
      fail("插件缺少可解析的 package.json");
    }
    this.pkgJson = pkgJson;
    const entryPath = resolveEntryRoot(this.pkgDir, pkgJson);
    if (!entryPath) fail("未找到 OpenCode 插件入口（exports[\"./server\"] / main / server.* / index.*）");
    this.entryPath = entryPath;
    this.legacyEntryPath = resolveLegacyEntry(this.pkgDir, pkgJson, entryPath);
    const loadEntry = async (file) => {
      const mod = await import(pathToFileURL(file).href);
      const fns = collectPluginFunctions(mod, file);
      return { mod, fns };
    };
    try {
      const loaded = await loadEntry(entryPath);
      this.mod = loaded.mod; this.fns = loaded.fns;
    } catch (error) {
      // 某些双入口包的 exports 指向 v2 wrapper，但 wrapper 的静态依赖或宿主 API
      // 可能无法在 AgentHub 中加载。若 package.json.main 是包内另一入口，先尝试它；
      // runConfig 仍会在入口可导入但没有 auth.loader 时执行同一回退。
      if (!this.legacyEntryPath) {
        if (/\bTS\b|typescript|strip-types|SyntaxError/.test(String(error && error.message)))
          fail("入口是 TypeScript，Node 需 --experimental-strip-types（≥22.6）或预编译为 JS：" + entryPath, "ts_entry");
        fail("import 入口失败：" + (error && error.message), "import_failed");
      }
      const legacyPath = this.legacyEntryPath;
      try {
        const loaded = await loadEntry(legacyPath);
        this.mod = loaded.mod; this.fns = loaded.fns; this.entryPath = legacyPath; this.legacyEntryPath = null;
        this.log("warn", this.name, "首选入口加载失败，已回退到 package.json main：" + String(error?.message || error).slice(0, 240));
      } catch (fallbackError) {
        fail("首选入口与 main 回退入口均加载失败：" + String(fallbackError?.message || fallbackError).slice(0, 300), "import_failed");
      }
    }
    return this;
  }

  buildInput() {
    const self = this;
    const log = (level, service, message) => { try { self.log(level, service, String(message)); } catch {} };
    const client = {
      auth: {
        get: async () => self.getAuth(),
          getForChannel: async (channel) => self.getAuth(channel),
          getItem: (key) => self.store?.getItem?.(key),
          setItem: (key, value) => self.store?.setItem?.(key, value),
          removeItem: (key) => self.store?.removeItem?.(key),
          keys: () => self.store?.keys?.() || [],
        // OpenCode client.auth.set({ path: { id }, body }) is used by Kiro
        // and other Magpie plugins to persist refreshed credentials.
        set: async (value) => {
          const credential = value && typeof value === "object" && value.body && typeof value.body === "object"
            ? value.body : value;
          const channel = self.currentChannel();
          const target = value?.path?.id;
          if (target !== undefined && target !== null && target !== "") {
            if (typeof target !== "string" || !IDENT.test(target))
              fail("插件尝试保存到无效的 provider 渠道", "bad_auth_channel");
            if (channel && target !== channel) fail("插件尝试在当前 provider 外保存凭据", "auth_channel_mismatch");
            if (self.store) await self.setAuth(expandEnv(credential), channel || target);
            return { data: true };
          }
          if (self.store) await self.setAuth(expandEnv(credential));
          return { data: true };
        },
        remove: async (value) => {
          const channel = self.currentChannel();
          const target = value?.path?.id;
          if (target !== undefined && target !== null && target !== "") {
            if (typeof target !== "string" || !IDENT.test(target))
              fail("插件尝试删除无效的 provider 渠道", "bad_auth_channel");
            if (channel && target !== channel) fail("插件尝试在当前 provider 外删除凭据", "auth_channel_mismatch");
            if (self.store) await self.removeAuth(channel || target);
            return { data: true };
          }
          if (self.store) await self.removeAuth();
          return { data: true };
        },
        lock: async (provider, fn) => {
          if (!fn) return undefined;
          const channel = self.currentChannel();
          if (!channel && self.store?.multiChannel) fail("多渠道插件必须在当前 provider 上下文中锁定凭据", "missing_auth_channel");
          if (self.store && channel && typeof self.store.lockForChannel === "function") return self.store.lockForChannel(channel, provider, fn);
          if (self.store && typeof self.store.lock === "function") return self.store.lock(provider, fn);
          const current = await self.getAuth(channel); return fn(current);
        },
      },
      config: { get: async () => ({ data: self._mergedConfig || undefined }) },
      app: { log: async (x) => {
        const body = x && x.body && typeof x.body === "object" ? x.body : x;
        log((body && body.level) || "info", (body && body.service) || self.name, (body && body.message) || "");
        return { data: true };
      } },
      tui: { showToast: async (x) => {
        const body = x && x.body && typeof x.body === "object" ? x.body : x;
        log("info", self.name, [body && body.title, body && body.message].filter(Boolean).join(": "));
        return { data: true };
      } },
    };
    let $ = undefined; // 仅 Bun 有 $.；缺省 undefined，插件按 input.$.? 或不用即可。
    const input = {
      client, project: { id: "agenthub", worktree: self.dataDir },
      directory: self.dataDir, worktree: self.dataDir, serverUrl: "http://127.0.0.1", $,
      magpie: {
        option: (id, key) => !!(self.options && self.options[key]),
        options: () => (self.options || {}),
        account: () => self.account || "default",
        cardActions: false, checkinActionRequired: false,
      },
    };
    Object.defineProperty(input, "__registerV2EventBus", {
      value: bus => {
        if (!self._v2EventBuses) self._v2EventBuses = [];
        if (bus && !self._v2EventBuses.includes(bus)) self._v2EventBuses.push(bus);
        self._v2EventBus = bus || self._v2EventBus;
      }, configurable: true,
    });
    return input;
  }

  _mergeAuth(a) { this._auth = Object.assign(this._auth || {}, a); }
  _mergeProvider(p) { this._provider = Object.assign(this._provider || {}, p); }

  async runConfig(input) {
    const runHooks = async () => {
      const cfg = { provider: {} };
      const hookMap = new Map();
      for (const fn of this.fns) {
        let hooks;
        try { hooks = await fn(input, this.options); }
        catch (error) { this.log("warn", this.name, "插件入口初始化失败：" + String(error?.message || error).slice(0, 300)); continue; }
        if (!hooks || typeof hooks !== "object") continue;
        try {
          if (typeof hooks.config === "function") { const r = await hooks.config(cfg); if (r) Object.assign(cfg, r); }
          const auth = hooks.auth && typeof hooks.auth === "object" ? hooks.auth : null;
          const provider = hooks.provider && typeof hooks.provider === "object" ? hooks.provider : null;
          const chatHeaders = typeof hooks["chat.headers"] === "function" ? hooks["chat.headers"] : null;
          if (auth || provider || chatHeaders) {
            const key = this._hookKey(auth, provider);
            const entry = hookMap.get(key) || { auth: {}, provider: null, chatHeaders: null };
            if (auth) Object.assign(entry.auth, auth);
            if (provider) entry.provider = Object.assign(entry.provider || {}, provider);
            if (chatHeaders) entry.chatHeaders = chatHeaders;
            hookMap.set(key, entry);
          }
        } catch (error) { this.log("warn", this.name, "插件配置钩子初始化失败：" + String(error?.message || error).slice(0, 300)); }
      }
      this._providerHooks = hookMap;
      this._syncPrimaryHook();
      return cfg;
    };
    // Attach event buses before setup runs: a v2 wrapper may save a renewed
    // credential from inside its initial setup or start a background refresh
    // immediately. Keep every definition's bus so multi-definition packages
    // receive the same credential lifecycle events.
    this._v2EventBuses = Array.isArray(input.__v2EventBuses) ? input.__v2EventBuses : [];
    this._v2EventBus = input.__v2EventBus;
    let cfg = await runHooks();
    // Magpie's OpenCode 2.x compatibility wrapper intentionally leaves
    // account usage/check-in and a few provider management hooks out of its
    // v2 face. When the same package also exposes its original OpenCode 1.x
    // main entry, preserve those extra hooks while keeping the v2 provider,
    // model and login definitions as the primary configuration.
    if (this.legacyEntryPath && this._hasLoader()) {
      try {
        const legacyModule = await import(pathToFileURL(this.legacyEntryPath).href);
        const legacyFns = collectPluginFunctions(legacyModule, this.legacyEntryPath);
        for (const fn of legacyFns) {
          let hooks;
          try { hooks = await fn(input, this.options); } catch { continue; }
          if (!hooks || typeof hooks !== "object") continue;
          const auth = hooks.auth && typeof hooks.auth === "object" ? hooks.auth : null;
          const provider = hooks.provider && typeof hooks.provider === "object" ? hooks.provider : null;
          if (auth) {
            const key = this._hookKey(auth, provider);
            const pid = typeof auth.provider === "string" && auth.provider ? auth.provider : key;
            const management = { ...(this._managementHooks.get(pid) || {}) };
            for (const name of ["usage", "checkin", "claim", "claimStatus", "refresh", "import", "importFrom", "importFroms", "options"])
              if (management[name] === undefined && auth[name] !== undefined) management[name] = auth[name];
            if (Object.keys(management).length) this._managementHooks.set(pid, management);
            const entry = this._providerHooks.get(key) || (this._providerHooks.size === 1 ? [...this._providerHooks.values()][0] : null);
            if (entry) {
              for (const name of ["usage", "checkin", "claim", "claimStatus", "refresh", "import", "importFrom", "importFroms", "options"])
                if (entry.auth[name] === undefined && auth[name] !== undefined) entry.auth[name] = auth[name];
            }
          }
          if (auth || provider) {
            const key = this._hookKey(auth, provider);
            const entry = this._providerHooks.get(key) || (this._providerHooks.size === 1 ? [...this._providerHooks.values()][0] : null);
            if (entry) {
              if (!entry.chatHeaders && typeof hooks["chat.headers"] === "function") entry.chatHeaders = hooks["chat.headers"];
              if (!entry.provider && provider) entry.provider = { ...provider };
            }
          }
        }
        this._syncPrimaryHook();
      } catch (error) {
        this.log("warn", this.name, "已保留 v2 入口，未能补充旧版 Magpie 管理钩子：" + String(error?.message || error).slice(0, 240));
      }
    }
    // 某些双入口包的 exports["."] 是完整 OpenCode 2.x 宿主适配器，
    // 它需要 AgentHub 尚未实现的 integration/provider/storage API；若适配器
    // 未注册 provider/auth，则回退同包声明的 OpenCode 1.x main 入口。
    // 只有可供 bridge 调用的 loader 才算有效 provider 注册；wrapper 即使
    // 创建了 provider 元数据，也可能因缺少宿主 API 而不能完成认证或请求。
    if (!this._hasLoader() && this.legacyEntryPath) {
      try {
        for (const bus of this._v2EventBuses || []) bus?.close?.();
        this._v2EventBuses = [];
        this._v2EventBus = undefined;
        const legacyModule = await import(pathToFileURL(this.legacyEntryPath).href);
        const legacyFns = collectPluginFunctions(legacyModule, this.legacyEntryPath);
        this.mod = legacyModule; this.fns = legacyFns; this.entryPath = this.legacyEntryPath;
        cfg = await runHooks();
      } catch (error) { this.log("warn", this.name, "旧版入口回退失败：" + String(error?.message || error).slice(0, 300)); }
    }
    this._mergedConfig = cfg; this._config = cfg;
    return cfg;
  }

  // provider id 解析（OpenCode 规范：顶层 default.id，或 auth/provider 子对象里的 id）。
  providerId(channel) {
    if (typeof channel === "string" && IDENT.test(channel) && this._config?.provider?.[channel]) return channel;
    if (typeof channel === "string" && IDENT.test(channel) && this._providerHooks?.has(channel)) return channel;
    if (this._auth && this._auth.provider && IDENT.test(this._auth.provider)) return this._auth.provider;
    if (this._provider && this._provider.id && IDENT.test(this._provider.id)) return this._provider.id;
    // 顶层 default{id,server}（真实插件常见：id 不在 auth 而在包层）
    const top = this.mod && this.mod.default;
    if (top && typeof top === "object" && "server" in top && typeof top.id === "string" && IDENT.test(top.id)) return top.id;
    if (this._auth && typeof this._auth.id === "string" && IDENT.test(this._auth.id)) return this._auth.id;
    if (this._provider && typeof this._provider.id === "string" && IDENT.test(this._provider.id)) return this._provider.id;
    return this.name;
  }

  _methodRecords(channel) {
    const entry = this._entryFor(channel);
    const list = Array.isArray(entry.auth && entry.auth.methods) ? entry.auth.methods : [];
    const provider = typeof channel === "string" ? channel : "";
    if (!provider) return list.slice(0, 32);
    const matched = list.filter(method => !method?.provider || method.provider === provider);
    if (matched.length) return matched.slice(0, 32);
    // v2 包的 integration id 与 AgentHub 渠道名不一致时仍保留该包唯一的登录方式，
    // 避免用户打开脚本渠道登录却看到「没有可用登录方式」。
    return list.slice(0, 32);
  }

  methods(channel) {
    return this._methodRecords(channel).map((m, index) => {
      const type = normalizeLoginMethodType(m.type || m.method?.type);
      // Magpie 2.x 适配层可能把方法 label 写成函数（用于账号显示），
      // 函数无法跨 RPC 传递，这里只保留可显示的字符串标签。
      const rawLabel = typeof m.label === "string" ? m.label
        : typeof m.name === "string" ? m.name
          : typeof m.method?.label === "string" ? m.method.label : "";
      return {
        id: "method-" + index, type,
        label: rawLabel || (type === "oauth" ? "OAuth 登录" : "API Key"),
        placeholder: typeof m.placeholder === "string" ? m.placeholder : typeof m.method?.placeholder === "string" ? m.method.placeholder : undefined,
        prompt: typeof m.prompt === "string" ? m.prompt : typeof m.method?.prompt === "string" ? m.method.prompt : undefined,
        hasPrompts: methodPrompts(m).length > 0 || methodForm(m).length > 0,
      };
    });
  }

  loginFields({ channel, methodId, inputs = {} } = {}) {
    inputs = normalizeLoginInputs(inputs);
    const methods = this._methodRecords(channel);
    const index = Number(String(methodId || "method-0").replace(/^method-/, ""));
    const method = Number.isInteger(index) && index >= 0 ? methods[index] : null;
    if (!method) fail("插件登录方式不存在", "bad_login_method");
    const prompts = methodPrompts(method);
    const fields = [];
    const seen = new Set();
    if (normalizeLoginMethodType(method.type || method.method?.type) === "api"
      && !prompts.some(prompt => prompt && prompt.key === "key")
      && !methodForm(method).some(field => field && field.key === "key")) {
      // OpenCode 1.x API 登录由宿主固定收集 API Key，方法自带的 prompts/form 只是附加字段。
      // Magpie 插件常在 API 方法上只声明 profile/console token，key 必须由这里补出。
      seen.add("key");
      fields.push({
        key: "key",
        type: "text",
        message: String(method.label || method.method?.label || "API Key").slice(0, 300),
        placeholder: String(method.placeholder || method.method?.placeholder || method.prompt || "API Key").slice(0, 200),
        required: true,
        options: [],
      });
    }
    for (const prompt of prompts) {
      if (!prompt || typeof prompt !== "object" || !validLoginFieldKey(prompt.key) || seen.has(prompt.key)) continue;
      if (prompt.when !== undefined) {
        const rule = prompt.when;
        if (!rule || typeof rule !== "object" || !validLoginFieldKey(rule.key)
          || !["eq", "neq"].includes(rule.op) || typeof rule.value !== "string" || rule.value.length > 200) continue;
        // 被依赖字段尚未作答时不显示条件字段，待用户选择后再按 eq/neq 展开。
        if (!Object.hasOwn(inputs, rule.key)) continue;
        const current = String(inputs[rule.key]);
        if (rule.op === "eq" ? current !== rule.value : current === rule.value) continue;
      } else if (typeof prompt.condition === "function") {
        try { if (!prompt.condition(inputs)) continue; } catch { continue; }
      }
      const rawMessage = prompt.message;
      const message = typeof rawMessage === "string" ? rawMessage : typeof rawMessage?.en === "string" ? rawMessage.en : prompt.key;
      const options = Array.isArray(prompt.options) ? prompt.options.slice(0, 32).flatMap(option => {
        if (!option || typeof option !== "object" || !(typeof option.value === "string" || typeof option.value === "number")) return [];
        return [{ value: String(option.value).slice(0, 200), label: String(option.label || option.value).slice(0, 200), hint: typeof option.hint === "string" ? option.hint.slice(0, 300) : "" }];
      }) : [];
      let required = prompt.required !== false;
      if (/leave empty|optional|留空|可选/i.test(String(message))) required = false;
      if (typeof prompt.validate === "function") {
        try {
          const emptyResult = prompt.validate("", inputs);
          if (emptyResult === undefined || emptyResult === true || emptyResult === "") required = false;
        } catch {}
      }
      seen.add(prompt.key);
      fields.push({ key: prompt.key, type: prompt.type === "select" || options.length ? "select" : "text", message: String(message).slice(0, 300), placeholder: typeof prompt.placeholder === "string" ? prompt.placeholder.slice(0, 200) : "", required, options });
    }
    for (const field of methodForm(method)) {
      if (!field || typeof field !== "object" || !validLoginFieldKey(field.key) || seen.has(field.key)) continue;
      const rawTitle = field.title ?? field.message ?? field.label ?? field.key;
      const message = typeof rawTitle === "string" ? rawTitle : rawTitle && typeof rawTitle.en === "string" ? rawTitle.en : field.key;
      const rawOptions = Array.isArray(field.options) ? field.options : [];
      const options = rawOptions.slice(0, 32).flatMap(option => {
        if (!option || typeof option !== "object" || !(typeof option.value === "string" || typeof option.value === "number")) return [];
        return [{ value: String(option.value).slice(0, 200), label: String(option.label ?? option.value).slice(0, 200), hint: String(option.hint ?? option.description ?? "").slice(0, 300) }];
      });
      seen.add(field.key);
      fields.push({
        key: field.key,
        // OpenCode 2.x 的 select 字段可能只给 options 数组而 type 为 "string"。
        type: field.type === "select" || options.length ? "select" : "text",
        message: String(message).slice(0, 300),
        placeholder: typeof field.placeholder === "string" ? field.placeholder.slice(0, 200) : "",
        // 适配层会按默认 required=true 输出；标题明确写明可留空/可选的字段仍允许跳过。
        required: field.required === true && !/leave empty|optional|留空|可选/i.test(String(message)),
        options,
      });
    }
    return fields;
  }

  async ensureConfigured() {
    if (!this.mod) await this.init();
    if (!this._config) await this.runConfig(this.buildInput());
    if (!this._hasLoader()) fail("插件未注册可调用的 auth.loader；请检查 OpenCode 宿主 API 兼容性", "no_loader");
    return this;
  }

  async loginStart(args = {}) {
    return this.withChannel(args.channel, () => this._loginStart(args));
  }

  async _loginStart({ channel, methodId, inputs = {} } = {}) {
    await this.ensureConfigured();
    inputs = normalizeLoginInputs(inputs);
    const methods = this._methodRecords(channel);
    const index = Number(String(methodId || "method-0").replace(/^method-/, ""));
    const method = Number.isInteger(index) && index >= 0 ? methods[index] : null;
    if (!method) fail("插件登录方式不存在", "bad_login_method");
    if (typeof method.authorize === "function") {
      const result = await method.authorize(inputs);
      const immediateCredential = credentialFromLoginResult(result);
      if (immediateCredential) {
        await this.setAuth(immediateCredential, channel);
        return { done: true, authenticated: true };
      }
      const url = typeof result?.url === "string" ? result.url.slice(0, 1000) : "";
      if (url) { let parsed; try { parsed = new URL(url); } catch { fail("登录地址无效", "bad_login_url"); } if (parsed.protocol !== "https:") fail("登录地址必须使用 HTTPS", "bad_login_url"); }
      if (typeof result?.callback !== "function" && !(result?.callback && typeof result.callback.then === "function")) fail("插件登录未提供可继续轮询的授权回调", "bad_login_callback");
      const loginId = "login-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
      this._logins = this._logins || new Map();
      const callback = result?.callback;
      const auto = result?.mode === "auto" || result?.method === "auto";
      this._logins.set(loginId, {
        callback: typeof callback === "function" ? callback : undefined,
        callbackPromise: callback && typeof callback.then === "function" ? Promise.resolve(callback) : undefined,
        // 自动 OAuth 监听的 callback 会阻塞到浏览器完成授权（可达数分钟）；
        // 轮询接口必须在后台启动一次并缓存 Promise，而不是每次 poll 都重新等待。
        auto,
        cancel: result?.cancel,
        channel,
        createdAt: Date.now(),
      });
      for (const [id, value] of this._logins) if (Date.now() - value.createdAt > LOGIN_SESSION_TTL_MS) this._logins.delete(id);
      return { loginId, type: normalizeLoginMethodType(method.type || method.method?.type), url, instructions: String(result?.instructions || "").slice(0, 1000), method: auto ? "auto" : "code", fields: [] };
    }
    const methodType = normalizeLoginMethodType(method.type || method.method?.type);
    if (methodType === "api") {
      const prompts = methodPrompts(method);
      const form = methodForm(method);
      const declared = [...prompts, ...form];
      const fallbackKey = declared.find(prompt => prompt && (prompt.key === "key" || prompt.key === "apiKey" || prompt.key === "api_key"))?.key
        || declared.find(prompt => prompt && prompt.type !== "select")?.key || declared[0]?.key;
      const suppliedKey = inputs.key ?? (fallbackKey ? inputs[fallbackKey] : undefined);
      const key = typeof suppliedKey === "string" ? suppliedKey.trim().slice(0, 8192) : "";
      if (declared.length) {
        if (!key) fail("登录表单没有提供可保存的 API Key", "bad_login_input");
        await this.setAuth({ ...expandEnv(inputs), type: "api", key }, channel);
        return { done: true, authenticated: true };
      }
      if (!key) return { type: "api", fields: [{ name: "key", label: method.label || "API Key", placeholder: String(method.placeholder || "").slice(0, 200), prompt: String(method.prompt || "").slice(0, 500) }] };
      await this.setAuth({ type: "api", key }, channel);
      return { done: true, authenticated: true };
    }
    return { type: methodType || "unknown", fields: [] };
  }

  async loginPoll(args = {}) {
    const channel = this._logins?.get(args.loginId)?.channel;
    return this.withChannel(channel, () => this._loginPoll(args));
  }

  async _loginPoll({ loginId, input } = {}) {
    const login = this._logins?.get(loginId);
    if (!login) return { done: false, expired: true, message: "登录会话不存在或已过期" };
    if (Date.now() - login.createdAt > LOGIN_SESSION_TTL_MS) {
      this._logins.delete(loginId);
      return { done: false, expired: true, message: "登录会话已超时，请重新开始登录" };
    }
    if (typeof login.callback !== "function" && !login.callbackPromise) return { done: false, waiting: true };
    let result;
    if (!login.callbackPromise && typeof login.callback === "function" && login.auto === true) {
      login.callbackPromise = Promise.resolve().then(() => login.callback());
      login.callbackPromise.catch(() => {});
    }
    if (login.callbackPromise) {
      if (!login.trackerInstalled) {
        login.trackerInstalled = true;
        // 只包一层：轮询每次重新 .then 会让未完成的监听 Promise 链条无限增长。
        const pending = Promise.resolve(login.callbackPromise).then(value => {
          login.callbackSettled = true; login.callbackValue = value; return value;
        }, error => {
          login.callbackSettled = true; login.callbackError = error; throw error;
        });
        pending.catch(() => {});
        login.callbackPromise = pending;
      }
      if (!login.callbackSettled) {
        // 自动监听型回调可能长时间阻塞等待浏览器授权；首次轮询只短暂等待能
        // 立即给出结果/失败的回调（如本机账号缺失），其余返回 waiting 让前端轮询。
        if (login.auto === true) {
          await Promise.race([
            new Promise(resolve => setTimeout(resolve, 100)),
            login.callbackPromise.then(() => undefined, () => undefined),
          ]);
        }
        if (!login.callbackSettled) return { done: false, waiting: true };
      }
      if (login.callbackError) {
        this._logins.delete(loginId);
        throw login.callbackError;
      }
      result = login.callbackValue;
    } else {
      const code = typeof input === "string" ? input
        : input && typeof input === "object" && typeof input.code === "string" ? input.code : "";
      try { result = await login.callback(code); }
      catch (error) {
        this._logins.delete(loginId);
        throw error;
      }
    }
    if (result?.type === "failed" || typeof result?.error === "string") {
      this._logins.delete(loginId);
      fail(String(result.error || result.message || "插件授权失败").slice(0, 500), "login_failed");
    }
    if (result?.done === false || result?.type === "info") return { done: false, waiting: true, message: String(result.message || "等待授权完成").slice(0, 500) };
    const auth = credentialFromLoginResult(result);
    if (auth) await this.setAuth(auth, login.channel);
    if (!auth) return { done: false, waiting: true, message: String(result?.message || "授权尚未返回可保存的凭据").slice(0, 500) };
    this._logins.delete(loginId);
    return { done: true, authenticated: true };
  }

  async loginCancel(args = {}) {
    const channel = this._logins?.get(args.loginId)?.channel;
    return this.withChannel(channel, () => this._loginCancel(args));
  }

  async _loginCancel({ loginId } = {}) {
    const login = this._logins?.get(loginId);
    if (!login) return { cancelled: true };
    if (typeof login.cancel !== "function") {
      this._logins.delete(loginId);
      return { cancelled: false, supported: false, message: "插件没有提供授权取消回调；当前授权监听会按插件自身超时结束" };
    }
    try { await this.withChannel(login.channel, () => login.cancel()); } finally { this._logins.delete(loginId); }
    return { cancelled: true, supported: true };
  }

  _managementHook(channel, name) {
    const entry = this._entryFor(channel);
    const pid = this.providerId(channel);
    const scoped = this._managementHooks?.get(pid) || this._managementHooks?.get(channel);
    return (scoped && typeof scoped[name] === "function" ? scoped[name] : null)
      || (entry.auth && typeof entry.auth[name] === "function" ? entry.auth[name] : null)
      || (entry.provider && typeof entry.provider[name] === "function" ? entry.provider[name] : null);
  }

  async checkin(channel) {
    await this.ensureConfigured();
    const fn = this._managementHook(channel, "checkin");
    return typeof fn === "function" ? { supported: true, result: await this.withChannel(channel, () => fn(async () => this.getAuth(channel))) } : { supported: false };
  }

  async claim(payload, channel) {
    await this.ensureConfigured();
    const fn = this._managementHook(channel, "claim");
    return typeof fn === "function" ? { supported: true, result: await this.withChannel(channel, () => fn(payload || {}, async () => this.getAuth(channel))) } : { supported: false };
  }

  async claimStatus(payload, channel) {
    await this.ensureConfigured();
    const fn = this._managementHook(channel, "claimStatus");
    return typeof fn === "function" ? { supported: true, result: await this.withChannel(channel, () => fn(payload || {}, async () => this.getAuth(channel))) } : { supported: false };
  }

  // loader(getAuth) -> { baseURL, fetch }
  async ensureLoader(channel) {
    const input = this.buildInput();
    if (!this._config) await this.runConfig(input);
    const entry = this._entryFor(channel);
    const loader = entry.auth && entry.auth.loader;
    if (typeof loader !== "function") fail("插件无 auth.loader（无法发请求）", "no_loader");
    const pid = this.providerId(channel);
    const cfgProvider = this._config && this._config.provider && this._config.provider[pid];
    const npm = npmFor(cfgProvider) || "@ai-sdk/openai-compatible";
    const provider = {
      id: pid,
      name: cfgProvider?.name || pid,
      source: "config",
      env: [],
      // OpenCode v1 auth.loader receives the normalized provider record. Keep
      // both legacy `api` and newer `baseURL`/`npm` names so multi-provider
      // Magpie plugins can select their own upstream without guessing from the
      // surrounding AgentHub channel.
      api: cfgProvider?.api || cfgProvider?.baseURL || "",
      baseURL: cfgProvider?.baseURL || cfgProvider?.api || "",
      npm,
      options: cfgProvider?.options && typeof cfgProvider.options === "object" ? cfgProvider.options : {},
      models: cfgProvider?.models && typeof cfgProvider.models === "object" ? cfgProvider.models : {},
    };
    const out = await this.withChannel(channel, () => loader(async () => (await this.getAuth(channel)) || null, provider));
    return {
      baseURL: (out && out.baseURL) || (cfgProvider && (cfgProvider.api || cfgProvider.baseURL)) || PROVIDER_DEFAULTS[npm] || "",
      fetch: out && typeof out.fetch === "function" ? out.fetch.bind(out) : undefined,
      apiKey: out && (out.apiKey || out.options?.apiKey) || "",
      headers: out && out.headers && typeof out.headers === "object" ? out.headers : cfgProvider?.options?.headers,
      npm,
      pluginName: this.name,
    };
  }

  async chatHeaders(channel, model) {
    await this.ensureConfigured();
    const entry = this._entryFor(channel);
    const hook = entry.chatHeaders;
    if (typeof hook !== "function") return {};
    const providerId = this.providerId(channel);
    const output = { headers: {} };
    const hookModel = model && typeof model === "object" ? { ...model, providerID: model.providerID || providerId } : { id: String(model || ""), providerID: providerId };
    try { await this.withChannel(channel, () => hook({ model: hookModel, provider: { ...(this._config?.provider?.[providerId] || {}), id: providerId } }, output)); }
    catch (error) { this.log("warn", this.name, "请求头 hook 执行失败，继续基础请求：" + String(error?.message || error).slice(0, 200)); }
    const headers = output.headers;
    if (!headers || typeof headers !== "object" || Array.isArray(headers)) return {};
    return Object.fromEntries(Object.entries(headers).filter(([key, value]) => typeof key === "string"
      && /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(key) && typeof value === "string"
      && value.length <= 8192 && !/[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)));
  }

  async usage(channel) {
    await this.ensureConfigured();
    const fn = this._managementHook(channel, "usage");
    if (typeof fn !== "function") return { supported: false };
    const r = await this.withChannel(channel, () => fn(async () => (await this.getAuth(channel)) || null));
    const out = { supported: true, windows: (r && r.windows) || [], plan: r && r.plan };
    for (const key of ["balance", "error", "signIn", "until", "renew"]) {
      const value = r && r[key];
      if (typeof value === "string" && value.length <= 1000) out[key] = value;
      else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }
    return out;
  }

  async refresh(channel) {
    await this.ensureConfigured();
    const fn = this._managementHook(channel, "refresh");
    if (typeof fn !== "function") return { supported: false };
    return await this.withChannel(channel, () => fn(async () => (await this.getAuth(channel)) || null));
  }

  async listModels(channel) {
    const input = this.buildInput();
    if (!this._config) await this.runConfig(input);
    const entry = this._entryFor(channel);
    const pid = this.providerId(channel);
    const cfgProvider = (this._config && this._config.provider && this._config.provider[pid]) || {};
    const npm = npmFor(cfgProvider) || "@ai-sdk/openai-compatible";
    const baseURL = cfgProvider.api || cfgProvider.baseURL || PROVIDER_DEFAULTS[npm] || "";
    let models = [];
    if (cfgProvider.models && typeof cfgProvider.models === "object") {
      let n = 0; for (const [key, m] of Object.entries(cfgProvider.models)) { if (n++ >= MAX_ENTRIES) break; models.push(normalizeModel(pid, key, m, npm)); }
    }
    const modelsHook = entry.provider?.models;
    if (typeof modelsHook === "function") {
      const auth = await this.getAuth(channel);
      const res = await this.withChannel(channel, () => modelsHook({ id: pid, models: cfgProvider.models || {}, baseURL }, { auth: auth && auth.type ? auth : (auth ? { api: auth.api_key || auth.key } : undefined) }));
      if (res && typeof res === "object") {
        const merged = []; let n = 0;
        for (const [key, m] of Object.entries(res)) { if (n++ >= MAX_ENTRIES) break; merged.push(normalizeModel(pid, key, m, npm)); }
        // v2 provider.models hook 返回数组，空数组代表账号/插件明确隐藏了模型；
        // 旧版 map 形式为空时仍回退配置里的静态模型。
        if (Array.isArray(res) || merged.length) models = merged;
      }
    }
    this._models = models;
    return models;
  }
}

module.exports = { PluginRuntime, resolveEntryRoot, resolveLegacyEntry, collectPluginFunctions, normalizeModel, safeRuntimeName, PROVIDER_DEFAULTS };

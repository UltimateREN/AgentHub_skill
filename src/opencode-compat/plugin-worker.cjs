"use strict";
// 单个第三方 OpenCode 包的隔离运行进程。父宿主只通过有界 JSON-RPC 传递模型、事件与管理结果。
const { RpcPeer } = require("../../sdk/rpc.cjs");
const { makeAgentHubProvider } = require("./plugin-provider.cjs");
const fs = require("node:fs");

const pluginDir = process.env.AGENTHUB_SCRIPT_PLUGIN_DIR;
const pluginName = process.env.AGENTHUB_SCRIPT_PLUGIN_NAME;
const channels = JSON.parse(process.env.AGENTHUB_SCRIPT_PLUGIN_CHANNELS || "[]");
const dataDir = process.env.AGENTHUB_PLUGIN_DATA_DIR;
const privateStoreKey = process.env.AGENTHUB_PLUGIN_STORE_KEY;
if (!pluginDir || !pluginName || !Array.isArray(channels) || !channels.length) throw new Error("Invalid isolated plugin worker environment");

const peer = new RpcPeer({ input: process.stdin, output: fs.createWriteStream(null, { fd: 3, autoClose: false }), prefix: "w:", remotePrefix: "h:", maxFrameBytes: 16 * 1024 * 1024, maxConcurrent: 64 });
const MAX_OPTIONS_BYTES = 64 * 1024;
let provider = null;
function normalizeOptions(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("插件参数（options）必须是 JSON 对象");
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text, "utf8") > MAX_OPTIONS_BYTES) throw new Error("插件参数（options）超过 64 KiB 上限");
  return JSON.parse(text);
}
function ensureProvider(options) {
  if (provider) return provider;
  provider = makeAgentHubProvider({ pluginDir, pluginName, channels, dataDir, privateStoreKey, options: normalizeOptions(options), log: () => {}, maxConcurrent: 4 });
  return provider;
}
// 派生密钥只需用于创建私有存储；不要在 worker 进程环境里继续暴露主密钥。
delete process.env.AGENTHUB_PLUGIN_STORE_KEY;
// 宿主传入的运行期 provider id（带哈希）；缺省才回落到按包名推导的 id。
const providerId = process.env.AGENTHUB_SCRIPT_PROVIDER_ID || ("opencode-" + pluginName.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase());
const active = new Map();
const MAX_INVOCATION_EVENTS = 65536;
let generation = 1;

peer.handle("initialize", params => {
  if (Number.isSafeInteger(params?.generation) && params.generation >= 1) generation = params.generation;
  const activeProvider = ensureProvider(params?.options);
  return Promise.resolve(activeProvider.initialize()).then(result => ({ id: providerId, channels: activeProvider.channels, upstreamProviderId: result.id }));
});
peer.handle("listModels", async params => {
  if (!provider) throw new Error("Plugin not initialized");
  return provider.listModels(params || {});
});
peer.handle("manage", async params => {
  if (!provider) throw new Error("Plugin not initialized");
  const hook = { "models.refresh": "refreshModels", "usage.query": "queryUsage", "checkin.claim": "checkin", claim: "claim", "claim.status": "claimStatus", "login.start": "loginStart", "login.poll": "loginPoll", "login.cancel": "loginCancel", "account.view": "accountView", "account.identity": "accountIdentity", "account.normalize": "accountNormalize", "admin.action": "adminAction" }[params?.method];
  if (!hook || typeof provider[hook] !== "function") return { supported: false, message: "operation not supported" };
  return { supported: true, result: await provider[hook]({ channel: params.channel, payload: params.payload || {} }) };
});
peer.handle("invoke", async (params, rpcContext) => {
  if (!provider) throw new Error("Plugin not initialized");
  const invocationId = String(params?.invocationId || "");
  if (!invocationId) throw new Error("Invalid invocation id");
  const controller = new AbortController();
  rpcContext.signal.addEventListener("abort", () => controller.abort(rpcContext.signal.reason), { once: true });
  // 单次 invoke 帧里带的是本次调用的 generation；没有时才回落到 initialize 时的值。
  const invokeGeneration = Number.isSafeInteger(params?.generation) && params.generation >= 1 ? params.generation : generation;
  active.set(invocationId, controller);
  try {
    let seq = 0;
    for await (const event of provider.invoke(params, { signal: controller.signal, model: params.model, invocationId, generation: invokeGeneration })) {
      if (controller.signal.aborted) break;
      if (++seq > MAX_INVOCATION_EVENTS) throw new Error("Plugin event limit exceeded");
      await peer.notify("event", { invocationId, event }, { lane: event.type === "finish" || event.type === "error" ? "control" : "data" });
    }
    return { ok: true, cancelled: controller.signal.aborted };
  } finally { active.delete(invocationId); }
});
peer.handle("cancel", params => { active.get(params?.invocationId)?.abort(); return { cancelled: true }; });
let exiting = false;
function beginExit() {
  if (exiting) return;
  exiting = true;
  for (const controller of active.values()) controller.abort();
  // 先让 shutdown 的 RPC 应答写出；若插件的定时器/子进程不让事件循环退出，
  // 宽限期后强制回收，避免留下孤儿 worker。
  const timer = setTimeout(() => {
    try { peer.close(); } catch {}
    process.exit(0);
  }, 1500);
  timer.unref?.();
}
peer.handle("shutdown", async () => {
  for (const controller of active.values()) controller.abort();
  const timer = setTimeout(() => { try { peer.close(); } catch {} process.exit(0); }, 1500);
  timer.unref?.();
  exiting = true;
  return { stopped: true };
});
peer.once("closed", () => {
  for (const controller of active.values()) controller.abort();
  process.stdin.pause();
  if (!exiting) beginExit();
  else {
    const timer = setTimeout(() => process.exit(0), 500);
    timer.unref?.();
  }
});

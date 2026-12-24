"use strict";
// 将一个未签名脚本包放入单独 Node 子进程，宿主通过有界 stdio RPC 转发管理与流事件。
const { spawn } = require("node:child_process");
const path = require("node:path");
const os = require("node:os");
const { RpcPeer } = require("../../sdk/rpc.cjs");
const protocol = require("../../sdk/provider-protocol.cjs");

function userLocationEnv(env = process.env, platform = process.platform, fallbackHome = os.homedir()) {
  const home = platform === "win32"
    ? env.USERPROFILE || env.HOME || fallbackHome
    : env.HOME || env.USERPROFILE || fallbackHome;
  const out = home ? { HOME: home } : {};
  // Kiro CLI 等本地辅助程序通过 PATH 查找。只保留目录定位和可执行文件路径，
  // 不继承环境中的令牌或云凭据变量。
  if (env.PATH) out.PATH = env.PATH;
  if (env.TEMP) out.TEMP = env.TEMP;
  if (env.TMP) out.TMP = env.TMP;
  if (platform === "win32" && home) {
    out.USERPROFILE = env.USERPROFILE || home;
    // 按 win32 语义拼接：本函数在容器里也会被显式传入 platform="win32" 做环境白名单自检，
    // 用 path.join 在非 Windows 宿主上会产出正斜杠，与真实 win32 目录定位变量不一致。
    out.APPDATA = env.APPDATA || path.win32.join(home, "AppData", "Roaming");
    out.LOCALAPPDATA = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local");
  } else {
    if (env.XDG_CONFIG_HOME) out.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
    if (env.XDG_DATA_HOME) out.XDG_DATA_HOME = env.XDG_DATA_HOME;
  }
  return out;
}

function isolatedProvider({ pkg, dataDir, privateStoreKey, log }) {
  const root = path.resolve(dataDir);
  const packageDir = path.resolve(pkg.destDir);
  const rel = path.relative(path.join(root, "script-packages"), packageDir);
  if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) throw new Error("Script package path escaped its isolated package root");
  // OpenCode TypeScript entry points rely on Node's built-in type stripping.
  // manifest-opencode.json pins Node >=22.6, where this flag is available.
  const child = spawn(process.execPath, ["--experimental-strip-types", path.join(__dirname, "plugin-worker.cjs")], {
    cwd: root,
    env: {
      AGENTHUB_SCRIPT_PLUGIN_DIR: packageDir,
      AGENTHUB_SCRIPT_PLUGIN_NAME: pkg.name,
      AGENTHUB_SCRIPT_PLUGIN_CHANNELS: JSON.stringify(pkg.providers),
      // 宿主注册用的运行期 provider id（含哈希），与 worker 内部按包名推导的
      // provider.id 区分：握手必须回传这个 id，否则宿主会判定 worker 握手不匹配。
      ...(pkg.runtimeProviderId ? { AGENTHUB_SCRIPT_PROVIDER_ID: pkg.runtimeProviderId } : {}),
      AGENTHUB_PLUGIN_DATA_DIR: root,
      // Kiro and similar plugins use the user's standard data roots to find
      // their own CLI/IDE sign-in files. Do not forward arbitrary environment
      // variables or ambient credential variables to third-party workers.
      ...userLocationEnv(),
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      ...(privateStoreKey ? { AGENTHUB_PLUGIN_STORE_KEY: privateStoreKey } : {}),
      ...(process.platform === "win32" ? (() => {
        const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
        const paths = [process.env.PATH, systemRoot, path.join(systemRoot, "System32")].filter(Boolean);
        return { SystemRoot: systemRoot, PATH: [...new Set(paths.join(path.delimiter).split(path.delimiter).filter(Boolean))].join(path.delimiter), PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD" };
      })() : { PATH: process.env.PATH || "/usr/bin:/bin" }),
    }, windowsHide: true, shell: false, stdio: ["pipe", "ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", () => {}); // 脚本日志可能带凭据，不透传到 UI 或 AgentHub 日志。
  const peer = new RpcPeer({ input: child.stdio[3], output: child.stdin, prefix: "h:", remotePrefix: "w:", maxFrameBytes: protocol.LIMITS.frameBytes, maxConcurrent: 64 });
  const queues = new Map();
  // 每个 invoke 的事件队列共享一套字节/条数水位；worker 不经过 SDK 信用窗口，
  // 慢消费者时通过暂停 worker 的事件管道实现真实背压，而不是把正常长流误判为错误。
  const MAX_QUEUE_EVENTS = 4096;
  const MAX_QUEUE_BYTES = 8 * 1024 * 1024;
  const HIGH_WATER_EVENTS = 1024;
  const HIGH_WATER_BYTES = 4 * 1024 * 1024;
  const LOW_WATER_EVENTS = 512;
  const LOW_WATER_BYTES = 2 * 1024 * 1024;
  let queuedEvents = 0;
  let queuedBytes = 0;
  let inputPaused = false;
  const pauseInput = () => {
    if (inputPaused || peer.closed || !child.stdio[3]) return;
    inputPaused = true;
    try { child.stdio[3].pause(); } catch { inputPaused = false; }
  };
  const resumeInput = () => {
    if (!inputPaused || peer.closed) return;
    inputPaused = false;
    try { child.stdio[3].resume(); } catch { /* 管道已关闭 */ }
  };
  const updateFlow = () => {
    if (queuedEvents >= HIGH_WATER_EVENTS || queuedBytes >= HIGH_WATER_BYTES) pauseInput();
    else if (inputPaused && queuedEvents <= LOW_WATER_EVENTS && queuedBytes <= LOW_WATER_BYTES) resumeInput();
  };
  // worker 存活态：崩溃/退出后 alive 变 false。宿主对「已加载」的判定与调用期错误
  // 都以此为准，不再只凭 provider 对象还在就认为脚本包仍在运行。
  let exited = false;
  let exitError = null;
  let readyError = null;
  const alive = () => !peer.closed && !exited && child.exitCode === null;
  peer.handleNotification("event", ({ invocationId, event }) => {
    const queue = queues.get(invocationId);
    if (!queue || queue.ended || !event || typeof event !== "object") return;
    if (!queue.push(event)) peer.call("cancel", { invocationId }).catch(() => {});
  });
  peer.once("closed", error => {
    exitError = exitError || error || new Error("Script worker exited");
    for (const queue of queues.values()) queue.fail(exitError);
    inputPaused = false;
  });
  child.once("exit", code => {
    exited = true;
    exitError = exitError || new Error("Script worker exited with code " + code);
    if (!peer.closed) peer.close(exitError);
  });
  const expectedProviderId = pkg.runtimeProviderId || ("opencode-" + String(pkg.name || "").replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase());
  const ready = peer.call("initialize", { generation: 1, options: pkg.options && typeof pkg.options === "object" && !Array.isArray(pkg.options) ? pkg.options : {} }, { timeoutMs: 30000 }).then(result => {
    if (!protocol.identifier(result?.id) || result.id !== expectedProviderId || JSON.stringify(result.channels) !== JSON.stringify(pkg.providers)) throw new Error("Script worker handshake mismatch");
  });
  ready.catch(error => { readyError = error; });

  async function* invoke(params, ctx) {
    // SDK 的 invoke context 只有 signal/deadlineAt/pool/attempts/limits/request，
    // 没有 invocationId；主仓传入的 invocationId 在 params 里，必须优先从 params 取，
    // 否则会把 undefined 写进 worker 帧、被 worker 以 "Invalid invocation id" 拒绝。
    // （测试/旧调用方把 invocationId 放在 ctx 时保留兼容回退。）
    const id = params?.invocationId ?? ctx?.invocationId;
    if (!protocol.identifier(id)) throw new Error("Invalid invocation id");
    const generation = Number.isSafeInteger(params?.generation) && params.generation >= 1 ? params.generation
      : Number.isSafeInteger(ctx?.generation) && ctx.generation >= 1 ? ctx.generation : 1;
    if (ctx?.signal?.aborted) return;
    try { await ready; }
    catch {
      // 握手失败/worker 未能启动：产出可操作的 error 事件，避免退化成笼统的 UPSTREAM_FAILED。
      yield { type: "error", error: { code: "PLUGIN_LOAD_FAILED", message: "脚本插件 worker 启动或握手失败，请在插件市场页重试加载该脚本包", category: "upstream", scope: "service", replay: "unknown", status: 503 }, invocationId: id, generation, seq: 1 };
      return;
    }
    if (ctx?.signal?.aborted) return;
    if (!alive()) {
      yield { type: "error", error: { code: "PLUGIN_DISCONNECTED", message: "脚本插件 worker 已退出，请在已安装脚本包列表重试加载该脚本包", category: "network", scope: "service", replay: "unknown", status: 503, retryable: true }, invocationId: id, generation, seq: 1 };
      return;
    }
    const queue = createQueue(); queues.set(id, queue);
    // ProviderSession passes the requested model in params. The SDK context is
    // intentionally model-less, so never overwrite a real model with an
    // undefined ctx.model value at this isolation boundary.
    const rpc = peer.call("invoke", { ...params, invocationId: id, generation, ...(ctx?.model !== undefined ? { model: ctx.model } : {}) }, { signal: ctx?.signal, timeoutMs: 0 });
    const cancel = () => peer.call("cancel", { invocationId: id }).catch(() => {});
    const signal = ctx?.signal;
    let cancelListener = null;
    let abortListener = null;
    // 取消时显式拒绝等待队列，避免 worker 管道暂停或事件静默时 invoke 卡到宿主超时。
    const aborted = signal ? new Promise((_, reject) => {
      const onAbort = () => reject(signal.reason || Object.assign(new Error("Invocation cancelled"), { name: "AbortError" }));
      if (signal.aborted) { onAbort(); return; }
      abortListener = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
    }) : new Promise(() => {});
    aborted.catch(() => {});
    if (signal) {
      cancelListener = cancel;
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    }
    try {
      while (true) {
        const next = await Promise.race([queue.next(), rpc.then(() => { queue.end(); return new Promise(() => {}); }, error => Promise.reject(error)), aborted]);
        if (next.done) break;
        yield next.value;
        if (["finish", "error"].includes(next.value.type)) break;
      }
      await rpc;
    } catch (error) {
      if (!signal?.aborted) throw error;
    } finally {
      if (signal && cancelListener) signal.removeEventListener("abort", cancelListener);
      if (signal && abortListener) signal.removeEventListener("abort", abortListener);
      queues.delete(id);
      queue.discard();
    }
  }
  function createQueue() {
    const values = []; let waiter = null; let ended = false; let failure = null;
    const settle = () => { const wake = waiter; waiter = null; wake?.(); };
    const clear = () => {
      for (const item of values) { queuedEvents -= 1; queuedBytes -= item.bytes; }
      values.length = 0;
    };
    return {
      get ended() { return ended; },
      push(value) {
        if (ended) return true;
        let bytes = 0;
        try { bytes = Buffer.byteLength(JSON.stringify(value), "utf8"); } catch { bytes = 256; }
        if (queuedEvents + 1 > MAX_QUEUE_EVENTS || queuedBytes + bytes > MAX_QUEUE_BYTES) {
          failure = Object.assign(new Error("Script worker event queue exceeded limit"), { code: "QUEUE_OVERFLOW" });
          ended = true;
          clear();
          settle();
          updateFlow();
          return false;
        }
        values.push({ value, bytes });
        queuedEvents += 1;
        queuedBytes += bytes;
        updateFlow();
        settle();
        return true;
      },
      fail(error) {
        if (ended) return;
        failure = error;
        ended = true;
        clear();
        settle();
        updateFlow();
      },
      end() { ended = true; settle(); },
      discard() { ended = true; failure = null; clear(); settle(); updateFlow(); },
      next() {
        if (values.length) {
          const item = values.shift();
          queuedEvents -= 1; queuedBytes -= item.bytes;
          updateFlow();
          return Promise.resolve({ value: item.value, done: false });
        }
        if (failure) return Promise.reject(failure);
        if (ended) return Promise.resolve({ done: true });
        return new Promise(resolve => { waiter = () => { waiter = null; resolve(this.next()); }; });
      },
    };
  }
  const provider = {
    id: expectedProviderId, packageName: pkg.name, channels: pkg.providers,
    get alive() { return alive(); },
    get loadError() { return readyError ? String(readyError.message || readyError) : ""; },
    invoke,
    listModels: async (params, ctx) => {
      try { await ready; } catch { throw new Error("脚本插件 worker 启动或握手失败，请在插件市场页重试加载该脚本包"); }
      if (!alive()) throw new Error("脚本插件 worker 已退出，请在已安装脚本包列表重试加载该脚本包");
      const result = await peer.call("listModels", params || {}, { signal: ctx?.signal });
      if (!Array.isArray(result) || result.length > 4096 || result.some(model => !model || !protocol.identifier(model.id))) throw new Error("Invalid script worker model catalog");
      protocol.jsonValue(result);
      return result;
    },
  };
  provider.ready = ready;
  const hooks = { "models.refresh": "refreshModels", "usage.query": "queryUsage", "checkin.claim": "checkin", claim: "claim", "claim.status": "claimStatus", "login.start": "loginStart", "login.poll": "loginPoll", "login.cancel": "loginCancel", "account.view": "accountView", "account.identity": "accountIdentity", "account.normalize": "accountNormalize", "admin.action": "adminAction" };
  for (const [method, name] of Object.entries(hooks)) provider[name] = async ({ channel, payload = {} }) => {
    try { await ready; } catch { return { supported: false, message: "脚本插件 worker 启动或握手失败，请重试加载该脚本包" }; }
    if (!alive()) return { supported: false, message: "脚本插件 worker 已退出，请重试加载该脚本包" };
    const result = await peer.call("manage", { method, channel, payload }, { timeoutMs: 60000 });
    return result?.supported ? result.result : { supported: false, message: result?.message || "operation not supported" };
  };
  // 幂等：重复 stop 或 worker 已崩溃后 stop 都不抛出。
  // 必须等子进程 exit 再返回：Windows 上 kill 后进程句柄尚未释放，调用方紧接着 rmSync
  // 隔离目录会吃 EBUSY。已退出则跳过等待，超时兜底避免异常进程卡住 stop。
  provider.stop = async () => {
    if (!peer.closed) { try { await peer.call("shutdown", {}, { timeoutMs: 1000 }); } catch {} try { peer.close(); } catch {} }
    if (!exited && child.exitCode === null) {
      try { child.kill(); } catch {}
      await Promise.race([
        new Promise(resolve => child.once("exit", resolve)),
        new Promise(resolve => setTimeout(resolve, 2000)),
      ]);
    }
  };
  ready.catch(error => { readyError = error; try { log?.("warn", "opencode-worker", String(error.message || error)); } catch {} try { child.kill(); } catch {} });
  return provider;
}

module.exports = { isolatedProvider, userLocationEnv };

"use strict";
// OpenCode 脚本包市场控制面：目录查询、隔离安装与本地登记，不执行 npm 生命周期脚本。
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const registry = require("./registry.cjs");
const install = require("./install.cjs");
const entries = require("./entries.cjs");
const semver = require("semver");

const COMMUNITY_URL = "https://cdn.agent2api.dev/agent2api/feeds/community/catalog.json";
const COMMUNITY_FALLBACK_URL = "https://agent2api.dev/api/plugins/community/catalog";
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_PACKUMENT_BYTES = 16 * 1024 * 1024;
const CACHE_MS = 5 * 60 * 1000;
const PROVIDER_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_DEPENDENCIES = 128;
const MAX_DEPENDENCY_DEPTH = 12;
const MAX_TOTAL_UNPACKED = 256 * 1024 * 1024;
const MAX_TOTAL_DOWNLOAD = 128 * 1024 * 1024;
const MAX_TOTAL_METADATA = 64 * 1024 * 1024;
const MAX_TOTAL_ARCHIVE_ENTRIES = 32768;
const MAX_ACTIVE_PACKAGES = 16;

async function safeHttpFetch(input, { signal, timeoutMs, accept = "application/json" }, allowedHosts) {
  let target = new URL(String(input));
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (target.protocol !== "https:" || !allowedHosts.includes(target.hostname) || (target.port && target.port !== "443") || target.username || target.password) {
      throw new Error("Remote source origin is not allowed");
    }
    const response = await fetch(target, { signal, redirect: "manual", headers: { accept, "user-agent": "AgentHub-OpenCode-Market" } });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    if (!location || redirects === 5) throw new Error("Too many or invalid source redirects");
    try { await response.body?.cancel(); } catch {}
    target = new URL(location, target);
  }
  throw new Error("Too many source redirects");
}

async function boundedFetch(url, { signal, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Market request timed out")), timeoutMs);
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const response = await safeHttpFetch(url, { signal: controller.signal, timeoutMs }, ["cdn.agent2api.dev", "agent2api.dev", "registry.npmjs.org", "api.github.com"]);
    if (!response.ok) { try { await response.body?.cancel(); } catch {} throw new Error("Directory returned HTTP " + response.status); }
    const length = Number(response.headers.get("content-length") || 0);
    if (length > MAX_JSON_BYTES) { try { await response.body?.cancel(); } catch {} throw new Error("Directory response exceeds 8 MiB"); }
    if (!response.body?.getReader) {
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_JSON_BYTES) throw new Error("Directory response exceeds 8 MiB");
      return JSON.parse(text);
    }
    const reader = response.body.getReader();
    const chunks = []; let total = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_JSON_BYTES) { await reader.cancel(); throw new Error("Directory response exceeds 8 MiB"); }
      chunks.push(Buffer.from(part.value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

async function fetchCommunityCatalog(fetchImpl, signal) {
  let primaryError;
  for (const url of [COMMUNITY_URL, COMMUNITY_FALLBACK_URL]) {
    try {
      const json = await fetchImpl(url, { signal });
      if (!json || json.schemaVersion !== 1 || !Array.isArray(json.entries)) throw new Error("社区插件目录格式无效");
      return registry.parseCommunityCatalog(json);
    } catch (error) {
      if (!primaryError) primaryError = error;
      else throw new Error("社区插件目录主源和备用源均不可用：" + String(error?.message || error).slice(0, 300));
    }
  }
  throw primaryError || new Error("社区插件目录暂不可用");
}

async function installFetch(url, { signal, timeoutMs = 30000, accept = "application/json", maxBytes } = {}) {
  const target = new URL(String(url));
  if (target.protocol !== "https:" || !["registry.npmjs.org", "api.github.com", "codeload.github.com", "raw.githubusercontent.com", "agent2api.dev"].includes(target.hostname)
    || (target.port && target.port !== "443") || target.username || target.password) {
    throw new Error("Package download host is not allowed");
  }
  const controller = new AbortController();
  // timeoutMs 表示「连续多久没收到首包/新数据」；慢速网络下载大包不再被一个 30 秒总计时器拦腰截断。
  // 另设 10 分钟总上限，防止极慢滴流无限挂住。
  const totalTimer = setTimeout(() => controller.abort(new Error("Package download timed out")), 10 * 60 * 1000);
  let idleTimer = null;
  const touch = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error("Package download timed out")), timeoutMs);
  };
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  let settled = false;
  const cleanup = () => {
    if (settled) return; settled = true;
    clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
    signal?.removeEventListener("abort", abort);
  };
  touch();
  try {
    const response = await safeHttpFetch(target, { signal: controller.signal, timeoutMs, accept }, ["registry.npmjs.org", "api.github.com", "codeload.github.com", "raw.githubusercontent.com", "agent2api.dev"]);
    touch();
    if (!response.ok) {
      try { await response.body?.cancel(); } catch {}
      const error = new Error("Package source returned HTTP " + response.status);
      error.statusCode = response.status;
      throw error;
    }
    const length = Number(response.headers.get("content-length") || 0);
    const isArchive = target.hostname === "codeload.github.com" || target.pathname.includes("/-/") || target.pathname.endsWith(".tgz")
      || target.hostname === "agent2api.dev" && target.pathname.endsWith("/magpie-file");
    const requestedJsonLimit = Number.isSafeInteger(maxBytes) && maxBytes >= MAX_JSON_BYTES && maxBytes <= 16 * 1024 * 1024 ? maxBytes : 0;
    const jsonLimit = requestedJsonLimit || (accept.includes("application/vnd.npm.install-v1+json") ? MAX_PACKUMENT_BYTES : MAX_JSON_BYTES);
    const responseLimit = isArchive ? install.MAX_TGZ_BYTES : jsonLimit;
    if (length > responseLimit) { try { await response.body?.cancel(); } catch {} throw new Error("Package response exceeds size limit"); }
    const readBytes = async (max, onBytes = () => {}) => {
      if (length > max) { onBytes(length); try { await response.body?.cancel(); } catch {} throw new Error("Package response exceeds size limit"); }
      if (!response.body?.getReader) {
        const bytes = Buffer.from(await response.arrayBuffer());
        touch();
        onBytes(bytes.length);
        if (bytes.length > max) throw new Error("Package response exceeds size limit");
        return bytes;
      }
      const reader = response.body.getReader(); const chunks = []; let total = 0;
      while (true) {
        const part = await reader.read(); if (part.done) break;
        touch();
        total += part.value.byteLength;
        onBytes(total);
        if (total > max) { await reader.cancel(); throw new Error("Package response exceeds size limit"); }
        chunks.push(Buffer.from(part.value));
      }
      return Buffer.concat(chunks);
    };
    const wrapped = {
      bytesRead: 0,
      json: async () => { try { const bytes = await readBytes(jsonLimit, size => { wrapped.bytesRead = size; }); return JSON.parse(bytes.toString("utf8")); } finally { cleanup(); } },
      arrayBuffer: async () => {
        try {
          // Buffer.buffer can be a larger pooled ArrayBuffer. Returning it from
          // offset zero may append unrelated slab bytes to small archives and
          // make the subsequent SRI/tar validation fail nondeterministically.
          const bytes = await readBytes(install.MAX_TGZ_BYTES);
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        } finally { cleanup(); }
      },
    };
    return wrapped;
  } catch (error) { cleanup(); throw error; }
}

function safeInstalled(pkg) {
  return { id: pkg.id, name: pkg.name, version: pkg.version, providers: [...(pkg.providers || [])], source: pkg.source || "", enabled: pkg.enabled !== false, installedAt: Number(pkg.installedAt) || 0, error: pkg.error || "" };
}

function sourceIdentity(source) {
  const parsed = install.parseSource(source);
  if (parsed?.kind === "npm") return (String(source).startsWith("magpie:") ? "magpie:" : "npm:") + parsed.name.toLowerCase();
  if (parsed?.kind === "github") return "github:" + parsed.owner.toLowerCase() + "/" + parsed.repo.toLowerCase();
  return "";
}

function isHostProvidedPeer(name) {
  return name === "@opencode/plugin" || name.startsWith("@opencode/")
    || name.startsWith("@earendil-works/pi-") || name.startsWith("@mariozechner/pi-");
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

class ScriptMarket {
  constructor({ dataDir, store, fetchImpl = boundedFetch, downloadFetch = installFetch }) {
    this.dataDir = dataDir;
    this.store = store;
    this.fetchImpl = fetchImpl;
    this.downloadFetch = downloadFetch;
    this.cache = null;
    this.cacheAt = 0;
  }

  async catalog({ source = "all", query = "", force = false, signal } = {}) {
    if (this.store.loadError) throw new Error("脚本包登记文件无法读取，已暂停市场操作：" + this.store.loadError.message);
    const allowed = ["all", "community", "magpie", "npm", "github"];
    if (!allowed.includes(source)) throw new Error("Unsupported script market source");
    const keyword = String(query || "").trim().slice(0, 120);
    let rows = [];
    const addNpm = async () => {
      if (!keyword) return;
      const url = "https://registry.npmjs.org/-/v1/search?text=" + encodeURIComponent(keyword) + "&size=100";
      const json = await this.fetchImpl(url, { signal });
      for (const item of json.objects || []) {
        const p = item.package || {};
        const entry = registry.normalizeMagpieEntry({ name: p.name, label: p.name, version: p.version, publisher: "third-party", summary: { description: p.description || "" }, repository: p.links?.repository, homepage: p.links?.homepage });
        if (entry) { entry.source = entry.name; entry.selector = p.version || "latest"; rows.push(entry); }
      }
    };
    const addGithub = async () => {
      if (!keyword) return;
      const url = "https://api.github.com/search/repositories?q=" + encodeURIComponent(keyword + " topic:magpie-plugin") + "&per_page=100";
      const json = await this.fetchImpl(url, { signal });
      for (const repo of json.items || []) {
        const source = "github:" + repo.full_name;
        const name = repo.name;
        const branch = typeof repo.default_branch === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(repo.default_branch)
          && !repo.default_branch.includes("..") && !repo.default_branch.endsWith("/") && !repo.default_branch.includes("//")
          ? repo.default_branch : "main";
        const entry = registry.normalizeMagpieEntry({ name, label: repo.full_name, version: branch, publisher: "third-party", summary: { description: repo.description || "" }, repository: repo.html_url, stars: repo.stargazers_count });
        if (entry) { entry.source = source; entry.selector = branch; entry.repository = repo.html_url; rows.push(entry); }
      }
    };
    const wantsCommunity = ["all", "community", "magpie"].includes(source);
    const refresh = wantsCommunity && (force || !this.cache || Date.now() - this.cacheAt > CACHE_MS);
    const errors = [];
    if (refresh) {
      try {
        const base = [];
        base.push(...await fetchCommunityCatalog(this.fetchImpl, signal));
        this.cache = base;
        this.cacheAt = Date.now();
      } catch (error) {
        errors.push(String(error?.message || error));
      }
    }
    if (source === "all" || source === "community" || source === "magpie") rows.push(...(this.cache || []));
    const lookups = [];
    if (source === "all" || source === "npm") lookups.push(addNpm().catch(error => errors.push(String(error?.message || error))));
    if (source === "all" || source === "github") lookups.push(addGithub().catch(error => errors.push(String(error?.message || error))));
    await Promise.all(lookups);
    if (!rows.length && errors.length) throw new Error(errors.join("; ").slice(0, 500));
    const byName = new Map();
    for (const row of rows) {
      if (!row || byName.size >= 2000) continue;
      const existing = byName.get(row.name);
      if (!existing) { byName.set(row.name, row); continue; }
      const existingRank = existing.publisher === "third-party" ? 1 : 0;
      const rowRank = row.publisher === "third-party" ? 1 : 0;
      if (rowRank < existingRank) { byName.set(row.name, row); continue; }
      // 同一来源类型的同名条目：可安装的版本优先于目录标注为不可安装的版本。
      // 不同来源类型（社区目录条目 vs npm 搜索结果）不互相覆盖，避免同名 npm 包
      // 顶掉社区目录的不可安装提示。
      if (rowRank === existingRank && existing.installable === false && row.installable !== false
        && sourceIdentity(existing.source) !== "" && sourceIdentity(existing.source) === sourceIdentity(row.source)) byName.set(row.name, row);
    }
    const q = keyword.toLowerCase();
    const installedByName = new Map(this.store.registry.map(pkg => [pkg.name, pkg]));
    const installedByIdentity = new Map();
    for (const pkg of this.store.registry) {
      const identity = sourceIdentity(pkg.source);
      if (identity && !installedByIdentity.has(identity)) installedByIdentity.set(identity, pkg);
    }
    return [...byName.values()].filter(row => source !== "magpie" || row.source?.startsWith("magpie:") || row.name.startsWith("@magpie-community/") || row.name.startsWith("magpie-") || /^opencode-.*-auth$/.test(row.name))
      .filter(row => !q || [row.name, row.label, row.summary?.description].some(value => String(value || "").toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name)).map(row => {
        const rowIdentity = sourceIdentity(row.source);
        const current = (rowIdentity && installedByIdentity.get(rowIdentity)) || installedByName.get(row.name);
        const sameSource = !!(current && rowIdentity && sourceIdentity(current.source) === rowIdentity);
        const currentVersion = String(current?.version || "");
        const rowVersion = String(row.version || "");
        const updateAvailable = !!(sameSource && install.parseSource(row.source)?.kind === "npm"
          && semver.valid(currentVersion) && semver.valid(rowVersion) && semver.gt(rowVersion, currentVersion));
        return { ...row, installed: !!current, installedVersion: current?.version || "", installedSource: current?.source || "", updateAvailable };
      });
  }

  list() {
    if (this.store.loadError) return { ok: false, packages: [], message: "脚本包登记文件无法读取，已停止变更操作：" + this.store.loadError.message };
    return { ok: true, packages: this.store.registry.map(safeInstalled) };
  }

  setEnabled({ id, name, enabled } = {}) {
    if (this.store.loadError) throw new Error("脚本包登记文件无法读取，已停止变更操作：" + this.store.loadError.message);
    if (typeof enabled !== "boolean") throw new Error("脚本包启停状态无效");
    const target = String(id || name || "").slice(0, 180);
    const pkg = this.store.registry.find(item => item.id === target || item.name === target);
    if (!pkg) return { ok: false, message: "脚本包未安装" };
    if ((pkg.enabled !== false) === enabled) return { ok: true, unchanged: true, enabled, package: safeInstalled(pkg) };
    if (enabled && this.store.registry.filter(item => item.enabled !== false).length >= MAX_ACTIVE_PACKAGES) {
      throw new Error("同时启用的脚本包已达 16 个上限；请先停用一个再启用");
    }
    if (!this.store.update(pkg.id, { enabled, error: null })) return { ok: false, message: "脚本包状态保存失败" };
    return { ok: true, enabled, package: safeInstalled(this.store.get(pkg.id)) };
  }

  async installOne({ name, source, selector, providers = [], signal } = {}) {
    if (this.store.loadError) throw new Error("脚本包登记文件无法读取，已停止变更操作：" + this.store.loadError.message);
    if (typeof source !== "string" || source.length > 400 || typeof name !== "string" || name.length > 180
      || selector !== undefined && (typeof selector !== "string" || selector.length > 120)) throw new Error("Invalid script package request");
    if (source.startsWith("file:")) throw new Error("本地路径安装未开放；请使用 npm、Magpie 或 GitHub 来源");
    const parsed = install.parseSource(source, selector);
    if (!parsed || parsed.kind === "local") throw new Error("无效或不支持的脚本包来源");
    if (parsed.kind === "npm" && parsed.name !== name) throw new Error("安装包名与 npm 来源不一致");
    const requestedIdentity = sourceIdentity(source);
    // Magpie feed 的不可安装记录可能仍带 GitHub source（例如尚未发版的包）。
    // 用安装 IPC 再核对一次目录状态，不能只依赖渲染层按钮禁用。
    let catalogRow = this.cache?.find(entry => entry.name === name && entry.source === source);
    let communityCatalog = null;
    const loadCommunity = async () => {
      if (!communityCatalog) communityCatalog = await this.catalog({ source: "community", signal });
      return communityCatalog;
    };
    if (!catalogRow && (source.startsWith("magpie:") || source.startsWith("github:"))) {
      const catalog = await loadCommunity();
      catalogRow = catalog.find(entry => entry.name === name && entry.source === source)
        || (requestedIdentity ? catalog.find(entry => sourceIdentity(entry.source) === requestedIdentity) : undefined);
    }
    if (catalogRow?.installable === false) throw new Error(catalogRow.unavailableReason || "该 Magpie 插件暂不可安装");
    const current = this.store.registry.find(item => item.name === name)
      || (requestedIdentity ? this.store.registry.find(item => sourceIdentity(item.source) === requestedIdentity) : undefined);
    if (current && sourceIdentity(current.source) && requestedIdentity && sourceIdentity(current.source) !== requestedIdentity) {
      throw new Error("已安装包来自另一来源；请先卸载，再从新来源安装");
    }
    if (!current && this.store.registry.filter(item => item.enabled !== false).length >= MAX_ACTIVE_PACKAGES) throw new Error("同时启用的脚本包已达 16 个上限；请先卸载一个再安装");
    const normalizedProviders = Array.isArray(providers) ? [...new Set(providers.filter(item => typeof item === "string" && PROVIDER_ID.test(item)))].slice(0, 64) : [];
    const root = path.join(this.dataDir, "script-packages");
    const staging = path.join(root, ".staging-" + randomUUID());
    fs.mkdirSync(root, { recursive: true });
    try {
      const result = await install.installPackage({ source, selector, fetchImpl: this.downloadFetch, destDir: staging, expectedName: parsed.kind === "npm" ? name : undefined, signal });
      if (current && current.version === result.version && current.sha256 === result.sha256) throw new Error("该包的当前版本已安装");
      const pkgJson = JSON.parse(fs.readFileSync(path.join(staging, "package.json"), "utf8").replace(/^\uFEFF/, ""));
      const found = await entries.manifestEntries(staging, pkgJson);
      if (!found.length) throw new Error("包内未发现可运行的 OpenCode 插件入口");
      const dependencyState = { count: 0, entries: result.archiveEntries || 0, unpacked: result.unpackedBytes || 0, downloaded: result.archiveBytes || 0, ancestry: new Set([pkgJson.name + "@" + pkgJson.version]) };
      if (dependencyState.downloaded > MAX_TOTAL_DOWNLOAD) throw new Error("脚本包下载总量超过 128 MiB");
      if (dependencyState.unpacked > MAX_TOTAL_UNPACKED) throw new Error("脚本包及依赖解包总量超过 256 MiB");
      if (dependencyState.entries > MAX_TOTAL_ARCHIVE_ENTRIES) throw new Error("脚本包及依赖文件条目超过 32768 项");
      await this.installDependencies(staging, pkgJson, signal, dependencyState, 0);
      const destDir = path.join(root, result.name.replace(/[^a-zA-Z0-9_.-]/g, "_") + "-" + result.version.replace(/[^a-zA-Z0-9_.-]/g, "_") + "-" + result.sha256.slice(0, 12));
      if (fs.existsSync(destDir)) {
        const referenced = this.store.registry.some(item => item && path.resolve(String(item.destDir || "")) === path.resolve(destDir));
        if (referenced) throw new Error("该版本已存在；请从已安装列表刷新");
        // 卸载/回滚会保留旧版本目录；登记里已无引用的孤儿目录必须清掉再重装，
        // 否则「卸载 → 再装同一版本」永远被残留目录挡住。
        fs.rmSync(destDir, { recursive: true, force: true });
      }
      fs.renameSync(staging, destDir);
      try {
        const derivedProvider = result.name.split("/").pop().replace(/^(?:opencode-|magpie-)/, "").replace(/-auth$/, "").toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^[^a-z]+/, "").slice(0, 64);
        const finalProviders = normalizedProviders.length ? normalizedProviders
          : [PROVIDER_ID.test(derivedProvider) ? derivedProvider : "opencode-plugin"].filter(Boolean);
        const record = this.store.add({ name: result.name, version: result.version, destDir, sha256: result.sha256, commitSha: result.commitSha,
          providers: finalProviders,
          source: String(source).slice(0, 240), enabled: current ? current.enabled !== false : true });
        // 升级成功后清理旧版本目录：登记已指向新目录，旧目录不再可回滚，
        // 留着只会在 script-packages 里堆积孤儿；安装失败/回滚不走这里，旧目录原样保留。
        const previousDir = current?.destDir ? path.resolve(String(current.destDir)) : "";
        if (previousDir && previousDir !== path.resolve(destDir)) {
          try {
            const relOld = path.relative(path.resolve(root), previousDir);
            const stillReferenced = this.store.registry.some(item => item !== record && item && item.destDir && path.resolve(String(item.destDir)) === previousDir);
            if (relOld && !path.isAbsolute(relOld) && relOld !== ".." && !relOld.startsWith(".." + path.sep) && !stillReferenced) fs.rmSync(previousDir, { recursive: true, force: true });
          } catch { /* 旧目录清理失败不影响升级结果 */ }
        }
        return { ok: true, updated: !!current, package: safeInstalled(record), warning: "已安装运行依赖（不执行生命周期脚本）。第三方脚本会以当前用户权限运行；请只安装你信任的来源。" };
      } catch (error) { fs.rmSync(destDir, { recursive: true, force: true }); throw error; }
    } finally { try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* 失败暂存目录由后续启动清理 */ } }
  }

  async installDependencies(packageDir, manifest, signal, state, depth) {
    if (depth > MAX_DEPENDENCY_DEPTH) throw new Error("脚本包依赖层级超过限制");
    const dependencyMap = plainObject(manifest.dependencies);
    const optionalMap = plainObject(manifest.optionalDependencies);
    const peerMap = plainObject(manifest.peerDependencies);
    const dependencies = { ...dependencyMap, ...optionalMap, ...peerMap };
    const peerNames = new Set(Object.keys(peerMap));
    const peerOptional = new Set([
      ...Object.keys(optionalMap),
      ...Object.entries(plainObject(manifest.peerDependenciesMeta)).filter(([, value]) => value?.optional).map(([name]) => name),
    ]);
    for (const [name, range] of Object.entries(dependencies)) {
      signal?.throwIfAborted?.();
      if (peerNames.has(name) && isHostProvidedPeer(name)) continue;
      if (!entries.validPackageName(name) || typeof range !== "string" || range.length > 120 || /^(?:file:|link:|git\+|github:|https?:|npm:)/i.test(range)) {
        if (peerOptional.has(name)) continue;
        throw new Error("脚本包依赖声明无效或不支持：" + String(name).slice(0, 180));
      }
      if (++state.count > MAX_DEPENDENCIES) throw new Error("脚本包依赖总数超过 128");
      const dest = path.join(packageDir, "node_modules", ...name.split("/"));
      const packageUrl = "https://registry.npmjs.org/" + encodeURIComponent(name).replace(/%2f/gi, "%2F").replace(/^%40/, "@");
      let existingVersion = "";
      try {
        const current = JSON.parse(fs.readFileSync(path.join(dest, "package.json"), "utf8"));
        if (current.name === name && entries.validVersion(String(current.version || ""))) existingVersion = current.version;
      } catch {}
      if (existingVersion && semver.validRange(range) && semver.satisfies(existingVersion, range)) continue;
      let metadata;
      let metadataResponse;
      try {
        metadataResponse = await this.downloadFetch(packageUrl, { signal, accept: "application/vnd.npm.install-v1+json" });
        metadata = await metadataResponse.json();
      }
      catch (error) {
        state.metadataBytes = (state.metadataBytes || 0) + (Number(metadataResponse?.bytesRead) || 0);
        if (state.metadataBytes > MAX_TOTAL_METADATA) throw new Error("脚本包依赖元数据总量超过 64 MiB");
        if (peerOptional.has(name)) { if (existingVersion) fs.rmSync(dest, { recursive: true, force: true }); continue; }
        throw new Error("无法解析脚本依赖 " + name + "@" + range + "：" + String(error.message || error).slice(0, 240));
      }
      state.metadataBytes = (state.metadataBytes || 0) + (Number(metadataResponse.bytesRead) || 0);
      if (state.metadataBytes > MAX_TOTAL_METADATA) throw new Error("脚本包依赖元数据总量超过 64 MiB");
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error("npm 依赖元信息格式无效：" + name);
      let version = "";
      const versions = plainObject(metadata.versions);
      if (metadata.name === name && semver.validRange(range)) {
        version = semver.maxSatisfying(Object.keys(versions).filter(entries.validVersion), range) || "";
      } else if (metadata.name === name && /^[A-Za-z0-9._-]{1,80}$/.test(range)) {
        version = String(plainObject(metadata["dist-tags"])[range] || "");
      }
      const selected = versions[version];
      if (!selected || typeof selected !== "object" || metadata.name !== name || !entries.validVersion(version) || !selected?.dist?.tarball || !selected.dist.integrity) {
        if (peerOptional.has(name)) { if (existingVersion) fs.rmSync(dest, { recursive: true, force: true }); continue; }
        throw new Error("npm 依赖元信息无效或没有匹配版本：" + name + "@" + range);
      }
      if (existingVersion === version) continue;
      let archiveUrl;
      try { archiveUrl = new URL(String(selected.dist.tarball)); } catch { throw new Error("npm 依赖 tarball 地址无效：" + name + "@" + version); }
      if (archiveUrl.protocol !== "https:" || archiveUrl.hostname.toLowerCase() !== "registry.npmjs.org" || archiveUrl.port || archiveUrl.username || archiveUrl.password)
        throw new Error("npm 依赖 tarball 不在 registry.npmjs.org：" + name + "@" + version);
      const archive = await this.downloadFetch(archiveUrl.href, { signal });
      const tgz = Buffer.from(await archive.arrayBuffer());
      state.downloaded += tgz.length;
      if (state.downloaded > MAX_TOTAL_DOWNLOAD) throw new Error("脚本包依赖下载总量超过 128 MiB");
      const integrity = entries.verifyIntegrity(tgz, selected.dist.integrity);
      if (!integrity.ok) throw new Error("依赖完整性校验失败：" + name + "@" + version);
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const { manifest: childManifest, total, entries: archiveEntries } = install.unpackPackage(tgz, dest);
      if (childManifest.name !== name || childManifest.version !== version) throw new Error("npm 依赖包名或版本不匹配：" + name + "@" + version);
      state.unpacked += total;
      if (state.unpacked > MAX_TOTAL_UNPACKED) throw new Error("脚本包依赖解包总量超过 256 MiB");
      state.entries = (state.entries || 0) + archiveEntries;
      if (state.entries > MAX_TOTAL_ARCHIVE_ENTRIES) throw new Error("脚本包及依赖文件条目超过 32768 项");
      const key = name + "@" + version;
      if (!state.ancestry.has(key)) {
        state.ancestry.add(key);
        await this.installDependencies(dest, childManifest, signal, state, depth + 1);
        state.ancestry.delete(key);
      }
    }
  }

  uninstallOne({ id, name } = {}) {
    if (this.store.loadError) throw new Error("脚本包登记文件无法读取，已停止变更操作：" + this.store.loadError.message);
    const target = String(id || name || "").slice(0, 180);
    const pkg = this.store.registry.find(item => item.id === target || item.name === target);
    if (!pkg) return { ok: false, message: "脚本包未安装" };
    this.store.remove(pkg.id);
    return { ok: true, package: safeInstalled(pkg), warning: "包文件保留在本机数据目录中，便于回滚；可手动清理旧版本目录。" };
  }
}

module.exports = { ScriptMarket, boundedFetch, installFetch, COMMUNITY_URL, COMMUNITY_FALLBACK_URL, MAX_JSON_BYTES, MAX_PACKUMENT_BYTES, CACHE_MS, MAX_DEPENDENCIES, MAX_DEPENDENCY_DEPTH, MAX_TOTAL_UNPACKED, MAX_TOTAL_DOWNLOAD, MAX_TOTAL_METADATA, MAX_TOTAL_ARCHIVE_ENTRIES, MAX_ACTIVE_PACKAGES };

"use strict";
// 已装包 ↔ AgentHub channel 登记（registry-store.cjs）。
// 维护已安装 OpenCode 插件清单（JSON），按包名+版本记录目录路径、providers、channel 绑定。
// AgentHub 侧简化为内存对象（无数据库），写入采用临时文件原子替换并带失败回滚。
const fs = require("node:fs");
const path = require("node:path");

const MAX_OPTIONS_BYTES = 64 * 1024;

function safeOptions(value, fallback = {}) {
  if (value === undefined) return fallback;
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  try {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text, "utf8") > MAX_OPTIONS_BYTES) return fallback;
    return JSON.parse(text);
  } catch { return fallback; }
}

function safeChannelState(providers, value) {
  const result = {};
  for (const provider of providers || []) result[provider] = !(value && value[provider] === false);
  return result;
}

function safeTimestamp(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
}
const crypto = require("node:crypto");
const { validPackageName, validVersion } = require("./entries.cjs");

const IDENT = /^[a-zA-Z0-9_@\/\-\.\+]{1,180}$/;

function pkgId(name) { return "script-" + crypto.createHash("sha256").update(name, "utf8").digest("hex").slice(0, 24); }

class InstalledStore {
  constructor({ dataDir, maxPackages = 64 }) {
    Object.assign(this, { dataDir, maxPackages });
    this.registry = [];
    this.identities = {}; // pkgId -> { original: alias }
    this.loadError = null;
    if (dataDir) this._load();
  }

  _load() {
    const file = path.join(this.dataDir, "opencode-packages.json");
    let raw;
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Installed package registry is not a regular file");
      if (stat.size > 2 * 1024 * 1024) throw new Error("Installed package registry exceeds 2 MiB");
      raw = fs.readFileSync(file);
    }
    catch (e) {
      if (e.code === "ENOENT") return; // 首次运行：还没有登记文件
      this.registry = [];
      this.identities = {};
      this.loadError = e;
      return;
    }
    try {
      if (raw.length > 2 * 1024 * 1024) throw new Error("Installed package registry exceeds 2 MiB");
      const j = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, ""));
      if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("Installed package registry is not an object");
      const root = path.resolve(this.dataDir, "script-packages");
      let realRoot = "";
      try {
        if (!fs.lstatSync(root).isSymbolicLink()) realRoot = fs.realpathSync(root);
      } catch { /* script-packages 目录不存在时按下列目录检查兜底 */ }
      // 单条结构性问题（id 不合法/重复、路径逃逸、providers 格式错误）只丢弃该条；
      // 目录缺失、package.json 读不到这类文件系统问题保留登记项，交给加载器逐包报告，
      // 避免一个损坏的包把整份登记文件判成 loadError、连带冻结所有其他脚本包与市场写操作。
      const pathSafe = (dir, name) => {
        if (!fs.existsSync(dir)) return true;
        let stat;
        try { stat = fs.lstatSync(dir); } catch { return true; }
        if (stat.isSymbolicLink()) return false;
        if (!stat.isDirectory()) return false;
        if (!realRoot) return false;
        let real;
        try { real = fs.realpathSync(dir); } catch { return true; }
        const realRel = path.relative(realRoot, real);
        if (!realRel || path.isAbsolute(realRel) || realRel === ".." || realRel.startsWith(".." + path.sep)) return false;
        let manifestStat;
        try { manifestStat = fs.lstatSync(path.join(real, "package.json")); } catch { return true; }
        if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size > 1024 * 1024) return false;
        const manifest = JSON.parse(fs.readFileSync(path.join(real, "package.json"), "utf8"));
        return manifest && manifest.name === name;
      };
      const seen = new Set();
      const kept = [];
      for (const pkg of Array.isArray(j.packages) ? j.packages : []) {
        if (!pkg || !validPackageName(pkg.name) || !validVersion(String(pkg.version || "")) || pkg.id !== pkgId(pkg.name) || seen.has(pkg.id)) continue;
        if (typeof pkg.destDir !== "string" || !path.isAbsolute(pkg.destDir) || pkg.destDir.includes("\0")) continue;
        const dir = path.resolve(pkg.destDir); const rel = path.relative(root, dir);
        if (!rel || rel === "." || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) continue;
        let safe = true;
        try { safe = pathSafe(dir, pkg.name); } catch { safe = true; /* 目录/清单不可读：保留登记项，由加载器按包报告 */ }
        if (!safe) continue;
        if (!Array.isArray(pkg.providers) || !pkg.providers.length || pkg.providers.length > 64 || pkg.providers.some(value => typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value))) continue;
        if (pkg.sha256 && !/^[a-f0-9]{64}$/.test(pkg.sha256)) continue;
        const cleanProviders = [...new Set(pkg.providers)];
        const cleanCommit = typeof pkg.commitSha === "string" && /^[a-f0-9]{7,40}$/i.test(pkg.commitSha) ? pkg.commitSha : "";
        const cleanSelector = typeof pkg.selector === "string" && pkg.selector.length <= 160 && !/[\x00-\x1f\x7f]/.test(pkg.selector) ? pkg.selector : "";
        const clean = {
          ...pkg,
          destDir: dir,
          providers: cleanProviders,
          selector: cleanSelector,
          commitSha: cleanCommit,
          options: safeOptions(pkg.options, {}),
          channelEnabled: safeChannelState(cleanProviders, pkg.channelEnabled),
          enabled: pkg.enabled !== false,
          installedAt: safeTimestamp(pkg.installedAt),
          updatedAt: safeTimestamp(pkg.updatedAt),
        };
        seen.add(pkg.id); kept.push(clean);
      }
      this.registry = kept.slice(0, this.maxPackages);
      const identities = {};
      if (j.identities && typeof j.identities === "object" && !Array.isArray(j.identities)) {
        for (const [id, aliases] of Object.entries(j.identities)) {
          if (!/^script-[a-f0-9]{24}$/.test(id) || !aliases || typeof aliases !== "object" || Array.isArray(aliases)) continue;
          const cleanAliases = {};
          for (const [original, alias] of Object.entries(aliases)) {
            if (typeof original === "string" && IDENT.test(original) && typeof alias === "string" && IDENT.test(alias))
              cleanAliases[original] = alias;
          }
          identities[id] = cleanAliases;
        }
      }
      this.identities = identities;
    }
    catch (e) {
      // 登记文件存在但内容/目录结构异常：保留原文件并阻断写操作，
      // 不能把它当成「首次运行」静默清空（否则下次保存会覆盖用户已装包清单）。
      this.registry = [];
      this.identities = {};
      this.loadError = e;
    }
  }

  _save() {
    if (!this.dataDir) return;
    if (this.loadError) throw new Error("脚本包登记文件无法读取，已拒绝覆盖：" + this.loadError.message);
    const file = path.join(this.dataDir, "opencode-packages.json");
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = file + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
    try { fs.writeFileSync(tmp, JSON.stringify({ packages: this.registry, identities: this.identities }, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" }); fs.renameSync(tmp, file); }
    finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
    try { fs.chmodSync(file, 0o600); } catch {}
  }

  add({ name, version, destDir, sha256, commitSha, providers, icon, source, selector, options, enabled, channelEnabled }) {
    if (this.loadError) throw new Error("脚本包登记文件无法读取，已拒绝修改：" + this.loadError.message);
    if (!IDENT.test(name) || !validPackageName(name) || !validVersion(String(version || ""))) throw new Error("Invalid package identity");
    if (typeof destDir !== "string" || !path.isAbsolute(destDir) || destDir.includes("\0")) throw new Error("Package directory is outside the managed script package root");
    const root = path.resolve(this.dataDir || "", "script-packages"); const dir = path.resolve(destDir); const rel = path.relative(root, dir);
    if (!this.dataDir || !rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep) || !fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink() || !fs.lstatSync(dir).isDirectory()) throw new Error("Package directory is outside the managed script package root");
    let manifestStat;
    try { manifestStat = fs.lstatSync(path.join(dir, "package.json")); } catch { throw new Error("Package manifest missing"); }
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size > 1024 * 1024) throw new Error("Package manifest is not a regular file");
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    if (!manifest || manifest.name !== name) throw new Error("Package manifest name mismatch");
    if (!Array.isArray(providers) || !providers.length || providers.length > 64 || providers.some(value => typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value))) throw new Error("Invalid package provider list");
    if (sha256 && !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid package digest");
    const id = pkgId(name);
    const existing = this.registry.findIndex(p => p.id === id);
    const previous = existing >= 0 ? this.registry[existing] : null;
    const normalizedProviders = [...new Set(providers)];
    const cleanCommit = typeof commitSha === "string" && /^[a-f0-9]{7,40}$/i.test(commitSha) ? commitSha : (previous?.commitSha || "");
    const cleanSelector = typeof selector === "string" && selector.length <= 160 && !/[\x00-\x1f\x7f]/.test(selector)
      ? selector
      : (selector === "" ? "" : (previous?.selector || ""));
    const cleanOptions = options === undefined ? safeOptions(previous?.options, {}) : safeOptions(options, {});
    const nextChannelState = safeChannelState(normalizedProviders, channelEnabled !== undefined ? channelEnabled : previous?.channelEnabled);
    const now = Date.now();
    const pkg = {
      id, name, version, destDir: dir, sha256, commitSha: cleanCommit,
      providers: normalizedProviders,
      channelEnabled: nextChannelState,
      selector: cleanSelector,
      icon: icon || previous?.icon || "",
      source: typeof source === "string" && source ? source.slice(0, 500) : (previous?.source || "local"),
      options: cleanOptions,
      enabled: enabled !== undefined ? enabled !== false : (previous ? previous.enabled !== false : true),
      error: null,
      installedAt: previous?.installedAt > 0 ? previous.installedAt : now,
      updatedAt: now,
    };
    if (existing >= 0) this.registry[existing] = pkg; else {
      if (this.registry.length >= this.maxPackages) throw new Error("Max packages (" + this.maxPackages + ") reached");
      this.registry.push(pkg);
    }
    try { this._save(); }
    catch (error) {
      if (existing >= 0) this.registry[existing] = previous;
      else {
        const index = this.registry.indexOf(pkg);
        if (index >= 0) this.registry.splice(index, 1);
      }
      throw error;
    }
    return pkg;
  }

  remove(idOrName) {
    if (this.loadError) throw new Error("脚本包登记文件无法读取，已拒绝修改：" + this.loadError.message);
    // 先按 id 精确查；未命中再按包名转 id，避免名为 script-* 的包被误当成 id。
    const id = this.registry.some(p => p.id === idOrName) ? idOrName : pkgId(idOrName);
    const index = this.registry.findIndex(p => p.id === id);
    if (index < 0) return;
    const [removed] = this.registry.splice(index, 1);
    try { this._save(); }
    catch (error) { this.registry.splice(index, 0, removed); throw error; }
  }

  get(id) { return this.registry.find(p => p.id === id); }

  list() { return this.registry.filter(p => p.enabled); }

  update(id, fields) {
    if (this.loadError) throw new Error("脚本包登记文件无法读取，已拒绝修改：" + this.loadError.message);
    const p = this.registry.find(x => x.id === id); if (!p) return false;
    const previous = JSON.parse(JSON.stringify(p));
    const nextFields = fields && typeof fields === "object" ? { ...fields } : {};
    if (nextFields.options !== undefined) {
      if (!nextFields.options || typeof nextFields.options !== "object" || Array.isArray(nextFields.options)) throw new Error("Plugin options must be a JSON object");
      const text = JSON.stringify(nextFields.options);
      if (Buffer.byteLength(text, "utf8") > MAX_OPTIONS_BYTES) throw new Error("Plugin options exceed 64 KiB");
      nextFields.options = JSON.parse(text);
    }
    if (nextFields.selector !== undefined) {
      nextFields.selector = typeof nextFields.selector === "string" && nextFields.selector.length <= 160 && !/[\x00-\x1f\x7f]/.test(nextFields.selector) ? nextFields.selector : "";
    }
    Object.assign(p, nextFields);
    if (Array.isArray(nextFields.providers)) p.providers = [...new Set(nextFields.providers)];
    if (nextFields.channelEnabled !== undefined || Array.isArray(nextFields.providers)) {
      p.channelEnabled = safeChannelState(p.providers, nextFields.channelEnabled !== undefined ? nextFields.channelEnabled : p.channelEnabled);
    }
    try { this._save(); return true; }
    catch (error) {
      for (const key of Object.keys(p)) delete p[key];
      Object.assign(p, previous);
      throw error;
    }
  }

  // 为 provider 冲突时创建别名（OpenCode provider id 被占 → <id>-plugin）。
  bindAlias(id, providerOriginal, providerAlias) {
    if (this.loadError) throw new Error("脚本包登记文件无法读取，已拒绝修改：" + this.loadError.message);
    if (typeof providerOriginal !== "string" || !IDENT.test(providerOriginal) || typeof providerAlias !== "string" || !IDENT.test(providerAlias))
      throw new Error("Invalid provider alias");
    const previous = this.identities[id];
    const next = { ...(previous && typeof previous === "object" ? previous : {}), [providerOriginal]: providerAlias };
    this.identities = { ...this.identities, [id]: next };
    try { this._save(); }
    catch (error) {
      if (previous === undefined) delete this.identities[id];
      else this.identities[id] = previous;
      throw error;
    }
  }

  export() { return JSON.parse(JSON.stringify({ packages: this.registry, identities: this.identities })); }

  import(data) {
    if (this.loadError) throw new Error("脚本包登记文件无法读取，已拒绝修改：" + this.loadError.message);
    if (data && Array.isArray(data.packages)) {
      const previousRegistry = this.registry;
      const previousIdentities = this.identities;
      this.registry = data.packages;
      this.identities = data.identities && typeof data.identities === "object" && !Array.isArray(data.identities) ? data.identities : {};
      try { this._save(); }
      catch (error) { this.registry = previousRegistry; this.identities = previousIdentities; throw error; }
    }
  }
}

module.exports = { InstalledStore, pkgId };

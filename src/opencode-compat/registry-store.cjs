"use strict";
// 已装包 ↔ AgentHub channel 登记（registry-store.cjs）。
// 维护已安装 OpenCode 插件清单（JSON），按包名+版本记录目录路径、providers、channel 绑定。
// 与 Agent2API storage.rs:6-79 Package 结构同口径；AgentHub 侧简化为内存对象（无数据库）。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const IDENT = /^[a-zA-Z0-9_@\/\-\.\+]{1,180}$/;

function pkgId(name) { return "script-" + crypto.createHash("sha256").update(name, "utf8").digest("hex").slice(0, 24); }

class InstalledStore {
  constructor({ dataDir, maxPackages = 64 }) {
    Object.assign(this, { dataDir, maxPackages });
    this.registry = [];
    this.identities = {}; // pkgId -> { original: alias }
    if (dataDir) this._load();
  }

  _load() {
    const file = path.join(this.dataDir, "opencode-packages.json");
    try { const j = JSON.parse(fs.readFileSync(file, "utf8")); this.registry = Array.isArray(j.packages) ? j.packages : []; this.identities = j.identities || {}; }
    catch (e) { if (e.code !== "ENOENT") this.registry = []; }
  }

  _save() {
    if (!this.dataDir) return;
    const file = path.join(this.dataDir, "opencode-packages.json");
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ packages: this.registry, identities: this.identities }, null, 2), "utf8");
  }

  add({ name, version, destDir, sha256, commitSha, providers, icon, source, options, enabled }) {
    if (!IDENT.test(name)) throw new Error("Invalid package name");
    const id = pkgId(name);
    const pkg = { id, name, version, destDir, sha256, commitSha, providers: providers || [], icon, source: source || "local", options: options || {}, enabled: enabled !== false, error: null, installedAt: Date.now() };
    const existing = this.registry.findIndex(p => p.id === id);
    if (existing >= 0) this.registry[existing] = pkg; else {
      if (this.registry.length >= this.maxPackages) throw new Error("Max packages (" + this.maxPackages + ") reached");
      this.registry.push(pkg);
    }
    this._save();
    return pkg;
  }

  remove(idOrName) { 
    // 如果输入已像 id（"script-" 开头），直接用；否则按 name 转 id。
    const id = idOrName && idOrName.startsWith("script-") ? idOrName : pkgId(idOrName);
    const before = this.registry.length;
    this.registry = this.registry.filter(p => p.id !== id);
    const after = this.registry.length;
    if (after < before) this._save();
  }

  get(id) { return this.registry.find(p => p.id === id); }

  list() { return this.registry.filter(p => p.enabled); }

  update(id, fields) { const p = this.registry.find(x => x.id === id); if (!p) return false; Object.assign(p, fields); this._save(); return true; }

  // 为 provider 冲突时创建别名（OpenCode provider id 被占 → <id>-plugin）。
  bindAlias(pkgId, providerOriginal, providerAlias) {
    this.identities[pkgId] = { [providerOriginal]: providerAlias };
    this._save();
  }

  export() { return JSON.parse(JSON.stringify({ packages: this.registry, identities: this.identities })); }

  import(data) { if (data && Array.isArray(data.packages)) { this.registry = data.packages; this.identities = data.identities || {}; this._save(); } }
}

module.exports = { InstalledStore, pkgId };

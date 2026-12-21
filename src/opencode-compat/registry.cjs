"use strict";
// 目录发现模块（registry.cjs）：从 magpie dist registry / npm / GitHub topic 三源拉取条目。
// 纯数据归一与校验，不发网络（由调用者注入 fetch）。
const crypto = require("node:crypto");
const { validPackageName, validVersion } = require("./entries.cjs");

const IDENT = /^[a-zA-Z0-9_@\/\-\.\+]{1,180}$/;
const VERSION_RE = /^[a-zA-Z0-9_\-\.\+]{1,80}$/;
const SELECTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const MAX_ENTRIES = 2000;

function safeText(s, max) { return typeof s === "string" ? s.trim().slice(0, max) : ""; }
function safeSummary(obj) {
  const out = {};
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) { if (typeof k === "string" && k.length <= 16 && [...k].every(c => c.match(/[A-Za-z0-9\-]/)) && typeof v === "string") out[k] = v.slice(0, 8000); }
  }
  return out;
}
function safeStars(s) { return Number.isSafeInteger(s) && s >= 0 && s <= 1_000_000 ? s : 0; }
function parseSafeUrl(u, protocols) {
  if (typeof u !== "string" || u.length > 500 || /[\x00-\x1f\x7f]/.test(u)) return undefined;
  try {
    const parsed = new URL(u);
    if (!protocols.includes(parsed.protocol) || !parsed.hostname) return undefined;
    return parsed.href.length <= 500 ? parsed.href : undefined;
  } catch { return undefined; }
}
function safeUrl(u) { return parseSafeUrl(u, ["https:", "http:"]); }
function safeIconUrl(u) { return parseSafeUrl(u, ["https:"]); }
function sha256hex(s) { return crypto.createHash("sha256").update(s, "utf8").digest("hex"); }

function validSource(rawSource, name) {
  const source = safeText(rawSource, 220);
  if (!source) return "magpie:" + name;
  if (source.startsWith("magpie:")) {
    const pkg = source.slice(7);
    return validPackageName(pkg) ? source : "magpie:" + name;
  }
  if (source.startsWith("github:")) {
    const body = source.slice(7);
    const hash = body.indexOf("#");
    const repoPart = hash >= 0 ? body.slice(0, hash) : body;
    const embedded = hash >= 0 ? body.slice(hash + 1) : "";
    const parts = repoPart.split("/");
    if (parts.length !== 2 || embedded.includes("#")) return "magpie:" + name;
    const [owner, repo] = parts;
    const partRe = /^[A-Za-z0-9_.-]{1,100}$/;
    if (!partRe.test(owner) || !partRe.test(repo) || owner === "." || owner === ".." || repo === "." || repo === "..") return "magpie:" + name;
    if (embedded && !(SELECTOR_RE.test(embedded) && !embedded.includes("..") && !embedded.endsWith("/") && !embedded.includes("//"))) return "magpie:" + name;
    return source;
  }
  return validPackageName(source) ? source : "magpie:" + name;
}

function normalizeMagpieEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const name = safeText(raw.name, 180);
  if (!IDENT.test(name) || !validPackageName(name)) return null;
  const ver = safeText(raw.version || "latest", 80);
  if (!VERSION_RE.test(ver)) return null;
  const publishers = ["official", "recommended", "third-party"];
  const pub = publishers.includes(safeText(raw.publisher, 30)) ? safeText(raw.publisher, 30) : "third-party";
  const provs = Array.isArray(raw.providers) ? [...new Set(raw.providers.map(p => safeText(p, 160)).filter(p => p && IDENT.test(p)))].slice(0, 100) : [];
  const icon = safeIconUrl(raw.icon); const repo = safeUrl(raw.repositoryUrl) || safeUrl(raw.repository); const home = safeUrl(raw.homepage);
  const summary = safeSummary(raw.summary);
  const kind = safeText(raw.kind, 40) || "provider";
  const installable = raw.installable !== false && kind === "provider";
  const unavailableReason = typeof raw.unavailableReason === "string" ? raw.unavailableReason.trim().slice(0, 500) : "";
  return { name, label: safeText(raw.label, 200), version: ver, providers: provs, source: "magpie:" + name, selector: ver, publisher: pub, summary, repository: repo, repositoryUrl: home, stars: safeStars(raw.stars), starsAt: 0, downloads: 0, icon, kind, installable, unavailableReason: unavailableReason || undefined, pushedAt: "", manifestAt: 0, commitSha: undefined };
}

function normalizeCatalogEntry(raw) {
  // schema: CDN catalog.json entries[] — name, label, version, providers, source, publisher, summary, icon, repository, stars, kind, installable
  const e = normalizeMagpieEntry(raw); if (!e) return null;
  e.source = validSource(raw.source, e.name);
  const rawSelector = safeText(raw.selector, 120);
  if (e.source.startsWith("github:")) {
    const embedded = e.source.includes("#") ? e.source.slice(e.source.indexOf("#") + 1) : "";
    const embeddedOk = embedded && SELECTOR_RE.test(embedded) && !embedded.includes("..") && !embedded.endsWith("/") && !embedded.includes("//");
    e.selector = SELECTOR_RE.test(rawSelector) && !rawSelector.includes("..") && !rawSelector.endsWith("/") && !rawSelector.includes("//")
      ? rawSelector : embeddedOk ? embedded : "main";
  } else {
    const candidate = safeText(raw.selector, 80);
    e.selector = candidate === "latest" || validVersion(candidate) ? (candidate || e.version) : e.version;
  }
  e.installs = Number.isSafeInteger(raw.downloads) && raw.downloads >= 0 ? raw.downloads : 0;
  return e;
}

function mergeEntries(curated, github) {
  const byName = new Map();
  const add = (entry) => { if (entry) { const prev = byName.get(entry.name); if (!prev || prev.publisher === "third-party" && entry.publisher !== "third-party") byName.set(entry.name, entry); } };
  for (const e of curated) add(normalizeMagpieEntry(e));
  for (const e of github) add(normalizeMagpieEntry(e));
  return [...byName.values()].sort((a, b) => {
    const rank = { official: 0, recommended: 1, "third-party": 2 };
    return (rank[a.publisher] ?? 9) - (rank[b.publisher] ?? 9) || (b.stars - a.stars) || a.label.localeCompare(b.label);
  }).slice(0, MAX_ENTRIES);
}

// 解析 CDN community catalog.json 的 raw JSON（无网络，调用方喂数据）。
function parseCommunityCatalog(json) {
  const out = [];
  if (json && Array.isArray(json.entries)) for (const raw of json.entries) { const e = normalizeCatalogEntry(raw); if (e) out.push(e); }
  return out;
}

// 解析 magpie dist registry.json 格式（{"version":1,"plugins":[{package,name,icon,providers,...}]}）。
function parseMagpieRegistry(json) {
  const out = [];
  if (json && Array.isArray(json.plugins)) for (const raw of json.plugins) { const e = normalizeMagpieEntry({ name: raw.package, label: raw.name, icon: raw.icon, providers: raw.providers, publisher: raw.community ? "official" : "third-party", summary: raw.summary }); if (e) out.push(e); }
  return out;
}

// 按 name+publisher 匹配已装包 ↔ 目录条目。
function matchInstalled(pkg, catalogEntries) {
  const find = (entry) => entry.publisher !== "third-party" || pkg.source === undefined || pkg.source === null || pkg.source === entry.repository;
  return catalogEntries.find(e => e.name === pkg.name && find(e));
}

module.exports = { normalizeMagpieEntry, normalizeCatalogEntry, parseCommunityCatalog, parseMagpieRegistry, mergeEntries, matchInstalled, IDENT, VERSION_RE };

"use strict";
// 安装模块（install.cjs）：npm pack / GitHub codeload tgz / 本地路径，纯函数接口（fetch 由调用者注入）。
// 校验完整性（SRI / SHA-512），解包限制（≤4096 文件、≤128 MiB、单一 package/ 根、禁符号链接），落盘到隔离目录。
// 对齐 Agent2API packages.rs:11-33,156-230 + dependencies.rs 的校验语义。

const path = require("node:path");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { validPackageName, validVersion, verifyIntegrity, extractTarGz, safePkgPath } = require("./entries.cjs");

const MAX_TGZ_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_UNPACKED = 128 * 1024 * 1024; // 128 MiB
const MAX_FILES = 4096;

function pkgId(name) { return "script-" + crypto.createHash("sha256").update(name, "utf8").digest("hex").slice(0, 24); }
function sha256hex(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

// ---- npm registry ----
// fetch: (url, opts) -> Promise<{json:Value}  or {buffer:Buffer}>（由调用者注入）
async function downloadNpm(name, version, fetchImpl) {
  if (!validPackageName(name)) throw new Error("Invalid npm package name: " + name);
  if (version && !validVersion(version)) throw new Error("Invalid version: " + version);
  const selector = !version || version === "latest" ? "latest" : version;
  const registry = process.env.NPM_CONFIG_REGISTRY || process.env.BUN_CONFIG_REGISTRY || "https://registry.npmjs.org";
  const url = registry.replace(/\/+$/, "") + "/" + encodeURIComponent(name).replace(/%2f/gi, "%2F") + "/" + selector;
  const res = await fetchImpl(url);
  if (!res || !res.json) throw new Error("npm fetch failed for " + name + "@" + selector);
  const meta = await res.json();
  if (meta.name !== name) throw new Error("npm returned wrong package name");
  const ver = meta.version;
  if (!ver || !validVersion(ver)) throw new Error("npm missing valid version");
  const tarball = meta.dist && meta.dist.tarball;
  const integrity = meta.dist && meta.dist.integrity; // "sha512-..." or "sha1-..."
  if (!tarball || !/^https:\/\/registry\.npmjs\.org\//i.test(tarball)) throw new Error("npm tarball not from registry.npmjs.org");
  const tgzRes = await fetchImpl(tarball);
  if (!tgzRes || !tgzRes.arrayBuffer) throw new Error("npm tarball fetch failed");
  const tgzBuf = Buffer.from(await tgzRes.arrayBuffer());
  if (tgzBuf.length > MAX_TGZ_BYTES) throw new Error("npm tarball exceeds 32 MiB");
  // integrity check
  if (integrity) {
    const ok = verifyIntegrity(tgzBuf, integrity);
    if (!ok.ok) throw new Error("Integrity check failed: " + (ok.message || "mismatch"));
  }
  return { buffer: tgzBuf, name, version: ver };
}

// ---- GitHub (codeload archive tarball) ----
async function downloadGithub(owner, repo, ref, fetchImpl) {
  const commitUrl = "https://api.github.com/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/commits/" + encodeURIComponent(ref);
  const cRes = await fetchImpl(commitUrl);
  if (!cRes || !cRes.json) throw new Error("GitHub commit fetch failed");
  const cMeta = await cRes.json();
  if (!cMeta.sha || typeof cMeta.sha !== "string") throw new Error("GitHub returned no commit sha");
  const commitSha = cMeta.sha;
  const tgzUrl = "https://codeload.github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/tar.gz/" + commitSha;
  const tRes = await fetchImpl(tgzUrl);
  if (!tRes || !tRes.arrayBuffer) throw new Error("GitHub tarball fetch failed");
  const tgzBuf = Buffer.from(await tRes.arrayBuffer());
  if (tgzBuf.length > MAX_TGZ_BYTES) throw new Error("GitHub tarball exceeds 32 MiB");
  const name = owner + "/" + repo;
  return { buffer: tgzBuf, name, version: commitSha, commitSha, source: "github:" + name + "#" + commitSha };
}

// ---- 解包（Node 22+；tar.gz → destDir）----
function unpackPackage(tgzBuffer, destDir) {
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const result = extractTarGz(tgzBuffer, destDir, { maxFiles: MAX_FILES, maxBytes: MAX_UNPACKED });
  // Validate manifest exists
  const pkgJson = path.join(destDir, "package.json");
  if (!fs.existsSync(pkgJson)) throw new Error("Missing package.json in unpacked root");
  // Basic validation: parse package.json
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(pkgJson, "utf8")); } catch (e) { throw new Error("package.json parse failed: " + e.message); }
  if (!validPackageName(pkg.name)) throw new Error("package.json name is invalid: " + pkg.name);
  if (!validVersion(pkg.version || "0.0.0")) throw new Error("package.json version is invalid: " + pkg.version);
  return { count: result.count, total: result.total, manifest: pkg };
}

// ---- 主入口（调用者负责注入 fetch、落盘路径）----
// ---- Source parsing ----
// 支持四种形态：magpie:@scope/name / github:owner/repo[#ref] / file:/abs/path / 裸 npm 名。
function parseSource(source, selector) {
  if (!source || typeof source !== "string") return null;
  if (source.startsWith("magpie:")) {
    const name = source.slice(7);
    return { kind: "npm", name, version: selector || "latest" };
  }
  if (source.startsWith("github:")) {
    const pathStr = source.slice(7);
    const [repoPart, embeddedRef] = pathStr.split("#", 2);
    const [owner, repo] = repoPart.split("/", 2);
    if (!owner || !repo) return null;
    const ref = selector || embeddedRef || "main";
    return { kind: "github", owner, repo, ref };
  }
  if (source.startsWith("file:")) {
    const p = source.slice(5);
    return { kind: "local", path: require("node:path").resolve(p) };
  }
  // 裸 npm 名
  return { kind: "npm", name: source, version: selector || "latest" };
}

async function installPackage({ source, selector, fetchImpl, destDir, expectedName }) {
  const parsed = parseSource(source, selector);
  if (!parsed) throw new Error("Could not parse source: " + source);
  let tgzBuf, name, version, commitSha;
  if (parsed.kind === "npm") {
    const r = await downloadNpm(parsed.name, parsed.version, fetchImpl); tgzBuf = r.buffer; name = r.name; version = r.version;
  } else if (parsed.kind === "github") {
    const r = await downloadGithub(parsed.owner, parsed.repo, parsed.ref, fetchImpl); tgzBuf = r.buffer; name = r.name; version = r.version; commitSha = r.commitSha;
  } else if (parsed.kind === "local") {
    tgzBuf = fs.readFileSync(parsed.path); name = expectedName || "local"; version = "0.0.0";
  } else { throw new Error("Unsupported source kind: " + parsed.kind); }
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const { manifest } = unpackPackage(tgzBuf, destDir);
  if (expectedName && manifest.name !== expectedName) throw new Error("Installed package name mismatch: expected " + expectedName + ", got " + manifest.name);
  const sha256 = sha256hex(tgzBuf);
  return { name: manifest.name, version, destDir, sha256, commitSha, manifest };
}

module.exports = { pkgId, parseSource, downloadNpm, downloadGithub, unpackPackage, installPackage, MAX_TGZ_BYTES, MAX_UNPACKED, MAX_FILES };

"use strict";
// 安装模块（install.cjs）：npm pack / Magpie dist / GitHub codeload tgz / 本地路径，纯函数接口（fetch 由调用者注入）。
// 校验完整性（SRI / SHA-512），解包限制（≤4096 文件、≤128 MiB、单一包根、禁符号链接），落盘到隔离目录。

const path = require("node:path");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { validPackageName, validVersion, verifyIntegrity, extractTarGz } = require("./entries.cjs");

const MAX_TGZ_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_MAGPIE_INDEX_BYTES = 16 * 1024 * 1024; // 官方索引含 README，单独给有界空间
const MAX_UNPACKED = 128 * 1024 * 1024; // 128 MiB
const MAX_FILES = 4096;
const NPM_REGISTRY = "https://registry.npmjs.org";
const OWNER_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const GITHUB_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

function pkgId(name) { return "script-" + crypto.createHash("sha256").update(name, "utf8").digest("hex").slice(0, 24); }
function sha256hex(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }
function responseFailed(res, label) {
  if (!res) throw new Error(label + " fetch failed");
  const status = Number(res.status);
  if (Number.isFinite(status) && status >= 400) {
    throw Object.assign(new Error(label + " returned HTTP " + status), { statusCode: status });
  }
}
function validGithubRef(ref) {
  return typeof ref === "string" && GITHUB_REF_RE.test(ref) && !ref.includes("..") && !ref.endsWith("/") && !ref.includes("//");
}
function validGithubNamePart(part) {
  return typeof part === "string" && OWNER_REPO_RE.test(part) && part !== "." && part !== "..";
}

// ---- npm registry ----
// fetch: (url, opts) -> Promise<{json:Value}  or {buffer:Buffer}>（由调用者注入）
async function downloadNpm(name, version, fetchImpl, { signal } = {}) {
  if (!validPackageName(name)) throw new Error("Invalid npm package name: " + name);
  if (version && !validVersion(version)) throw new Error("Invalid version: " + version);
  const selector = !version || version === "latest" ? "latest" : version;
  // npm 的 scoped 包路径保留 @（只转义 /）：%40scope%2Fname 并非 registry 的标准路径。
  const encodedName = encodeURIComponent(name).replace(/%2f/g, "%2F").replace(/^%40/, "@");
  const url = NPM_REGISTRY + "/" + encodedName + "/" + selector;
  const res = await fetchImpl(url, { signal });
  responseFailed(res, "npm");
  if (!res || typeof res.json !== "function") throw new Error("npm fetch failed for " + name + "@" + selector);
  const meta = await res.json();
  if (!meta || typeof meta !== "object" || meta.name !== name) throw new Error("npm returned wrong package name");
  const ver = meta.version;
  if (!ver || !validVersion(ver)) throw new Error("npm missing valid version");
  const tarball = meta.dist && meta.dist.tarball;
  const integrity = meta.dist && meta.dist.integrity;
  let tarballUrl;
  try { tarballUrl = new URL(String(tarball || "")); } catch { throw new Error("npm tarball URL is invalid"); }
  if (tarballUrl.protocol !== "https:" || tarballUrl.hostname.toLowerCase() !== "registry.npmjs.org"
    || tarballUrl.port !== "" || tarballUrl.username || tarballUrl.password)
    throw new Error("npm tarball not from registry.npmjs.org");
  if (typeof integrity !== "string" || !integrity.trim().split(/\s+/).some(token => /^(?:sha256|sha512)-[A-Za-z0-9+/]+={0,2}$/.test(token)))
    throw new Error("npm package has no supported Subresource Integrity digest");
  const tgzRes = await fetchImpl(tarballUrl.href, { signal });
  responseFailed(tgzRes, "npm tarball");
  if (!tgzRes || typeof tgzRes.arrayBuffer !== "function") throw new Error("npm tarball fetch failed");
  const tgzBuf = Buffer.from(await tgzRes.arrayBuffer());
  if (tgzBuf.length > MAX_TGZ_BYTES) throw new Error("npm tarball exceeds 32 MiB");
  const ok = verifyIntegrity(tgzBuf, integrity);
  if (!ok.ok) throw new Error("Integrity check failed: " + (ok.message || "mismatch"));
  return { buffer: tgzBuf, name, version: ver };
}

// ---- GitHub (codeload archive tarball) ----
async function downloadGithub(owner, repo, ref, fetchImpl, { signal } = {}) {
  if (!validGithubNamePart(owner) || !validGithubNamePart(repo)) throw new Error("Invalid GitHub repository");
  if (!validGithubRef(ref)) throw new Error("Invalid GitHub ref");
  const commitUrl = "https://api.github.com/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/commits/" + encodeURIComponent(ref);
  const cRes = await fetchImpl(commitUrl, { signal });
  responseFailed(cRes, "GitHub commit");
  if (!cRes || typeof cRes.json !== "function") throw new Error("GitHub commit fetch failed");
  const cMeta = await cRes.json();
  if (!cMeta || typeof cMeta.sha !== "string" || !/^[0-9a-f]{40}$/i.test(cMeta.sha)) throw new Error("GitHub returned no commit sha");
  const commitSha = cMeta.sha.toLowerCase();
  const tgzUrl = "https://codeload.github.com/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/tar.gz/" + commitSha;
  const tRes = await fetchImpl(tgzUrl, { signal });
  responseFailed(tRes, "GitHub tarball");
  if (!tRes || typeof tRes.arrayBuffer !== "function") throw new Error("GitHub tarball fetch failed");
  const tgzBuf = Buffer.from(await tRes.arrayBuffer());
  if (tgzBuf.length > MAX_TGZ_BYTES) throw new Error("GitHub tarball exceeds 32 MiB");
  const name = owner + "/" + repo;
  return { buffer: tgzBuf, name, commitSha, source: "github:" + name + "#" + commitSha };
}

// ---- Magpie 官方发布分支（npm 404 时的回退源）----
const MAGPIE_DIST_INDEX = "https://raw.githubusercontent.com/magpie-community/plugins/dist/index.json";
const MAGPIE_DIST_API_INDEX = "https://agent2api.dev/api/plugins/community/distribution";
const MAGPIE_DIST_API_FILE = "https://agent2api.dev/api/plugins/community/magpie-file?file=";
async function fetchMagpieResource(primaryUrl, fallbackUrl, fetchImpl, options) {
  try { const response = await fetchImpl(primaryUrl, options); responseFailed(response, "Magpie dist"); return response; }
  catch (primaryError) {
    try { const response = await fetchImpl(fallbackUrl, options); responseFailed(response, "Magpie dist fallback"); return response; }
    catch (fallbackError) {
      throw new Error("Magpie 官方分发主源和备用源均不可用：" + String(fallbackError?.message || fallbackError).slice(0, 240));
    }
  }
}
async function fetchMagpieIndex(fetchImpl, options) {
  let lastError;
  // 先走镜像 API，再回退 raw.githubusercontent.com：脚本宿主在工作进程里直接访问外网时，
  // raw GitHub 在部分网络会先卡到超时；镜像可用时不必先白等一轮。
  for (const url of [MAGPIE_DIST_API_INDEX, MAGPIE_DIST_INDEX]) {
    try {
      const response = await fetchImpl(url, options);
      responseFailed(response, "Magpie dist");
      if (!response || typeof response.json !== "function") throw new Error("Magpie dist index fetch failed");
      const index = await response.json();
      if (!index || index.version !== 1 || !index.packages || typeof index.packages !== "object" || Array.isArray(index.packages))
        throw new Error("Magpie dist index has an unsupported format");
      return index;
    } catch (error) { lastError = error; }
  }
  throw new Error("Magpie 官方分发主源和备用源均不可用：" + String(lastError?.message || lastError).slice(0, 240));
}
async function downloadMagpieDist(name, version, fetchImpl, { signal } = {}) {
  if (!validPackageName(name) || !name.startsWith("@magpie-community/")) throw new Error("Invalid Magpie package name");
  if (version && version !== "latest" && !validVersion(version)) throw new Error("Invalid Magpie version: " + version);
  const index = await fetchMagpieIndex(fetchImpl, { signal, accept: "application/json", maxBytes: MAX_MAGPIE_INDEX_BYTES });
  if (!Object.hasOwn(index.packages, name)) throw new Error("Package is not published in Magpie dist: " + name);
  const pkg = index.packages[name];
  if (!pkg || typeof pkg !== "object" || !pkg.versions || typeof pkg.versions !== "object" || Array.isArray(pkg.versions)) throw new Error("Package is not published in Magpie dist: " + name);
  const selectedVersion = !version || version === "latest" ? pkg.latest : version;
  if (!validVersion(selectedVersion)) throw new Error("Magpie dist index has no valid package version: " + name);
  if (!Object.hasOwn(pkg.versions, selectedVersion)) throw new Error("Package version is not published in Magpie dist: " + name + "@" + selectedVersion);
  const release = pkg.versions[selectedVersion];
  if (!release || release.manifest?.name !== name || release.manifest?.version !== selectedVersion) throw new Error("Package version is not published in Magpie dist: " + name + "@" + selectedVersion);
  if (typeof release.file !== "string" || !/^tgz\/[A-Za-z0-9._-]+\.tgz$/.test(release.file)) throw new Error("Magpie dist archive path is invalid");
  if (typeof release.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(release.integrity)) throw new Error("Magpie dist archive has no valid SHA-512 integrity digest");
  const archiveUrl = "https://raw.githubusercontent.com/magpie-community/plugins/dist/" + release.file;
  const apiArchiveUrl = MAGPIE_DIST_API_FILE + encodeURIComponent(release.file);
  const archiveResponse = await fetchMagpieResource(apiArchiveUrl, archiveUrl, fetchImpl, { signal, accept: "application/gzip" });
  if (!archiveResponse || typeof archiveResponse.arrayBuffer !== "function") throw new Error("Magpie dist archive fetch failed");
  const buffer = Buffer.from(await archiveResponse.arrayBuffer());
  if (buffer.length > MAX_TGZ_BYTES) throw new Error("Magpie dist archive exceeds 32 MiB");
  const verified = verifyIntegrity(buffer, release.integrity);
  if (!verified.ok) throw new Error("Magpie dist SHA-512 check failed: " + (verified.message || "mismatch"));
  return { buffer, name, version: selectedVersion, integrity: release.integrity, source: "magpie-dist" };
}

// ---- 解包（Node 22+；tar.gz → destDir）----
function unpackPackage(tgzBuffer, destDir, { stripRoot = false, expectedRoot } = {}) {
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const result = extractTarGz(tgzBuffer, destDir, {
    maxFiles: MAX_FILES, maxBytes: MAX_UNPACKED, stripRoot,
    expectedRoot: expectedRoot || (stripRoot ? undefined : "package"),
  });
  const pkgJson = path.join(destDir, "package.json");
  let stat;
  try { stat = fs.lstatSync(pkgJson); } catch { throw new Error("Missing package.json in unpacked root"); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error("package.json is not a bounded regular file");
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(pkgJson, "utf8").replace(/^\uFEFF/, "")); } catch (e) { throw new Error("package.json parse failed: " + e.message); }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("package.json must be an object");
  if (!validPackageName(pkg.name)) throw new Error("package.json name is invalid: " + pkg.name);
  if (!validVersion(pkg.version)) throw new Error("package.json version is invalid: " + pkg.version);
  return { count: result.count, entries: result.entriesSeen, total: result.total, manifest: pkg };
}

// ---- Source parsing ----
// 支持四种形态：magpie:@scope/name / github:owner/repo[#ref] / file:/abs/path / 裸 npm 名。
function parseSource(source, selector) {
  if (!source || typeof source !== "string") return null;
  if (source.startsWith("magpie:")) {
    const name = source.slice(7);
    if (!validPackageName(name)) return null;
    const version = selector || "latest";
    if (version !== "latest" && !validVersion(version)) return null;
    return { kind: "npm", name, version };
  }
  if (source.startsWith("github:")) {
    const pathStr = source.slice(7);
    const hashAt = pathStr.indexOf("#");
    const repoPart = hashAt >= 0 ? pathStr.slice(0, hashAt) : pathStr;
    const embeddedRef = hashAt >= 0 ? pathStr.slice(hashAt + 1) : "";
    if (embeddedRef.includes("#")) return null;
    const segments = repoPart.split("/");
    if (segments.length !== 2) return null;
    const [owner, repo] = segments;
    if (!validGithubNamePart(owner) || !validGithubNamePart(repo)) return null;
    const ref = selector || embeddedRef || "main";
    if (!validGithubRef(ref)) return null;
    return { kind: "github", owner, repo, ref };
  }
  if (source.startsWith("file:")) {
    const p = source.slice(5);
    if (!p || /[\x00-\x1f\x7f]/.test(p)) return null;
    return { kind: "local", path: require("node:path").resolve(p) };
  }
  if (!validPackageName(source)) return null;
  const version = selector || "latest";
  if (version !== "latest" && !validVersion(version)) return null;
  return { kind: "npm", name: source, version };
}

async function installPackage({ source, selector, fetchImpl, destDir, expectedName, signal }) {
  const parsed = parseSource(source, selector);
  if (!parsed) throw new Error("Could not parse source: " + source);
  let tgzBuf, npmVersion, commitSha;
  if (parsed.kind === "npm") {
    let r;
    try { r = await downloadNpm(parsed.name, parsed.version, fetchImpl, { signal }); }
    catch (error) {
      // 显式 magpie: 来源除了 npm 404，也可能因 npm 源在当前网络超时/被拦截而失败；
      // 官方 dist 同样有完整性校验与版本核对，任何 npm 失败都应尝试回退。
      if (!source.startsWith("magpie:")) throw error;
      try { r = await downloadMagpieDist(parsed.name, parsed.version, fetchImpl, { signal }); }
      catch (fallbackError) { throw new Error("npm 与官方 dist 均不可用：" + String(fallbackError?.message || fallbackError).slice(0, 300)); }
    }
    tgzBuf = r.buffer; npmVersion = r.version;
  } else if (parsed.kind === "github") {
    const r = await downloadGithub(parsed.owner, parsed.repo, parsed.ref, fetchImpl, { signal });
    tgzBuf = r.buffer; commitSha = r.commitSha;
  } else if (parsed.kind === "local") {
    const stat = fs.lstatSync(parsed.path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Local package must be a regular file");
    if (stat.size > MAX_TGZ_BYTES) throw new Error("Local package exceeds 32 MiB");
    tgzBuf = fs.readFileSync(parsed.path);
  } else { throw new Error("Unsupported source kind: " + parsed.kind); }
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  const unpacked = unpackPackage(tgzBuf, destDir, {
    stripRoot: parsed.kind === "github",
    expectedRoot: parsed.kind === "github" ? undefined : "package",
  });
  const { manifest } = unpacked;
  if (parsed.kind === "npm" && expectedName && manifest.name !== expectedName)
    throw new Error("Installed package name mismatch: expected " + expectedName + ", got " + manifest.name);
  if (parsed.kind === "npm" && manifest.version !== npmVersion)
    throw new Error("Installed package version mismatch: expected " + npmVersion + ", got " + manifest.version);
  const sha256 = sha256hex(tgzBuf);
  return {
    name: manifest.name, version: manifest.version, destDir, sha256,
    ...(commitSha ? { commitSha } : {}),
    archiveBytes: tgzBuf.length, archiveEntries: unpacked.entries, unpackedBytes: unpacked.total, manifest,
  };
}

module.exports = { pkgId, parseSource, downloadNpm, downloadMagpieDist, downloadGithub, unpackPackage, installPackage, MAGPIE_DIST_INDEX, MAGPIE_DIST_API_INDEX, MAGPIE_DIST_API_FILE, MAX_TGZ_BYTES, MAX_MAGPIE_INDEX_BYTES, MAX_UNPACKED, MAX_FILES };

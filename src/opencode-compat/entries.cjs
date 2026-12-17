const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const INDEX_FILES = [
  "server.ts", "server.tsx", "server.js", "server.mjs", "server.cjs",
  "index.ts", "index.tsx", "index.js", "index.mjs", "index.cjs",
];
const EXT = /\.(mjs|cjs|js|ts|mts|cts|tsx|jsx)$/;

function validPackageName(name) {
  if (!name || typeof name !== "string" || name.length > 180) return false;
  const isSeg = (s) => s && !s.startsWith(".") && !s.startsWith("-")
    && [...s].every(c => (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || "-_.".includes(c)) && s.length <= 100;
  if (name.startsWith("@")) { const parts = name.slice(1).split("/"); return parts.length === 2 && isSeg(parts[0]) && isSeg(parts[1]); }
  return isSeg(name);
}

function validVersion(v) {
  if (!v || typeof v !== "string" || v.length > 80) return false;
  return [...v].every(c => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || ".-_+".includes(c));
}

function pickString(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object")
    return pickString(value.import) || pickString(value.default) || pickString(value.node)
      || pickString(value.require) || pickString(value.bun);
  return undefined;
}

async function manifestEntries(pkgDir, pkgJson) {
  const root = await fs.promises.realpath(pkgDir).catch(() => path.resolve(pkgDir));
  const candidates = [pickString(pkgJson.exports && pkgJson.exports["./server"]), pkgJson.main,
    pickString(pkgJson.exports && pkgJson.exports["."]), pickString(pkgJson.exports), ...INDEX_FILES];
  const found = [];
  for (const entry of candidates) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const file = await fs.promises.realpath(path.resolve(root, entry)).catch(() => null);
    if (!file) continue;
    const rel = path.relative(root, file);
    if (path.isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\\\") || !EXT.test(file)) continue;
    if ((await fs.promises.stat(file)).isFile() && !found.includes(file)) found.push(file);
  }
  if (found.length === 0) throw new Error("No OpenCode provider entry (exports[./server] / main / server.* / index.*)");
  return found;
}

function pluginFunctions(mod) {
  const main = mod.default;
  if (main && typeof main === "object" && ("server" in main || "id" in main || "tui" in main))
    return typeof main.server === "function" ? [main.server] : [];
  const seen = new Set();
  for (const v of Object.values(mod)) {
    const fn = typeof v === "function" ? v : (v && typeof v === "object" && typeof v.server === "function" ? v.server : null);
    if (fn && !seen.has(fn)) seen.add(fn);
  }
  return [...seen];
}

function expandEnv(value) {
  if (typeof value === "string") return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, n) => process.env[n] || "");
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const out = {}; for (const [k, v] of Object.entries(value)) out[k] = typeof v === "string" ? expandEnv(v) : v; return out;
  }
  return value;
}

function safePkgPath(pkgDir, rel) {
  const resolved = path.resolve(pkgDir, rel);
  if (!resolved.startsWith(path.resolve(pkgDir) + path.sep)) throw new Error("Path escapes package: " + rel);
  return resolved;
}

function verifyIntegrity(data, sri) {
  if (!sri) return { ok: true };
  const [algo, b64] = sri.split("-", 2);
  if (!["sha256", "sha512"].includes(algo)) return { ok: false, message: "Unsupported algorithm: " + algo };
  const digest = crypto.createHash(algo).update(data).digest("base64").replace(/=+$/, "");
  return digest === b64 ? { ok: true } : { ok: false, message: "Integrity mismatch (" + algo + ")" };
}

// ---- Minimal tar.gz extractor (no shell, safe) ----
function extractTarGz(buf, destDir, opts = {}) {
  const MAX_FILES = opts.maxFiles || 4096, MAX_BYTES = opts.maxBytes || 128 * 1024 * 1024;
  const data = zlib.gunzipSync(buf); let offset = 0, count = 0, total = 0;
  fs.mkdirSync(destDir, { recursive: true });
  while (offset < data.length && count < MAX_FILES) {
    const block = data.subarray(offset, offset + 512); offset += 512;
    if (block.every(b => b === 0)) break; // end
    const name = block.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    if (!name) continue;
    const sizeOctal = block.subarray(124, 136).toString("utf8").replace(/[^0-7].*$/, "").trim();
    const size = parseInt(sizeOctal || "0", 8);
    const type = block[156] === 0 ? String.fromCharCode(0) : String.fromCharCode(block[156]);
    // only extract regular files (type 0/'\0' or '7'); skip dirs, symlinks, etc.
    if (["0", String.fromCharCode(0), "7"].includes(type)) {
      const prefix = block.subarray(345, 500).toString("utf8").replace(/\0.*$/, "").trim();
      const full = prefix ? prefix + "/" + name : name;
      const rel = full.replace(/^package\//, ""); // strip tgz root
      if (!rel || rel === ".") { offset += Math.ceil(size / 512) * 512; continue; }
      const safe = path.resolve(destDir, rel);
      if (!safe.startsWith(path.resolve(destDir))) { offset += Math.ceil(size / 512) * 512; continue; }
      const fileBuf = data.subarray(offset, offset + size); offset += Math.ceil(size / 512) * 512;
      if (size > 0) {
        total += size; if (total > MAX_BYTES) throw new Error("Extracted size exceeds limit: " + MAX_BYTES);
        fs.mkdirSync(path.dirname(safe), { recursive: true });
        fs.writeFileSync(safe, fileBuf);
        count++;
      }
    } else {
      offset += Math.ceil(size / 512) * 512;
    }
  }
  return { count, total };
}

module.exports = { INDEX_FILES, EXT, validPackageName, validVersion, pickString, manifestEntries,
  pluginFunctions, expandEnv, safePkgPath, verifyIntegrity, extractTarGz };

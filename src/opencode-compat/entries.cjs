const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const INDEX_FILES = [
  "server.ts", "server.mts", "server.cts", "server.js", "server.mjs", "server.cjs",
  "index.ts", "index.mts", "index.cts", "index.js", "index.mjs", "index.cjs",
];
// Node type stripping handles TS/CTS/MTS, but it does not compile JSX/TSX.
const EXT = /\.(mjs|cjs|js|ts|mts|cts)$/;

function validPackageName(name) {
  if (!name || typeof name !== "string" || name.length > 180) return false;
  const isSeg = (s) => s && !s.startsWith(".") && !s.startsWith("-") && !s.endsWith(".")
    && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(s)
    && [...s].every(c => (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || "-_.".includes(c)) && s.length <= 100;
  if (name.startsWith("@")) { const parts = name.slice(1).split("/"); return parts.length === 2 && isSeg(parts[0]) && isSeg(parts[1]); }
  return isSeg(name);
}

function validVersion(v) {
  if (!v || typeof v !== "string" || v.length > 80) return false;
  return [...v].every(c => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || ".-_+".includes(c));
}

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

async function manifestEntries(pkgDir, pkgJson) {
  const root = await fs.promises.realpath(pkgDir).catch(() => path.resolve(pkgDir));
  const exp = pkgJson.exports;
  const subpathMap = exp && typeof exp === "object" && !Array.isArray(exp) && Object.keys(exp).some(key => key.startsWith("."));
  const candidates = [
    ...entryTargets(subpathMap ? exp["./server"] : undefined),
    ...entryTargets(subpathMap ? exp["."] : exp),
    ...entryTargets(pkgJson.main), ...INDEX_FILES,
  ];
  const found = [];
  for (const entry of candidates) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    const file = await fs.promises.realpath(path.resolve(root, entry)).catch(() => null);
    if (!file) continue;
    const rel = path.relative(root, file);
    if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep) || !EXT.test(file)) continue;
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
  const tokens = String(sri).trim().split(/\s+/).filter(Boolean);
  const supported = tokens.map(token => {
    const match = /^(sha256|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(token);
    return match ? { algo: match[1], expected: match[2] } : null;
  }).filter(Boolean);
  if (!supported.length) return { ok: false, message: "Unsupported or malformed integrity digest" };
  const strongest = supported.some(item => item.algo === "sha512") ? "sha512" : "sha256";
  for (const { algo, expected } of supported) {
    if (algo !== strongest) continue;
    const digest = crypto.createHash(algo).update(data).digest("base64").replace(/=+$/, "");
    if (digest === expected.replace(/=+$/, "")) return { ok: true };
  }
  return { ok: false, message: "Integrity mismatch (" + strongest + ")" };
}

// ---- Minimal tar.gz extractor (no shell, safe) ----
function parsePaxRecords(data) {
  const out = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) throw new Error("Invalid PAX header record");
    const lengthText = data.subarray(offset, space).toString("ascii");
    if (!/^[0-9]+$/.test(lengthText)) throw new Error("Invalid PAX header record length");
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > data.length)
      throw new Error("Invalid PAX header record length");
    if (data[offset + length - 1] !== 0x0a) throw new Error("Invalid PAX header terminator");
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equal = record.indexOf("=");
    if (equal > 0) {
      const key = record.slice(0, equal);
      const value = record.slice(equal + 1);
      if (key === "path" || key === "size") out[key] = value;
    }
    offset += length;
  }
  return out;
}

function extractTarGz(buf, destDir, opts = {}) {
  const MAX_FILES = opts.maxFiles || 4096, MAX_BYTES = opts.maxBytes || 128 * 1024 * 1024;
  let data;
  try { data = zlib.gunzipSync(buf, { maxOutputLength: MAX_BYTES + MAX_FILES * 1024 + 1024 }); }
  catch (error) { throw new Error("Invalid or oversized tar.gz archive: " + String(error?.message || error).slice(0, 200)); }
  let offset = 0, count = 0, entriesSeen = 0, total = 0, rootName = null;
  const seen = new Set();
  fs.mkdirSync(destDir, { recursive: true });
  const expectedRoot = typeof opts.expectedRoot === "string" && opts.expectedRoot ? opts.expectedRoot : null;
  const stripAnyRoot = opts.stripRoot === true;
  let pendingName = null, pendingPax = null;
  const resetPending = () => { pendingName = null; pendingPax = null; };

  const validateAndSplit = (rawName, type, isDirectory) => {
    if (typeof rawName !== "string" || !rawName || rawName.length > 4096 || Buffer.byteLength(rawName, "utf8") > 4096)
      throw new Error("Unsafe tar entry path");
    let full = rawName.replace(/\/+$/, "");
    if (!full || full.startsWith("/") || full.includes("\\") || /[\x00-\x1f\x7f:]/.test(full)
      || full.split("/").some(part => part === ".." || part === "." || part === "" || /[. ]$/.test(part)
        || /[<>\"|?*]/.test(part) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)))
      throw new Error("Unsafe tar entry path");
    const parts = full.split("/");
    const root = parts[0];
    if (expectedRoot && root !== expectedRoot) throw new Error(`Tar archive root directory mismatch: expected ${expectedRoot}, got ${root}`);
    if (!rootName) rootName = root;
    else if (rootName !== root) throw new Error("Tar archive must contain a single root directory");
    if (!isDirectory && parts.length < 2) throw new Error("Unsafe tar entry path");
    const relParts = parts.slice(1);
    if (!relParts.length) return ""; // 根目录条目本身
    const rel = relParts.join("/");
    if (stripAnyRoot || expectedRoot || rootName === "package") return rel;
    return full;
  };

  while (offset < data.length) {
    const block = data.subarray(offset, offset + 512); offset += 512;
    if (block.length < 512 && block.every(b => b === 0)) break;
    if (block.length < 512) throw new Error("Truncated tar header");
    if (block.every(b => b === 0)) break;
    const checksumText = block.subarray(148, 156).toString("ascii").replace(/\0.*$/, "").trim();
    const expectedChecksum = parseInt(checksumText || "", 8);
    const actualChecksum = block.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (!Number.isSafeInteger(expectedChecksum) || expectedChecksum !== actualChecksum) throw new Error("Tar header checksum mismatch");
    if (++entriesSeen > MAX_FILES) throw new Error("Tar archive exceeds file count limit");
    const headerName = block.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = block.subarray(345, 500).toString("utf8").replace(/\0.*$/, "").trim();
    const sizeOctal = block.subarray(124, 136).toString("utf8").replace(/[^0-7].*$/, "").trim();
    const headerSize = parseInt(sizeOctal || "0", 8);
    const modeOctal = block.subarray(100, 108).toString("utf8").replace(/[^0-7].*$/, "").trim();
    const requestedMode = parseInt(modeOctal || "0", 8);
    if (!Number.isSafeInteger(headerSize) || headerSize < 0 || offset + Math.ceil(headerSize / 512) * 512 > data.length)
      throw new Error("Invalid or truncated tar entry");
    const typeByte = block[156] === 0 ? "\0" : String.fromCharCode(block[156]);
    const type = typeByte;
    if (type === "x" || type === "g" || type === "L" || type === "K") {
      if (headerSize > 64 * 1024) throw new Error("Tar metadata entry exceeds 64 KiB");
      const meta = data.subarray(offset, offset + headerSize);
      offset += Math.ceil(headerSize / 512) * 512;
      if (type === "x") {
        const pax = parsePaxRecords(meta);
        if (pax.path !== undefined && (typeof pax.path !== "string" || !pax.path)) throw new Error("Invalid PAX path");
        if (pax.size !== undefined && !/^[0-9]+$/.test(pax.size)) throw new Error("Invalid PAX size");
        pendingPax = Object.assign(pendingPax || {}, pax);
      } else if (type === "L") {
        const name = meta.toString("utf8").replace(/\0.*$/, "");
        if (!name) throw new Error("Invalid GNU long name");
        pendingName = name;
      } else if (type === "K") {
        // GNU long link target: following link entry will be rejected below.
      }
      continue;
    }
    const effectiveName = (pendingPax && typeof pendingPax.path === "string" ? pendingPax.path : pendingName)
      || (prefix ? prefix + "/" + headerName : headerName);
    const effectiveSize = pendingPax && typeof pendingPax.size === "string" ? Number(pendingPax.size) : headerSize;
    if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0 || offset + Math.ceil(effectiveSize / 512) * 512 > data.length)
      throw new Error("Invalid or truncated tar entry");
    resetPending();
    if (type === "2" || type === "1") throw new Error("Tar archives may not contain symbolic or hard links");
    if (type === "0" || type === "\0" || type === "7") {
      if (!effectiveName) throw new Error("Unsafe tar entry path");
      const rel = validateAndSplit(effectiveName, type, false);
      if (!rel) throw new Error("Unsafe tar entry path");
      const safe = path.resolve(destDir, rel);
      const root = path.resolve(destDir);
      if (safe !== root && !safe.startsWith(root + path.sep)) throw new Error("Tar entry escapes destination");
      const folded = rel.replace(/\\/g, "/").toLowerCase();
      if (seen.has(folded)) throw new Error("Duplicate tar entry path");
      seen.add(folded);
      const fileBuf = data.subarray(offset, offset + effectiveSize);
      offset += Math.ceil(effectiveSize / 512) * 512;
      total += effectiveSize; if (total > MAX_BYTES) throw new Error("Extracted size exceeds limit: " + MAX_BYTES);
      fs.mkdirSync(path.dirname(safe), { recursive: true });
      fs.writeFileSync(safe, fileBuf, { mode: requestedMode & 0o111 ? 0o700 : 0o600 });
      try { fs.chmodSync(safe, requestedMode & 0o111 ? 0o700 : 0o600); } catch {}
      count++;
    } else if (type === "5") {
      if (!effectiveName) throw new Error("Unsafe tar entry path");
      const rel = validateAndSplit(effectiveName, type, true);
      if (rel) {
        const folded = rel.replace(/\\/g, "/").toLowerCase();
        if (seen.has(folded)) throw new Error("Duplicate tar entry path");
        seen.add(folded);
      }
      offset += Math.ceil(effectiveSize / 512) * 512;
    } else {
      throw new Error("Tar archive contains unsupported entry type: " + JSON.stringify(type));
    }
  }
  if (entriesSeen === 0) throw new Error("Empty tar archive");
  return { count, entriesSeen, total, rootName };
}

module.exports = { INDEX_FILES, EXT, validPackageName, validVersion, entryTargets, manifestEntries,
  pluginFunctions, expandEnv, safePkgPath, verifyIntegrity, extractTarGz };

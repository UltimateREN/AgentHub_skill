"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { ScriptMarket, installFetch, COMMUNITY_URL, COMMUNITY_FALLBACK_URL } = require("../src/opencode-compat/script-market.cjs");
const installer = require("../src/opencode-compat/install.cjs");
const { extractTarGz } = require("../src/opencode-compat/entries.cjs");
const { InstalledStore } = require("../src/opencode-compat/registry-store.cjs");
const { PersistentStore } = require("../src/opencode-compat/plugin-provider.cjs");
const { packageStoreKey, migratePackageStoreKey } = require("../src/main-opencode.cjs");

function tarGz(items) {
  const blocks = [];
  for (const item of items) {
    const body = Buffer.from(item.body || ""); const header = Buffer.alloc(512);
    header.write(item.name, 0, 100, "utf8"); header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii"); header.write("0000000\0", 116, 8, "ascii");
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii"); header.fill(32, 148, 156);
    header[156] = item.type || 48; header.write("ustar\0", 257, 6, "ascii");
    const sum = header.reduce((value, byte) => value + byte, 0); header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header); if (body.length) { blocks.push(body); const padding = (512 - body.length % 512) % 512; if (padding) blocks.push(Buffer.alloc(padding)); }
  }
  blocks.push(Buffer.alloc(1024)); return zlib.gzipSync(Buffer.concat(blocks));
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-script-market-"));
  const previousKey = process.env.AGENTHUB_PLUGIN_STORE_KEY;
  let passed = 0;
  const check = async (name, fn) => { try { await fn(); passed++; process.stdout.write("PASS " + name + "\n"); } catch (error) { process.stderr.write("FAIL " + name + ": " + error.stack + "\n"); process.exitCode = 1; } };
  try {
    const store = new InstalledStore({ dataDir: root });
    const mockFetch = async url => {
      assert.equal(url, COMMUNITY_URL);
      return { schemaVersion: 1, entries: [
        { name: "@magpie-community/opencode-demo-auth", label: "Demo", version: "1.2.3", providers: ["demo"], publisher: "official" },
        { name: "magpie-community-plugins", version: "", source: "github:Geek0x0/magpie-devin-plugin", installable: false, unavailableReason: "插件尚未声明有效版本，暂时无法安装" },
      ] };
    };
    const market = new ScriptMarket({ dataDir: root, store, fetchImpl: mockFetch });
    await check("community catalog normalization and provider list", async () => {
      const rows = await market.catalog({ source: "community" });
      assert.equal(rows.length, 2); assert.equal(rows.find(row => row.name === "@magpie-community/opencode-demo-auth").providers[0], "demo");
      assert.equal(rows.find(row => row.name === "@magpie-community/opencode-demo-auth").installed, false);
    });
    await check("community catalog uses the official API fallback after CDN failure", async () => {
      const requests = [];
      const fallbackMarket = new ScriptMarket({ dataDir: root, store, fetchImpl: async url => {
        requests.push(url);
        if (url === COMMUNITY_URL) throw new Error("CDN temporarily unavailable");
        assert.equal(url, COMMUNITY_FALLBACK_URL);
        return { schemaVersion: 1, entries: [{ name: "@magpie-community/opencode-fallback-auth", version: "1.0.0", providers: ["fallback"], publisher: "official" }] };
      } });
      const rows = await fallbackMarket.catalog({ source: "community" });
      assert.deepEqual(requests, [COMMUNITY_URL, COMMUNITY_FALLBACK_URL]);
      assert.equal(rows[0].name, "@magpie-community/opencode-fallback-auth");
    });
    await check("non-installable Magpie entries stay disabled and fail closed in install IPC", async () => {
      const rows = await market.catalog({ source: "magpie" });
      const blocked = rows.find(row => row.name === "magpie-community-plugins");
      assert.ok(blocked); assert.equal(blocked.installable, false);
      await assert.rejects(() => market.installOne({ name: blocked.name, source: blocked.source, selector: blocked.selector }), /插件尚未声明有效版本/);
    });
    await check("same-source catalog shows an available npm package update", async () => {
      const dir = path.join(root, "script-packages", "@magpie-community", "opencode-demo-auth"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@magpie-community/opencode-demo-auth", version: "1.2.2" }));
      store.add({ name: "@magpie-community/opencode-demo-auth", version: "1.2.2", destDir: dir, sha256: "a".repeat(64), providers: ["demo"], source: "magpie:@magpie-community/opencode-demo-auth" });
      const rows = await market.catalog({ source: "community", force: true });
      assert.equal(rows[0].installed, true); assert.equal(rows[0].installedVersion, "1.2.2"); assert.equal(rows[0].updateAvailable, true);
    });
    await check("market source validation", async () => assert.rejects(() => market.catalog({ source: "file" }), /Unsupported/));
    await check("filesystem package source rejected", async () => assert.rejects(() => market.installOne({ name: "demo", source: "file:C:/secret.tgz" }), /未开放/));
    await check("download origin allowlist rejects local network, custom ports, and URL credentials", async () => {
      await assert.rejects(() => installFetch("http://127.0.0.1/internal"), /not allowed/);
      await assert.rejects(() => installFetch("https://registry.npmjs.org:444/internal"), /not allowed/);
      await assert.rejects(() => installFetch("https://user@registry.npmjs.org/internal"), /not allowed/);
    });
    await check("Magpie npm 404 falls back to official dist and verifies SHA-512", async () => {
      const name = "@magpie-community/opencode-demo-auth";
      const version = "1.2.3";
      const archive = tarGz([
        { name: "package/package.json", body: JSON.stringify({ name, version, main: "index.mjs" }) },
        { name: "package/index.mjs", body: "export default async () => ({ auth: { provider: 'demo', methods: [], loader: async () => ({}) } });" },
      ]);
      const integrity = "sha512-" + crypto.createHash("sha512").update(archive).digest("base64");
      const index = { version: 1, packages: { [name]: { latest: version, versions: { [version]: {
        file: "tgz/magpie-community-opencode-demo-auth-1.2.3.tgz", integrity,
        manifest: { name, version },
      } } } } };
      const feed = async url => {
        assert.equal(url, COMMUNITY_URL);
        return { schemaVersion: 1, entries: [{ name, version, providers: ["demo"], publisher: "official" }] };
      };
      // 与 downloadNpm 相同的 npm registry 路径形态：scoped 包保留 @、只转义 /。
      const npmUrl = "https://registry.npmjs.org/" + encodeURIComponent(name).replace(/%2f/gi, "%2F").replace(/^%40/, "@") + "/" + version;
      const download = async url => {
        if (url === npmUrl) {
          const error = new Error("Package source returned HTTP 404"); error.statusCode = 404; throw error;
        }
        if (url === installer.MAGPIE_DIST_INDEX) throw new Error("raw GitHub unavailable");
        if (url === installer.MAGPIE_DIST_API_INDEX) return { json: async () => index };
        if (url === "https://raw.githubusercontent.com/magpie-community/plugins/dist/" + index.packages[name].versions[version].file) throw new Error("raw archive unavailable");
        if (url === installer.MAGPIE_DIST_API_FILE + encodeURIComponent(index.packages[name].versions[version].file)) return { arrayBuffer: async () => archive };
        throw new Error("unexpected URL " + url);
      };
      const distStore = new InstalledStore({ dataDir: root });
      const distMarket = new ScriptMarket({ dataDir: root, store: distStore, fetchImpl: feed, downloadFetch: download });
      const result = await distMarket.installOne({ name, source: "magpie:" + name, selector: version, providers: ["demo"] });
      assert.equal(result.ok, true); assert.equal(result.package.version, version);
      assert.equal(JSON.parse(fs.readFileSync(path.join(distStore.registry[0].destDir, "package.json"), "utf8")).name, name);
    });
    await check("Magpie official distribution API stays inside the fixed HTTPS host allowlist", async () => {
      // 只测白名单拒绝分支（不发真实网络请求）：协议、端口、凭据与未列入白名单的主机。
      await assert.rejects(() => installFetch("http://agent2api.dev/api/plugins/community/distribution"), /not allowed/);
      await assert.rejects(() => installFetch("https://agent2api.dev:444/api/plugins/community/distribution"), /not allowed/);
      await assert.rejects(() => installFetch("https://user:pass@agent2api.dev/api/plugins/community/distribution"), /not allowed/);
      await assert.rejects(() => installFetch("https://evil.example/api/plugins/community/distribution"), /not allowed/);
    });
    await check("GitHub codeload single-root archive is extracted into the package root", async () => {
      const archive = tarGz([
        { name: "demo-abc/package.json", body: JSON.stringify({ name: "demo", version: "1.0.0" }) },
        { name: "demo-abc/index.mjs", body: "export default {};" },
      ]);
      const unpacked = path.join(root, "github-unpack");
      installer.unpackPackage(archive, unpacked, { stripRoot: true });
      assert.equal(JSON.parse(fs.readFileSync(path.join(unpacked, "package.json"), "utf8")).name, "demo");
      assert.equal(fs.readFileSync(path.join(unpacked, "index.mjs"), "utf8"), "export default {};");
    });
    await check("unsafe and linked tar entries fail closed", async () => {
      const unsafe = tarGz([{ name: "package/../escape", body: "no" }]);
      assert.throws(() => extractTarGz(unsafe, path.join(root, "unsafe")), /Unsafe/);
      const linked = tarGz([{ name: "package/link", type: 50, body: "target" }]);
      assert.throws(() => extractTarGz(linked, path.join(root, "linked")), /links/);
    });
    await check("npm install resolves dependencies without lifecycle scripts", async () => {
      const depArchive = tarGz([{ name: "package/package.json", body: JSON.stringify({ name: "dep", version: "1.2.0" }) }, { name: "package/index.js", body: "module.exports = true;" }]);
      const depArchive2 = tarGz([{ name: "package/package.json", body: JSON.stringify({ name: "dep", version: "2.0.0" }) }, { name: "package/index.js", body: "module.exports = true;" }]);
      let pluginVersion = "1.0.0";
      let pluginArchive = tarGz([
        { name: "package/package.json", body: JSON.stringify({ name: "demo-install", version: "1.0.0", main: "index.mjs", dependencies: { dep: "^1.0.0" }, scripts: { preinstall: "touch SHOULD_NOT_RUN" } }) },
        { name: "package/index.mjs", body: "export default async () => ({ auth: { provider: 'demo', methods: [], loader: async () => ({}) } });" },
      ]);
      const sri = archive => "sha512-" + crypto.createHash("sha512").update(archive).digest("base64");
      const metadata = (name, version, archive) => ({ name, version, dist: { tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: sri(archive) } });
      const mockDownload = async url => {
        if (url.endsWith("/demo-install/latest")) return { json: async () => metadata("demo-install", pluginVersion, pluginArchive) };
        if (url === "https://registry.npmjs.org/dep") return { json: async () => ({
          name: "dep", "dist-tags": { latest: "2.0.0" },
          versions: { "1.2.0": metadata("dep", "1.2.0", depArchive), "2.0.0": metadata("dep", "2.0.0", depArchive2) },
        }) };
        if (url.endsWith(`demo-install-${pluginVersion}.tgz`)) return { arrayBuffer: async () => pluginArchive };
        if (url.endsWith("dep-1.2.0.tgz")) return { arrayBuffer: async () => depArchive };
        if (url.endsWith("dep-2.0.0.tgz")) return { arrayBuffer: async () => depArchive2 };
        throw new Error("unexpected URL " + url);
      };
      // 独立 dataDir：不与前面社区目录用例的登记文件互相干扰（升级前后都只应保留 1 条登记）。
      const npmRoot = path.join(root, "npm-root");
      const marketStore = new InstalledStore({ dataDir: npmRoot });
      // 空社区目录：让「另一来源」用例走到已装来源比对，而不依赖真实网络。
      const installerMarket = new ScriptMarket({ dataDir: npmRoot, store: marketStore, downloadFetch: mockDownload,
        fetchImpl: async () => ({ schemaVersion: 1, entries: [] }) });
      const installed = await installerMarket.installOne({ name: "demo-install", source: "demo-install", providers: ["demo"] });
      assert.equal(installed.ok, true);
      assert.equal(fs.existsSync(path.join(marketStore.registry[0].destDir, "node_modules", "dep", "package.json")), true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(marketStore.registry[0].destDir, "node_modules", "dep", "package.json"), "utf8")).version, "1.2.0");
      assert.equal(fs.existsSync(path.join(marketStore.registry[0].destDir, "SHOULD_NOT_RUN")), false);
      await assert.rejects(() => installerMarket.installOne({ name: "demo-install", source: "github:other/demo-install", providers: ["demo"] }), /另一来源/);
      marketStore.update(installed.package.id, { enabled: false });
      pluginVersion = "2.0.0";
      pluginArchive = tarGz([
        { name: "package/package.json", body: JSON.stringify({ name: "demo-install", version: pluginVersion, main: "index.mjs", dependencies: { dep: "^1.0.0" } }) },
        { name: "package/index.mjs", body: "export default async () => ({ auth: { provider: 'demo', methods: [], loader: async () => ({}) } });" },
      ]);
      const updated = await installerMarket.installOne({ name: "demo-install", source: "demo-install", providers: ["demo"] });
      assert.equal(updated.updated, true); assert.equal(marketStore.registry.length, 1);
      assert.equal(marketStore.registry[0].version, "2.0.0"); assert.equal(marketStore.registry[0].enabled, false);
    });
    await check("installed package list and uninstall use stable identity", async () => {
      const dir = path.join(root, "script-packages", "demo"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
      const pkg = store.add({ name: "demo", version: "1.0.0", destDir: dir, sha256: "a".repeat(64), providers: ["demo"] });
      assert.ok(market.list().packages.some(item => item.id === pkg.id && item.name === "demo"), "已装列表应包含刚登记的脚本包");
      assert.equal(market.uninstallOne({ id: pkg.id }).ok, true);
      assert.equal(market.uninstallOne({ id: pkg.id }).ok, false);
    });

    await check("private credentials are AES-GCM encrypted and survive restart", async () => {
      process.env.AGENTHUB_PLUGIN_STORE_KEY = Buffer.alloc(32, 7).toString("base64");
      const first = new PersistentStore({ dataDir: root, name: "@scope/private" });
      await first.set({ access_token: "secret-token-value", refresh: "refresh-value" });
      const file = first.file; const raw = fs.readFileSync(file, "utf8");
      assert.equal(raw.includes("secret-token-value"), false);
      const second = new PersistentStore({ dataDir: root, name: "@scope/private" });
      assert.equal((await second.get()).access_token, "secret-token-value");
      await Promise.all([
        second.lock("provider", auth => { auth.lockOne = true; }),
        second.lock("provider", auth => { auth.lockTwo = true; }),
      ]);
      const locked = await second.get();
      assert.equal(locked.lockOne, true); assert.equal(locked.lockTwo, true);
    });
    await check("multi-channel credentials remain isolated across restart and legacy fallback is single-channel only", async () => {
      const master = Buffer.alloc(32, 13).toString("base64");
      const singleName = "@scope/single-legacy";
      const legacySingle = new PersistentStore({ dataDir: root, name: singleName, privateStoreKey: master, legacyChannel: "alpha" });
      await legacySingle.set({ type: "api", key: "legacy-alpha" });
      const singleReader = new PersistentStore({ dataDir: root, name: singleName, privateStoreKey: master, legacyChannel: "alpha" });
      assert.equal((await singleReader.getForChannel("alpha")).key, "legacy-alpha");
      assert.equal(await singleReader.getForChannel("beta"), null);

      const multiName = "@scope/multi-channel";
      const legacyMulti = new PersistentStore({ dataDir: root, name: multiName, privateStoreKey: master, multiChannel: true });
      await legacyMulti.set({ type: "api", key: "unassigned-legacy" });
      const multiReader = new PersistentStore({ dataDir: root, name: multiName, privateStoreKey: master, multiChannel: true });
      assert.equal(await multiReader.getForChannel("alpha"), null, "unknown legacy owner must not be sent to alpha");
      assert.equal(await multiReader.getForChannel("beta"), null, "unknown legacy owner must not be sent to beta");
      await multiReader.setForChannel("alpha", { type: "api", key: "alpha-secret" });
      await multiReader.setForChannel("beta", { type: "api", key: "beta-secret" });
      const restarted = new PersistentStore({ dataDir: root, name: multiName, privateStoreKey: master, multiChannel: true });
      assert.equal((await restarted.getForChannel("alpha")).key, "alpha-secret");
      assert.equal((await restarted.getForChannel("beta")).key, "beta-secret");
    });
    await check("tampered credential envelope fails closed", async () => {
      const first = new PersistentStore({ dataDir: root, name: "@scope/private" });
      fs.writeFileSync(first.file, JSON.stringify({ version: 1, iv: "AA==", tag: "AA==", data: "AA==" }));
      const second = new PersistentStore({ dataDir: root, name: "@scope/private" });
      await assert.rejects(() => second.get(), /无法解密/);
      await assert.rejects(() => second.set({ token: "replacement" }), /拒绝覆盖/);
      await assert.rejects(() => second.get(), /无法解密/);
    });
    await check("legacy shared credentials migrate to package-scoped keys", async () => {
      const master = Buffer.alloc(32, 9).toString("base64");
      const name = "@scope/migrate";
      const legacy = new PersistentStore({ dataDir: root, name, privateStoreKey: master });
      await legacy.set({ access: "preserved-token" });
      const derived = migratePackageStoreKey({ dataDir: root, packageName: name, masterKey: master });
      assert.equal(derived, packageStoreKey(master, name));
      assert.notEqual(derived, packageStoreKey(master, "@scope/other"));
      const migrated = new PersistentStore({ dataDir: root, name, privateStoreKey: derived });
      assert.equal((await migrated.get()).access, "preserved-token");
      const masterReader = new PersistentStore({ dataDir: root, name, privateStoreKey: master });
      await assert.rejects(() => masterReader.get(), /无法解密/);
      const other = new PersistentStore({ dataDir: root, name: "@scope/other", privateStoreKey: packageStoreKey(master, "@scope/other") });
      fs.copyFileSync(migrated.file, other.file);
      const crossPackageReader = new PersistentStore({ dataDir: root, name: "@scope/other", privateStoreKey: packageStoreKey(master, "@scope/other") });
      await assert.rejects(() => crossPackageReader.get(), /无法解密/);
    });
    await check("failed credential migration preserves the original file", async () => {
      const master = Buffer.alloc(32, 11).toString("base64");
      const name = "@scope/bad-migration";
      const fileId = crypto.createHash("sha256").update(name).digest("hex").slice(0, 32);
      const file = path.join(root, "script-auth", fileId + ".json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const original = Buffer.from(JSON.stringify({ version: 1, iv: "AA==", tag: "AA==", data: "AA==" }));
      fs.writeFileSync(file, original);
      const derived = migratePackageStoreKey({ dataDir: root, packageName: name, masterKey: master });
      assert.equal(derived, packageStoreKey(master, name));
      assert.deepEqual(fs.readFileSync(file), original);
    });
  } finally {
    if (previousKey === undefined) delete process.env.AGENTHUB_PLUGIN_STORE_KEY;
    else process.env.AGENTHUB_PLUGIN_STORE_KEY = previousKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
  process.stdout.write(`${passed}/18 script market checks passed\n`);
  if (passed !== 18) process.exitCode = 1;
}

main().catch(error => { process.stderr.write(String(error.stack || error) + "\n"); process.exitCode = 1; });

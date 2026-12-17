# v0.2.15 更新说明

> 接入 OpenCode / Magpie 脚本插件宿主：新增 com.agenthub.opencode-host（src/main-opencode.cjs），清单支持 ai.opencode-host@1 能力 + script.spawn 权限；安装模块对 npm pack / GitHub cask tgz 做 SRI/SHA-512 完整性校验与解包限制，落盘到隔离目录。需配合 AgentHub v2.10.6 使用。

## 新增（OpenCode 脚本宿主 · com.agenthub.opencode-host）

- **manifest-opencode.json**：声明 `com.agenthub.opencode-host`，能力 `ai.opencode-host@1`，required 权限 `storage.private`、optional `request.headers.read`；清单 providers 允许为空（渠道由宿主运行时从已装 OpenCode 包动态注册）。
- **src/main-opencode.cjs**：宿主入口。启动读 `opencode-packages.json`（InstalledStore），逐 init 已装包，产出 `makeAgentHubProvider`（plugin-provider.cjs），注册到 SDK runtime（runStdio）。无已装包仍走空 runStdio 握手（capabilities 含 `ai.opencode-host@1`），保证 AgentHub 侧握手正常走完。
- **src/opencode-compat/**：兼容层。
  - `install.cjs`：npm pack / GitHub codeload tgz / 本地路径安装（fetch 由调用者注入）；SRI/SHA-512 完整性校验；解包限制（≤4096 文件、≤128 MiB、单一 package/ 根、禁符号链接）；落盘到隔离目录。
  - `entries.cjs`：包入口解析（server/index 多后缀探测）。
  - `registry.cjs` / `registry-store.cjs`：InstalledStore，maxPackages 限 64。
  - `plugin-runtime.cjs`：插件生命周期封装（init/stop）。
  - `plugin-provider.cjs`：makeAgentHubProvider——把单插件产出的 provider 适配 AgentHub 的 channels + 并发闸（默认 maxConcurrent 4，channels 缺省按包名）。
  - `bridge.cjs`：插件 ↔ AgentHub 桥接层。
- **测试**：`test/opencode-compat.test.cjs`、`test/opencode-integration.test.cjs`、`test/opencode-e2e.test.cjs`。

## 验证口径

- 宿主能力握手：provider-session 对 `ai.opencode-host@1` 插件走动态渠道校验（见 AgentHub v2.10.6）。
- `node --check` 覆盖 src/main-opencode.cjs、src/opencode-compat/*.cjs、test/opencode-*.cjs。
- 所有改动文件 `node --check`；`npm run package` 由发布流水线作为打包前门禁执行。

# v0.3.0 更新说明

> 脚本宿主从「单进程动态 import」升级为「隔离 worker + 脚本市场」：第三方 OpenCode/Magpie 脚本包放进独立 Node 子进程，经有界 JSON-RPC 转发管理、模型与流事件；新增脚本市场控制面（多源目录、隔离安装、本地登记），全程不执行 npm 生命周期脚本、不继承令牌类环境变量。需配合 AgentHub v2.11.0 使用。

## 新增（脚本市场 · ScriptMarket）

- **src/opencode-compat/script-market.cjs**：市场控制面——目录查询、隔离安装与本地登记。官方/社区目录双源 + 备用地址回退；只允许白名单 HTTPS 主机，重定向逐跳校验（最多 5 跳、禁非 443 端口与 userinfo）；限制 JSON 8 MiB、包 16 MiB、依赖 128 个 / 深度 12、总解包 256 MiB、总下载 128 MiB、活跃包 16 个；不执行 npm 生命周期脚本。
- **tools/script-market-selftest.cjs**：市场自检——目录拉取、隔离安装、依赖上限、密钥迁移与日志口径。

## 重构（隔离运行 · isolated-provider / plugin-worker）

- **src/opencode-compat/isolated-provider.cjs**：把未签名脚本包放进单独 Node 子进程，宿主通过有界 stdio RPC（fd 3）转发管理与流事件；环境只透传 HOME/PATH/TEMP 等目录定位变量，不继承令牌或云凭据；校验包路径不得逃逸 script-packages 根目录。
- **src/opencode-compat/plugin-worker.cjs**：单包隔离进程。initialize/listModels/manage/invoke 均已划界；派生密钥仅用于建私有存储，随后从 worker 环境删除；事件数上限 65536、generation 代际防串。
- **src/opencode-compat/plugin-runtime.cjs / bridge.cjs / plugin-provider.cjs**：生命周期、桥接与 provider 适配同步改造以支持 worker 隔离与运行期 providerId。

## 变更（清单与发版）

- **manifest-opencode.json**：runtime.node 提高到 `>=22.6 <24`（隔离 worker 依赖 Node 内置类型擦除）；required 权限新增 `script.spawn`。
- **package.json**：test 链前置 opencode-compat / integration / e2e 三套用例与两项 selftest。
- **.github/workflows/release-plugin.yml**：每个平台同时校验并签名发布转发插件与脚本宿主 manifest；发布说明补脚本宿主。
- **tools/build-package.cjs**：打包纳入脚本宿主与隔离 worker 相关文件。

## 验证口径

- 新增 `tools/opencode-host-runtime-selftest.cjs`：握手 providerId、模型目录、流事件、worker 退出后快速失败、按登记启动，全程无网络。
- `test/opencode-compat.test.cjs` / `test/opencode-integration.test.cjs` / `test/opencode-e2e.test.cjs` 同步覆盖隔离运行与市场控制面。
- 所有改动文件 `node --check`；`npm run package` 由发布流水线作为打包前门禁执行。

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

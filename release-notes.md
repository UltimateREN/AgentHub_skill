# v0.4.0 更新说明

> 脚本宿主控制面新增「按原来源更新 / 同版本重装修复 / 修改渠道声明与插件参数 / 单渠道独立启停」，并修复多渠道路径升级前单渠道凭据不可见与上游 HTTP 200 + `finish_reason=error` 被当成功响应的问题。需配合 AgentHub v2.14.0 使用。

## 新增（脚本包管理控制面）

- **新方法 `update` / `reinstall` / `updateMeta` / `setChannelEnabled`**：宿主 `script.host.manage` 与 SDK runtime 白名单同步放行（`sdk/runtime/provider.cjs`、`src/main-opencode.cjs`）。
  - `update`：按登记保存的原始来源与选择器（GitHub 分支/标签、npm/Magpie 版本或 dist-tag）拉取最新；同版本同内容返回 unchanged（「当前已是最新版本」）。
  - `reinstall`：同版本重装 / 修复——GitHub 固定已安装 `commitSha`、npm/Magpie 固定已安装版本复核并覆盖副本，保留登记中的原始选择器；旧目录保留到主程序重启宿主验证成功后再清理，失败可回滚。
  - `updateMeta`：修改已安装包登记的渠道声明（`providers`）与插件参数 `options`（JSON 对象，≤64 KiB），仅变更字段落盘并返回 `providersChanged` / `optionsChanged`；由主程序重启宿主验证，失败恢复登记。
  - `setChannelEnabled`：单渠道启停；全部渠道停用时宿主跳过该包 worker，`list` 返回 `channels-disabled` 状态与 `enabledChannels`。
- **登记格式升级**（registry-store.cjs / script-market.cjs）：InstalledStore 持久化 `selector` / `commitSha` / `options` / `channelEnabled` / `updatedAt` / `icon` 并清洗非法值；更新/重装保留已有 `options` 与 `installedAt`、刷新 `updatedAt`；同名不同来源按规范化 `sourceKey` 比较，一律拒绝覆盖；`providers` 入参严格校验（字符串数组、≤64 项、Provider ID 语法）。
- **同版本安装保护**：命中同版本同内容返回 `ALREADY_INSTALLED` 并提示到「已安装」使用「重装 / 修复」，不再笼统报错；更新/重装不依赖市场目录。

## 新增（插件参数 options）

- **worker 初始化传参**：`isolated-provider.cjs` 在 `initialize` 时把登记的 `options` 传给 `plugin-worker.cjs`，由 worker 构造 provider（入口函数第二参数）；options 限 JSON 对象且 ≤64 KiB；未初始化前 `listModels` / `manage` / `invoke` 直接报错；`providerId` 缺省按包名推导（与宿主一致）。

## 修复

- **多渠道路径凭据迁移**（plugin-provider.cjs）：`PersistentStore` 保留首个声明渠道作为 legacy 单渠道 `_auth` 回落与迁移基准，避免配置新增/停用渠道后升级前保存的单渠道凭据不可见。
- **上游错误帧识别**（bridge.cjs）：流式与 JSON 响应两条路径都在 `finish_reason=error` 时转成 `UPSTREAM_FAILED` 错误事件，避免部分上游把失败包装成 HTTP 200 正常结束帧、半截内容被当成功响应。
- **授权路由更准确**（main-opencode.cjs）：`auth` 优先按包名路由，并补充「渠道已单独停用」「已安装但未加载」等可操作提示。

## 清单与发版

- `package.json` / `manifest.json` / `manifest.template.json` 版本 0.4.0，`manifest-opencode.json` 0.1.2。

## 验证口径

- 所有改动文件 `node --check`；`npm test` 全套通过；`node test/packaging-feed.test.cjs` 通过。

# v0.3.1 更新说明

> 修复慢速网络下 Magpie 脚本包与脚本市场下载被 30 秒总计时拦腰截断的问题，并收窄脚本宿主签名包体积：只携带运行必需的 semver，不再夹带 sharp / koffi 原生二进制。需配合 AgentHub v2.11.1 使用。

## 修复（Magpie 下载链路 · install.cjs）

- **镜像优先回退**：dist 索引与归档下载改为先走镜像 API、再回退 raw.githubusercontent.com——脚本宿主在工作进程里直连 raw GitHub 时，部分网络会先卡到超时。
- **回退条件放宽**：显式 `magpie:` 来源只要 npm 下载失败（不再仅限 HTTP 404，超时/被拦截同样回退）就尝试官方 dist；dist 仍保持 SHA-512 完整性校验与版本核对。

## 修复（脚本市场下载超时 · script-market.cjs）

- **空闲超时替代总计时**：`installFetch` 改为「连续 30 秒没收到首包/新数据才算超时」，每收到新数据重置计时；另设 10 分钟总时长上限防止极慢滴流永久挂住。慢速网络下的大包不再被一个 30 秒总计时器拦腰截断。

## 变更（打包瘦身 · tools/build-package.cjs）

- **脚本宿主白名单依赖**：脚本宿主包只携带 `semver`（市场控制面所需），不再把 sharp / koffi 的原生二进制一起塞进宿主包；转发插件维持全量运行时依赖。白名单依赖名经正则校验，未安装或非普通目录直接报错。
- **manifest-opencode.json**：脚本宿主清单版本 0.1.0 → 0.1.1。

## 验证口径

- `test/packaging-feed.test.cjs` 新增白名单断言：白名单内依赖完整进入签名清单，白名单外依赖不得混入脚本宿主包。
- 所有改动文件 `node --check`；`npm test` 与 `node test/packaging-feed.test.cjs` 由发布流水线执行。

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

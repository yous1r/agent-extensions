# Workbench 宿主侧插件市场开发排期（按日精确计划）

> **预计总工期**：10 个工作日（2 周，按 1 名全栈工程师基准估算；如前后端并行，可在 Day 4 后压缩至 7 个工作日）
> **实施仓库**：`../workbench`（Workbench 宿主仓库）
> **联调上游**：本仓库 `workbench-plugins`（已就绪，可通过 `npm run release:serve` 提供本地 v1 协议联调源）

---

## 一、里程碑总览

| 阶段 | 工作日 | 里程碑目标 | 关键验收标志 |
| --- | --- | --- | --- |
| **M1：契约与底层存储** | Day 1 – Day 2 | 完成契约类型、插件扫描器加固、插件源配置持久化与带缓存的协议抓取器 | 源管理与索引拉取单测全绿，能正常拉取本地 `release:serve` 索引 |
| **M2：安全安装器与 Daemon API** | Day 3 – Day 5 | 完成纯 Node 安全解压、原子安装/升级/回滚/卸载事务与全部 Daemon REST API | 全部安全对抗用例通过，可用 curl/单测完成端到端安装、升级、回滚、卸载 |
| **M3：前端市场与源管理 UI** | Day 6 – Day 8 | 完成 API 客户端扩展与 `PluginsPanel` 三标签页、权限弹窗及生效联动 | Web UI 完整跑通添加源、搜索浏览、确认安装、升级与卸载 |
| **M4：联调、安全回归与发布** | Day 9 – Day 10 | 与 `workbench-plugins` 全链路联调、跨平台（Windows/Linux）回归与文档收尾 | `pnpm check` + 端到端冒烟全绿，具备合入主干条件 |

---

## 二、精确到每天的工作安排（Day 1 ~ Day 10）

### Day 1：契约定义、SemVer 工具与插件扫描器加固
- **上午**：
  1. 在 `src/contract/index.ts` 中新增插件市场相关契约类型：`PluginSourceRecord`、`PluginOrigin`（`'market' | 'symlink' | 'creation' | 'manual'`）、`MarketPluginItem`、`InstallReceipt`、`InstallReloadHints`、`PluginInstallRequest`、`PluginInstallResult`。
  2. 新建 `src/plugin-registry/types.ts`（协议 v1 校验 Schema：`plugins.json` 与 `workbench-plugin.json`）与 `src/plugin-registry/semver.ts`（与 `workbench-plugins/scripts/semver.mjs` 规则完全对齐）。
- **下午**：
  1. 核查并加固 `src/plugin-host/scanner.ts` 中的 `listPluginDirs()`，确保忽略 `.staging-*`、`.backup-*` 等以 `.` 开头的临时事务目录，补充单元测试验证扫描隔离性。
  2. 编写 `src/plugin-registry/semver.test.ts` 与 `src/plugin-registry/types.test.ts`，覆盖协议非法字段、版本比较与 prerelease 边界。
- **当日交付与验收**：
  - 涉及文件：`src/contract/index.ts`、`src/plugin-host/scanner.ts`、`src/plugin-host/plugin-host.test.ts`、`src/plugin-registry/types.ts`、`src/plugin-registry/semver.ts`、`src/plugin-registry/*.test.ts`
  - 验收：`pnpm test src/plugin-host/ src/plugin-registry/` 全绿，`pnpm typecheck` 通过。

---

### Day 2：插件源持久化（`sources.ts`）与协议抓取缓存（`fetcher.ts`）
- **上午**：
  1. 实现 `src/plugin-registry/sources.ts`：
     - 读写 `<WB_ROOT>/plugin-sources.json`（原子写盘：先写临时文件再 `rename`）；
     - 首次启动自动初始化内置官方源（配置项允许通过环境变量 `WB_DEFAULT_PLUGIN_SOURCE_URL` 覆盖）；
     - 实现添加、重命名、启停、删除（禁止硬删 `builtin` 源）、URL 规范化与去重；
     - URL 安全策略校验：生产强制 `https://`，仅 `127.0.0.1` / `localhost` / `[::1]` 允许 `http://`。
- **下午**：
  1. 实现 `src/plugin-registry/fetcher.ts`：
     - 基于 Daemon 全局 `fetch`（自动继承 `src/daemon/proxy.ts` 代理规则）实现目录 `plugins.json` 与单版本 `workbench-plugin.json` 拉取；
     - 支持超时控制（默认 15s 拉索引、30s 下包）、最大重定向 5 次（每跳复核协议白名单）、字节硬上限（索引 2 MiB、归档 10 MiB）；
     - 支持 `If-None-Match` / `ETag` 304 复用与 `<WB_ROOT>/plugin-registry-cache/<sourceId>.json` 落盘缓存，网络失败时优雅降级读取缓存并记录 `lastError`。
  2. 编写 `src/plugin-registry/sources.test.ts` 与 `src/plugin-registry/fetcher.test.ts`（内置本地 mock HTTP Server 测试 200 / 304 / 404 / 超时 / 重定向协议降级拦截 / 超大响应拦截）。
- **当日交付与验收**：
  - 涉及文件：`src/plugin-registry/sources.ts`、`src/plugin-registry/fetcher.ts`、`src/plugin-registry/sources.test.ts`、`src/plugin-registry/fetcher.test.ts`
  - 验收：单测全绿；能用真实 `fetcher` 成功拉取并校验本仓库 `npm run release:serve` 输出的 `plugins.json`。

---

### Day 3：纯 Node 安全解压模块（`archive.ts`）与本地安装状态判定（`install-state.ts`）
- **上午**：
  1. 实现 `src/plugin-registry/archive.ts`：
     - 强制前置 SHA-256 与归档体积上限校验；
     - `gunzipSync` 配 `maxOutputLength` 防 gzip 炸弹；
     - POSIX USTAR 逐块解析与校验和验证；
     - 严格拒绝路径穿越（`..`）、绝对路径、Windows 盘符、反斜杠、控制字符、符号链接（`2`）、硬链接（`1`）、重复文件条目与超限文件数（512）；
     - 写入磁盘前复用 `src/daemon/path-guard.ts` 的 `isWithinRootReal` 做二次真实路径防逃逸校验。
- **下午**：
  1. 实现 `src/plugin-registry/install-state.ts`：
     - 读写 `<WB_ROOT>/plugins/<id>/.wb-install.json`；
     - 实现 `detectPluginOrigin(wbRoot, pluginId)`，精确区分 `none`、`market`、`symlink`（含 Windows junction）、`creation`（联动 `src/creations/index.ts` 检查草稿归属）与 `manual`。
  2. 编写高强度安全对抗测试 `src/plugin-registry/archive.test.ts` 与 `src/plugin-registry/install-state.test.ts`（构造恶意 tar 样本 + Windows/POSIX 符号链接/目录联接测试）。
- **当日交付与验收**：
  - 涉及文件：`src/plugin-registry/archive.ts`、`src/plugin-registry/install-state.ts`、`src/plugin-registry/archive.test.ts`、`src/plugin-registry/install-state.test.ts`
  - 验收：所有安全对抗用例 100% 拦截成功；真实打包的 `context-digest` 和 `session-todos` `.tar.gz` 正确解压并通过 `validateManifest`。

---

### Day 4：原子安装/升级/回滚/卸载事务（`installer.ts`）与市场聚合（`market.ts`）
- **上午**：
  1. 实现 `src/plugin-registry/installer.ts`：
     - 插件级内存并发锁（同一 `pluginId` 串行执行，并发请求返回 409）；
     - 完整事务链路：占用保护检查 → 拉取并交叉验证 `workbench-plugin.json` → 下载与 SHA-256 核验 → 解压至 `.staging-<id>-<rand>` → 调用 `validateManifest` + 入口/前端资源文件存在性检查 → 写入 `.wb-install.json` → 旧版移至 `.backup-<id>-<rand>` → 原子 `rename` 到位 → 触发宿主重载回调 → 失败自动恢复 backup 并重试重载 → 成功清理 backup；
     - 计算并返回 `reloadHints`（`serviceReloaded` / `needsPageRefresh` / `needsNewSession`）；
     - 实现 `uninstallPlugin(pluginId)`：仅允许删除 `market` 受管实体目录，坚决拒绝 `symlink` / `creation` / `manual`；
     - 启动自清理：服务初始化时清理残留的 `.staging-*` 孤儿临时目录（保留并告警异常 `.backup-*`）。
- **下午**：
  1. 实现 `src/plugin-registry/market.ts`：
     - 聚合全部启用源的缓存目录，按 `q`、`kind`、`sourceId`、`status` 过滤；
     - 关联 `deps.plugins.list()` 与 `detectPluginOrigin()` 计算每条记录的 `installStatus`（`not-installed` / `installed` / `update-available` / `local-dev` / `incompatible`）；
     - 同插件多源命中时按源优先级去重并保留来源信息。
  2. 实现门面入口 `src/plugin-registry/index.ts`（`createPluginRegistryService`），编写 `installer.test.ts`（重点覆盖故障注入与自动回滚）和 `market.test.ts`。
- **当日交付与验收**：
  - 涉及文件：`src/plugin-registry/installer.ts`、`src/plugin-registry/market.ts`、`src/plugin-registry/index.ts`、`src/plugin-registry/installer.test.ts`、`src/plugin-registry/market.test.ts`
  - 验收：首次安装、跨版本升级、版本回滚、故障自动恢复、并发锁、symlink 保护全测通。

---

### Day 5：Daemon 路由接入与后端集成测试
- **上午**：
  1. 在 `src/daemon/main.ts` 装配 `createPluginRegistryService`，传入 `root: config.root`、`plugins` 与统一重载钩子（`plugins.reload()` → `serviceLoader.reload()` → `syncCoreConfig()`）。
  2. 在 `src/daemon/server.ts` 挂载全部 8 条新路由：
     - `GET /api/plugin-sources`
     - `POST /api/plugin-sources`
     - `PATCH /api/plugin-sources/:sourceId`
     - `DELETE /api/plugin-sources/:sourceId`
     - `POST /api/plugin-sources/refresh`
     - `GET /api/plugin-market`
     - `POST /api/plugins/install`
     - `DELETE /api/plugins/:pluginId`
  3. 同步增强现有 `GET /api/plugins` 响应，为每个已加载插件附带 `origin`（来源类型）与可选 `installReceipt`（受管安装元信息），保持向后兼容。
- **下午**：
  1. 编写 `src/daemon/plugin-registry.test.ts` 路由级集成测试：使用真实 Daemon 实例 + 本地 mock 插件源，完整跑通 8 个接口的成功路径与 400/404/409/422/502 错误码映射。
  2. 使用 `workbench-plugins` 的 `npm run release:serve` 启动本地源，通过真实 HTTP 请求验证安装 `context-digest`（service 热重载）与 `session-todos`（agentExtension + chatOverlay）。
- **当日交付与验收**：
  - 涉及文件：`src/daemon/main.ts`、`src/daemon/server.ts`、`src/daemon/plugin-registry.test.ts`
  - 验收：**里程碑 M2 完成**——后端全部单测与 Daemon 集成测试全绿。

---

### Day 6：前端 API 客户端扩展与 `PluginsPanel` 三标签框架升级
- **上午**：
  1. 扩展 `apps/web/src/api/client.ts`：
     - 新增类型与调用方法：`pluginSources()`、`addPluginSource()`、`updatePluginSource()`、`deletePluginSource()`、`refreshPluginSources()`、`pluginMarket(query)`、`installPlugin(req)`、`uninstallPlugin(pluginId)`；
     - 同步更新 `PluginsResponse` 中已装插件的 `origin` / `installReceipt` 可选字段。
- **下午**：
  1. 重构 `apps/web/src/panels/PluginsPanel.tsx`：
     - 顶栏增加「已安装 / 插件市场 / 插件源」三个标签页切换（并在「已安装」标签上显示可升级数量角标）；
     - 升级「已安装」视图：展示来源徽章（官方源 / 第三方源 / 本地联接 / 创作台 / 手动安装）、可升级提示按钮、市场插件卸载按钮（含二次确认）以及本地联接防覆盖保护提示；
     - 统一监听与派发 `workbench:reload-plugins` / `workbench:plugins-updated` 事件，确保安装或卸载后立即同步 App 面板注册表与浮层状态。
- **当日交付与验收**：
  - 涉及文件：`apps/web/src/api/client.ts`、`apps/web/src/panels/PluginsPanel.tsx`、对应面板样式文件
  - 验收：现有已安装插件面板功能零回归，来源徽章与三标签骨架正常渲染且通过 `pnpm typecheck`。

---

### Day 7：插件市场视图（`MarketView.tsx`）与权限风险确认弹窗（`InstallConfirmModal.tsx`）
- **上午**：
  1. 实现 `apps/web/src/panels/plugin-market/MarketView.tsx`：
     - 搜索输入（防抖）、按 `kind` 和 `sourceId` 筛选、一键刷新市场；
     - 左侧插件卡片列表（状态徽章：未安装 / 已安装 / 可升级 / 本地开发 / 不兼容）；
     - 右侧完整详情区：中英文简介、标签、版本选择下拉（来自 `versions[]`）、权限列表、贡献摘要、包大小与 SHA-256 摘要、仓库链接、安装/升级/切换版本按钮。
- **下午**：
  1. 实现 `apps/web/src/panels/plugin-market/InstallConfirmModal.tsx`：
     - 展示目标插件来源 URL、版本、类型风险分级提示（`service` / `agentExtension` / JS 模块）、权限明细；
     - 执行安装时的进度状态与错误回显；
     - 安装完成后根据 `reloadHints` 展示生效引导条（如 `needsPageRefresh` 提供「刷新页面」快捷按钮，`needsNewSession` 提示新建会话）。
  2. 实现 `apps/web/src/panels/plugin-market/DirectUrlInstallModal.tsx`：支持粘贴单个 `workbench-plugin.json` URL 直接预检并走同一个权限确认弹窗安装。
- **当日交付与验收**：
  - 涉及文件：`apps/web/src/panels/plugin-market/MarketView.tsx`、`InstallConfirmModal.tsx`、`DirectUrlInstallModal.tsx`
  - 验收：在浏览器中通过本地预览源可完成搜索、查看详情、权限确认、安装/升级与提示反馈。

---

### Day 8：插件源管理视图（`SourcesView.tsx`）与前端模块重载体验打磨
- **上午**：
  1. 实现 `apps/web/src/panels/plugin-market/SourcesView.tsx`：
     - 插件源列表：显示内置/自定义标识、URL、启用开关、最近同步时间、插件数与同步异常提示；
     - 添加自定义插件源表单（提交前自动预拉取并校验格式，给出清晰错误提示）；
     - 支持单源刷新、全量刷新、重命名、禁用与删除自定义源。
- **下午**：
  1. 核查 `apps/web/src/panels/plugin-runtime.tsx` 与 `apps/web/src/App.tsx`：
     - 确认卸载插件后对应前端面板模块和 chatOverlay 及时从运行时注册表清理，避免卸载后残留幽灵浮层；
     - 升级前端 JS 模块插件后确保 `workbench:reload-plugins` 重新拉取 `/api/plugin-assets/<id>/<path>`（附带版本/时间戳缓存破坏参数或清晰提示刷新页面）；
     - 完善深浅色主题、窄屏抽屉布局、加载态与空态样式。
- **当日交付与验收**：
  - 涉及文件：`apps/web/src/panels/plugin-market/SourcesView.tsx`、`apps/web/src/panels/plugin-runtime.tsx`、样式文件
  - 验收：**里程碑 M3 完成**——`pnpm typecheck` 与 `pnpm build` 全绿，前端三大视图交互完整。

---

### Day 9：跨仓库端到端联调与异常场景压测
- **上午**：
  1. 启动 `workbench-plugins` 本地预览源（`npm run release:serve`），在真实 Workbench 中完整跑通端到端场景：
     - 添加本地源 → 浏览市场 → 安装 `session-todos` → 新建会话验证 `todo_write` 与输入框上方进度卡片；
     - 安装 `context-digest` → 验证 Daemon `serviceLoader` 热重载生效；
     - 模拟在 `workbench-plugins` 临时升高版本号重启预览源 → 在 Workbench 刷新市场 → 检测「可升级」→ 一键升级并验证新版本生效；
     - 卸载插件 → 验证目录与运行贡献彻底清除且重启后不复现；
     - 通过单版本 `workbench-plugin.json` URL 测试独立插件直接安装。
- **下午**：
  1. 异常与安全边界实测：
     - 对已用 `npm run plugin -- link` 联接的插件，验证市场正确显示「本地开发联接」且拒绝覆盖/卸载；
     - 对创作台应用，验证拒绝被市场覆盖/卸载；
     - 断网/源不可达场景，验证缓存兜底与错误横幅提示；
     - 模拟损坏的 `.tar.gz` 与错误 SHA-256，验证 422 拦截且不污染现有已装插件；
     - Windows（junction / 路径分隔符 / 文件占用）专项测试：验证升级与卸载在 Windows 下 rename/cleanup 无锁文件残留。
- **当日交付与验收**：
  - 交付：联调问题全部清零，补充回归测试用例固化已发现边界问题。

---

### Day 10：全量测试回归、文档同步与上线验收
- **上午**：
  1. 运行 Workbench 完整校验套件（全量单测、Daemon 路由测试、类型检查、前端生产构建）与 `workbench-plugins` 的 `npm run check && npm run check:host`。
  2. Code Review 自查清单逐项核对：
     - 无未知权限绕过、无 SSRF 协议降级、无 Tar-Slip/符号链接漏洞；
     - SolidJS 组件无解构 props 或丢失响应性写法；
     - 所有临时 `.staging-*` / `.backup-*` 目录在成功和失败路径下均行为确定。
- **下午**：
  1. 更新 Workbench 侧相关文档（`src/plugin-host/README.md` 及用户使用说明），配置默认官方源指向 `workbench-plugins` 的正式 `catalog` Release 地址。
  2. 在 `workbench-plugins` 首次运行 GitHub Actions **Publish GitHub plugins**（先 `mode=dry-run`，再 `mode=publish` 发布 `context-digest` 和 `session-todos`），使用正式 GitHub HTTPS 源完成最终线上冒烟验收。
- **当日交付与验收**：
  - 验收：**里程碑 M4 完成**——正式线上官方源与 Workbench 插件市场全链路验收通过，具备发布条件。

---

## 三、关键风险与应对预案

| 风险项 | 影响 | 预防与应对措施 |
| --- | --- | --- |
| **Windows 升级/卸载文件句柄占用** | `service` 插件正被 Node ESM 缓存加载或被扫描读取时，Windows 上 `rename`/`rmSync` 可能抛 `EPERM`/`EBUSY` | Day 4 在 `installer.ts` 中加入升级前先通知 `serviceLoader` 卸载对应服务（或对 `rename` 做短退避重试），Day 9 在 Windows 环境专项实测 |
| **GitHub Releases 在部分网络环境下访问受限** | 用户直连 `github.com` 超时 | `fetcher.ts` 自动复用 Daemon 全局代理配置（`src/daemon/proxy.ts`），同时协议支持任意镜像/内网静态源，用户可在「插件源」一键添加镜像地址 |
| **浏览器 ESM 模块缓存导致前端插件升级后仍跑旧代码** | 升级含 `panels[].module` / `chatOverlays[].module` 的插件后页面内未立即切换新代码 | `plugin-runtime.tsx` 拉取资产 URL 携带版本号/hash 参数，并在 `reloadHints.needsPageRefresh` 时向用户提供一键刷新按钮 |
| **开发联接被误删导致开发者源码丢失** | 高危数据安全事故 | `install-state.ts` 强制用 `lstatSync` 检测符号链接/目录联接，后端与前端双重禁用对非 `market` 插件的覆盖与卸载 |

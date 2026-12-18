# Workbench 宿主侧插件市场技术方案（v1）

## 1. 背景与目标

`workbench-plugins` 仓库已经具备完整的插件分发与按需发布能力（确定性 `.tar.gz` 打包、单版本发现清单 `workbench-plugin.json`、聚合线上目录 `plugins.json` 以及本地预览服务 `npm run release:serve`）。

当前 Workbench 宿主（`../workbench`）已具备本地插件扫描、加载、服务热重载、前端模块/iframe 渲染及 AI 核心扩展同步能力，但缺少「配置插件源 → 浏览/搜索插件市场 → 权限确认 → 安全安装/升级/回滚/卸载」闭环。

### 本方案交付目标
1. **多插件源管理**：支持内置官方源 + 用户自定义多个第三方/内网/本地开发源，支持启停、刷新、ETag 缓存与离线兜底。
2. **双路径安装**：既支持从已配置的插件源目录（`plugins.json`）一键安装/升级，也支持直接粘贴单版本 `workbench-plugin.json` URL 安装社区独立仓库插件。
3. **高安全事务式安装器**：强制 HTTPS/本地回环策略、包体与解压上限、SHA-256 核验、Tar-Slip 与链接条目拦截、目录临时暂存 → 备份 → 原子切换 → 失败自动回滚。
4. **本地开发与创作台无损保护**：精确区分「市场受管安装」「本地联接（symlink/junction）」「创作台生成」「手动目录放置」，严禁静默覆盖或删除开发者源码。
5. **无缝前端市场体验**：在现有 `PluginsPanel.tsx`（SolidJS）基础上演进为「已安装 / 插件市场 / 插件源」三标签页，并提供权限风险确认与生效引导。

---

## 2. 现有宿主代码基线核对

方案设计严格复用 `../workbench` 现有模块与约定，不引入平行运行时：

| 现有模块 | 路径 | 在本方案中的职责 |
| --- | --- | --- |
| 契约类型 | `src/contract/index.ts` | 扩展插件源、市场条目、安装来源与安装事务响应类型 |
| 插件宿主 | `src/plugin-host/index.ts`、`manifest.ts`、`scanner.ts` | 安装前在 staging 目录复用 `validateManifest` 校验；安装/卸载后调用 `deps.plugins.reload()` |
| 服务加载器 | `src/plugin-host/service.ts` | 安装/升级/卸载后调用 `serviceLoader.reload()` 热更新后台服务插件 |
| 路径安全守卫 | `src/daemon/path-guard.ts` | 复用 `isWithinRootReal` 防止解包或卸载越界逃逸 |
| 全局代理与安全 | `src/daemon/proxy.ts`、`src/daemon/http-security.ts` | 市场拉取目录与下载 `.tar.gz` 复用 Daemon 全局代理（`installGlobalFetchProxy`）与 URL 安全校验 |
| Daemon 路由与入口 | `src/daemon/server.ts`、`src/daemon/main.ts` | 注入 `PluginRegistryService`，挂载 `/api/plugin-sources*`、`/api/plugin-market`、`/api/plugins/install`、`DELETE /api/plugins/:pluginId` |
| 创作台联动 | `src/creations/index.ts` | 识别创作台管理的插件副本，防止市场误覆盖创作台草稿产物 |
| 前端 API 客户端 | `apps/web/src/api/client.ts` | 新增插件源、市场浏览与安装/卸载请求方法 |
| 插件面板与运行时 | `apps/web/src/panels/PluginsPanel.tsx`、`plugin-runtime.tsx` | 扩展三标签页 UI；重载后派发 `workbench:reload-plugins` 触发前端模块刷新 |

---

## 3. 总体架构与模块规划

### 3.1 后端新增模块：`src/plugin-registry/`

在 `../workbench/src/` 下新增独立内聚模块 `plugin-registry/`，继续保持 Node.js 原生 TypeScript（类型剥离直接运行）与零新增重依赖：

```text
src/plugin-registry/
├── types.ts             # 协议 v1（plugins.json / workbench-plugin.json）与源/安装记录类型
├── semver.ts            # 严格 SemVer 解析与比较（用于判定可升级/同版本/降级）
├── sources.ts           # plugin-sources.json 持久化、内置源初始化、CRUD 与 URL 校验
├── fetcher.ts           # 带超时/重定向限制/ETag 条件请求/大小上限的 HTTP 拉取与磁盘缓存
├── archive.ts           # 纯 Node USTAR tar.gz 安全解包（防 Tar-Slip、符号链接、gzip 炸弹、强制 SHA-256）
├── install-state.ts     # .wb-install.json 读写与插件来源判定（market / symlink / creation / manual）
├── installer.ts         # 带插件级并发互斥锁的原子安装、升级、版本切换与安全卸载事务
├── market.ts            # 多源索引聚合、搜索过滤、与本地已安装状态关联计算
├── index.ts             # createPluginRegistryService() 统一门面工厂
└── *.test.ts            # 单元测试与安全对抗测试
```

### 3.2 数据存储布局（`<WB_ROOT>`）

```text
<WB_ROOT>/
├── plugin-sources.json                  # 已配置的插件源清单
├── plugin-registry-cache/               # 各插件源索引缓存（用于启动秒开与离线兜底）
│   └── <sourceId>.json                  # { fetchedAt, etag, catalog }
└── plugins/
    ├── <pluginId>/
    │   ├── manifest.json
    │   ├── ...                          # 插件运行时文件
    │   └── .wb-install.json             # 仅市场安装的插件写入此受管标记
    ├── .staging-<pluginId>-<rand>/      # 安装/升级临时解压与校验目录（结束后自动清理）
    └── .backup-<pluginId>-<rand>/       # 升级替换期间的旧版备份（成功后删除，失败自动回滚）
```

> **重要兼容性说明**：`src/plugin-host/scanner.ts` 的 `listPluginDirs()` 必须忽略以 `.` 开头的目录（如 `.staging-*`、`.backup-*`），确保安装事务进行中如果触发并发扫描，绝不会把临时目录当作坏插件展示给用户。Day 1 将明确核查并加固 `scanner.ts`。

#### `plugin-sources.json` 结构
```json
{
  "schemaVersion": 1,
  "sources": [
    {
      "id": "workbench-official",
      "name": "Workbench 官方插件源",
      "url": "https://github.com/<owner>/workbench-plugins/releases/download/catalog/plugins.json",
      "enabled": true,
      "builtin": true,
      "addedAt": "2026-04-20T00:00:00.000Z",
      "lastFetchedAt": "2026-04-20T08:00:00.000Z",
      "lastError": null,
      "etag": "\"abc123\""
    }
  ]
}
```

#### `.wb-install.json` 结构（受管安装收据）
```json
{
  "schemaVersion": 1,
  "managedBy": "marketplace",
  "pluginId": "session-todos",
  "version": "1.0.0",
  "sourceId": "workbench-official",
  "sourceUrl": "https://github.com/<owner>/workbench-plugins/releases/download/catalog/plugins.json",
  "releaseManifestUrl": "https://github.com/<owner>/workbench-plugins/releases/download/session-todos-v1.0.0/workbench-plugin.json",
  "archiveUrl": "https://github.com/<owner>/workbench-plugins/releases/download/session-todos-v1.0.0/session-todos-1.0.0.tar.gz",
  "sha256": "<64-char hex>",
  "tag": "session-todos-v1.0.0",
  "sourceCommit": "<40-char sha>",
  "installedAt": "2026-04-20T08:05:00.000Z",
  "updatedAt": "2026-04-20T08:05:00.000Z"
}
```

### 3.3 插件来源判定与防误删/防误覆盖规则

安装器在操作 `<WB_ROOT>/plugins/<pluginId>` 前，必须通过 `lstatSync` 精确判定当前占用状态：

| 本地状态 | 判定条件 | 市场允许的操作 | 保护策略 |
| --- | --- | --- | --- |
| `none` | 目录不存在 | 安装 | 正常走 staging → rename |
| `market` | 实体目录且含合法 `.wb-install.json` | 升级 / 重装 / 切换版本 / 卸载 | 正常走 backup → rename 事务；卸载仅删实体目录 |
| `symlink` | `lstat.isSymbolicLink() === true`（含 Windows junction） | **禁止覆盖，禁止卸载** | 标记为「本地开发联接」，提示开发者先运行 `npm run plugin -- unlink <id>` |
| `creation` | 实体目录、无 `.wb-install.json`，且存在对应创作台草稿 | **禁止覆盖，禁止卸载** | 标记为「创作台应用」，提示前往「创作台」管理或删除 |
| `manual` | 实体目录、无 `.wb-install.json`、非创作台 | 默认禁止静默覆盖/卸载 | 标记为「手动安装」；仅在用户明确传 `forceReplace: true`（二次确认后）才允许备份替换，卸载仍要求手动移除 |

---

## 4. 安全安装与升级事务流程

```text
用户点击「安装 / 升级」
  │
  ▼
[1. 前端权限风险确认弹窗]
  展示：插件来源、版本、类型(kind)、permissions 列表、是否含 service/agentExtension/JS模块
  用户明确确认后发起 POST /api/plugins/install
  │
  ▼
[2. 获取插件级互斥锁 (in-flight lock by pluginId)]
  防止同一插件并发安装/卸载造成目录竞争
  │
  ▼
[3. 本地占用检查 + 源/清单解析]
  - 检查本地状态（symlink/creation/manual 拒绝覆盖）
  - 从源缓存找到目标版本，二次拉取权威单版本 `workbench-plugin.json`
  - 校验 schemaVersion===1、apiVersion===1、id/version/tag 一致性
  - 若从目录进入，交叉核验目录 sha256 === releaseManifest.archive.sha256（防索引与包不一致）
  │
  ▼
[4. 协议与下载安全校验]
  - URL 白名单：默认仅允许 https://；仅 localhost / 127.0.0.1 / [::1] 允许 http://（用于本地联调）
  - 流式下载带字节硬上限（默认 10 MiB）和超时（30s），最多 5 次安全重定向（重定向目标同样过协议检查）
  - 计算下载内容的 SHA-256，与 releaseManifest.archive.sha256 严格比对
  │
  ▼
[5. 安全解压到临时目录 .staging-<id>-<rand>]
  - gunzipSync 限制 maxOutputLength 防 gzip 炸弹
  - 逐块解析 USTAR tar：拒绝绝对路径、反斜杠、`..`、符号链接('2')、硬链接('1')、超限文件数(512)
  - 逐文件核验 realpath 严格落于 staging 目录内
  - 读取 staging/manifest.json，调用现有 validateManifest() 校验合法性，
    确认 manifest.id === pluginId、manifest.version === targetVersion，
    并检查所有声明的 entry / agentExtension / panels[].(module|html) / chatOverlays[].module 文件真实存在
  - 写入 .wb-install.json
  │
  ▼
[6. 原子切换与重载（带自动回滚）]
  - 若为升级：rename(plugins/<id>, plugins/.backup-<id>-<rand>)
  - rename(plugins/.staging-<id>-<rand>, plugins/<id>)
  - 触发宿主重载：deps.plugins.reload() → serviceLoader.reload() → syncCoreConfig()
  - 任一步异常：
      rm(plugins/<id>) + rename(backup, plugins/<id>) + 再次 reload 恢复旧态
  - 全部成功：清理 .backup-* 目录，返回安装结果与生效提示（reloadHints）
```

### 生效提示（`reloadHints`）机制
安装/升级完成后，接口明确返回 `reloadHints`，指导前端向用户展示精准反馈：
- `serviceReloaded: boolean`：`service` 插件已在 daemon 热重载生效；
- `needsPageRefresh: boolean`：若安装了含 `panels[].module` 或 `chatOverlays[].module` 的前端 JS 插件（尤其升级已有版本时，浏览器 ESM import cache 可能保留旧 Blob 模块），前端提示「刷新页面以加载新版前端界面」；
- `needsNewSession: boolean`：若包含 `contributes.agentExtension`，已同步 AI 核心配置，提示「新建会话后工具扩展生效」。

---

## 5. Daemon REST API 契约（`src/daemon/server.ts`）

所有接口沿用现有 `sendJson` / `readJson` / `HttpError` 规范，统一挂在 Daemon 本地鉴权保护之下：

| 方法与路径 | 请求体 / 查询参数 | 成功响应（200） | 说明 |
| --- | --- | --- | --- |
| `GET /api/plugin-sources` | 无 | `{ sources: PluginSourceRecord[] }` | 获取已配置的插件源及同步状态 |
| `POST /api/plugin-sources` | `{ url: string, name?: string }` | `{ source, pluginCount }` | 校验 URL、预拉取并校验 `plugins.json` v1 格式后持久化 |
| `PATCH /api/plugin-sources/:sourceId` | `{ name?: string, enabled?: boolean }` | `{ source }` | 重命名或启停插件源（内置源允许禁用，不允许硬删） |
| `DELETE /api/plugin-sources/:sourceId` | 无 | `{ ok: true, removedId }` | 移除自定义插件源（保留已装插件，原受管插件标记来源已移除） |
| `POST /api/plugin-sources/refresh` | `{ sourceId?: string }` | `{ results: RefreshSourceResult[] }` | 刷新全部启用源或指定源的索引缓存（支持 ETag 304） |
| `GET /api/plugin-market` | `?q=&kind=&sourceId=&status=` | `{ items: MarketPluginItem[], sources, refreshedAt }` | 聚合所有启用源的插件，并关联本地已安装状态与版本比较结果 |
| `POST /api/plugins/install` | `{ sourceId, pluginId, version?, forceReplace? }` 或 `{ releaseManifestUrl, forceReplace? }` | `{ ok: true, plugin, installRecord, reload, reloadHints }` | 执行原子安装、升级或版本切换 |
| `DELETE /api/plugins/:pluginId` | 无 | `{ ok: true, removedId, reload }` | 卸载市场受管插件（拒绝删除 symlink / creation / manual） |

### 统一错误语义
- `400 Bad Request`：URL 协议非法、JSON Schema 不符合协议 v1、无效插件 ID 或版本号。
- `404 Not Found`：插件源或目标插件/版本不存在。
- `409 Conflict`：同一插件正在安装中（并发锁）、本地被 symlink/创作台/手动目录占用、或源 URL 重复添加。
- `422 Unprocessable Entity`：归档 SHA-256 校验失败、Tar-Slip/符号链接安全拦截、解包后 `manifest.json` 校验失败。
- `502 Bad Gateway`：远端源拉取超时、网络不可达或下载流中断。

---

## 6. 前端 UI 改造方案（`apps/web/src/panels/PluginsPanel.tsx`）

严格遵循 Workbench 前端 SolidJS 规范（不解构 props、响应式信号使用 `createSignal` / `createMemo`、`For` / `Show` 渲染）。

### 6.1 信息架构：顶栏三标签切换
保留右侧应用抽屉的 `plugin-panel` 双栏布局风格，在顶栏工具条增加三个视图标签：
1. **已安装（Installed）**：
   - 保留现有已加载插件列表与右侧完整详情视图；
   - 列表项与详情头部新增**来源徽章**（官方源 / 自定义源 / 本地联接 / 创作台 / 手动安装）；
   - 当关联市场发现更新版本时显示「可升级至 vX.Y.Z」徽章与一键升级按钮；
   - 市场受管插件提供「卸载」按钮（二次确认）及「历史版本」切换入口；本地联接/创作台插件禁用覆盖/卸载并附带清晰 tooltip。
2. **插件市场（Marketplace）**：
   - 顶部工具条：关键词搜索框（匹配 `id` / `name` / `nameEn` / `description` / `tags`）、`kind` 筛选下拉、来源筛选下拉、「刷新市场」按钮、「通过清单 URL 安装」入口；
   - 左侧列表：插件卡片展示名称、类型芯片、最新版本、简短介绍、状态徽章（未安装 / 已安装 / 可升级 / 本地开发 / 不兼容）；
   - 右侧详情：展示双语简介、标签、版本选择（来自 `versions[]`）、权限与风险清单、贡献摘要（后台服务 / AI 扩展 / 面板数 / 浮层数）、包体积、来源仓库链接、SHA-256 摘要，以及主操作按钮（安装 / 升级 / 切换版本 / 已是最新）。
3. **插件源（Sources）**：
   - 列出已配置源（名称、URL、启用开关、最近同步时间、已发现插件数、错误状态条）；
   - 顶部「添加插件源」表单/弹窗：输入 `plugins.json` URL，自动预校验并回显源名称与插件数量；
   - 支持单源刷新、启停、删除自定义源。

### 6.2 权限与安全确认弹窗（`InstallConfirmModal.tsx`）
在每次安装或跨权限升级前强制展示确认对话框：
- 清晰列出插件来源 URL 与目标版本号；
- 高亮提示高权限类型：
  - `kind === 'service'`：「后台服务将在 Daemon 进程内执行代码」
  - `contributes.hasAgentExtension`：「AI 扩展将加载至核心运行时」
  - 含 JS 模块面板/浮层：「前端模块与工作台页面拥有同等权限」
- 逐项展示声明的 `permissions` 中文含义（复用现有 `PERMISSION_LABELS`）；
- 安装进行中禁用重复提交，展示阶段状态（拉取清单 → 下载校验 → 安全解压 → 重载生效）；
- 完成后根据 `reloadHints` 展示顶部非阻塞通知条（如含「立即刷新页面」快捷按钮）。

### 6.3 新增前端文件规划
```text
apps/web/src/panels/
├── PluginsPanel.tsx                       # 升级为三标签容器与已安装视图增强
└── plugin-market/
    ├── MarketView.tsx                     # 插件市场浏览、搜索与详情视图
    ├── SourcesView.tsx                    # 插件源管理视图与添加弹窗
    ├── InstallConfirmModal.tsx            # 权限确认与安装进度弹窗
    └── DirectUrlInstallModal.tsx          # 通过 workbench-plugin.json URL 直接安装弹窗
```

---

## 7. 测试与质量验收策略

| 测试层级 | 覆盖范围 | 验收标准 |
| --- | --- | --- |
| 单元测试 (`src/plugin-registry/*.test.ts`) | SemVer、sources CRUD、URL 策略、ETag 缓存、USTAR 解包安全（Tar-Slip/绝对路径/符号链接/硬链接/gzip 炸弹/哈希篡改）、来源判定（symlink/creation/manual/market） | 100% 通过，覆盖所有恶意输入与边界条件 |
| 事务与回滚测试 (`installer.test.ts`) | 首次安装、版本升级、升级中途失败自动回滚到旧版、并发安装 409 冲突拦截、受管卸载 vs 非受管拒绝卸载、`.staging-*` 残留清理 | 失败回滚后旧版插件与宿主快照完好无损 |
| Daemon 路由测试 (`src/daemon/plugin-registry.test.ts`) | 8 个新增 REST 接口的正常路径与 400/404/409/422/502 错误码、代理链路与 `plugins.reload()` 联动 | 接口契约与错误码 100% 符合文档 |
| 前端组件测试 / 构建校验 | `pnpm typecheck`、`pnpm build`、三标签交互状态机、权限弹窗确认流 | 零 TS 错误，无解构 props 等 SolidJS 响应式违规 |
| 端到端联调 | 在 `workbench-plugins` 启动 `npm run release:serve` → 在 Workbench UI 添加本地源 `http://127.0.0.1:4173/plugins.json` → 安装 `session-todos` 与 `context-digest` → 验证工具/浮层/服务生效 → 升版本升级 → 卸载 | 全链路零手工操作，重启后状态持久化一致 |

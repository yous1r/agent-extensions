# Workbench 插件仓库

在这里开发、测试和分发 Workbench 插件。每个插件独占一个一级目录，目录名就是 `manifest.json` 中的 `id`。Workbench 扫描 `<WB_ROOT>/plugins/<id>/manifest.json`，可以按需联接单个插件。新增插件无需修改中心清单。

> 前端模块（`contributes.panels[].module` / `contributes.chatOverlays[].module`）使用 Workbench 插件 API v2（SolidJS）：组件是不解构 props 的 Solid 函数，动态节点用 `window.workbench.h` 构建、响应式原语用 `window.workbench.solid`；宿主不再提供 `window.workbench.react`。清单的 `apiVersion` 仍为数字 `1`。

| 插件 | 类型 | 功能 |
| --- | --- | --- |
| [context-digest](context-digest/README.md) | `service` | 在对话轮次结束后压缩历史上下文，保留原文归档和摘要索引 |
| [continuous-collaboration](continuous-collaboration/README.md) | `scene-template` | 独立纯文本开发场景，按轮控制预算、人工确认交接、只读判卷核对。需支持 `contributes.scenes` 的新版宿主。 |
| [session-todos](session-todos/README.md) | `tool` | 为 Pi 提供 `todo_write`、会话待办持久化和输入框上方的进度卡片 |
| [repo-wiki](repo-wiki/README.md) | `service` | 将代码仓库整理为与 RepoWiki 兼容的知识库（默认 `.qoder/repowiki/zh`），导入/派生主题目录并随源码增量更新，暂存预览、应用写入与专属项目卡片 |

## 在 Workbench 中使用

在仓库根目录运行命令。需要 Node.js 22.19+，推荐 Node.js 24。仓库工具和现有插件只用 Node 内置模块，无需安装依赖。

```powershell
npm run plugin -- list
npm run validate
npm run plugin -- link session-todos --root "D:\workbench\.wb-data"
```

打开 Workbench 的「插件」面板，点击「重载」。插件应显示为已加载。刷新页面以更新前端模块，使用新的 Pi 会话验证 `todo_write`。改动后台服务的间接依赖或已缓存的扩展后，若仍运行旧版本，可重启对应的 daemon 或 AI 核心。

- `--root` 指向工作台**数据目录**。省略时依次尝试环境变量 `WB_ROOT`、仓库旁已有的 `../workbench/.wb-data`。插件会挂到该目录的 `plugins/<id>` 下。
- Windows 使用目录联接，Linux 和 macOS 使用目录符号链接。已有相同联接时可重复执行。工具遇到同名实体目录、文件或其他来源的链接会停止。
- 解除联接用 `npm run plugin -- unlink session-todos --root "D:\workbench\.wb-data"`，再重载。此命令保留插件源码和会话数据。
- 分发固定版本时，可把对应插件目录中的运行文件复制到空的 `<WB_ROOT>/plugins/<id>/`。包含清单、入口、依赖代码、前端资源和 `package.json`，排除 `.git`、测试及本地配置。避免在联接上直接覆盖文件，写入会影响源码。

只加载可信代码。`service` 直接在 daemon 中执行，`agentExtension` 会进入 AI 核心，前端 `.js` 模块与工作台页面同权限。`permissions` 用于声明能力，不能代替沙箱。只展示内容时优先使用隔离的 HTML 面板。

## 创建插件

```powershell
npm run plugin -- create hello-panel panel
npm run check
npm run plugin -- link hello-panel
```

重载后在自定义场景布局中使用 `type` 为 `plugin-hello-panel` 的面板。场景打开后应看到“面板已加载”。联接插件不会自动改变现有布局。

`create <id> [模板]` 生成清单、入口、README、独立的 `package.json` 和 `test/*.test.mjs`。可以在插件目录单独执行 `npm test`。同名目录不会被覆盖。

| 模板 | 生成的入口 | 验证方法 |
| --- | --- | --- |
| `panel`（默认） | `panel.html` | 将 `plugin-<id>` 加入场景，查看沙箱 iframe |
| `service` | `index.mjs` | 完成一轮对话，检查 daemon 日志，卸载时 `dispose()` 取消订阅 |
| `tool` | `extension.mjs` | 新建 Pi 会话调用 `hello_<id>`，名称中的连字符替换为下划线 |

### 目录和协议

- `scripts/` 存放仓库工具，`test/` 存放仓库级测试。将插件运行文件留在自己的目录中，便于单独复制和升级。既有宿主摘要 E2E 默认从 `../workbench-plugins/context-digest` 读取源码。
- 插件 `id` 使用 2–41 位小写字母、数字和连字符，以字母或数字开头，避开 Windows 设备名。清单还要提供 `name`、`version`、`kind` 和数字 `apiVersion: 1`。升级时同步更新插件 `package.json` 的 `version`。
- `service` 的 `entry` 指向 `.js`、`.mjs` 或 `.cjs` 文件，导出 `activate(ctx)`。Pi 扩展使用 `contributes.agentExtension`，支持上述后缀及 `.ts`。仅声明 `kind` 不会自动注册工具。
- `contributes.panels[]` 需要唯一 `type`、`title` 及 `html` 或 `module`。JS 面板同步调用 `window.workbench.registerPanel`。`contributes.chatOverlays[]` 使用唯一 `id`、`title`、`module` 和可选的 `position: "above-composer"`，由 `window.workbench.registerChatOverlay` 注册。
- 声明的文件路径使用 `/` 分隔，均相对于插件目录。前端资源由宿主通过 Blob URL 加载，建议将 HTML 或 JS 打包为自包含文件。请勿依赖相对 URL 加载其他文件。

### 检查与调试

| 命令 | 作用 |
| --- | --- |
| `node scripts/plugin.mjs list --json` | 按目录名排序输出清单数组，方便其他工具读取 |
| `npm run validate` | 静态检查清单、路径、文件、权限、SemVer 版本、策划元数据与重复贡献，不执行插件代码 |
| `npm run check` | 校验仓库并运行仓库和各插件的测试，可独立于 Workbench 运行 |
| `npm run check:host` | 在临时数据目录中用真实 Workbench 插件宿主检查加载、重载和卸载 |
| `npm run release:plan -- --plugins all` | 预览按需发布计划（版本、标签 `<id>-v<version>` 与资产名），不修改状态 |
| `npm run release:pack -- --plugins <id>` | 将选中插件确定性打包到 `dist/releases/`（`.tar.gz` + `workbench-plugin.json`） |
| `npm run release:verify` | 校验打包产物的 SHA-256、归档安全边界与解包后的插件完整性 |
| `npm run release:serve` | 启动本地预览插件源（`http://127.0.0.1:4173/plugins.json`），供 Workbench 联调 |

### 按需发布与在线插件源

本仓库**不提交构建产物，也不提前将未发布的插件链接写入线上目录**。发布通过 GitHub Actions 工作流 **Publish GitHub plugins**（`.github/workflows/release-plugins.yml`）按需触发：

- **推送到 `main` 自动按版本号变化发布**：工作流比较本次推送前后各插件 `manifest.json` 的版本号，仅对版本号变化（含新增插件）的插件触发构建与发布；没有任何插件版本号变化时自动跳过发布。升级版本号后直接推送 `main` 即可；
- 也支持**直接通过 Git 推送插件标签**（如 `git tag session-todos-v0.1.0 && git push origin session-todos-v0.1.0`），或在 Actions 手动触发并选择 `all` 或逗号分隔的插件名；
- 采用不可变标签（`<id>-v<version>`）与 Draft Release 三段式事务：校验与资产上传全部通过后才统一公开；
- Release 正式公开后，CI 自动从仓库所有已正式发布的插件 Releases 聚合更新线上目录 `plugins.json`（托管在 `catalog` Release 资产中）。

详细协议与文档：
- 分发与按需发布协议：[docs/distribution-protocol.md](docs/distribution-protocol.md)
- 目录策划元数据维护：[catalog/README.md](catalog/README.md)

宿主集成测试默认读取 `../workbench`，可设置 `WB_WORKBENCH_DIR` 指向其他 Workbench 源码目录。协议以 Workbench 的 `src/contract/index.ts`、`src/plugin-host/` 和 `apps/web/src/panels/plugin-runtime.tsx` 为准。修改摘要行为后还可在 Workbench 仓库运行 `npm run e2e:digest`，它使用临时数据目录和本地模拟后端，需独占端口 8878。

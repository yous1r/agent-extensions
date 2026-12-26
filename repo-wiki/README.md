# repo-wiki — 仓库 Wiki（Repo Wiki）插件

将当前代码仓库自动整理为**架构、技术栈与知识文件**（Markdown），并在项目场景中以专用卡片「仓库 Wiki」（`plugin-repo-wiki`）完成浏览、预览与更新控制。

- **静态事实层**（确定性、离线可复现、零模型成本）：`index.md`、`overview.md`、`tech-stack.md`、`structure.md`、`onboarding.md`、`files.md`。
- **模型叙述层**（仅配置模型后生成）：`architecture.md`、`modules/*.md`（≤12 页）、`flows/*.md`（≤6 页）、`glossary.md`；附源码相对路径引用。
- **预览优先、受控写盘**：生成只写入宿主托管的暂存区；卡片逐页预览当前版本/预览稿，确认「应用写入」后才原子写入仓库并更新 `manifest.json`。
- **安全与隐私**：忽略目录/敏感文件（`.env*`、密钥/证书、凭据文件等）永不读取；模型调用统一经宿主 `ctx.complete`（不接触 Provider 凭据），出站内容经 `ctx.pii` fail-closed 脱敏；结果不明的调用不自动重试；不执行 git 提交。

## 安装与启用

1. 将本目录放入 `<WB_ROOT>/plugins/repo-wiki/`（或在插件仓库根目录 `npm run plugin -- link repo-wiki --root <WB_ROOT>` 创建目录联接）。
2. 打开 Workbench「插件」面板重载，确认插件 `repo-wiki` 处于已启用/active 状态。
3. 在项目场景卡片池/抽屉中「添加卡片」→「仓库 Wiki」；卡片按当前标签页的 `(hostId, projectPath)` 绑定项目，本机与远程项目统一经 `host-core` 访问。
4. 在「设置 → 插件与扩展 → 仓库 Wiki → 插件配置」按需选择叙述生成模型与输出目录。

> 需要包含「插件项目作业桥」（`ServicePluginContext.plugin`）的 Workbench 版本（本清单声明 `compatibility.workbench: ">=0.3.2"`）。旧宿主激活失败时按 `plugin-failed` 占位，不会静默降级。

## 配置项（`manifest.json` `config.schema`）

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `model` | `""` | 叙述生成模型（`provider/model`，复用 `/api/models`）；留空 = 仅静态事实层，不发起模型调用 |
| `thinkingLevel` | `""` | 模型思考强度（联动模型，留空沿用模型默认） |
| `outputDir` | `docs/repo-wiki` | 知识文件输出目录（项目内安全相对路径；拒绝绝对路径、`..`、`.git`/`node_modules`/`.wb-data` 与符号链接逃逸） |
| `maxModelPagesPerRun` | `24` | 单次生成最多模型调用次数（1..100）；超出的过期叙述页标记 `deferred` |
| `pageTimeoutMs` | `90000` | 单页模型超时（10000..300000 ms）；超时失败不自动重试 |
| `maxInputBytesPerPage` | `131072` | 单页输入上下文上限（16384..524288 字节） |
| `maxPageBytes` | `131072` | 单页 Markdown 输出上限（8192..524288 字节；宿主写盘硬上限 512 KiB） |
| `scanMaxFiles` | `5000` | 单次扫描最多文件数（100..20000）；超出截断并在事实页标注 |

## 卡片「仓库 Wiki」

- **顶部工具栏（纯 SVG 图标 + `title`/`aria-label`）**：刷新状态与预览、生成/增量更新、全量重建（确认）、取消当前作业。
- **状态与过期提示**：未生成 / 最新 / N 页过期 / 判断不可用 / 状态查询失败；模型未配置时显示「仅静态事实层」。
- **预览横幅**：`预览待应用：新增 · 更新 · 未变 · 跳过 · 失败 · 延后 · 将删除` 与图标按钮：
  - 应用写入（先确认将写入页数与覆盖/删除提示）；
  - 覆盖手改页重新生成（存在 `skip-user-modified` 时可用，确认后以 `overwriteUserModified: true` 重新生成预览）；
  - 放弃预览（删除暂存草稿，不影响当前 Wiki）。
- **应用冲突处理**：应用返回冲突页（预览后被手改/非受管同名文件）、删除冲突或写入失败时，卡片显示明细与图标按钮：
  - 覆盖冲突页：再次确认后以 `overwritePageIds` 重新应用；
  - 重试应用：仅重试未完成部分（已处于目标内容的页识别为 `alreadyApplied`，不重复写）。
- **左侧导航**：按 `index/overview/tech-stack/structure/onboarding/files/architecture/modules/flows/glossary` 排序，带新鲜度/预览动作状态点；搜索框过滤页面标题、页面路径与已加载正文/预览稿内容。
- **正文预览**：安全渲染 Markdown（不使用 `innerHTML`，文本节点构建；链接仅允许 `http(s):`/`mailto:` 与内部 `.md` 页；外链 `noopener noreferrer`；内部链接卡片内切页；禁用 `javascript:`/`data:` 等协议）；行内代码中的源码路径可点击展开片段（经 `/api/file?hostId=`，≤512 KiB）并复制路径。
- **当前版本 / 预览稿切换**：预览包含暂存页面时可在正文区切换「当前仓库版本 / 预览稿」。
- **生命周期与隔离**：切换项目/宿主丢弃旧响应（序号校验）；面板隐藏（`usePanelVisible` 为 false）或浏览器标签页隐藏时停止作业轮询与内容加载；卸载释放定时器与监听器；组件卸载后不写状态。
- **生成确认**：配置模型时点击生成/增量/全量重建会先确认，展示模型、本轮最多页数与过期叙述页数；全量重建与覆盖手改页均单独确认。提交结果不明（网络错误/超时）时先 `GET jobs` 核对，不自动重发。

## 文件与数据

仓库输出（默认 `docs/repo-wiki/`）：

```text
docs/repo-wiki/
├─ manifest.json      # schemaVersion 1：页面清单/源文件指纹/内容哈希/模型/生成时间（保留名，仅插件写入）
├─ index.md  overview.md  tech-stack.md  structure.md  onboarding.md  files.md
├─ architecture.md  glossary.md  modules/<slug>.md  flows/<slug>.md（模型启用后生成）
```

- **归属保护**：只覆盖/删除 `manifest.json` 登记且哈希匹配的受管文件；用户手改页/非受管同名文件默认跳过并标记（仅显式确认覆盖才替换）；删除过期受管页同样要求哈希匹配。
- **`manifest.json` 限制**：≤512 KiB；`sources` 每页最多 80 条关键依赖，完整依赖集合以 `sourceSetDigest` 概括；不记录本机绝对路径/主机别名/用户信息。
- **宿主托管存储**（`<WB_ROOT>/plugin-jobs/repo-wiki/...`）：作业记录、暂存产物（页面 Markdown + `manifest.json` 草稿 + 内部 `_preview.json` 元数据）与项目状态 KV `scan-snapshot`（受控树快照 + 输出文件指纹，用于 status 快速判断）。内部 `_preview.json` 以下划线开头，卡片不展示。

## 作业与查询接口

插件通过宿主「插件项目作业桥」注册：

- `queries.status`（`POST /api/plugins/repo-wiki/projects/query` `method: "status"`）：只读检查清单/快照/树/输出哈希/手改/缺失/模型状态，不调用模型、不写仓库；无快照/树截断/清单损坏返回 `freshness: "unknown"`，不误报最新。
- `jobs.generate`（`POST /api/plugins/repo-wiki/projects/jobs` `op: "generate"`，`params: { mode?: "incremental"|"full", overwriteUserModified?: boolean }`）：扫描→事实→计划→模型生成（预算/超时/取消/PII fail-closed）→暂存预览；不写项目文件。
- `jobs.apply`（`op: "apply"`，`params: { previewJobId, overwritePageIds?: string[] }`）：校验预览元数据/清单草稿/暂存哈希防篡改→预检当前目标哈希→逐页原子写（`scopeDir` 约束）→逐页 manifest 原子更新→删除受管旧页→保存 `scan-snapshot`→消费已应用暂存；不调用模型。
- 作业互斥（同插件+项目同时仅 1 个活动作业）、`clientRequestId` 幂等、取消、60 分钟硬超时、暂存保留最近 3 份 7 天由宿主统一管理；详情见主仓库 `docs/HTTP-API.md`「插件项目查询 / 作业 / 暂存产物」章节。

## 安全边界与已知限制

- 仅扫描当前项目根内文件，忽略 `.git`/`node_modules`/`dist`/`.wb-data` 等目录、输出目录本身、二进制/锁文件/超大文件（>256 KiB 不读内容）；敏感文件（`.env*`、`*.pem`/`*.key`、`id_rsa*`、`*credential*`、`.npmrc`、`.git-credentials`、`.netrc`、`secrets/`、`.pii` 等）永不读取。
- 模型调用只在配置模型且用户启动作业时发生；输入（system/prompt）与输出均经宿主 PII 扫描，扫描失败/能力缺失 fail-closed；不恢复占位符；结果不明的调用不自动重试。
- 不内嵌 Markdown 编辑与问答；手改页面走文件管理器/Git（或卡片「覆盖手改页重新生成」）；AI 解读可通过插件技能 `skills/repo-wiki/SKILL.md` 按需引用 `docs/repo-wiki/`。
- 无自动后台更新/定时任务；不自动 `git add/commit/push`，不改 `.gitignore`；`maxPageBytes` 受 512 KiB 硬上限约束；`files.md` 在预算不足时截断并标注。
- 暂存预览中的应用元数据（`_preview.json`）与暂存列表会出现在作业 `staged` 详情中，但卡片不展示内部文件。

## 测试

```bash
cd D:/workbench-plugins/repo-wiki
npm test           # 44 个纯逻辑/面板 VM 用例（无外部网络/无真实 WB_ROOT）
npm run test:host  # 真实 Workbench daemon + 临时 WB_ROOT/临时项目 + 本机 host-core + fake 模型后端集成 E2E
cd D:/workbench-plugins && npm run validate && npm run check && npm run check:host
```

`test:host` 默认读取仓库旁的主仓库 `../../workbench`（相对本插件目录），也可用 `WB_WORKBENCH_DIR` 指向 Workbench 源码目录。

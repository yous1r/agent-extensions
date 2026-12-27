# repo-wiki — 仓库 Wiki（Repo Wiki）插件

将当前代码仓库自动整理为与 RepoWiki 兼容的**知识树**（Markdown + 元数据），并在项目场景中以专用卡片「仓库 Wiki」（`plugin-repo-wiki`）完成浏览、预览与更新控制。

- **默认 RepoWiki 兼容布局**（`.qoder/repowiki/zh/`）：
  - 主题页面位于 `content/`：有子主题的父主题放在 `content/<父主题>/<父主题>.md`，子主题放入该目录（继续嵌套时递归建目录）；叶子主题直接放在父目录下 `content/<主题>.md`。主题名支持中文与全角符号，按安全文件名规则过滤。
  - `meta/repowiki-metadata.json` 使用 RepoWiki 的 `wiki_repo` / `wiki_catalogs` / `wiki_items` / `knowledge_relations` 结构。导入后保留主题 ID、描述、顺序和原始 prompt 字段，并在应用时更新相应页面的时间戳。导入的 prompt 不会执行。
  - 页面格式：一级标题 + `<cite>` 引用块（`file://` 源码链接）+ `## 目录` + 正文章节；叙述页在每个主要小节附 `**章节来源**`，引用格式为 `[path:起始-结束](file://path#L起始-L结束)`（源码摘录提供行号）。
- **两种目录来源**：
  - **导入基线**：输出目录中已有外部 RepoWiki 生成的 `meta/repowiki-metadata.json` 与主题页时，首次生成会直接接管（`manifest.json` 记录 `generatedBy: "imported"`，不重写已有页面/元数据；仅暂存 manifest 基线，确认应用后建立增量跟踪）。
  - **派生目录**：没有可导入 catalog 时，由扫描结果派生主题树（项目概览、技术栈、结构/模块、快速开始、文件索引、测试与调试，以及模型启用时的架构/模块/流程/术语表）；元数据写入 `workbench.catalogOrigin: "derived"`，每次按代码重新派生。
- **随代码持续增量更新**：每页记录依赖源码（含目录依赖，如 `dir/` 展开为目录下文件 + 目录摘要）与 `sourceSetDigest`。源码内容变化、目录内文件增删、新增/删除文件（结构变化）时，`status` 标记受影响主题过期（结构变化会让顶层主题与目录依赖主题过期）；`generate` 仅重生成受影响主题，未变化页面/元数据保持不变（元数据语义未变时逐字节复用）。导入主题的正文更新需要配置模型；未配置模型时保留旧页并标记 `model-disabled`。
- **静态事实层**（确定性、离线可复现、零模型成本）：RepoWiki 派生模式下渲染为主题页；旧版布局模式下为 `index.md`、`overview.md`、`tech-stack.md`、`structure.md`、`onboarding.md`、`files.md`。
- **模型叙述层**（仅配置模型后生成）：架构/模块/流程/术语叙述页，或导入主题更新；受 `maxModelPagesPerRun` 预算约束，超出标记 `deferred`；不重试失败调用。
- **预览优先、受控写盘**：生成只写入宿主托管的暂存区；卡片逐页预览当前版本/预览稿，确认「应用写入」后才原子写入仓库并更新 `manifest.json` / `meta/repowiki-metadata.json`。
- **安全与隐私**：忽略目录/敏感文件（`.env*`、密钥/证书、凭据文件等）永不读取；输出目录（`.qoder/repowiki`、`docs/repo-wiki` 与配置的 `outputDir`）不进入扫描与依赖；模型调用统一经宿主 `ctx.complete`（不接触 Provider 凭据），出站内容经 `ctx.pii` fail-closed 脱敏；结果不明的调用不自动重试；不执行 git 提交。

## 安装与启用

1. 将本目录放入 `<WB_ROOT>/plugins/repo-wiki/`（或在插件仓库根目录 `npm run plugin -- link repo-wiki --root <WB_ROOT>` 创建目录联接）。
2. 打开 Workbench「插件」面板重载，确认插件 `repo-wiki` 处于已启用/active 状态。
3. 在项目场景卡片池/抽屉中「添加卡片」→「仓库 Wiki」；卡片按当前标签页的 `(hostId, projectPath)` 绑定项目，本机与远程项目统一经 `host-core` 访问。
4. 在「设置 → 插件与扩展 → 仓库 Wiki → 插件配置」按需选择叙述生成模型、输出目录与自动更新开关。

> 需要包含「插件项目作业桥」（`ServicePluginContext.plugin`）的 Workbench 版本（本清单声明 `compatibility.workbench: ">=0.3.2"`）。旧宿主激活失败时按 `plugin-failed` 占位，不会静默降级。

## 配置项（`manifest.json` `config.schema`）

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `model` | `""` | 叙述生成模型（`provider/model`，复用 `/api/models`）；留空 = 仅生成静态事实层/仅保留导入基线，不发起模型调用 |
| `thinkingLevel` | `""` | 模型思考强度（联动模型，留空沿用模型默认） |
| `outputDir` | `.qoder/repowiki/zh` | 知识文件输出目录（项目内安全相对路径；拒绝绝对路径、`..`、`.git`/`node_modules`/`.wb-data`、Windows 保留名与符号链接逃逸）。以 `repowiki/zh` 结尾使用 RepoWiki 布局；如 `docs/repo-wiki` 等其它路径沿用旧版平面布局 |
| `autoUpdate` | `false` | 卡片可见时每 30 秒检查一次，发现过期、未生成或待建立导入基线时自动准备增量预览。配置模型后会消耗模型用量，应用写入需确认 |
| `maxModelPagesPerRun` | `24` | 单次生成最多模型调用次数（1..100）；超出的过期叙述页标记 `deferred` |
| `pageTimeoutMs` | `90000` | 单页模型超时（10000..300000 ms）；超时失败不自动重试 |
| `maxInputBytesPerPage` | `131072` | 单页输入上下文上限（16384..524288 字节） |
| `maxPageBytes` | `131072` | 单页 Markdown 输出上限（8192..524288 字节；宿主写盘硬上限 512 KiB） |
| `scanMaxFiles` | `5000` | 单次扫描最多文件数（100..20000）；超出截断并在事实页标注 |

## 卡片「仓库 Wiki」

- **顶部工具栏（纯 SVG 图标 + `title`/`aria-label`）**：刷新状态与预览、生成/增量更新、全量重建（确认）、取消当前作业。
- **状态与过期提示**：未生成 / 最新 / N 页过期 / 判断不可用 / 待建立基线（检测到已有 RepoWiki 产出但尚无 manifest 基线）/ 状态查询失败；模型未配置时显示「仅静态事实层」。
- 开启 `autoUpdate` 后，卡片可见时每 30 秒检查一次。有活动作业或待应用预览时会等待，避免覆盖已有预览。同一状态不会重复触发。自动生成只写暂存区，修改仓库前仍需确认「应用写入」。
- **预览横幅**：`预览待应用：新增 · 更新 · 未变 · 跳过 · 失败 · 延后 · 将删除` 与图标按钮：
  - 应用写入（先确认将写入页数与覆盖/删除提示；仅 manifest 变更的基线接管预览也可应用）；
  - 覆盖手改页重新生成（存在 `skip-user-modified` 时可用，确认后以 `overwriteUserModified: true` 重新生成预览）；
  - 放弃预览（删除暂存草稿，不影响当前 Wiki）。
- **应用冲突处理**：应用返回冲突页（预览后被手改/非受管同名文件）、删除冲突或写入失败时，卡片显示明细与图标按钮：
  - 覆盖冲突页：再次确认后以 `overwritePageIds` 重新应用；
  - 重试应用：仅重试未完成部分（已处于目标内容的页识别为 `alreadyApplied`，不重复写）。
- **左侧导航**：RepoWiki 布局按 catalog 的 `parentId`/`order` 形成缩进层级目录（`nav-depth-0..5`），元数据 artifact 不进入导航；旧版布局按固定页面顺序排序；搜索框过滤页面标题、页面路径与已加载正文/预览稿内容。
- 卡片支持 Markdown 表格、代码块、`<cite>` 引用区、站内页面链接和章节锚点。点击 `file://` 源码引用可以通过当前项目的 `source` 查询查看对应行号范围，并复制路径。Mermaid 围栏会作为代码块显示。
- **当前版本 / 预览稿切换**：预览包含暂存页面时可在正文区切换「当前仓库版本 / 预览稿」。
- **生命周期与隔离**：切换项目/宿主丢弃旧响应（序号校验）；面板隐藏（`usePanelVisible` 为 false）或浏览器标签页隐藏时停止作业轮询、内容加载与自动更新；卸载释放定时器与监听器；组件卸载后不写状态。
- **生成确认**：配置模型时点击生成/增量/全量重建会先确认，展示模型、本轮最多页数与过期叙述页数；全量重建与覆盖手改页均单独确认。提交结果不明（网络错误/超时）时先 `GET jobs` 核对，不自动重发。

## 文件与数据

默认输出（`.qoder/repowiki/zh/`）：

```text
.qoder/repowiki/zh/
├─ meta/repowiki-metadata.json   # 主题目录/条目/父子关系/依赖；plugin 维护，含 workbench.catalogOrigin
├─ content/
│  ├─ 项目概览与核心概念.md          # 叶子主题
│  ├─ 项目结构与模块/
│  │  ├─ 项目结构与模块.md          # 有子主题的父主题页
│  │  ├─ 模块 src（src-utils）.md  # 子主题
│  │  └─ ...
│  ├─ 架构总览/架构总览.md
│  ├─ 架构总览/流程 entry-src-index.md
│  └─ ...
├─ manifest.json                 # schemaVersion 1：页面/依赖指纹/哈希/模型/布局层级（元数据 artifact 也登记）
└─ （旧版自定义 outputDir 如 docs/repo-wiki/ 使用 index/overview/... + modules/flows 布局）
```

- **页面条目**：`kind` 为 `fact` / `narrative`；元数据文件登记为 `kind: "artifact"`；`generatedBy` 为 `static` / `model` / `imported`；RepoWiki 页面还记录 `parentId`、`depth`、`order`。
- **归属保护**：只覆盖/删除 `manifest.json` 登记且哈希匹配的受管文件；用户手改页/非受管同名文件默认跳过并标记（仅显式确认覆盖才替换）；交互式导入基线的已有 RepoWiki 页面首次被记录为 `imported`（不重写内容），此后若被用户手改同样受哈希保护；删除过期受管页要求哈希匹配。
- **`manifest.json` 限制**：≤512 KiB；`sources` 每页最多 80 条关键依赖，完整依赖集合以 `sourceSetDigest` 概括；目录依赖登记为 `{ path: "dir", sha256: 目录内文件清单摘要, bytes: 0 }`，因此目录内新增/删除文件也会触发增量更新；不记录本机绝对路径/主机别名/用户信息。
- `pendingPages` 保留缺少模型、超出模型调用预算或生成失败的待更新主题。应用预览时使用生成阶段采集的源码基线，预览之后发生的代码改动仍会在后续检查中被发现。
- **宿主托管存储**（`<WB_ROOT>/plugin-jobs/repo-wiki/...`）：作业记录、暂存产物（页面 Markdown + 元数据 + `manifest.json` 草稿 + 内部 `_preview.json`）与项目状态 KV `scan-snapshot`（受控树快照 + 输出文件指纹，用于 status 快速判断与结构变化检测）。内部 `_preview.json` 以下划线开头，卡片不展示。

## 作业与查询接口

插件通过宿主「插件项目作业桥」注册：

- `queries.status`（`POST /api/plugins/repo-wiki/projects/query` `method: "status"`）：只读检查清单/快照/树/输出哈希/手改/缺失/模型状态/主题层级/目录依赖；manifest 缺失但检测到可导入 RepoWiki catalog 时返回 `generated: true, imported: true, manifestStatus: "missing", freshness: "unknown"` 与主题页列表；不调用模型、不写仓库；无快照/树截断/清单损坏返回 `freshness: "unknown"`，不误报最新。
- `queries.source` 使用同一项目查询接口和 `method: "source"`。参数为 `{ path, startLine?, endLine? }`，返回最多 200 行带行号的源码片段。查询拒绝敏感路径、输出目录和项目外路径。
- `jobs.generate`（`POST /api/plugins/repo-wiki/projects/jobs` `op: "generate"`，`params: { mode?: "incremental"|"full", overwriteUserModified?: boolean }`）：扫描→事实→读取/派生 catalog→主题页计划（含结构变化与目录依赖检测）→模型生成（预算/超时/取消/PII fail-closed；RepoWiki 格式包装 cite/目录）→重算元数据→暂存预览；不写项目文件。
- `jobs.apply`（`op: "apply"`，`params: { previewJobId, overwritePageIds?: string[] }`）：校验预览元数据/清单草稿/暂存哈希防篡改（允许 `meta/repowiki-metadata.json` artifact）→预检当前目标哈希→逐页原子写（`scopeDir` 约束）→逐页 manifest 原子更新→删除受管旧页→保存 `scan-snapshot`→消费已应用暂存；不调用模型。
- 作业互斥（同插件+项目同时仅 1 个活动作业）、`clientRequestId` 幂等、取消、60 分钟硬超时、暂存保留最近 3 份 7 天由宿主统一管理；详情见主仓库 `docs/HTTP-API.md`「插件项目查询 / 作业 / 暂存产物」章节。

## 安全边界与已知限制

- 仅扫描当前项目根内文件，忽略 `.git`/`node_modules`/`dist`/`.wb-data` 等目录、输出目录本身（`.qoder/repowiki`、`docs/repo-wiki` 及配置的 `outputDir`）、二进制/锁文件/超大文件（>256 KiB 不读内容）；敏感文件（`.env*`、`*.pem`/`*.key`、`id_rsa*`、`*credential*`、`.npmrc`、`.git-credentials`、`.netrc`、`secrets/`、`.pii` 等）永不读取；导入 catalog 的 `kk_dependent_files` 同样按此规则过滤。
- 模型调用只在配置模型且触发作业（用户确认或显式开启 `autoUpdate`）时发生；输入（system/prompt，含带行号源码摘录）与输出均经宿主 PII 扫描，扫描失败/能力缺失 fail-closed；不恢复占位符；结果不明的调用不自动重试。
- 导入的 RepoWiki 目录定义主题层级。主题依赖以外的文件新增或删除时，顶层主题会被标记为过期。已导入的目录文件丢失或损坏时，请恢复有效的 `meta/repowiki-metadata.json` 后继续更新。对已受管的 RepoWiki，扫描截断或源码读取出错时会保留原有布局。
- 已有页面首次导入时保持字节一致。后续更新由配置的模型按同一格式生成，正文措辞可能与 Qoder 不同。单页模型上下文最多包含 6 个受字节预算限制的源码摘录，已识别的变更依赖优先。宿主 Git 接口未提供提交 ID 时，保留导入元数据里的 `last_commit_id`。
- 不内嵌 Markdown 编辑与问答；手改页面走文件管理器/Git（或卡片「覆盖手改页重新生成」）；AI 解读可通过插件技能 `skills/repo-wiki/SKILL.md` 按需引用 `.qoder/repowiki/zh/content/`。
- 不自动 `git add/commit/push`，不改 `.gitignore`；`maxPageBytes` 受 512 KiB 硬上限约束；`files.md`/源码文件索引页在预算不足时截断并标注。
- 暂存预览中的应用元数据（`_preview.json`）与暂存列表会出现在作业 `staged` 详情中，但卡片不展示内部文件。

## 测试

```bash
cd D:/workbench-plugins/repo-wiki
npm test           # 逻辑、面板 VM 和真实 Qoder 导入样本回归，无外部网络
npm run test:host  # 真实 Workbench daemon + 临时 WB_ROOT/临时项目 + 本机 host-core + fake 模型后端集成 E2E
cd D:/workbench-plugins && npm run validate && npm run check && npm run check:host
```

`test:host` 默认读取仓库旁的主仓库 `../../workbench`（相对本插件目录），也可用 `WB_WORKBENCH_DIR` 指向 Workbench 源码目录。

# Workbench 插件分发与按需发布协议（v1）

本文档定义 `workbench-plugins`（以及遵循相同协议的第三方独立插件仓库）的插件打包、校验、GitHub Release 按需发布与在线发现目录协议。

---

## 1. 设计原则

1. **仓库零二进制产物**：源码仓库不提交 `.tar.gz` 归档，也不维护 `gh-pages` 产物分支。所有发布产物由 GitHub Actions 统一构建并托管在 GitHub Releases。
2. **严格按需发布**：支持按插件 ID 单独或批量发布（如仅发布 `session-todos`），不影响仓库中其他未准备发布或已发布的插件。
3. **不提前暴露未发布链接**：源码仓库仅维护策划元数据（`catalog/metadata.json`，不含版本号与 Release URL）。线上发现目录 `plugins.json` 仅在目标 Release 正式公开后，从已发布的正式 Releases 聚合生成。
4. **不可变版本与三段式事务**：发布标签固定为 `<plugin-id>-v<version>`，永不移动已有标签；先在 Draft Release 完成打包、解包自检与资产上传，全部通过后才统一公开。
5. **零外部依赖与安全优先**：全部构建/解包脚本仅使用 Node.js 内置模块；解包端强制校验 SHA-256、拒绝绝对路径、`..` 路径穿越以及符号链接/硬链接。

---

## 2. 核心构件与 URL 约定

| 构件 | 位置 | 说明 |
| --- | --- | --- |
| 策划元数据 | 仓库 `catalog/metadata.json` | 人工维护的源信息与插件双语简介、标签；**不包含未发布版本与下载链接** |
| 插件归档 | Release `<id>-v<version>` 资产 `<id>-<version>.tar.gz` | 确定性 POSIX USTAR `.tar.gz`，根目录平铺插件运行文件（顶层含 `manifest.json`） |
| 单版本发现清单 | Release `<id>-v<version>` 资产 `workbench-plugin.json` | 该版本的元数据、来源 commit、贡献摘要及归档 `url`/`sha256`/`size` |
| 线上发现目录 | Release `catalog` 资产 `plugins.json` | 聚合本仓库全部已正式发布插件的在线市场索引（仅包含已公开版本） |

默认在线目录地址（GitHub 托管）：
```text
https://github.com/<owner>/<repo>/releases/download/catalog/plugins.json
```

第三方独立插件仓库同样可只发布 `<id>-v<version>` Release（包含 `<id>-<version>.tar.gz` 与 `workbench-plugin.json`），宿主即可按同一协议校验并安装。

---

## 3. 归档格式规范（`.tar.gz`）

1. **格式**：标准 POSIX USTAR tar 经 gzip 压缩（`format: "tar.gz"`）。
2. **目录布局**：插件运行时文件直接平铺在归档根目录，`manifest.json` 位于顶层，不含外层 `<id>/` 包裹目录。
3. **文件收录规则**：
   - 若插件 `package.json` 声明了非空 `"files"` 白名单数组，优先按白名单收集，并强制包含 `manifest.json`（以及存在时的 `package.json`、`README.md`、`LICENSE`）。
   - 否则遍历插件目录，自动排除：
     - `.git/`、`node_modules/`、`test/`、`tests/`、`coverage/`、`dist/`
     - 隐藏文件/目录（以 `.` 开头，如 `.gitignore`、`.DS_Store`、`.env*`）
     - 测试与日志/临时文件（`*.test.*`、`*.spec.*`、`*.log`、`Thumbs.db`）
   - **禁止收录符号链接**：打包阶段若在运行文件集合中遇到符号链接，直接失败报错，防止指向插件目录外的文件被误打包。
4. **确定性构建**：
   - 所有条目按 POSIX 相对路径字典序排序；
   - tar 头统一 `mtime = 0`、`uid = 0`、`gid = 0`、`uname = ""`、`gname = ""`，gzip 头统一 `mtime = 0` / OS 字节规范化，确保相同源码产出稳定一致的 `sha256`。
5. **安全解包防线（宿主与自检共用）**：
   - 强制校验归档整体 `sha256` 与 `size`（且限制默认最大包体 10 MiB、最多 512 个文件、解压总大小上限 50 MiB）；
   - 仅允许普通文件（typeflag `0` / `\0`）与目录（typeflag `5`），拒绝符号链接（`2`）、硬链接（`1`）及其他设备节点；
   - 拒绝绝对路径、Windows 盘符路径、反斜杠、`..` 段、空段及控制字符；
   - 解包后使用 `manifest.json` 校验规则确认所有声明入口与前端资源均位于解包目录内且存在。

---

## 4. `workbench-plugin.json`（v1）Schema

每个正式发布的 `<id>-v<version>` Release 必须附带 `workbench-plugin.json`（且晚于 `.tar.gz` 上传）：

```json
{
  "schemaVersion": 1,
  "id": "session-todos",
  "version": "1.0.0",
  "apiVersion": 1,
  "kind": "tool",
  "name": "会话待办事项",
  "nameEn": "Session Todos",
  "description": "为 Pi 提供 todo_write 工具、会话强绑定待办持久化、防遗忘上下文注入与输入框上方折叠进度卡片。",
  "descriptionEn": "Session-bound TODO checklist for Pi with todo_write tool, per-turn anti-amnesia injection, and collapsible chat overlay.",
  "tags": ["todo", "session", "overlay", "agent"],
  "license": "MIT",
  "permissions": ["session"],
  "contributes": {
    "hasEntry": false,
    "hasAgentExtension": true,
    "panelCount": 0,
    "jsPanelCount": 0,
    "htmlPanelCount": 0,
    "chatOverlayCount": 1
  },
  "compatibility": {
    "workbench": ">=0.2.0",
    "frontendApi": 2
  },
  "changelog": "适配宿主异步 scrubText 脱敏契约",
  "repository": "https://github.com/<owner>/<repo>",
  "tag": "session-todos-v1.0.0",
  "sourceCommit": "<40-char git sha>",
  "publishedAt": "2026-04-20T00:00:00.000Z",
  "archive": {
    "url": "https://github.com/<owner>/<repo>/releases/download/session-todos-v1.0.0/session-todos-1.0.0.tar.gz",
    "filename": "session-todos-1.0.0.tar.gz",
    "format": "tar.gz",
    "sha256": "<64-char lowercase hex>",
    "size": 12345,
    "fileCount": 6
  }
}
```

### 字段约束
- `schemaVersion`：必须为数字 `1`。
- `id`：符合插件 ID 规范（2–41 位小写字母/数字/连字符，与 `manifest.json.id` 一致）。
- `version`：严格 SemVer `major.minor.patch`（可选 `-prerelease`），与 `manifest.json.version` 及 `tag` 后缀一致。
- `apiVersion`：必须为数字 `1`。
- `tag`：必须为 `<id>-v<version>`。
- `sourceCommit`：40 位小写十六进制 Git commit SHA（本地离线打包测试允许 `"local"`）。
- `archive.format`：必须为 `"tar.gz"`；`archive.sha256` 为 64 位小写十六进制。
- **v1.1 向后兼容可选字段**（保持 `schemaVersion: 1`，缺省时旧宿主与旧索引仍完全有效）：
  - `contributes.jsPanelCount` / `contributes.htmlPanelCount`：区分同源 JS 模块面板与隔离 HTML iframe 面板数量；
  - `compatibility`：`{ workbench?: string, frontendApi?: number, platforms?: string[] }`，声明宿主最低版本与前端 API 要求；
  - `changelog`：简短版本更新说明；`deprecated`：布尔值或撤回/不推荐原因字符串；
  - `plugins.json` 的 `versions[]` 条目补充可选 `sha256`、`size`、`compatibility`、`deprecated`，使宿主无需猜测历史版本归档摘要。

---

## 5. `plugins.json`（v1）线上发现目录 Schema

由 CI 在 Release 正式公开后从所有已发布的正式 `<id>-v<version>` Release 聚合生成：

```json
{
  "schemaVersion": 1,
  "source": {
    "id": "workbench-official",
    "name": "Workbench 官方插件源",
    "description": "Workbench 官方维护的插件集合",
    "repository": "https://github.com/<owner>/<repo>"
  },
  "generatedAt": "2026-04-20T00:00:00.000Z",
  "plugins": [
    {
      "id": "session-todos",
      "name": "会话待办事项",
      "nameEn": "Session Todos",
      "description": "...",
      "descriptionEn": "...",
      "tags": ["todo", "session", "overlay", "agent"],
      "license": "MIT",
      "version": "1.0.0",
      "apiVersion": 1,
      "kind": "tool",
      "permissions": ["session"],
      "contributes": {
        "hasEntry": false,
        "hasAgentExtension": true,
        "panelCount": 0,
        "chatOverlayCount": 1
      },
      "repository": "https://github.com/<owner>/<repo>",
      "tag": "session-todos-v1.0.0",
      "publishedAt": "2026-04-20T00:00:00.000Z",
      "releaseManifest": "https://github.com/<owner>/<repo>/releases/download/session-todos-v1.0.0/workbench-plugin.json",
      "archive": {
        "url": "https://github.com/<owner>/<repo>/releases/download/session-todos-v1.0.0/session-todos-1.0.0.tar.gz",
        "filename": "session-todos-1.0.0.tar.gz",
        "format": "tar.gz",
        "sha256": "<64-char lowercase hex>",
        "size": 12345,
        "fileCount": 6
      },
      "versions": [
        {
          "version": "1.0.0",
          "tag": "session-todos-v1.0.0",
          "publishedAt": "2026-04-20T00:00:00.000Z",
          "releaseManifest": "https://github.com/<owner>/<repo>/releases/download/session-todos-v1.0.0/workbench-plugin.json"
        }
      ]
    }
  ]
}
```

### 聚合规则
- 仅纳入 **正式公开（`draft: false` 且 `prerelease: false`）** 且包含合法 `workbench-plugin.json` 的 `<id>-v<version>` Release。
- 同一插件若存在多个历史版本，按 SemVer 降序排列：最新版本填入顶层字段，全部已发布版本写入 `versions[]`（便于未来支持版本回滚与旧缓存兼容）。
- 若 `catalog/metadata.json` 中更新了双语简介或标签，聚合时优先采用最新策划描述，同时保留每个 Release 自身的版本号、权限、贡献与归档摘要。

---

## 6. 按需发布流程（GitHub Actions）

工作流文件：`.github/workflows/release-plugins.yml`（**Publish GitHub plugins**）。

### 触发方式

1. **推送到 `main`（推荐）**：工作流比较 `github.event.before` 与当前提交之间各插件 `manifest.json` 的版本号，仅对版本号变化（含新增插件）的插件自动执行打包与发布；若本次推送没有任何插件版本号变化，则跳过发布。升级并同步 `manifest.json` 与 `package.json` 版本号后直接推送 `main` 即可：

```sh
# 方式 A：升级插件版本号后推送到 main，自动触发该插件发布
git push origin main
```

   - `before` 为全零（首次推送）或强推导致旧提交不可达时，回退与 `HEAD^` 比较；根提交无基线则跳过发布。
   - 也可用 `node scripts/release.mjs changed-plugins --base <sha> --head <sha>` 在本地预览哪些插件的版本号发生了变化。

2. **推送插件标签**（兼容手动指定版本）：自动校验 tag 位于 `main` 历史且版本与 `manifest.json` 一致：

```sh
# 方式 B：通过 Git SSH 推单个插件 tag
git tag session-todos-v0.1.0
git push origin session-todos-v0.1.0
```

3. **GitHub Actions 手动 `workflow_dispatch`**（支持批量、`dry-run` 与重建目录）：

```sh
# 方式 C：在 GitHub Actions 页面或通过 gh CLI 手动触发
# 仅发布单个插件
gh workflow run release-plugins.yml --ref main -f plugins=session-todos

# 按需发布多个插件
gh workflow run release-plugins.yml --ref main -f plugins=session-todos,context-digest

# 发布仓库全部插件
gh workflow run release-plugins.yml --ref main -f plugins=all

# 可选：指定历史 main commit 重试未完成发布
gh workflow run release-plugins.yml --ref main -f plugins=session-todos -f source_ref=<commit-sha>
```

### 三段式安全事务
1. **`prepare`**：
   - 验证 `source_ref` 必须是 `origin/main` 的祖先提交（拒绝未合入分支）；
   - 校验选中插件的清单、SemVer 版本号与 `catalog/metadata.json`；推送 `main` 触发时仅选中版本号发生变化的插件，没有变化则以空计划跳过后续 `pack`/`finalize`；
   - 检查每个选中插件的 `<id>-v<version>` tag：若 tag 已存在，必须精确指向当前 `source_ref`（永不移动 tag）；若对应的正式 Release 已存在，标记为已发布并跳过重发，或报错提示升版本；
   - 创建缺失的 tag 与 **Draft Release**。
2. **`pack`**：
   - 针对每个待发布插件独立运行单元测试；
   - 使用 `scripts/release.mjs pack` 生成确定性 `.tar.gz` 与 `workbench-plugin.json`；
   - 使用 `scripts/release.mjs verify` 执行安全解包、SHA-256 核验与清单自检；
   - **先上传 `.tar.gz`，再上传 `workbench-plugin.json`** 到对应的 Draft Release。
3. **`finalize`**：
   - 仅当所有选中插件全部校验并上传成功后，将 Draft Release 转为正式公开；
   - 随后执行 `scripts/release.mjs publish-catalog`，扫描仓库全部已正式发布的插件 Releases，重建 `plugins.json` 并更新 `catalog` Release 资产。

---

## 7. 本地开发与预览命令

```sh
# 预览发布计划（不修改任何 Git/GitHub 状态）
npm run release:plan -- --plugins session-todos

# 打包并自检指定插件（产物输出到被忽略的 dist/releases/）
npm run release:pack -- --plugins session-todos
npm run release:verify -- --dir dist/releases

# 启动本地模拟插件源（供 Workbench 宿主联调添加源与一键安装）
npm run release:serve -- --port 4173
# 访问 http://127.0.0.1:4173/plugins.json
```

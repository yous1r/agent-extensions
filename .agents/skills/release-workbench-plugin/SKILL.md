---
name: release-workbench-plugin
description: Workbench 插件仓库的标准版本升级与 GitHub Release 发布流程。当用户要求发布插件、升级插件版本号、提交推送并构建 Release、补发漏构建的 Release、修复 manifest.json 与 package.json 版本不一致，或校验线上 catalog/plugins.json 是否更新时使用。
---

# Workbench 插件发布流程

本仓库采用**源码零产物 + GitHub Actions 三段式事务发布**（`prepare -> pack -> finalize`）。遵循以下固定步骤执行，避免版本不一致、CI 失败导致漏发、或线上目录未更新。

## 核心铁律（防遗漏）

1. **双文件版本严格同步**：`<id>/manifest.json` 与 `<id>/package.json`（若存在）的 `version` 必须完全一致，且为合法 SemVer（`x.y.z` 或带 `-prerelease`）。
2. **元数据完备且不含已发布字段**：`catalog/metadata.json` 必须存在 `plugins.<id>` 条目；禁止在其中写入 `version`、`tag`、`archive`、`releaseManifest`、`publishedAt`、`versions`。
3. **先本地全检再推送**：`git push` 前必须通过 `npm run check` 及本地 `release:plan` / `release:pack` / `release:verify`。
4. **不可变标签**：发布标签格式固定为 `<id>-v<version>`，永不移动已公开版本的 tag；若需修正已发布版本，必须递增版本号重发。
5. **工作区干净**：严禁提交 `dist/`、`.tar.gz`、`plugins.json` 或 Windows 误重定向产物（如仓库根目录的 `NUL`）。
6. **发布后必须核验线上状态**：推送成功不等于发布成功，必须确认 Actions、Release 资产和 `catalog/plugins.json` 全部更新到位。

---

## 标准发布步骤

### 1. 核对插件与目标版本号

确认待发布插件 `<id>` 当前版本及远端已有标签，确保新版本尚未发布：

```bash
git fetch origin --tags
git tag -l "<id>-v*"
```

同步修改以下文件：
- `<id>/manifest.json`：更新 `version`
- `<id>/package.json`：同步更新 `version` 为完全相同的值
- `catalog/metadata.json`：新插件必须补充 `plugins.<id>`（`name` / `nameEn` / `description` / `descriptionEn` / `tags` / `license`）；已有插件按需更新描述

### 2. 本地校验与打包自检（推送前必做）

在仓库根目录执行：

```bash
# 1) 静态校验清单、package.json 版本一致性、路径、权限、skills、metadata，并运行全部单元测试
npm run check

# 2) 演练发布计划、确定性打包与安全解包校验
npm run release:plan -- --plugins <id>
npm run release:pack -- --plugins <id> --out dist/releases
npm run release:verify -- --dir dist/releases
```

若改动涉及宿主加载契约或浏览器自动化插件，按需补充运行：
- `npm run check:host`
- `npm run e2e:browser`

推送前检查工作区，确认只暂存预期文件，排除误生成文件：

```bash
git status --short
```

### 3. 提交并推送到 `main`

```bash
git add <改动文件列表>
git commit -m "feat(<id>): <变更说明>"
git push origin main
```

推送到 `main` 后，`.github/workflows/release-plugins.yml`（**Publish GitHub plugins**）会自动运行 `node scripts/release.mjs changed-plugins` 比较 `before..HEAD` 中 `manifest.json` 的版本号变更，自动为版本号变化的插件创建标签、构建归档、公开 Release 并重建线上 `catalog/plugins.json`。

### 4. 验证远端流水线、Release 与线上目录（不可跳过）

等待工作流执行完成（通常 30–60 秒），核对以下三项。**注意：本机可能未安装 `gh` CLI，优先用 `curl` + `node` 查询 GitHub API（公开仓库无需 token）：**

从 `git remote get-url origin` 获取 `<owner>/<repo>`（本仓库默认 `yous1r/agent-extensions`），运行：

```bash
REPO="yous1r/agent-extensions"
TAG="<id>-v<version>"

# 1) 检查最近工作流状态（确认 CI 和 Publish GitHub plugins 均为 completed success）
curl -s "https://api.github.com/repos/$REPO/actions/runs?per_page=5" | node -e "
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
  const j=JSON.parse(s);
  for(const r of j.workflow_runs||[])
    console.log(r.name,'|',r.head_branch,'|',r.event,'|',r.status,r.conclusion,'|',r.created_at);
});"

# 2) 检查目标 Release 已公开（draft=false）且包含 .tar.gz 与 workbench-plugin.json
curl -s "https://api.github.com/repos/$REPO/releases/tags/$TAG" | node -e "
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
  const r=JSON.parse(s);
  if(!r.tag_name){console.error('Release 不存在:', r.message);process.exit(1);}
  console.log(r.tag_name,'draft='+r.draft,'published='+r.published_at);
  for(const a of r.assets||[]) console.log('-',a.name,a.size);
});"

# 3) 检查线上发现目录 catalog/plugins.json 已刷新到新版本
curl -sL "https://github.com/$REPO/releases/download/catalog/plugins.json" | node -e "
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
  const j=JSON.parse(s);
  for(const p of j.plugins||[])
    console.log(p.id,p.version,p.tag,p.archive?.filename);
});"
```

验收通过标准：
- `CI` 与 `Publish GitHub plugins` 均为 `completed success`
- Release `<id>-v<version>` 的 `draft=false`，资产同时包含 `<id>-<version>.tar.gz` 和 `workbench-plugin.json`
- `catalog/plugins.json` 中 `<id>` 的 `version`、`tag`、`archive.filename` 已指向本次新版本

---

## 常见异常与补救流程

### 场景 A：升版本的那次 push CI 失败，修复后再推 `main` 没有触发构建

**原因**：`changed-plugins` 只检测本次 push（`before..HEAD`）中 `manifest.json` 的版本号是否变化。如果上次提交已改 `manifest.json` 但因 `package.json` 不一致或测试失败导致发布中止，后续修复提交未改动 `manifest.json` 版本号时，`push main` 会跳过发布。

**补救步骤**：
1. 确认修复提交已在 `origin/main` 上且 `CI` 为 `success`，且远端不存在 `<id>-v<version>` 标签：
   ```bash
   git ls-remote --tags origin "refs/tags/<id>-v<version>"
   ```
2. 直接在最新 `main` 提交上打不可变标签并推送，手动触发 `Publish GitHub plugins`：
   ```bash
   git tag <id>-v<version> origin/main
   git push origin <id>-v<version>
   ```
   （或在 GitHub Actions 页面运行 `Publish GitHub plugins`：`mode=publish`，`plugins=<id>`。）
3. 回到 **第 4 步** 核验流水线、Release 资产与 `catalog/plugins.json`。

### 场景 B：Release 已公开，但 `catalog/plugins.json` 未包含最新版本

在 GitHub Actions 页面手动触发 `Publish GitHub plugins`，选择 `mode: rebuild-catalog`，等待完成后按第 4 步重新核验 `plugins.json`。

### 场景 C：不可变标签冲突（`<id>-v<version>` 已指向旧提交）

- 若旧 Release **已正式公开**（`draft: false`）：**禁止删除或移动 tag**，必须递增版本号（同步修改 `manifest.json` 与 `package.json`）重新走标准发布步骤。
- 若旧 Release 仅停留在 **Draft** 状态且希望基于原提交重试：在 GitHub Actions 手动触发 `Publish GitHub plugins`，填写 `source_ref=<原 commit SHA>`；否则递增版本号重发。

---

## 完成汇报格式

发布全部验证通过后，向用户简明汇报：
- 提交 SHA 与分支（如 `321d079` on `main`）
- 触发方式（自动 `push main` 或补推标签 `<id>-v<version>`）
- Actions 状态（`CI` / `Publish GitHub plugins`）
- Release `<id>-v<version>` 资产列表（`.tar.gz` + `workbench-plugin.json`）
- 线上 `catalog/plugins.json` 中该插件的最新版本号

# 插件目录元数据（`catalog/`）

本目录用于维护插件市场展示所需的策划元数据，**不存放任何未发布的版本号或构建产物**。

## 文件说明

- `metadata.json`：
  - `source`：插件源身份信息（`id`、`name`、`description`；`repository` 可留空，由 CI 根据 `GITHUB_REPOSITORY` 或本地 `git remote` 自动填充）。
  - `plugins.<id>`：各插件的双语名称（`name` / `nameEn`）、双语简介（`description` / `descriptionEn`）、标签（`tags`）与许可证（`license`）。

## 为什么不在仓库中提交 `plugins.json`？

1. 避免在尚未发布 GitHub Release 前，提前把尚未存在的下载链接写进线上目录。
2. 避免构建产物和自动更新 commit 污染 `main` 分支源码历史。

线上消费的 `plugins.json` 由 `.github/workflows/release-plugins.yml` 在对应插件的 Draft Release 正式公开后，从仓库全部已正式发布的 `<id>-v<version>` Releases 自动聚合生成，并托管在 `catalog` Release 资产中：

```text
https://github.com/<owner>/<repo>/releases/download/catalog/plugins.json
```

## 新增或修改插件时的维护步骤

1. 使用 `npm run plugin -- create <id> [panel|service|tool]` 创建插件（会自动在 `catalog/metadata.json` 中补齐初始条目）。
2. 完善 `catalog/metadata.json` 中的中英文描述和 `tags`，并运行 `npm run check` 验证一致性。
3. 需要对外发布时，升级对应插件的 `manifest.json` 和 `package.json` 版本号并推送到 `main`；**Publish GitHub plugins** 工作流会自动检测版本号变化的插件并触发发布。也可在 GitHub Actions 中手动运行该工作流，或推送对应的 `<id>-v<version>` 标签。

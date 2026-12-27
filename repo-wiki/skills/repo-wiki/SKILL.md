---
name: repo-wiki
description: 当用户询问当前项目的架构、技术栈、模块职责或关键流程，或者要求更新项目仓库 Wiki 时使用。优先读取 .qoder/repowiki/zh/content/ 下的 RepoWiki 主题页面与 meta/repowiki-metadata.json（旧配置可能在 docs/repo-wiki/），必要时提示用户到「仓库 Wiki」卡片更新。
---

# 仓库 Wiki 使用说明

本插件把当前项目整理为与 RepoWiki 兼容的知识库，默认输出目录为仓库内 `.qoder/repowiki/zh/`：

- `meta/repowiki-metadata.json`：主题目录（`wiki_catalogs` 的标题、描述、父子关系、依赖文件）与元信息，是查找主题的入口。
- `content/`：主题页面 Markdown。有子主题的父主题位于 `content/<父主题>/<父主题>.md` 并在同目录/子目录下放置子主题；叶子主题为 `content/.../<主题>.md`。
  - 页面格式：`# 主题标题`、受控的 `<cite>` 引用块（列出 `file://` 源码链接）、`## 目录`、`##` 章节；许多章节末尾带 `**章节来源**` 与 `[path:起始-结束](file://path#L起始-L结束)` 源码链接。
  - 静态事实主题（项目概览、技术栈、项目结构、快速开始、源码文件索引、测试与调试）由确定性扫描生成；模型叙述主题（架构、模块、流程、术语表）仅在配置模型后生成或更新。
- `manifest.json`：插件受管清单（页面内容哈希、依赖指纹、模型、`parentId`/`depth`/`order` 等，含元数据 artifact 条目）。
- 旧版/自定义输出目录（如 `docs/repo-wiki/`）仍使用平面布局：`index.md`、`overview.md`、`tech-stack.md`、`structure.md`、`onboarding.md`、`files.md`、`architecture.md`、`modules/*.md`、`flows/*.md`、`glossary.md` 与 `manifest.json`。

## 已有 `.qoder/repowiki` 产出与增量更新

- 如果仓库已有 RepoWiki 生成的 `meta/repowiki-metadata.json` 与 `content/` 页面，插件会把它作为导入基线接管：首次生成只建立 `manifest.json` 基线（不改写已有页面与元数据），应用后才开始跟踪依赖变化。
- 之后每次主题页记录的 `kk_dependent_files`（含目录依赖）或其内容变化、仓库结构变化（新增/删除文件）都会让相应主题过期；生成时只重写受影响主题并刷新对应元数据时间戳。未配置模型时，导入主题的正文无法自动重写，会保留旧页并提示过期/需配置模型。
- 开启 `autoUpdate` 后，卡片可见时每 30 秒检查源码变化，并在可更新时准备暂存预览。应用写入仍需用户确认。记录在 `pendingPages` 中的主题需要后续更新，原因包括模型未配置、生成预算不足或作业失败。预览之后发生的代码修改仍会进入下一次检查。
- 兼容范围包括主题布局、Markdown 格式和元数据结构。首次接管保留原文，后续正文由配置的模型生成。卡片中的行号引用可打开源码片段，Mermaid 以代码块显示。

## 回答项目问题时的建议流程

1. 先读取 `meta/repowiki-metadata.json`（或旧布局的 `manifest.json` / `index.md`）了解主题目录，再按需读取 `content/` 下相关主题页（不要一次性把所有页面读入上下文）；若目录不存在再看旧版 `docs/repo-wiki/`。
2. 用自己的话总结时，尽量引用对应主题页面路径并附上页面里的源码链接（`file://path#L...`）；页面内容与当前代码冲突时，以当前源码为准，并说明 Wiki 可能已过期。
3. 如果 Wiki 不存在，或明显落后于当前代码（用户提到近期改动未体现），提示用户到项目场景中的「仓库 Wiki」卡片（`plugin-repo-wiki`）点击“生成/增量更新”，预览确认后再“应用写入”；需要模型更新时提示配置叙述生成模型。
4. 不要根据 Wiki 内容自动写盘、修改仓库或触发模型调用；更新动作只由用户在卡片上确认触发（或由用户显式开启的 `autoUpdate` 自动生成暂存预览）。

## 边界

- Wiki 内容来自代码仓库扫描与模型叙述，可能包含过时或推断性描述；涉及依赖版本、构建/测试命令、文件路径时优先核对事实主题/源码。
- 敏感文件（`.env`、密钥/证书、凭据文件等）不会进入 Wiki；请勿要求生成或补全此类内容。导入 catalog 的依赖文件列表会按同样的敏感/忽略规则过滤。
- 引用块 `<cite>` 与目录由插件生成/受控渲染；模型输出会被剥离原始 HTML 标签（代码块内保留纯文本）。

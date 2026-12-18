# Workbench 宿主侧插件市场方案与排期

本目录归档 Workbench 宿主端对接插件源协议（v1）、实现安全安装器与前端插件市场 UI 的完整技术方案与按日开发排期。

## 文档索引

| 文档 | 说明 |
| --- | --- |
| [technical-design.md](technical-design.md) | Workbench 宿主侧完整技术方案（架构模块、存储模型、Daemon REST API、安全解压与原子安装事务、前端 SolidJS UI 设计与测试矩阵） |
| [development-schedule.md](development-schedule.md) | 精确到每一天（Day 1 ~ Day 10）的开发工作安排、涉及文件、每日交付物、验收标准与风险预案 |

## 上下游协议基线

Workbench 宿主侧严格消费本仓库已落地的分发协议 v1（详见 [../distribution-protocol.md](../distribution-protocol.md)）：

- **插件源目录（`plugins.json`）**：默认指向本仓库 `catalog` Release 资产 `https://github.com/<owner>/<repo>/releases/download/catalog/plugins.json`（仅收录已正式公开的插件 Release，不含未发布链接）；也支持任何第三方自托管的静态 `plugins.json` 或本地联调源（`npm run release:serve`）。
- **单版本发现清单（`workbench-plugin.json`）**：每个 `<plugin-id>-v<version>` Release 附带的权威单版本元数据与 `.tar.gz` 校验信息，同时支持跳过目录直接按 URL 或 GitHub 仓库安装社区独立插件。
- **确定性归档（`.tar.gz`）**：纯标准 POSIX USTAR + gzip，插件运行时文件平铺于根目录（顶层包含 `manifest.json`），强制校验 SHA-256 与安全解包防线。

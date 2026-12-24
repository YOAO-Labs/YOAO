# 内置格式家族归并

> Status: done (archived)

## 目标与顺序

1. 以 dev 630c9a3 为基线，保留 22 个可执行目标和已有打包、损失预检、历史任务协议。市场按家族展示 11 张卡，VOC 仅保留兼容接口，nuScenes 与 Point Mask 独立展示。
2. 统一管理列表、公共目录、实例以及启停入口。每个家族沿用已有代表 ID，子目标入口也执行家族保护与版本检查。历史状态不一致时，普通家族按停用处理，训练必需的 YOLO 全组可用。
3. 展示模态与变体，按项目筛选、保留多选。区分原生往返与视频轨迹展开。补齐图像 YOLO 检测、旋转框、分割的标注和预测导入。
4. 在独立测试库检查权限、旧 ID、并发版本、跨模态传播与导入解析。核对 OpenAPI、前端测试、类型与构建，更新 ADR 和使用文档。

## Outcome

- 完成 11 个家族的目录、详情、治理、模态徽章和导入导出选择器。执行层保留具体目标，未改数据库结构。导出、市场和导入实现分别见 `9fa1d1dc9`、`ef1706643`、`ac0d39e8a`，治理与契约随本计划一同提交。
- 用户与开发文档见 YOAO-Labs/YOAO-Docs 的 `6d0c8a1`，包括 `user-guide/reference/export-formats.md`、`user-guide/datasets/prediction-import-export.md`、`dev/concepts/project-module.md`、`api/guides/export.md`。同步更新 ADR-0218 和 CHANGELOG 的 Unreleased 章节。发布版本待定。
- PostgreSQL 16 独立测试库中 176 项相关检查及 2 项新增矩形框、旋转框落库检查通过。OpenAPI 快照、生产构建、Ruff、ESLint、样式令牌及差异检查通过。
- 前端 16 个测试文件的 149 项测试均通过。PluginMarketPage 的退役实例深链接测试在基线 630c9a3 上也因 jsdom 与 Node 的 AbortSignal 类型不兼容而失败。该用例改用 Node 的 AbortController，保留了原有路由和写入保护断言。
- 在隔离 Chromium 组件页面核对市场详情、导入变体切换、导出多选和窄屏明暗主题。未在部署环境执行端到端验收。

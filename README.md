<div align="center">

<img src="./apps/web/public/ai-annotation-platform-icon.svg" alt="YOAO" width="88">

<h1>YOAO</h1>

<p><strong>You Only Annotate Once — 开源多模态 AI 辅助数据标注与在线学习平台</strong></p>

<p>
  <a href="https://github.com/YOAO-Labs/YOAO/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/YOAO-Labs/YOAO/actions/workflows/ci.yml/badge.svg?branch=dev"></a>
  <a href="https://github.com/YOAO-Labs/YOAO-Docs/actions/workflows/docs-deploy.yml"><img alt="Docs" src="https://github.com/YOAO-Labs/YOAO-Docs/actions/workflows/docs-deploy.yml/badge.svg?branch=main"></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue"></a>
</p>

<p>
  <a href="https://yoao-labs.github.io/YOAO-Docs/">文档站</a>
  ·
  <a href="#核心特色">核心特色</a>
  ·
  <a href="#快速开始">快速开始</a>
  ·
  <a href="https://yoao-labs.github.io/YOAO-Docs/api/">API</a>
  ·
  <a href="./CHANGELOG.md">更新日志</a>
</p>

</div>

<p align="center">
  <img src="./docs/assets/readme/ai-assisted-annotation-poster.webp" alt="YOAO 图像 AI 辅助标注工作台" width="100%">
</p>

YOAO 是一个开源、可私有化部署的多模态 AI 辅助数据标注平台，覆盖**图像、视频与 3D 点云**的完整生产链路。

它不只是一个画框工具，而是将**数据集管理、多模态标注工作台、AI 交互与批量预标注、质量审核和在线训练回流**整合在同一个系统里——模型负责提速，人负责判断，系统负责数据血缘与质量闭环。

## 核心特色

- **多模态专业工作台**：在同一工作台内完成图像（矩形框、旋转框、多边形、折线、关键点、像素级 Mask、OCR）、视频轨迹追踪（关键帧插值、跨帧追踪、章节定位）以及 3D 点云（3D 框、点级分割、多视角相机投影联动）。
- **AI 交互辅助与批量预标注**：内置 Smart Point、Smart Box、Magic Box、Exemplar 等 SAM 交互工具与当前题推理；支持多阶段批量预标注管线与异步任务队列，人工采纳、修正与撤销全程可追溯。
- **数据 → 训练 → 模型回流闭环**：支持按筛选条件冻结训练数据版本，接入受控 GPU 训练执行器（YOLOv8 / YOLO11 / YOLO26、LibreYOLO9）完成实验对比、逐样本评估、自动训练与主动学习选样，并将训练模型回流发布为项目预标模型。
- **生产级数据集与灵活存储**：提供统一全模态新建向导、独立数据集工作台与质量复核（异常图与重复检测），支持本地受控目录、S3、只读 SFTP 原地引用或托管导入图像、视频、3D 点云（PCD/PLY/BIN/LAS）与多模态目录，支持自动预检、增量 Scene 建题与延迟 24 小时周期同步，并可通过跨网络只读站点 Agent（含大文件 `extended_reads` 协商）接入远端存储。
- **协作审核与开放交付**：内置 Data Manager 多维视图、角色与项目职责分离、批次分派、审阅工作台与问题讨论线程，支持导出 COCO、YOLO、DAVIS、MOT、KITTI、NuScenes 等主流格式。
- **格式家族**：插件市场将内置格式归为 11 个家族，按图像、视频和 3D 点云标明适用范围。项目按模态列出可用变体，支持同时导出多个目标。详见[导入与导出格式](https://yoao-labs.github.io/YOAO-Docs/user-guide/reference/export-formats)。
- **插件化推理与开放生态**：推理后端与核心平台解耦，可按需安装官方插件或基于插件 SDK 扩展自定义模型；提供完整 OpenAPI 契约与 `yoao-sdk`（Python SDK / CLI / TUI），便于接入自动化流水线。
  - SSH 受管实例失联后，查看日志和预检不会启用实例。仅在确认原启动作业后选择[恢复并启用远程实例](https://yoao-labs.github.io/YOAO-Docs/plugins/manage/inference-install#停用重启升级与卸载)。

<table>
  <tr>
    <td width="33%" align="center">
      <img src="./docs/assets/readme/video-track.webp" alt="视频轨迹与时间轴工作台" width="100%">
      <br><sub>视频轨迹工作台</sub>
    </td>
    <td width="33%" align="center">
      <img src="./docs/assets/readme/pointcloud.webp" alt="3D 点云与多视角相机联动工作台" width="100%">
      <br><sub>3D 点云与多相机联动</sub>
    </td>
    <td width="33%" align="center">
      <img src="./docs/assets/readme/data-manager.webp" alt="Data Manager 项目数据管理" width="100%">
      <br><sub>Data Manager 数据管理</sub>
    </td>
  </tr>
</table>

## 技术栈与生态

| 模块       | 技术                                                                            |
| ---------- | ------------------------------------------------------------------------------- |
| 前端       | React 19 · TypeScript · Vite · Konva · Three.js                                 |
| 后端       | FastAPI · SQLAlchemy 2 · Celery · PostgreSQL 16 · Redis 7 · MinIO · DuckDB      |
| AI 与训练  | Grounded-SAM-2 · SAM 3 · Ultralytics YOLO · LibreYOLO · ONNX Runtime · RapidOCR |
| 文档与集成 | VitePress · OpenAPI · `yoao-sdk`（Python SDK / CLI / TUI）                      |

## 发布产物在哪里

| 找什么               | 官方入口                                                                                                                                                     | 如何选择                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| 平台源码、发布说明   | [YOAO 标签](https://github.com/YOAO-Labs/YOAO/tags) · [Releases](https://github.com/YOAO-Labs/YOAO/releases)                                                 | 按正式标签检出源码并初始化子模块，生产 Compose 从源码构建 API 和 Web。源码归档不是桌面安装包。     |
| Python SDK、CLI、TUI | [YOAO/packages/python-sdk](./packages/python-sdk/) · [配套 wheel](https://github.com/YOAO-Labs/Plugin-SDK/releases)                                          | `yoao-sdk` 单独版本化。选用部署指定的 `manifest.json`，核对包名和摘要，不按平台版本猜包名。        |
| 插件开发 SDK         | [Plugin-SDK](https://github.com/YOAO-Labs/Plugin-SDK) · [Releases](https://github.com/YOAO-Labs/Plugin-SDK/releases)                                         | Python 包为 `yoao-plugin-sdk`，JavaScript 包源码在 `packages/js`。候选附件不代表已上架公共包索引。 |
| 官方插件、模型权重   | [YOAO-Plugins 目录](https://github.com/YOAO-Labs/YOAO-Plugins/blob/main/catalog-index.json) · [Releases](https://github.com/YOAO-Labs/YOAO-Plugins/releases) | 按目录中目标系统、架构和设备选择包或镜像。权重另按清单、摘要和许可获取。                           |
| 文档与 OpenAPI       | [YOAO-Docs](https://yoao-labs.github.io/YOAO-Docs/) · [在线 OpenAPI](https://yoao-labs.github.io/YOAO-Docs/openapi.json)                                     | 在线文档随源仓更新。对账某次发布时取该标签的 `apps/api/openapi.snapshot.json`。                    |

[候选验证](https://github.com/YOAO-Labs/YOAO/actions/workflows/release-verify.yml)中的镜像归档、构建报告与验收回执只供 CI 验证。正式交付以对应仓库实际发布的附件和清单为准。安装后查找文件见[宿主机与 SSH 端点](./DEV.md#宿主机与-ssh-端点)。

## 快速开始

前置依赖：`Node.js >= 22` · `pnpm >= 10` · `Python >= 3.11` · `uv` · `Docker Compose`。

完整的依赖安装、推理运行时制品准备与本地启动步骤，请查阅：

- **本地开发环境**：[首次搭建](https://yoao-labs.github.io/YOAO-Docs/dev/tutorials/local-dev) · [开发命令速查](./DEV.md)
- **私有化与局域网部署**：[部署与运维文档](https://yoao-labs.github.io/YOAO-Docs/ops/)（默认进程与可选核心模块见[核心模块边界与按需部署](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/module-deployment)）
- **本地预览文档站**：在独立的 [YOAO-Docs](https://github.com/YOAO-Labs/YOAO-Docs) 仓库根目录执行：

```bash
pnpm install
pnpm dev
```

进入管理界面后，在左侧「工作区」选择项目：负责人和超级管理员进入项目设置，其他成员进入数据管理。全局搜索在顶栏；左侧一级栏底部可查看后台任务、AI 预标进度和通知。点击头像打开当前角色可用的管理入口和「设置」。个人资料、标注偏好和通知偏好在「设置」中，退出登录在「个人资料 → 登录会话」。窄屏从顶栏菜单进入，点「返回导航」可切换到其他入口。

在工作台按 `?` 打开快捷键面板。默认按字符匹配，可切换到物理键位模式，按美式键盘位置使用可改绑命令。管理页搜索与侧栏也会采用该账号设置。详见[工作台快捷键](https://yoao-labs.github.io/YOAO-Docs/user-guide/workbench/#完整快捷键)。

任务锁心跳 `POST /api/v1/tasks/{task_id}/lock/heartbeat` 成功后返回 `status` 和更新后的 `expire_at`。工作台按服务端返回的到期时间判断能否继续微调。详见[任务锁](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/task-locking)。

## 数据集批量上传

浏览器默认最多同时传输 3 个文件或分片。达到 32 MiB 的文件按 8 MiB 分片，单文件上限 5 GiB。中断后，在原浏览器用同一账号打开原数据集，重新选择原文件。Python SDK 可设置 `upload_files(..., concurrency=3, checkpoint_dir="./checkpoints")`。对接 [数据集上传 API](https://yoao-labs.github.io/YOAO-Docs/api/guides/datasets) 时，在 `upload-init` 与 `upload-complete` 之间用 `POST /api/v1/datasets/{dataset_id}/items/upload-parts/{item_id}` 获取缺片地址并请求合并。

## 文档

超大 PCD 可[预先生成分层点云](DEV.md#大点云按需加载)。任务点云清单提供 `point_cloud_lod_url` 时，工作台先显示概览，再按视野加载细节；未配置时仍可直接读取原件。

- **[在线文档站](https://yoao-labs.github.io/YOAO-Docs/)** — 完整的用户、开发、API 与运维文档
- **[使用指南](https://yoao-labs.github.io/YOAO-Docs/user-guide/)** — 项目管理、数据集、多模态工作台、AI 预标注、审阅与在线学习
- **[独立 uv 安装与远端数据通道](https://yoao-labs.github.io/YOAO-Docs/plugins/manage/inference-install#remote-inputs)** — 在插件市场自动匹配目标机安装包。远端无法直连存储时，单独授权受限 SSH 通道，并核对推理读图或训练控制回程。
- **[按需下载模型权重](https://yoao-labs.github.io/YOAO-Docs/plugins/manage/inference-install#model-weights)** — 对声明按需权重的 RapidOCR、YOLO 独立 uv 安装，在实例详情选择规格、核对许可和文件大小，再由目标机下载。
- **[推理插件更新与恢复](https://yoao-labs.github.io/YOAO-Docs/plugins/manage/inference-install#instance-recovery)** — 核对目标机与制品摘要、切流后的实例选择、定时顺延、断线核查和本机 CPU 进程异常退出后的恢复。升级部署前请先[隔离部署队列](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/ml-backend-maintenance#plugin-queue)。
- **[开发文档](https://yoao-labs.github.io/YOAO-Docs/dev/)** — 架构概念、本地开发、Python SDK 与 ML 协议
- **[API 参考](https://yoao-labs.github.io/YOAO-Docs/api/)** — OpenAPI 契约与模块接口指南，包括[服务池与可见项目绑定数](https://yoao-labs.github.io/YOAO-Docs/api/guides/ml-backend#服务池管理与观测)、[外部预测导入、预检与审计](https://yoao-labs.github.io/YOAO-Docs/api/guides/import)、[单请求读取托管任务原图](https://yoao-labs.github.io/YOAO-Docs/api/guides/verified-content#单请求读取托管任务原图)和[视频原件准备、范围读取与租约归还](https://yoao-labs.github.io/YOAO-Docs/api/guides/verified-content#视频原件准备与范围读取)。
- **[系统健康与性能监控](https://yoao-labs.github.io/YOAO-Docs/user-guide/superadmin/system-monitoring)** — 在 Web `/health` 查看服务探测和按宿主机归并的推理资源。性能快照沿用 `/ws/ml-backend-stats`；API `/health` 仍是健康探针。
- **[部署与运维](https://yoao-labs.github.io/YOAO-Docs/ops/)** — Docker Compose、局域网生产部署、站点 Agent 与备份恢复
- **[更新日志](./CHANGELOG.md)** — 版本演进记录

## License

第一方代码采用 [MIT](./LICENSE) 许可。第三方依赖、vendor 与模型权重遵循各自原有许可证。

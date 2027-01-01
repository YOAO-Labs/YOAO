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
  <a href="./README.md">English</a>
  ·
  <strong>简体中文</strong>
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

- **多模态专业工作台**：在同一工作台内完成图像（矩形框、旋转框、多边形、折线、关键点、原生栅格 Mask、OCR、超大图切片）、视频轨迹追踪（关键帧插值、跨帧追踪、章节分段）以及 3D 点云（3D 框、点级分割、多视角相机投影联动与按需分层加载）。
- **AI 交互辅助与批量预标注**：内置 Smart Point、Smart Box、Magic Box、Exemplar 等 SAM 交互工具与当前题推理；支持多阶段批量预标注管线与异步任务队列，人工采纳、修正与撤销全程可追溯。
- **数据 → 训练 → 模型回流闭环**：支持按筛选条件冻结不可变训练数据版本，接入受控 GPU/CPU 训练执行器（Ultralytics YOLO、LibreYOLO）完成实验对比、逐样本评估、自动训练与主动学习选样，并将训练模型回流发布为项目预标模型。
- **生产级数据集与灵活存储**：提供统一全模态新建向导、独立数据集工作台与质量复核（异常图与重复检测）、大文件分片断点续传，支持本地受控目录、S3、只读 SFTP 原地引用或托管导入、周期增量同步，以及跨网络只读站点 Agent 接入远端存储。
- **协作审核与开放交付**：内置 Data Manager 多维视图、角色与项目权限隔离、批次分派、审阅工作台与讨论线程；内置 11 个格式家族（覆盖 COCO、YOLO、DAVIS、MOT、KITTI、NuScenes 等），支持按模态多目标导出。详见[导入与导出格式](https://yoao-labs.github.io/YOAO-Docs/user-guide/reference/export-formats)。
- **插件化生态与开放接口**：推理、训练器、格式适配器与主题插件与核心平台解耦，可通过插件市场从 [YOAO-Plugins](https://github.com/YOAO-Labs/YOAO-Plugins) 或自定义仓库按需安装；支持团队版（Team）与个人版（Personal）运行模式，提供完整 OpenAPI 契约、`yoao-sdk`（Python SDK / CLI）与独立 `yoao-tui`。

个人版和团队版都通过插件市场接入推理服务。可以安装插件，也可以直连提供有效插件清单的服务。已有插件继续可用，旧的非插件服务需通过插件市场重新接入。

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

| 模块       | 技术                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------- |
| 前端       | React 19 · TypeScript · Vite · Konva · Three.js · WebGPU                                 |
| 后端       | FastAPI · SQLAlchemy 2 · Celery · PostgreSQL 16 · Redis 7 · S3（RustFS / MinIO）· DuckDB |
| AI 与训练  | Grounded-SAM-2 · SAM 3 · Ultralytics YOLO · LibreYOLO · ONNX Runtime · RapidOCR          |
| 文档与集成 | VitePress · OpenAPI · `yoao-sdk`（Python SDK / CLI）· 独立 `yoao-tui`                    |

## 发布产物在哪里

**YOAO 个人桌面预览版** · [下载](https://github.com/YOAO-Labs/YOAO/releases) · [Code signing policy（代码签名策略）](./CODE_SIGNING_POLICY.md)。Windows 预览版尚未签名，安装前请核对发布说明及 SHA-256 校验值。

个人桌面版首次启动时，点击「下载并安装 RustFS」，或选择与提示版本和系统架构一致的官方可执行文件。YOAO 校验后自动管理启停。已安装的组件可离线复用。

| 找什么                 | 官方入口                                                                                                                                                     | 如何选择                                                                                                                                                                                                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 平台源码、发布说明     | [YOAO 标签](https://github.com/YOAO-Labs/YOAO/tags) · [Releases](https://github.com/YOAO-Labs/YOAO/releases)                                                 | 按正式标签检出源码并初始化子模块，生产 Compose 从源码构建 API 和 Web。源码归档不是桌面安装包。                                                                                                                                                                                                                         |
| 独立终端（`yoao-tui`） | [YOAO Releases](https://github.com/YOAO-Labs/YOAO/releases) · [代码签名策略](./CODE_SIGNING_POLICY.md)                                                       | 下载 `yoao-tui-<version>-linux-x86_64.tar.gz`，核对 SHA-256 与 GPG `.asc` 后整目录解压。已验证 Ubuntu 24.04 x86_64（`glibc >= 2.39`），无需 Python。                                                                                                                                                                   |
| Python SDK 与 CLI      | [PyPI `yoao-sdk`](https://pypi.org/project/yoao-sdk/) · [YOAO Releases](https://github.com/YOAO-Labs/YOAO/releases)                                          | 直接 `pip install yoao-sdk`（按需选装 `[cli]`、`[streams]`、`[plugins]`、`[protocol]`）。`yoao-sdk` 沿 `sdk-vX.Y.Z` 独立版本化；交互终端见独立 `yoao-tui`。                                                                                                                                                            |
| 插件开发 SDK           | [PyPI `yoao-plugin-sdk`](https://pypi.org/project/yoao-plugin-sdk/) · [npm `@yoao/plugin-sdk`](https://www.npmjs.com/package/@yoao/plugin-sdk)               | Python 插件开发 `pip install yoao-plugin-sdk`（推理按需 `[inference]`），JS/TS CLI `npm install @yoao/plugin-sdk`；源码位于本仓 [packages/plugin-sdk-python](./packages/plugin-sdk-python) 与 [packages/plugin-sdk-js](./packages/plugin-sdk-js)（历史归档见 [Plugin-SDK](https://github.com/YOAO-Labs/Plugin-SDK)）。 |
| 官方插件、模型权重     | [YOAO-Plugins 目录](https://github.com/YOAO-Labs/YOAO-Plugins/blob/main/catalog-index.json) · [Releases](https://github.com/YOAO-Labs/YOAO-Plugins/releases) | 按目录中目标系统、架构和设备选择包或镜像。权重另按清单、摘要和许可获取。                                                                                                                                                                                                                                               |
| 文档与 OpenAPI         | [YOAO-Docs](https://yoao-labs.github.io/YOAO-Docs/) · [在线 OpenAPI](https://yoao-labs.github.io/YOAO-Docs/openapi.json)                                     | 在线文档随源仓更新。对账某次发布时取该标签的 `apps/api/openapi.snapshot.json`。                                                                                                                                                                                                                                        |

[候选验证](https://github.com/YOAO-Labs/YOAO/actions/workflows/release-verify.yml)中的镜像归档、构建报告与验收回执只供 CI 验证，正式交付以对应仓库实际发布的附件和清单为准。安装后查找文件见[宿主机与 SSH 端点](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/ml-backend-maintenance#artifact-paths)。

**无头管理**：[构建或解压独立的 `yoao-tui`](./apps/tui/README.md)，无需 Python 或 `yoao-sdk` 即可通过 SSH 管理项目、Data Manager、私有视图、数据集、通知、预标注/训练与平台治理，并在授权下执行预览或二次确认后的管理写操作。`yoao-tui` 已替代旧版 Python `yoao tui` 成为唯一交互式终端客户端，`yoao-sdk` 保留 `yoao` CLI 用于脚本与自动化。

## 快速开始

前置依赖：`Node.js >= 22` · `pnpm >= 10`（或启用 `corepack`）· `Python 3.11 / 3.12` · `uv` · `ffmpeg` · `libvips`（宿主机直接处理大图金字塔时需要）· Linux `bubblewrap`（`bwrap`，用于宿主机 Worker 凭据隔离）。

- **本机无 Docker 直连安装（默认）**：准备本机 PostgreSQL 16+、Redis 7+ 与 S3 兼容服务（`rustfs`、`minio` 或 `seaweedfs`），运行：

```bash
pnpm setup              # 检查前置工具、初始化 TrackEval、同步依赖、拉起本机 PG/Redis/S3、执行迁移与受限角色授权、幂等注入默认超管（admin / 123456）并生成 yoao-host 配置
pnpm dev:up             # 通过 scripts/ops/yoao-host.py 在宿主机拉起 API (:8000)、Celery Worker 与 Beat
pnpm dev:web            # 启动 Vite 开发服务器（默认 :3000，端口被占用时可加 PORT=3002）
```

- **Docker Compose 开发模式（可选）**：需安装 `Docker Compose v2`。执行 `pnpm setup:compose`，随后运行 `docker compose up -d --build --wait`。
- **本地开发环境**：[首次搭建](https://yoao-labs.github.io/YOAO-Docs/dev/tutorials/local-dev) · [开发命令速查](./DEV.md)
- **私有化与局域网部署**：[部署与运维文档](https://yoao-labs.github.io/YOAO-Docs/ops/)（默认进程与可选核心模块见[核心模块边界与按需部署](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/module-deployment)）
- **本地预览文档站**：在独立的 [YOAO-Docs](https://github.com/YOAO-Labs/YOAO-Docs) 仓库根目录执行：

```bash
pnpm install
pnpm dev
```

## 文档

- **[在线文档站](https://yoao-labs.github.io/YOAO-Docs/)** — 完整的用户、开发、API 与运维文档
- **[使用指南](https://yoao-labs.github.io/YOAO-Docs/user-guide/)** — 项目管理、数据集、多模态工作台、AI 预标注、审阅与在线学习
- **[插件安装与管理](https://yoao-labs.github.io/YOAO-Docs/plugins/manage/inference-install)** — 受管容器与独立 `uv` 安装、按需权重下载、SSH 数据通道与异常恢复
- **[部署主机与任务](https://yoao-labs.github.io/YOAO-Docs/plugins/manage/)**：超级管理员在 `/plugins/deployers` 配对部署器和查看部署任务，在 `/remote-nodes` 单独管理 SSH 主机信任。
- **[开发文档](https://yoao-labs.github.io/YOAO-Docs/dev/)** — 架构概念、本地开发（[DEV.md](./DEV.md)）、Python SDK 与插件协议
- **[API 参考](https://yoao-labs.github.io/YOAO-Docs/api/)** — OpenAPI 契约与各模块集成指南
- **[部署与运维](https://yoao-labs.github.io/YOAO-Docs/ops/)** — Docker Compose、局域网生产部署、站点 Agent、监控与备份恢复
- **[更新日志](./CHANGELOG.md)** — 版本演进记录

## License

第一方代码采用 [MIT](./LICENSE) 许可。第三方依赖、vendor 与模型权重遵循各自原有许可证。

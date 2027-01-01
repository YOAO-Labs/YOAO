# 开发指南

这是仓库的开发命令速查。首次搭建见[本地开发教程](https://yoao-labs.github.io/YOAO-Docs/dev/tutorials/local-dev)；详细运维、权限、架构与排障请查阅 [YOAO-Docs](https://yoao-labs.github.io/YOAO-Docs/) 或下方专题，**不要将长篇指南、环境变量说明或 CI 细则写入本文件**。

## 启动

- **本机无 Docker 直连（默认）**：`pnpm setup:check` 检查依赖（PostgreSQL 16+、Redis 7+、S3 兼容服务如 `rustfs`/`minio`/`seaweedfs`、`ffmpeg`、`libvips`、Linux `bwrap`）；`pnpm setup` 完成初始化、迁移、受限角色授权、默认超管（`admin` / `123456`）与宿主配置；`pnpm dev:up` / `pnpm dev:status` / `pnpm dev:logs <service>` / `pnpm dev:down` 管理宿主机 API、Celery 与 Beat；另开终端运行 `pnpm dev:web`（端口占用可设 `PORT=3002 pnpm dev:web`）。
- **Docker Compose 开发模式**：`pnpm setup:compose` 初始化后执行 `docker compose up -d --build --wait`；手工冷启动见[本地冷启动](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/development#development-cold-start)。不要直接启动未授权的 worker。
- **局域网工作台**：主检出 systemd Web 服务（`:3000`）更新前端后执行 `pnpm --filter web build:lan`；需要热更新另用 `PORT=3001 pnpm dev:web`。
- **独立工作树**：在工作树根目录运行 `pnpm dev:worktree`（后台/脚本用 `pnpm dev:worktree -- up --with-worker --detach --json`；诊断用 `status [--all] --json`、`logs`、`doctor --json`），详见[工作树隔离与清理](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/worktree-environments)。
- **演示数据**：按[演示数据与训练夹具](https://yoao-labs.github.io/YOAO-Docs/dev/tutorials/local-dev#demo-data)准备；自动化测试使用独立测试库。

后端依赖或锁文件变更后在 `apps/api` 执行 `uv sync --locked --extra test` 并重启 API；改动挂载的 Celery 源码重启对应消费者，依赖或 `celery-worker-jobs-recovery` 变更须重建镜像。数据库升级先查[迁移基线](apps/api/alembic/README.md)，可选 Compose 叠加文件见 [infra/compose/README.md](infra/compose/README.md)，完整流程见[开发部署手册](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/development)。

## 提交前检查

按改动范围选择命令，不用在日常开发库运行会迁移或写数据的测试。

- 静态与文档：`pnpm lint`、`pnpm format:check`、`node scripts/checks/check-dead-links.mjs docs`、`node scripts/checks/check-dev-guide.mjs`。
- Web：`pnpm test`、`pnpm typecheck`（首次先跑 `pnpm codegen`）。
- 桌面端：`pnpm --dir apps/desktop test`、`cargo test --manifest-path native/Cargo.toml`（运行时打包见 [`apps/desktop/README.md`](apps/desktop/README.md)）。
- 后端集成：`pnpm dev:worktree -- exec --mode test -- sh -c 'cd apps/api && .venv/bin/python -m pytest tests/...'`。
- SDK 分发与专项：`python3.11 scripts/ci/test-sdk-distributions.py "$(mktemp -d)/sdk-reports"` 与 `python3.11 scripts/ci/test-sdk-distributions.py --plugin-sdk --target-python 3.12 --run-js "$(mktemp -d)/sdk-reports"`；nuScenes 导出在 `apps/api` 运行 `uv run --locked python -m scripts.qualify_nuscenes_export`；大点云 LOD 构建运行 `uv run --locked python -m app.cli.build_point_cloud_lod <pcd> --expected-sha256 "$SHA" --output-dir <dir>`（默认阈值 500 万点，只读挂载至 `POINT_CLOUD_LOD_DIR`）。
- 浏览器 E2E：`pnpm dev:worktree -- exec --mode e2e -- pnpm test:e2e`（专项见 [Playwright 运行说明](apps/web/e2e/README.md)）。
- 契约与迁移：API 变更运行 `pnpm openapi:export` 与 `pnpm codegen`；数据库变更见[迁移基线](apps/api/alembic/README.md)与 [Alembic 迁移指南](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/add-migration)。

测试隔离、模块定向用例与证据要求见[测试指南](https://yoao-labs.github.io/YOAO-Docs/dev/testing)。

## 独立管理终端

`pnpm dev:tui`、`pnpm --filter @yoao/tui test`、`pnpm build:tui`，详见 [`apps/tui/README.md`](apps/tui/README.md)。

## 按主题查阅

- **仓内专题**：[设计系统 `DESIGN.md`](DESIGN.md)、[独立管理终端 `yoao-tui`](apps/tui/README.md)、[个人桌面版打包](apps/desktop/README.md)、[数据库迁移基线](apps/api/alembic/README.md)、[Compose 叠加文件](infra/compose/README.md)、[PR 检查与分片](docs/ci/pr-checks.md)、[SDK 跨仓联测与发布](docs/ci/sdk-integration.md)、[ADR](docs/adr/README.md)、[开发计划](docs/plans/README.md)。
- **代码与配置**：[仓库地图](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/repository-map)、[API 参考](https://yoao-labs.github.io/YOAO-Docs/api/)、[环境变量](https://yoao-labs.github.io/YOAO-Docs/dev/reference/env-vars)（真源 [`.env.example`](.env.example)）、[点云数据模型](https://yoao-labs.github.io/YOAO-Docs/dev/reference/point-cloud-data-model)。
- **模块与权限**：[核心模块边界与按需部署](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/module-deployment)、[后端分层](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/backend-layers)、[升级指南（含单根密钥备份与恢复）](https://yoao-labs.github.io/YOAO-Docs/ops/upgrade-guide)。
- **部署与排障**：[Compose 部署](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/docker-compose)、[局域网部署](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/lan-production)、[插件部署器、SSH 通道与宿主机文件位置](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/ml-backend-maintenance#artifact-paths)、[故障排查](https://yoao-labs.github.io/YOAO-Docs/dev/troubleshooting/)。
- **数据集与存储**：[来源与增量同步](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/dataset-sources-and-sync)、[存储迁移](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/storage-migration-inventory)、[备份与恢复](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/storage-recovery)。
- **推理与训练**：[ML Backend 协议](https://yoao-labs.github.io/YOAO-Docs/dev/reference/ml-backend-protocol)、[性能监控节点归属](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/perfhud)、[实例分割验收](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/validate-segmentation-online-learning)。
- **文档维护**：[编写与维护文档](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/write-documentation)、[按需界面验收与媒体](https://yoao-labs.github.io/YOAO-Docs/dev/how-to/update-screenshots)。

# 主开发环境的存储配置保护与故障恢复

> Status: approved（已通过 [promotion gate](backlog/README.md#promotion-gate) 复核并进入实施；2026-12-22）。
> Release milestone: Not yet determined（由维护者另行确定）。
> Execution ledger: [run-ledger](evidence/1797909786_primary-dev-storage-guard/primary-dev-storage-guard-run-ledger.md)

## 当前状态与本机审计基线

2026-12-22 对主检出 `/home/hehao/orca/workspaces/ai-annotation-platform/dev` 与本机主开发环境的只读核验确认以下现状：

- **数据库权威身份（`annotation`，`aap_app` 只读事务）**：`yoao_assets_storage_v1.location_metadata` 登记 `LEGACY_LOCATION_ID = 4fcc68cb-ce7a-5da2-ab39-143a6de6d0f7`（`legacy-platform-s3`，`kind=s3`，`enabled=true`，`config_revision=1`，`config={"endpoint": "172.17.0.1:9000", "use_ssl": false}`，`connection_id=null`）；维护门 `gate_facts` 为 `state=active, revision=1`；9 项 `purpose_bindings` 均指向该位置（`generation=1`）；库中存量任务共 76 条（含 7 条 `task_originals` 与 69 条 `dataset_items`）。
- **已确认现存漂移与隐患**：
  1. `~/.local/state/ai-annotation-platform/development-runtime/assets-source/server.env` 仍残余 `ASSETS_SOURCE_S3_ENDPOINT=http://127.0.0.1:9000` 与 `ASSETS_SOURCE_S3_PUBLIC_ENDPOINT=http://127.0.0.1:9000`（与数据库登记的 `172.17.0.1:9000` 冲突）。
  2. `aap-development-api.service.d/storage.conf` 与 `zz-daily.conf -> api.env` 重复赋值 `MINIO_ENDPOINT`；`aap-development-web.service.d/storage.conf` 与 `zz-daily.conf` 重复赋值 `MINIO_PROXY_TARGET`；Web 通过 `zzzz-vite-hmr.conf` 覆盖为 `pnpm run dev`。
  3. `docker-compose.yml` 的 `x-celery-env` 尚未透传 `MINIO_USE_SSL` 与 `ML_BACKEND_STORAGE_HOST`。
  4. `yoao-lan-api-bridge.socket`、`yoao-lan-registry-bridge.socket` 与 `yoao-lan-storage-bridge.socket` 均缺少 `FreeBind=yes`，且前两者当前处于 `failed` 状态；仅 `yoao-daily-storage-bridge.socket` 具备 `FreeBind=yes`。
  5. 主 Compose 项目 `ai-annotation-platform` 下的 `postgres`、`redis`、`minio`、`mailpit` 与全部 9 个 `celery-*` 容器 `RestartPolicy` 均为 `no`。宿主机 `loginctl show-user` 已为 `Linger=yes`。
  6. 已安装包装器 `~/.local/bin/ai-annotation-platform-dev-restart` 调用系统 `/usr/bin/python3` 执行 `~/.local/lib/ai-annotation-platform/development-restart.py`（缺乏版本核对与存储保护）。
  7. 仓库根目录 `.env` 含 `ML_BACKEND_STORAGE_HOST=172.26.1.23:9000`、`MINIO_PUBLIC_URL=/minio`；开发推理覆盖层 `infra/compose/docker-compose.inference-workers-development.yml` 依赖 `INFERENCE_DEVELOPMENT_CLIENTS_DIR=~/.local/state/ai-annotation-platform/development-runtime/inference`。
  8. 未提交工作树现状：仅存在两份未跟踪草案（本计划与 `docs/plans/backlog/1797906851_local-gpu-plugin-recovery.md`），无冲突改动。本仓库不直接修改 `YOAO-Labs/YOAO-Docs`（当前检出未包含 `third-party/YOAO-Docs`），将在结论中注明外部文档跟进项。

## 要解决的问题与范围边界

在主检出更新代码、重建 Worker 或重启宿主机后，已登记的原图仍可通过原项目读取。即使多个工作树和维护会话同时运行，任何一次普通更新都不能借修复网络之名更换存储位置。无法证明原图可读时，维护工具不得报告更新成功。

本计划按以下边界实施（涉及超过 8 个文件与 4 类消费端组件）：

- **数据库决定存储身份**：在 `apps/api/app/services/storage_identity.py` 提取不依赖 `app.config.settings` 的纯目标身份校验函数，供 `original_sources.py`、`managed_s3_target.py` 与受控只读探针 `scripts/ops/primary_dev_db_probe.py` 共用；探针在 `SET TRANSACTION READ ONLY` 中读取 `location_metadata`、`purpose_bindings` 与 `gate_facts`。
- **本机部署清单决定受管范围**：在 `~/.local/state/ai-annotation-platform/development-runtime/deployment-manifest.json` 登记主检出路径、开发库名、Compose 分组 `-f` 与 `--env-file` 清单、`INFERENCE_DEVELOPMENT_CLIENTS_DIR`、受管 systemd 单元、准许的 bridge socket 与固定验证样本路径（只读 API Key 存放于 `0600` 文件）。
- **维护入口生成并固化非密钥配置代次**：在 `~/.local/state/ai-annotation-platform/development-runtime/storage-guard/generations/<gen_id>/` 原子生成代次文件，通过受管 drop-in（`zz-storage-guard.conf`）与 `ExecStartPre` 完整性校验注入存储身份变量；不修改仓库根 `.env` / `.env.local`，保留独立凭据文件，保留 `celery-worker-jobs-recovery` 不继承 `*celery-env`。
- **不引入权限隔离与非范围工作**：不新增运维系统账号或受限数据库角色；不接管 `aap-production`、工作树独立数据库/桶、首次新环境登记、正式存储迁移或 GPU 推理插件容器生命周期（仍保持 `restart=no`）。

```text
主开发库位置/用途/维护门 ──只读事务(primary_dev_db_probe.py)──┐
本机部署清单/Compose层/验证样本 ────────────────────────────┼──> development-restart.py + primary_dev_storage_guard.py
systemd drop-in / 叶子进程 /proc/<pid>/environ / 容器实况 ──┘        |
                                                       scope_mismatch / identity_drift -> 阻止普通更新
                                                                      | 一致或 --repair-storage-config
                                                                      v
                                   Linger/基础容器/FreeBind 通道两步就绪 -> 按序刷新/重建 -> 存量原图与 /minio 代理读回 + 无密钥回执
```

## 精确文件清单与依赖顺序

| 切片                          | 文件                                                                                                                                                                                                                       | 变更内容                                                                                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1 权威纯校验与 Compose 透传  | `apps/api/app/services/storage_identity.py`                                                                                                                                                                                | 提取纯 `validate_legacy_location_identity`、`parse_host_port`、`format_endpoint_url`、`check_endpoint_match`                                                                           |
| S1                            | `apps/api/app/services/original_sources.py`                                                                                                                                                                                | `_platform_location` 复用 `storage_identity` 纯校验                                                                                                                                    |
| S1                            | `apps/api/app/services/managed_s3_target.py`                                                                                                                                                                               | `LEGACY_LOCATION_ID` 校验复用 `storage_identity` 纯校验                                                                                                                                |
| S1                            | `scripts/ops/primary_dev_db_probe.py`                                                                                                                                                                                      | 新增由 `apps/api/.venv/bin/python` 运行的只读 DB 探针（不加载 `app.config.settings`）                                                                                                  |
| S1                            | `docker-compose.yml`                                                                                                                                                                                                       | `x-celery-env` 补齐 `MINIO_USE_SSL` 与 `ML_BACKEND_STORAGE_HOST`（不影响 `celery-worker-jobs-recovery`）                                                                               |
| S2 诊断、保护、修复与验收引擎 | `scripts/ops/primary_dev_storage_guard.py`                                                                                                                                                                                 | 领域模型、4 类消费端解析（systemd + `/proc/<pid>/environ` + Compose 展开 + 容器实况）、通道两步就绪检查、代次原子写入/清理/回退、存量原图与 `/minio` 代理读回、无密钥回执              |
| S2                            | `scripts/ops/development-restart.py`                                                                                                                                                                                       | 集成 `--check`（含 `--json`）、普通更新保护、`--repair-storage-config`、`--rollback-storage-config`、`--ensure-channels`、`--verify-stock-data`、`--install-host-guard` 与安装版本核对 |
| S2                            | `infra/systemd/aap-development-api.service.in`、`aap-development-web.service.in`、`aap-development-assets-source.service.in`、`aap-development-storage-guard.conf.in`、`yoao-bridge@.socket.in`、`yoao-bridge@.service.in` | 补齐受管服务与 `FreeBind=yes` 网桥 socket 模板                                                                                                                                         |
| S3 隔离测试矩阵（A/B/C/D）    | `scripts/tests/test_development_restart.py`、`scripts/tests/test_primary_dev_storage_guard.py`、`apps/api/tests/test_original_sources.py`、`apps/storage-gateway/tests/test_config.py`                                     | 覆盖全部 409 漂移、隐藏根 `.env` 漂移、并发锁/维护标记/插值缺失/半途中断/工作树隔离、冷启动两步就绪假阳性与端口冲突、存量读回/代理 `Host` 签名/过期 Key/错误摘要分类                   |
| S4 本机接管与文档收口         | `.agents/skills/yoao-runtime/SKILL.md`、`CHANGELOG.md`、`docs/plans/1797909786_primary-dev-storage-guard.md`、`docs/plans/evidence/...`                                                                                    | 同步运行手册说明与变更记录；本机升级包装器、修复 `assets-source/server.env`、补齐 `FreeBind=yes` 与基础容器/Worker 自启覆盖层并执行 live 验收                                          |

## 验收门槛与回退方式

- **A（只读诊断）**：隔离单测覆盖所有健康探活通过但原图/网关校验 409 的场景及运行中仅改根 `.env` 未重启的隐藏漂移；全程不写文件、不重启服务。
- **B（防误操作更新与显式修复）**：隔离测试 + 本机实际安装包装器验证候选漂移拦截、并发锁/维护标记跳过、异构 Compose 层与缺失插值变量、半途中断幂等收敛、工作树隔离以及一次性修复同步全部受管服务。
- **C（冷启动恢复）**：隔离测试完整覆盖 `Linger=yes`、基础容器/Worker 自启、`docker0`/LAN IP/MinIO 晚到、`systemd-socket-proxyd` 假阳性、端口占用与用户显式停用；本机核验真实 `Linger=yes`、`FreeBind=yes` 与容器 `RestartPolicy=unless-stopped`（注：真机整机重启需维护者在获准窗口下独立执行，不以单独重启 Docker 替代）。
- **D（存量业务验收）**：隔离测试 + 本机真实只读 `tasks:read` API Key 读回存量无引用历史原件、经 `http://127.0.0.1:3000/minio/...` 校验浏览器预签名代理、校验 6 个存储 Worker `StartedAt >= generation_published_at` 与受控只读校验；错误摘要、过期 Key、代理 Host 错配与推理回程故障分类准确。
- **回退方式**：每次修复先在 `~/.local/state/ai-annotation-platform/development-runtime/storage-guard/backups/` 落盘本地备份；`--rollback-storage-config <gen_id>` 仅允许回退到仍匹配当前数据库位置与清单的历史代次，绝不回滚数据库；`git revert` 可完整回退仓库代码变更。

## 交付清单

- [x] **A：只读诊断**（隔离测试 6 项 + 真实本机修复前/修复后 `--check` 实证）
- [x] **B：防误操作更新与显式修复**（隔离测试 6 项 + 本机升级包装器、显式修复生成代次 `20261222T040527Z-9b116a35d7c4`、清理 6 处重复配置、同步 `assets-source`/`api`/`web` 与 9 个开发 Worker）
- [x] **C：冷启动恢复**（隔离测试 4 项 + 本机实配 `Linger=yes`、`docker.service` enabled、4 个网桥 `FreeBind=yes`、13 个主环境容器 `restart=unless-stopped`、drop-in `StartLimitIntervalSec=0`/`RestartSec=10s` 且 `systemd-analyze --user verify` 零告警；真机整机冷重启因无免密 `sudo reboot` 且会中断当前会话，留待维护者重启后核验新 `boot_id`）
- [x] **D：存量业务验收**（隔离测试 5 项 + 本机真实 `0600` `tasks:read` API Key 实测 `coco8-legacy-000000000009` 原图读回、Web `http://127.0.0.1:3000/minio/...` 缩略图代理读回、`assets-source` 健康与 6 个存储 Worker 容器内 S3 只读探针全通过，回执 `20261222T044346Z-verify-stock-data.json`）
- [x] **文档与回执收口**（仓库 `yoao-runtime` 技能、`CHANGELOG.md` 及 `third-party/YOAO-Docs` 中 `ops/deploy/development.md` 与 `dev/how-to/worktree-environments.md` 已同步）

## Outcome

- Landed commits: 本次提交（见 Git 历史，含 `YOAO` 主仓与 `third-party/YOAO-Docs` 文档同步）
- Release milestone: Not yet determined
- User documentation: `third-party/YOAO-Docs/ops/deploy/development.md`, `third-party/YOAO-Docs/dev/how-to/worktree-environments.md`（已在本地检出并提交，待推送至 `YOAO-Labs/YOAO-Docs`）
- Developer documentation: `.agents/skills/yoao-runtime/SKILL.md`
- ADR: N/A（延续既有存储身份与 `ADR-0185` 容器 ID 重验契约）
- CHANGELOG: Unreleased entry added (`CHANGELOG.md`)
- Execution ledger: `docs/plans/evidence/1797909786_primary-dev-storage-guard/primary-dev-storage-guard-run-ledger.md`
- Remaining work:
  1. 维护者在获准窗口执行真实宿主机无人登录整机重启（重启前 `boot_id=73d17eed-17b2-429a-9b85-cb582cdd845d`），开机后直接运行 `cat /proc/sys/kernel/random/boot_id && ~/.local/bin/ai-annotation-platform-dev-restart --check && ~/.local/bin/ai-annotation-platform-dev-restart --verify-stock-data --json` 核验真机冷启动恢复；
  2. 提交并推送 `third-party/YOAO-Docs` 中的两处文档更新。

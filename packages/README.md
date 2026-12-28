# `packages/` 目录与打包边界

`packages/` 仅存放 Python 共享包与共享 lint 配置，不包含前端或 Node 工作区包（根 `pnpm-workspace.yaml` 仅声明 `apps/web` 与 `apps/desktop`）。

## 1. 对外分发包

| 目录                  | 包名       | Python 要求 | 说明                                                                                                                                                                                                                                                                                                                        |
| --------------------- | ---------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/python-sdk` | `yoao-sdk` | `>=3.10`    | YOAO 官方 Python SDK、CLI / TUI 与便携协议契约（`yoao_task_contract`、`yoao_lifecycle_contract`、`yoao_inference_contract`、`yoao_protocol_v2`、`yoao_training_contract`，并保留 `training_contract` 兼容别名）。拥有独立 SemVer（见 `src/yoao/_version.py`）与 OpenAPI 覆盖清单（`api-coverage.toml`），面向外部用户分发。 |

## 2. 服务端内部共享包（私有，不对外发布）

以下 2 个包均声明 `Private :: Do Not Upload`，仅供仓库内服务端进程、桌面宿主运行时与独立模块通过本地路径依赖共享，禁止上传至 PyPI。

| 目录                    | 包名                | 依赖         | 消费方                                                                       | 职责与边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------- | ------------ | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/site-storage` | `yoao-site-storage` | 无第三方依赖 | `apps/api`、`apps/storage-agent`、`apps/desktop`、`scripts/ops/yoao_host.py` | 跨平台受控只读文件系统原语（`yoao_site_storage.roots`，经 `yoao_native` 覆盖 Linux `openat2` / macOS `openat` + `O_NOFOLLOW` / Windows `NtCreateFile`）、有界临时校验 stage（`yoao_site_storage.stage`）以及中心与只读站点 Agent 之间的无依赖线协议契约（`yoao_site_storage.protocol`）。`apps/api/app/services/filesystem_storage.py` 委托调用本包。                                                                                                                            |
| `packages/server-core`  | `yoao-server-core`  | `pydantic`   | `apps/api`、`apps/inference`、`scripts/worktree_resources.py`                | 承载受限 PostgreSQL `LOGIN` 角色最小权限校验（`yoao_server_core.pg_role_guard`，零运行时 Pydantic 依赖）与 `apps/api` / `apps/inference` 共用的项目权限模型及受限行读取契约（`yoao_server_core.workspace`：`access`、`member_values`、`project_query_contract`、`project_query_values`、`project_read_authority`、`wire`）。仅 `apps/api` 使用的投影、快照与排他锁已归回 `apps/api/app/modules/workspace/`；请求审计上下文 `RequestAuditContext` 已归入 `apps/storage-gateway`。 |

## 3. 共享配置

- `packages/ruff.toml`：共享内部包使用的 Ruff 配置入口（继承仓库根配置）。
- 外部插件运行时 `yoao-plugin-sdk` 的固定发布清单与 SHA-256 由 `scripts/ci/fetch-python-artifacts.py` 与 `packages/python-sdk/uv.lock` 维护。

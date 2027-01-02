# `packages/` 目录与打包边界

`packages/` 存放对外分发的 Python / JavaScript SDK、服务端内部 Python 共享包以及 Node 工作区类型包（根 `pnpm-workspace.yaml` 声明 `apps/web`、`apps/desktop`、`apps/tui`、`packages/api-types` 与 `packages/plugin-sdk-js`）。

## 1. 对外分发包

| 目录                         | 包名               | 运行时要求      | 说明                                                                                                                                                                                                                                                           |
| ---------------------------- | ------------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/python-sdk`        | `yoao-sdk`         | Python `>=3.10` | YOAO 官方 Python SDK、CLI 与统一 `yoao.contracts.*` 便携协议契约（`task`、`lifecycle`、`plugin`、`inference`、`protocol_v2`、`training`）。独立 SemVer（`src/yoao/_version.py`，标签 `sdk-v<X.Y.Z>`）与 OpenAPI 覆盖清单（`api-coverage.toml`），发布至 PyPI。 |
| `packages/plugin-sdk-python` | `yoao-plugin-sdk`  | Python `>=3.10` | YOAO 官方 Python 插件 SDK 与 `yoao-plugin` CLI，基础包仅依赖 `pydantic>=2.5`，可选 `inference`、`inference-runtime`、`mask`、`qualification`、`format`、`trainer` extras。与 `@yoao/plugin-sdk` 共享独立 SemVer（标签 `plugin-sdk-v<X.Y.Z>`），发布至 PyPI。   |
| `packages/plugin-sdk-js`     | `@yoao/plugin-sdk` | Node.js `>=20`  | 零运行时依赖的 JavaScript / TypeScript 插件 SDK、沙箱桥接与 `yoao-plugin-js` CLI。与 `yoao-plugin-sdk` 同步版本（标签 `plugin-sdk-v<X.Y.Z>`），发布至 npm。                                                                                                    |

## 2. 服务端内部共享包（私有，不对外发布）

以下 2 个包均声明 `Private :: Do Not Upload`，仅供仓库内服务端进程、桌面宿主运行时与独立模块通过本地路径依赖共享，禁止上传至 PyPI。

| 目录                    | 包名                | 依赖         | 消费方                                                                       | 职责与边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------- | ------------ | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/site-storage` | `yoao-site-storage` | 无第三方依赖 | `apps/api`、`apps/storage-agent`、`apps/desktop`、`scripts/ops/yoao_host.py` | 跨平台受控只读文件系统原语（`yoao_site_storage.roots`，经 `yoao_native` 覆盖 Linux `openat2` / macOS `openat` + `O_NOFOLLOW` / Windows `NtCreateFile`）、有界临时校验 stage（`yoao_site_storage.stage`）以及中心与只读站点 Agent 之间的无依赖线协议契约（`yoao_site_storage.protocol`）。`apps/api/app/services/filesystem_storage.py` 委托调用本包。                                                                                                                            |
| `packages/server-core`  | `yoao-server-core`  | `pydantic`   | `apps/api`、`apps/inference`、`scripts/worktree_resources.py`                | 承载受限 PostgreSQL `LOGIN` 角色最小权限校验（`yoao_server_core.pg_role_guard`，零运行时 Pydantic 依赖）与 `apps/api` / `apps/inference` 共用的项目权限模型及受限行读取契约（`yoao_server_core.workspace`：`access`、`member_values`、`project_query_contract`、`project_query_values`、`project_read_authority`、`wire`）。仅 `apps/api` 使用的投影、快照与排他锁已归回 `apps/api/app/modules/workspace/`；请求审计上下文 `RequestAuditContext` 已归入 `apps/storage-gateway`。 |

## 3. 共享配置

- `packages/ruff.toml`：共享内部包使用的 Ruff 配置入口（继承仓库根配置）。
- `packages/python-sdk`、`packages/plugin-sdk-python` 与 `packages/plugin-sdk-js` 在同一提交上直接由原生 `CI / Python SDK`、`CI / Plugin SDK 3.10|3.11|3.12` 与 `scripts/checks/check_plugin_sdk_contracts.py` 完成离线仓外分发验证与跨语言契约核对，不再在主仓 `uv.lock` 中保留外部 `yoao-plugin-sdk` 测试锁。

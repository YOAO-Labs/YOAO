# M3 运行证据台账（市场一键源码安装与按插件内容检测更新）

- Plan: [1798455999_uv-source-direct-install-and-hooks.md](../../1798455999_uv-source-direct-install-and-hooks.md)
- Date: 2026-12-28
- Environment: 本机 Linux x86_64，Python 3.12 / Node pnpm workspace

## 1. 后端与前端自动化验证

| 检查项                                   | 命令                                                                                                                                                     | 结果                                                                                                  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 官方目录 `source_tree_sha256` 与同步测试 | `cd apps/api && uv run pytest tests/test_plugin_marketplace.py -q`                                                                                       | 42/42 passed                                                                                          |
| 更新判定、状态分离与零误报测试           | `cd apps/api && uv run pytest tests/test_plugin_updates.py -q`                                                                                           | 32/32 非 PG 用例 passed（7 项 `test_postgres_*` 因测试库 `alembic_version` 权限报错，与本次改动无关） |
| 市场部署弹窗与更新面板 Vitest            | `pnpm --filter web exec vitest run src/pages/PluginMarket/InferenceContainerDeployModal.test.tsx src/pages/PluginMarket/InferenceUpdateSection.test.tsx` | 38/38 passed（见下方执行结果）                                                                        |
| Web TypeScript 类型检查                  | `pnpm --filter web typecheck`                                                                                                                            | 通过（0 errors）                                                                                      |
| Web 样式令牌与字号/间距门禁              | `pnpm --filter web lint:css-tokens`                                                                                                                      | 通过（0 violations）                                                                                  |
| 差异空白与格式检查                       | `git diff --check`                                                                                                                                       | 通过（0 issues）                                                                                      |

## 2. 关键行为验证摘要

- **按插件内容 `source_tree_sha256` 检测更新**：
  - [plugin_catalog_sync.py](../../../../apps/api/app/services/plugin_catalog_sync.py) 从归档/文件树按相对路径、可执行权限与文件内容计算单插件 `source_tree_sha256`（排除 `.git`、`.venv`、`__pycache__`、`logs`、`data`、`models`、`checkpoints`、`*.egg-info`）；
  - 当仅其他插件变更导致整仓 `commit_sha` 推进但本插件 `source_tree_sha256` 不变时，`evaluate_installation_update_status` 返回 `update_available=False`、`change_classification="none"`（其他插件误报数 = `0`）；
  - 当同版本（如 `1.0.0`）本插件代码变更导致 `source_tree_sha256` 变化时，返回 `update_available=True`、`change_classification="tag_digest_drift"`；
  - 非官方源码变更强制 `requires_reconfirmation=True` 且 `can_auto_execute=False`；检查失败（`offline=True` / `last_check_error`）绝不覆盖已安装快照；
  - 切流成功后 `PluginUpdateStateStore._carry_to_candidate_unlocked()` 自动将 `tracked_source`、`installed_source_tree_sha256` 与 `installed_commit_sha` 传递至新实例。
- **官方插件源码一键安装与自建源码支持**：
  - `/api/v1/admin/plugin-deployments/resolve-target` 直接返回官方 `git_source`（含固定 40 位 `commit_sha`）、`source_tree_sha256`、`extras` 与 `system_dependencies`；
  - `selectUvPackage()` 支持官方插件直接使用 `git_source` 一键提交（无需填写包地址或摘要），并支持受信任自建插件显式指定 `git_source` 或受控目录 `local_source`。

## 3. 隔离工作树栈与真实浏览器联调验收

- **隔离环境**：临时分离工作树 + 独立一次性 PostgreSQL 16 容器 + 独立 Redis + 10 个独立 MinIO 桶 + 独立 API (`127.0.0.1:8100`) / Web (`127.0.0.1:3100`) / Celery workers + 独立 `plugin-deployer-runner.py` (`local-verify`, `--allow-no-docker`, `--plugin-sdk-source-dir`) + 命名 `agent-browser` 会话。验收完成后全部进程、容器、桶与临时工作树已彻底退役清理（`0` 残留）。
- **PostgreSQL 集成测试补齐**：在隔离 `test` 模式数据库执行 `pytest tests/test_plugin_deployments.py tests/test_plugin_updates.py -k postgres -q` -> **8/8 passed**（覆盖先前默认库权限不足跳过的全部 PG 用例）。
- **真实浏览器端到端实测**：
  - 登录超管 -> 进入插件市场 -> 打开 RapidOCR 部署弹窗 -> 切换 `独立 uv 环境（无 Docker）` -> 确认部署器节点 `local-verify` 在线、端口自动分配 `18310`；
  - 提交本地 RapidOCR `1.0.0` 源码目录部署：完整跑通 `validating`（`1.3s`）-> `preparing`（`2.1s`，使用 CPython `3.13.18` + `uv sync --frozen` + 本地 `Plugin-SDK` 覆盖）-> `activating` 进程启动；
  - 浏览器控制台 `0` 错误、未捕获异常 `0` 条，弹窗为单层卡片布局符合 Design Gate。
- **实测捕获并修复的 2 个真实缺陷**：
  1. **Runner CPython 3.14 误拦截 `uv.lock` 项目**：`validate_uv_package_source()`（[\_plugin_uv.py](../../../../packages/python-sdk/src/yoao/_plugin_uv.py)）与 [plugin_ssh_deployer.py](../../../../scripts/ops/plugin_ssh_deployer.py) 曾用宿主 Runner 的 `sys.version_info`（`3.14.10`）校验 `requires-python = ">=3.10,<3.14"`，现对 `pyproject.toml + uv.lock` 项目交由 `uv sync` 自动管理匹配解释器；
  2. **国内镜像 `UV_DEFAULT_INDEX` 与 `uv sync --locked` 冲突**：`uv sync --locked` 在 `UV_DEFAULT_INDEX` 覆盖默认源时会重解析并报错 `The lockfile at uv.lock needs to be updated`，现当启用镜像覆盖时改用 `--frozen`（前置仍执行 `validate_uv_lockfile_freshness()` 并严格校验 `uv.lock` 哈希），依赖安装耗时从失败 `29s` 降至成功 `0.9s~2.1s`；同时为 `_deploy_inference_uv` / `_update_inference_uv` 补齐 `--plugin-sdk-source-dir` 本地开发覆盖与镜像/extras 透传。
- **环境说明**：`pnpm dev:worktree -- up --mode dev` 未拉起独立 `apps/inference` 健康观测 sidecar（`INFERENCE_HEALTH_OBSERVATION_URL` 未配置），因此 RapidOCR 进程通过本机探活后，API `/activate` 返回 `503 inference_health_observation_unavailable`；待 `Plugin-SDK` 发布支持 `runtime_targets` 的新版本至 PyPI 后，`YOAO-Plugins` 即可无需 `--plugin-sdk-source-dir` 覆盖直接运行。

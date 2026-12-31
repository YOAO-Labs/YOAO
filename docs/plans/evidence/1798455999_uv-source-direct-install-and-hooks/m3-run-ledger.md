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

## 4. 隔离市场和真实项目（2026-12-31，供维护者审阅）

本次使用 `filtering` 场景、独立数据库和对象存储、推理服务与部署器。官方目录同步 13 项，固定 `YOAO-Plugins` 提交 `99a5ad7e9b8e24398fd449ee80aefed0f3413691`。六个推理插件锁定 PyPI 正式版 `yoao-plugin-sdk==0.3.1`。RapidOCR 和 SAM3 的 `uv lock --check --offline` 分别解析 76 和 137 个包；不使用本地 SDK 覆盖。

### RapidOCR CPU

- 在真实浏览器由官方卡片打开安装抽屉，选 CPU 并关联图像项目。作业 `fcdfcb90-cae3-412c-b891-8295b6357c49` 激活 Python 3.13.2 环境。选择 `ocr-e2e / v6 / small / universal`、确认 Apache-2.0 后，作业 `e47604a0-c518-4827-9c20-36564453499d` 准备三项权重。
- 项目 `Filter Image Semantics` 的 SVG 样本返回 `415 invalid_image`，改用项目上传的 920 × 420 PNG。每次先检查健康，再调用该项目的 `predict-test`；下表是项目实际返回值，不是更新作业的固定样本结果。

| 步骤       | 真实操作与判据                                                                                                                                                                                        | PNG 识别结果          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| 更新前     | 官方安装，停机再启用后可用                                                                                                                                                                            | `YOAO 2026` / 0.99836 |
| 启动失败   | 经管理 API 指定隔离目录中的故障候选。`bcb57311-638d-4b0a-b64c-d21ba2ade8e7` 排空原实例，候选在探活前退出，自动恢复原实例并复测，`rolled_back`、`traffic_halted=false`                                 | `YOAO 2026` / 0.99836 |
| 正常替换   | 同版本只变更 RapidOCR 日志名称。`48d6c214-09e3-4bdf-806d-792366296368` 蓝绿切换一次，固定样本通过，项目随之迁移                                                                                       | `YOAO 2026` / 0.99836 |
| 浏览器更新 | 将跟踪目录恢复为官方内容。在实例表检查上游，卡片显示「查看更新」，详情抽屉重新检查、核对两个摘要并确认源码与来源范围。`ffa85aba-77e1-44a4-b767-2175565e3c79` 固定样本通过，切流一次，详情跳转到新实例 | `YOAO 2026` / 0.99836 |

实例表检查时另有两条明确的检查失败：旧包实例尚无已安装源码、长时间同步中的 SSH 节点心跳过期。两项均不计为「没有更新」。部署器续期改为不依赖 SSH 数据通道；在后续存量迁移构建超过 30 秒期间实测节点在线、作业仍在执行。

### SAM3 CUDA，工作站2

- 浏览器选择已配对节点、独立 uv 环境、CUDA 和官方快照。源码 SHA-256 `ce2ffa66f3aa5bcf6d790332bf60188951145dbd48595159cfcf93f6c283ab73`，锁 SHA-256 `2efc06fdc1f405e3c850db68d6bbd9ef2daafa24369565096297fbea1bdb20ff`。目标沙箱内 Python 3.12.11、torch 2.7.1+cu128、torchvision 0.22.1+cu128，CUDA 可用。
- 官方下载曾在 600 秒超时。仅设 pip 配置不会重写 `uv.lock` 记录的 wheel 地址。空缓存单独验证时，`torchvision` 走南京大学、`nvidia-cuda-runtime-cu12` 走清华，随后原锁离线校验通过。南京大学的 torch 和 torchvision 文件摘要均匹配；正式安装时 torch 已有缓存，不计为再次下载。真实 uv 回退测试覆盖镜像 404、错误文件及两端都不匹配时拒绝安装。
- 首次部署经历沙箱进程身份不符和激活前签名控制被拒。通过 `30edec4b-04b2-4194-b60c-7440fca5b0fb` 严格核验原进程后恢复为 `active`。浏览器授权 `7421895f-9d16-42e0-87da-b5a7dc2a8a29`。回程未通时请求被拦截；未启用 GPU 发布时模型拒绝无准入请求。通过已配对的受限数据通道、真实健康观测与 GPU 仲裁修复任务进入 `enforce / ready` 后，项目推理通过。原实例缺少更新来源，退役后重新从市场安装，未手填平台记录。
- 新装 `1e3cbfba-6d8e-488c-aea9-b4a7929d0fe8` 一次成功，实例 `8bcffdb7-2b46-4ff1-a45a-822c15702efe`。详情显示 `drain_and_replace` 短暂中断提示，勾选确认前后分别为未选中、已选中；检查上游和已装源码摘要相同，无可用更新，未强制切流。更新成功和失败恢复见 RapidOCR 实测。
- 浏览器只选 `sam3-detection / model_variant=sam3` 并确认 SAM License，授权 `02856f27-67b2-40b0-a6ac-469766951ee9`。两次授权各复用 1 个节点已获许可的文件，下载 0 个，未传出权重。两次项目 `predict-test` 都通过受限回程读取同一张 PNG，模型返回 `sam3` / `rectanglelabels` / `blue circle`，置信度 0.96484375，远端 `/predict` HTTP 200。
- 使用隔离平台、独立 GPU 控制服务和一次性签名密钥，不是生产验收。测试资源已退役并解除配对。销毁时场景清理 API 返回 HTTP 409 `fixture_prediction_retirement_blocked / scope_inventory_unavailable`；改为停止并移除本次独占的临时基础设施，不把场景清理接口记为通过。

### 同一插件仓库的增量更新对照

| 判定器和输入                                                                                         | 插件 / 目标 | 提示更新的目标      | 其他插件误报 |
| ---------------------------------------------------------------------------------------------------- | ----------- | ------------------- | ------------ |
| 老平台 `c7c1fdf1b4a3`，`YOAO-Plugins` 的 `c2ec4aafd042` 目录与仅重打 RapidOCR 的增量目录，比较包摘要 | 3 / 7       | 仅 RapidOCR 的 3 个 | 0            |
| 当前平台，官方目录与只改 RapidOCR 源码的同版本工作区，按固定提交展开两个子模块，比较源码摘要         | 6 / 10      | 仅 RapidOCR 的 3 个 | 0            |

两组分别使用对应版本的 `evaluate_installation_update_status`，旧目录的增量重打包不是旧平台线上作业回放。新目录六项中仅 RapidOCR 从 `5bf0c642…` 变为 `c0358a9e…`。对照窗口内的受控更新作业只有上表三项，全部属于 RapidOCR；其他插件更新作业、环境重建和切流均为 0。没有把目录判定结果当作六种插件均已部署的证据。

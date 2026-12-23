# `apps/api/tests` 清理与命名治理执行记录（Run Ledger）

本文件按[计划约定](../../README.md)追加记录各阶段基线、逐项 nodeid/辅助文件去向、测试执行结果与分片验证证据。不记录任何凭据。

## 基线记录

- 起点提交：`dd0a108a2`（分支 `test/test-cleanup`）
- 收集命令：`cd apps/api && .venv/bin/python -m pytest --collect-only -q`
- 基线汇总：
  - 测试文件数：327
  - 完整参数化 nodeid 总数：3,636
  - 层级分布：`pr_regular` 3,155（含 55 个带 `skipif` 标记项）、`pr_full_only` 343、`ci_ignored` 138
- 基准分片单测：`tests/test_pytest_sharding.py` → 6 passed
- 隔离环境说明：本地工作树 `.env` 仅配置非 `CREATEROLE` 应用账号 `aap_app`，`pnpm dev:worktree -- init --mode test` 拒绝回退 owner；阶段二起使用本任务独占的一次性 Docker `postgres:16`（库名 `yoao_cleanup_test`）与 `redis:7-alpine` 隔离实例，并在任务完成后销毁。

---

## 阶段一：清理一次性采集产物和无调用方的辅助文件

### 1.1 测试 nodeid 处置（3 项）

| 旧 nodeid                                                                                       | 风险/行为                                                           | 处置 | 目标/依据                                                                                   | 原层级                   | 验证           |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------- | ------------------------ | -------------- |
| `tests/test_workspace_directory_reads_legacy.py::test_capture_legacy_workspace_directory_reads` | 一次性抽取前快照采集脚本（绑定历史 commit 与已删 `apps/identity`）  | 删除 | `d758d6c74` 已退役 `verify_module_data_boundary` 与旧目录；双环境变量跳过，常规/CI 永不运行 | `pr_regular`（条件跳过） | 收集核对已移除 |
| `tests/test_labeling_class_usage_reads_legacy.py::test_capture_legacy_labeling_class_usage`     | 一次性抽取前快照采集脚本（绑定历史 commit 与已删 `apps/workspace`） | 删除 | 同上；`labeling_class_query_helpers.py` 无活调用方使用采集逻辑                              | `pr_regular`（条件跳过） | 收集核对已移除 |
| `tests/test_project_class_rename_legacy.py::test_capture_legacy_project_class_rename`           | 一次性抽取前快照采集脚本（绑定历史 commit 与已删 `apps/workspace`） | 删除 | 同上                                                                                        | `pr_regular`（条件跳过） | 收集核对已移除 |

### 1.2 辅助模块与非 Python Fixture 处置

全仓扫描（`apps/api/tests/`、`scripts/`、`.github/`、`apps/api/app/`、`apps/api/scripts/`）复核导入、动态加载与文件路径引用，确认以下文件无活调用方：

- 删除 14 个传递不可达辅助模块：`identity_e2e_support.py`、`inference_health_observation_helpers.py`、`saved_io_live.py`、`m2b_business_stack.py`、`seed_router_scenarios.py`、`seed_owned_scenarios.py`、`seed_owner_support.py`、`workspace_configuration_helpers.py`、`inference_backend_probe_helpers.py`、`notifications_publisher_acceptance_helpers.py`、`fixtures/training_executor_handoff_peer.py`、`seed_attachment_support.py`、`inference_pipeline_owner_helpers.py`、`workspace_owner_transfer_helpers.py`。
- 删除 13 项 `apps/api/tests/fixtures/*_legacy*` 目录/JSON 快照与孤立脚本 `fixtures/workspace_project_authority_peer.mjs`。
- 裁剪 `apps/api/tests/labeling_class_query_helpers.py`：移除对已删采集脚本与 `samples.json` 的无调用方代码，暂保留阶段二仍调用的 `assert_owned_test_database`。
- 配置清理：移除 `.github/docs-impact-map.json` 中 3 条已不存在的测试路径（`test_video_workbench.py` 及只含已删测试路径的 `service-domain-architecture` 规则）；移除 `.prettierignore` 中 11 条已失效的 `apps/api/tests/fixtures/*_legacy/*.json` 规则（保留 `apps/inference/tests/fixtures/pool_capability_legacy.json`）。

### 1.3 阶段一验证结果

- 全量收集：`324` 文件 / `3,633` 完整参数化 nodeid（相对基线 `3,636` 仅减少上述 3 个已退役采集脚本，无任何可执行用例丢失）。
- 层级核对：`pr_regular` 3,152（`skipif` 52）、`pr_full_only` 343、`ci_ignored` 138；`tier_changes: []`。
- 分片核对：Full 4 片 `[68, 66, 88, 96]`（合计 318）、PR 3 片 `[111, 99, 97]`（合计 307），均 `ok=True` 无重无漏；`tests/test_pytest_sharding.py` → `6 passed`。
- 配置与格式：`node scripts/checks/check-doc-impact.mjs` 通过；`.github/docs-impact-map.json` 失效 `apps/api/tests/` 路径 `0`；`.prettierignore` 失效 API 测试快照规则 `0`；`git diff --check` 通过。

---

## 阶段二：退役旧验收环境，保留行为和权限验证

### 2.1 执行环境与 CI 替换

- 授权测试由 `grant_database_url` 创建独占 PostgreSQL，`grant_engine` 与本机 `psql` 共用该容器的回环端口和随机凭据。迁移前核对本次实例标识、库名和登录身份。预先撤销 `PUBLIC` 的建表和临时表权限，固定角色不复用已有身份，退出时连同实例释放。
- 解除 `test_grant_namespace_security.py` 对 `AAP_MODULE_DATA_ROLE_ACCEPTANCE`、`_verify_postgres` 与 `docker exec` 的依赖，固定角色按需创建并在 `finally` 中清理，保留供 `test_prediction_commit_boundary.py` 复用的 `_login`。
- 解除 `identity_role_audit_helpers.py` 对 `_verify_postgres` 和 `workspace_consumer_test_support._grants` 的依赖。
- `.github/workflows/ci.yml` 的 `Pytest` job 提供本机 `psql`。固定角色授权不使用普通测试库或外部迁移连接。

### 2.2 11 个原整文件跳过测试与 5 个局部门控测试处置

| 原文件 / 旧 nodeid                                                                                 | 核心风险/行为                                                                                 | 处置                                                                            | 目标文件 / 依据                                                                                   | 验证结果（隔离 PG16） |
| -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------- |
| `test_video_execution_summary.py`（2 项）                                                          | 并发重投幂等、终态不重置、身份冲突、旧 Worker 失败不覆盖接替者                                | 迁移                                                                            | `test_video_tracker_summary.py`（2 项）                                                           | 2 passed              |
| `test_workspace_project_query_transfer_phases.py`（4 项）                                          | 提交前解码失败回滚；提交后重读改名/删除/极端日期分支                                          | 迁移                                                                            | `test_project_transfer.py`（4 项）                                                                | 4 passed              |
| `test_inference_health_data_binding.py`（8 项）                                                    | 延迟 flush、独立会话隔离、autoflush、调用方后续编辑与 SAVEPOINT 回滚                          | 迁移                                                                            | `test_inference_health_transactions.py`（8 项，去 `_STAGES` 内部字典耦合）                        | 8 passed              |
| `test_labeling_class_rename_effect.py`（4 项）                                                     | `workspace_code` 窄范围改名权限、事务回滚/提交与 NULL 参数拒绝                                | 原地去门控                                                                      | `test_labeling_class_rename_effect.py`（4 项）                                                    | 4 passed              |
| `test_video_tracker_input_roles.py`（4 项）+ `test_video_tracker_input_retention_roles.py`（1 项） | 控制端/Worker 函数权限、私有表与跨模块读取边界、保留事实归属 `jobs_code`                      | 合并迁移                                                                        | `test_video_tracker_input_permissions.py`（5 项）                                                 | 5 passed              |
| `test_inference_routing_owner_integration.py`（2 项）                                              | 独立 routing/health 身份及真实路由事务                                                        | 迁移权限边界、HTTP 确认丢失后的状态查询和调用方回滚                             | `test_inference_routing_permissions.py`、`test_inference_routing_transactions.py`                 | 复审验收见下          |
| `test_module_data_roles.py`（8 项）                                                                | workflow/cleanup 最小权限、回执重放冻结、本地 `psql` 事务共享、临时表隔离                     | 迁移合并                                                                        | `test_module_data_role_boundaries.py`（1 项覆盖 4 类约束）                                        | 1 passed              |
| `test_task_creation_handoff.py`（3 项）                                                            | 重启/操作人停用后继续、解绑重绑代际拒绝、取消任务阻断后续分块                                 | 迁移去子进程 peer 依赖                                                          | `test_task_creation_durability.py`（3 项）                                                        | 3 passed              |
| `test_asset_storage_cleanup_runtime.py`（1 项）                                                    | 租约与删除回执                                                                                | 退役 Compose 编排，保留真实存储删除、提前确认拒绝、丢失确认后重启恢复和原件保护 | `test_asset_cleanup_worker.py`                                                                    | 复审验收见下          |
| `test_assets_catalog_runtime.py`（1 项）                                                           | 独立构建已删除的 `apps/assets-catalog/Dockerfile`                                             | 删除                                                                            | `apps/assets-catalog` 已从仓库移除；事务内回执复用由 `test_assets_operator_receipt_cache.py` 覆盖 | 收集核对已移除        |
| `test_preannotation_result_roles.py`（3 项）                                                       | 17 个函数执行权限、禁写器与无私表直接访问                                                     | 去门控实跑 + 精简文案断言                                                       | `test_preannotation_result_roles.py`（3 项）                                                      | 3 passed              |
| `test_storage_job_progress_boundaries.py`（6 项）                                                  | 无 `async_jobs` 私表读写权下通过 definer 函数记录进度                                         | 去门控改用隔离临时角色                                                          | `test_storage_job_progress_boundaries.py`（6 项）                                                 | 6 passed              |
| `test_mask_ai_observability.py`（5 项）                                                            | 受限 API 登录被拒直读 `video_tracker_jobs`/`ai_mask_accept_decisions` 但 `/metrics` 可采集    | 去门控改用隔离受限登录                                                          | `test_mask_ai_observability.py`（5 项）                                                           | 5 passed              |
| `test_project_transfer.py::test_transfer_and_native_role_demotion_preserve_owner_lock_orders`      | 转移与角色降级并发锁顺序（原延迟导入的 `app.modules.identity.platform_role_contract` 已删除） | 改写对接现行 `change_platform_role_direct` 并去双门控                           | `test_project_transfer.py::test_transfer_and_role_demotion_preserve_owner_lock_orders`            | passed                |
| `test_project_orphan_cleanup_transactions.py`（5 项）                                              | 移除 `_drop_cleanup_world` 旧环境分支                                                         | 清理死分支                                                                      | `test_project_orphan_cleanup_transactions.py`（5 项）                                             | 5 passed              |
| `training_consumer_fixtures.py`                                                                    | `learning_consumer` 经全仓核对 0 调用方                                                       | 删除 `learning_consumer`，保留 `mock_legacy_transport`                          | 供 4 个训练测试复用                                                                               | 收集核对通过          |

### 2.3 回收旧环境辅助模块（8 个文件 + `conftest.py::native_signer`）

删除 `asset_cleanup_compose_support.py`、`asset_cleanup_native_support.py`、`fixtures/task_creation_executor_peer.py`、`native_signer_support.py`、`identity_role_test_support.py`、`labeling_class_query_helpers.py`、`workspace_consumer_test_support.py`、`workspace_project_query_helpers.py` 及 `conftest.py` 中的 `native_signer` fixture。

### 2.4 阶段二验收结果

- `rg 'AAP_MODULE_DATA_ROLE_ACCEPTANCE|AAP_MODULE_DATA_PG_CONTAINER_ID' apps/api/tests`：0 残留。
- 实跑结果（本机隔离一次性 Docker PG16 `yoao_cleanup_test` + Redis）：
  - `test_grant_namespace_security.py`：9 passed
  - `test_project_role_audit.py`（隔离 `CREATEROLE` 实例）：4 passed
  - `test_preannotation_result_roles.py`：3 passed
  - `test_storage_job_progress_boundaries.py`：6 passed
  - `test_mask_ai_observability.py`：5 passed
  - `test_project_transfer.py`：8 passed
  - `test_project_orphan_cleanup_transactions.py`：5 passed
  - `test_video_tracker_summary.py`：2 passed
  - `test_inference_health_transactions.py`：8 passed
  - `test_labeling_class_rename_effect.py`：4 passed
  - `test_video_tracker_input_permissions.py`：5 passed
  - `test_inference_routing_permissions.py`：1 passed
  - `test_module_data_role_boundaries.py`：1 passed
  - `test_task_creation_durability.py`：3 passed
  - `test_prediction_commit_boundary.py`（`_login` 调用方）：21 passed
  - `test_pytest_sharding.py`：6 passed
  - 负例校验：`validate_disposable_pg_url` 在写入前拒绝库名不匹配与非 `_test` 目标（`annotation`）。
- 收集与分片：`320` 文件 / `3,623` 完整参数化 nodeid，`pr_regular` 中带 `skipif` 标记的项由 `55` 降至 `1`（仅剩 Docker CLI 可选检查）；Full 4 片 `[69, 65, 87, 93]`、PR 3 片 `[109, 102, 92]` 均完整无重无漏，`tier_changes: []`；`git diff --check` 通过。
- 远端 CI JUnit：本地尚未推送至远端 CI，合入前以远端 `Pytest` job JUnit 为准。

## 阶段三：按业务职责拆分与重命名

### 1. 文件重命名与一对多拆分映射

| 原文件                                              | 目标文件                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 处置说明                                                                                                                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test_slice1_scan_nodes_and_connection_location.py` | `test_dataset_scan_nodes_and_locations.py`                                                                                                                                                                                                                                                                                                                                                                                                                                           | `git mv` 重命名，并接收心跳队列资格断言                                                                                                                                                       |
| `test_slice2a_modality_formats_and_budgets.py`      | `test_dataset_modality_inspectors.py`、`test_site_agent_read_limits.py`、`test_storage_gateway_read_budgets.py`、`test_dataset_registration.py`                                                                                                                                                                                                                                                                                                                                      | 按格式检验、Site Agent 扩展读取协商、Gateway 预算与注册租约续期拆分                                                                                                                           |
| `test_slice2b_multimodal_registration.py`           | `test_dataset_multimodal_registration.py`                                                                                                                                                                                                                                                                                                                                                                                                                                            | `git mv` 重命名，并接收引用模态派生与 `bin_layout`/幂等登记用例                                                                                                                               |
| `test_slice2c_2d_video_spatial_and_playback.py`     | `test_dataset_spatial_frames.py`、`test_dataset_video_delivery.py`、`test_dataset_camera_link_access.py`                                                                                                                                                                                                                                                                                                                                                                             | 按空间帧布局、视频交付与相机链接权限拆分                                                                                                                                                      |
| `test_slice2e_2f_downstream_and_sync_handoff.py`    | `test_training_datasets.py`、`test_dataset_sync_schedule.py`                                                                                                                                                                                                                                                                                                                                                                                                                         | 非图像训练冻结拒绝归入训练数据集测试，24h 同步排程归入同步调度测试                                                                                                                            |
| `test_w2_protocol_master_key_policy.py`             | `test_plugin_master_key.py`、`test_plugin_network_policy.py`、`test_plugin_protocol_identity.py`                                                                                                                                                                                                                                                                                                                                                                                     | 按主密钥、网络准入/SSRF、协议与清单校验拆分                                                                                                                                                   |
| `test_w3a_availability_and_removal.py`              | `test_plugin_availability_and_removal.py`                                                                                                                                                                                                                                                                                                                                                                                                                                            | `git mv` 重命名                                                                                                                                                                               |
| `test_w3b_trainer_auto_verify.py`                   | `test_trainer_local_discovery_and_verification.py`                                                                                                                                                                                                                                                                                                                                                                                                                                   | `git mv` 重命名，保留人工/手动入口禁用校验                                                                                                                                                    |
| `test_w4_remote_node_pairing.py`                    | `test_remote_compute_node_pairing.py`                                                                                                                                                                                                                                                                                                                                                                                                                                                | `git mv` 重命名；删除 `test_legacy_ephemeral_ssh_module_deleted`（-1）；将 `test_legacy_routes_and_ceremonies_removed` 拆为现存任务 `reauth_preflight` 422 校验与旧配对绕过路径禁用校验（+1） |
| `test_ism_dataset_scan_and_sync.py`                 | `test_dataset_scan_lease_recovery.py`、`test_dataset_sync_schedule.py`                                                                                                                                                                                                                                                                                                                                                                                                               | 过期扫描回收与同步/重试约束分治                                                                                                                                                               |
| `test_ism_deployment_and_preview_recovery.py`       | `test_model_deployment_check_lease.py`、`test_training_previews.py`                                                                                                                                                                                                                                                                                                                                                                                                                  | 部署检查租约独立成文件，预览恢复/强制释放并入 `test_training_previews.py`                                                                                                                     |
| `test_ism_identity_and_learning_checks.py`          | `test_user_lifecycle.py`、`test_invitations.py`、`test_learning_db_constraints.py`                                                                                                                                                                                                                                                                                                                                                                                                   | 账户状态、邀请互斥归入对应领域文件，学习约束独立成文件                                                                                                                                        |
| `test_ism_media_leases_and_cache.py`                | `test_media_lease_recovery.py`、`test_original_cache.py`                                                                                                                                                                                                                                                                                                                                                                                                                             | 媒体租约约束独立，过期读租约清理归入提供 `cache_world` 的 `test_original_cache.py` 并去除 `pytest_plugins`                                                                                    |
| `test_ism_training_execution_fence.py`              | `test_training_execution_lease_fence.py`                                                                                                                                                                                                                                                                                                                                                                                                                                             | `git mv` 重命名                                                                                                                                                                               |
| `test_ism_video_tracker_states.py`                  | `test_video_tracker_state_constraints.py`、`test_video_tracker_partial_review.py`、`test_video_tracker_summary.py`                                                                                                                                                                                                                                                                                                                                                                   | 执行/审核约束独立，部分审核与终态投影分别并入所属测试                                                                                                                                         |
| `test_review_fixes_e2e.py`（17 函数 / 27 参数项）   | `test_dataset_video_delivery.py`（2）、`test_site_agent_read_limits.py`（3）、`test_storage_gateway_read_budgets.py`（1）、`test_dataset_scan_nodes_and_locations.py`（1）+`test_dataset_registration.py`（1，由 `test_p2_5_and_p2_6_*` 一对多拆分 +1）、`test_dataset_multimodal_registration.py`（2）、`test_dataset_spatial_frames.py`（13）、`test_dataset_sync_schedule.py`（1）、`test_dataset_camera_calibration.py`（1）、`test_original_reference_lock_concurrency.py`（3） | 提取多文件复用的媒体构造器到 `multimodal_intake_fixtures.py`；27 个参数项全部落位并新增 1 个注册超时边界项                                                                                    |
| `test_comment_polish.py`                            | `test_annotation_comment_validation_and_access.py`                                                                                                                                                                                                                                                                                                                                                                                                                                   | `git mv` 重命名，同步更新 `test_comment_attachment_uploads.py` 导入                                                                                                                           |
| `test_system_settings_expanded.py`                  | `test_system_settings_runtime.py`                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `git mv` 重命名                                                                                                                                                                               |
| `test_multimodal_camera_schema_migration.py`        | `test_multimodal_camera_constraints_and_stats.py`                                                                                                                                                                                                                                                                                                                                                                                                                                    | `git mv` 重命名                                                                                                                                                                               |
| `test_plugin_legacy_takeover.py`                    | `test_plugin_untracked_container_takeover.py`                                                                                                                                                                                                                                                                                                                                                                                                                                        | `git mv` 重命名                                                                                                                                                                               |

### 2. 开发代号函数名与活动引用清理

- 已清理 `test_plugin_deployments.py`（`p2a/p2b`）、`test_plugin_updates.py`（`r1/r2/r5/r7`）、`test_plugin_ssh_deploy.py`（`r3/r4`）、`test_plugin_offline_bundle.py`（`r6`）、`test_inference_address_connect.py`（`r9`）、`test_trainer_trial_qualification.py`（`r10`）、`test_training_runs.py`（`d0d/bo0569`）以及全部拆分/改名文件中的开发批次前缀；保留真实领域术语 `test_annotation_slices.py` 与 `test_kitti_calibration_txt_preserves_p2_projection_translation`。
- 同步更新活动技能与未完成计划引用：`.agents/skills/yoao-online-learning/SKILL.md`、`.agents/skills/yoao-dataset-storage/SKILL.md`、`docs/plans/1797568504_runtime-governance-cleanup.md`、`docs/plans/1797590641_yoao-personal-desktop.md`。未改动任何已归档记录或历史台账。

### 3. 阶段三验证结果

- 全量收集与分片核对（`verify_phase.py phase3`）：`327` 文件 / `3,624` 参数化 nodeids（相对阶段二 `-190 / +191`，净 `+1` 来自一对多拆分 `test_p2_5_and_p2_6_*`；`-1/+1` 抵消来自 `test_remote_compute_node_pairing.py`），`tier_changes: []`，Full 4-shard `[76, 65, 86, 94]`，PR 3-shard `[117, 102, 91]`。
- 常规 PR 选集确认：`tests/test_original_reference_lock_concurrency.py` 位于常规 PR shard `2`（不在 `pr.full_only`，无需 `--include-tests`），3 项并发锁等待/超时/无锁 I/O 绑定变更拒绝用例全部通过。
- 隔离环境实跑：全部 43 个阶段三目标/受影响文件 + `tests/test_pytest_sharding.py` 通过（初跑 8 个拆分后缺导入项全部补齐并全量复跑 137/137 + 清理冗余导入后 17 个拆分文件 58/58 全部通过），`ruff check --isolated --select F811,F821` 零错误。

## 阶段四：按行为价值治理断言与文件组织

### 1. 断言与边界改写（4.1）

| 文件                                                    | 改动与验证依据                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test_ml_backend_predict_test.py`                       | 移除 `_FakeDb` 与 6 个路由内部桩，改写为真实 `httpx_client` + `sync_world` / `db_session` + `attach_managed` + `FakeModelExecutionPort`（仅替换外部推理与视频取帧边界），验证空请求形状归一化、参数/类别过滤、受控模型与图像帧号 422 拒绝、视频单帧输入及 `assert_inputs_retired` 资源回收（4/4 passed）                                |
| `test_session_service.py` → `test_open_registration.py` | 在 `test_open_registration.py` 新增 `test_existing_unverified_account_login_respects_verification_toggle`，以真实 PostgreSQL 未验证账户验证 `require_email_verification=True` 拒绝（400 + `last_login_at` 为空）与 `False` 允许登录并落库 `last_login_at`（非注册自动验证路径），实跑通过后 `git rm test_session_service.py`（-2 / +1） |
| `test_inference_readiness.py`                           | 移除中文文案 `"仅监控"` 断言，改为按真实配置分支参数化校验结构化 `key`、`status`、`remediation` 与纯 CPU 节点（-2 / +5，6/6 passed）                                                                                                                                                                                                    |
| `test_files_upload_validation.py`                       | 保留 `_infer_file_type` 参数表；将 `test_direct_upload_init_rejects_video` 改为真实 `httpx_client.post("/api/v1/files/upload-init")` 422 + `video_direct_upload_unsupported` 验证（9/9 passed）                                                                                                                                         |
| `test_filesystem_storage.py`                            | 删除仅断言 `is` 符号重导出的 `test_reexports_shared_exception_and_helpers`（-1），保留根目录映射与错误边界（4/4 passed）                                                                                                                                                                                                                |
| `test_plugin_offline_bundle.py`                         | 将 `inspect.getsource()` 搜索 `BytesIO`/`docker.sock`/`subprocess` 替换为 `test_api_export_requires_docker_capable_runner_and_streams_archive_chunks`，验证无 Runner（503）、无 Docker Runner（503 / 422）拒绝与 `iter_disk_file_chunks` 分块流式读取真实行为（passed）                                                                 |

### 2. 同行为合并（4.2）与前缀统一（4.3）

- 合并：`test_annotator_batch_rework.py` + `test_rejected_task_rework_visibility.py` → `test_batch_rework_visibility.py`；`test_user_delete_gdpr.py` + `test_users_delete_transfer.py` → `test_user_deletion.py`；`test_dataset_link_kind_match.py` 归入 `test_dataset_link.py`。其余小文件按计划保持独立。
- 改名（`git mv`）：`test_pointcloud_box3d_annotation.py` → `test_point_cloud_box3d_annotation.py`、`test_pointcloud_manifest.py` → `test_point_cloud_manifest.py`、`test_datasets_list_has_scenes.py` → `test_dataset_list_has_scenes.py`、`test_projects_pagination.py` → `test_project_pagination.py`、`test_plugins_marketplace.py` → `test_plugin_marketplace.py`、`test_annotations_import.py` → `test_annotation_import.py`、`test_neighbors_endpoint.py` → `test_task_neighbors_endpoint.py`、`test_neighbor_annotations_endpoint.py` → `test_task_neighbor_annotations_endpoint.py`。
- 同步调用方与活动引用：`test_annotation_contributor_recording.py`、`.agents/skills/yoao-backend-boundaries/references/inference-lifecycle.md`、`docs/plans/1797568504_runtime-governance-cleanup.md`、`third-party/YOAO-Docs/dev/testing.md`。

### 3. 阶段四验证结果

- 全部改写、合并、改名文件、受影响调用方与 `test_pytest_sharding.py` 均在隔离环境实跑通过。
- `verify_phase.py phase4`：`323` 文件 / `3,625` 参数化 nodeids（相对阶段三 `-4` 文件、净 `+1` nodeid），`tier_changes: []`，Full 4-shard `[79, 66, 84, 88]`，PR 3-shard `[115, 98, 93]`。

## 阶段五：自动检查与收尾

- 新增零第三方依赖守卫 `scripts/checks/check_api_test_hygiene.py` 与临时目录隔离单测 `scripts/tests/test_check_api_test_hygiene.py`。
- 接入 `.pre-commit-config.yaml`（`api-test-hygiene`，`pass_filenames: false`）与 `.github/workflows/ci.yml`（`Lint` job）。
- 实跑验收结果：
  - `python3 scripts/checks/check_api_test_hygiene.py` → `0 blocking, 0 advisory`（退出码 `0`）
  - `uv run --project apps/api pytest -q scripts/tests/test_check_api_test_hygiene.py` → `3 passed`
  - `node --test scripts/tests/plan-ci.test.mjs` → `12 passed`
  - `node scripts/checks/check-workflow-names.mjs --strict` → 全部合规
  - `verify_phase.py phase5` → `323` 文件 / `3,625` nodeids，`pr_regular: 3,144`（仅 1 项既有 skipif）、`pr_full_only: 343`、`ci_ignored: 138`，Full 4-shard `[79, 66, 84, 88]`，PR 3-shard `[115, 98, 93]`，`tier_changes: []`。
- 临时隔离环境清理：已销毁任务自建容器 `yoao-cleanup-pg`、`yoao-cleanup-redis` 与临时 `/tmp/yoao-cleanup-bin` 目录。

## 复审验收：授权隔离、预标注权限基线和故障恢复

- 全新实例单跑 `test_preannotation_result_roles.py`：3 passed。普通测试库与迁移连接指向不可用端口，授权测试仍使用自己创建的实例。受限执行角色没有 `TEMP` 权限。
- 另建无本次标识的本地 `yoao_grants_test`，用超级用户验证拒绝路径。拒绝后未创建授权角色，`PUBLIC` 仍保留原始 `TEMP` 权限；主动抛出异常后，按容器 ID 核对实例已移除。
- 合跑 `test_grant_namespace_security.py`、`test_preannotation_result_roles.py`、`test_module_data_role_boundaries.py`、`test_project_role_audit.py`、`test_labeling_class_rename_effect.py`、`test_video_tracker_input_permissions.py`、`test_mask_ai_observability.py`、`test_storage_job_progress_boundaries.py`、`test_asset_cleanup_worker.py`、`test_inference_routing_permissions.py`、`test_inference_routing_transactions.py` 和 `test_pytest_sharding.py`：48 passed，未跳过。另一个普通测试实例上的角色名及 OID 集合前后一致。
- 清理用例：租约生效时没有待删对象且拒绝提前确认。撤销确认权限后实际删除 MinIO 目标对象，数据库记录仍待处理；恢复权限、重新建立连接池和清理客户端后完成确认。原件及相邻前缀的内容未变。
- 路由用例：通过受限登录执行真实 HTTP 命令，在服务端提交后断开响应，客户端只发起一次命令和一次状态查询。调用方事务仍在进行，回滚后业务写入不可见，路由回执和唯一一次执行记录仍可读，返回的准入凭据可实际调用后端。
- 全量收集 324 个测试文件、3,628 个 nodeid；常规 PR 层 3,147 项，全量专属 343 项，CI 忽略 138 项。全量四分片文件数 `[79, 66, 85, 88]`，PR 三分片 `[116, 98, 93]`。本轮 15 个 Python 文件通过 Ruff 检查及格式检查，测试治理守卫为 0 blocking、0 advisory，工作流命名检查通过。以上为本地结果，不代替远端 CI。

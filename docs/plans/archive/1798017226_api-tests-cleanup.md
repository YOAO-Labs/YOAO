# `apps/api/tests` 清理与命名治理计划

> 状态：五个阶段与文档同步均已完成，已通过 PR #273（`fd29dd781`）合入 `dev`，远端 CI（`Lint`、`Docs`、`Scripts`、`Pytest 1–3`、`Verdict`）全绿，现已归档。

## 目标与范围

让维护者能从文件名找到业务行为，从失败用例判断哪条约束被破坏。清理一次性采集产物、退役环境和不能识别行为回归的断言。文件数、行数和 Mock 数量只作盘点，不作为删减目标。

按以下顺序交付，每一批以前一批验收通过为前提。除特别注明外，测试路径相对 `apps/api/tests/`。

1. 清理已无调用方的脚本、辅助模块、快照和配置引用。
2. 迁移仍有效的行为和权限测试，再删除 `AAP_MODULE_DATA_ROLE_ACCEPTANCE` 门控及其专属环境。
3. 按业务职责拆分和重命名测试，清理开发代号，保持 PR 覆盖。
4. 改写低质量断言，只合并验证同一业务行为的文件。
5. 固化命名和路径检查，报告疑似孤立文件。

### 非目标

- 不改生产行为、数据库授权策略、迁移或 `conftest.py` 的事务回滚模型。
- 不整体拆分 `test_plugin_updates.py`、`test_gpu_arbiter_proof_recovery.py`、`test_plugin_deployments.py`、`test_plugin_ssh_deploy.py`。范围内的函数改名、断言治理仍执行。
- 不改变 CI 对 `test_gpu_membership_activation.py`、`test_gpu_backend_fence.py`、`test_gpu_rollout_control.py`、`test_gpu_plugin_admission_native.py`、`test_gpu_arbiter_proof_recovery.py` 的忽略策略，也不据此删除 GPU 专用环境变量。

## 当前状态

- 静态盘点基线：`dd0a108a2`，分支 `test/test-cleanup`。原盘点记录 383 个 Python 文件，其中 327 个 `test_*.py`、54 个辅助模块，另有 22 个非 Python 文件。原统计的 2,445 个测试定义不能代替 pytest 收集结果。
- 已完成：候选文件盘点、关键行为抽查、调用方与 CI 选测规则审阅。尚未验证候选用例是否都有等价覆盖。
- 执行记录：[api-tests-cleanup-run-ledger.md](../evidence/1798017226_api-tests-cleanup/api-tests-cleanup-run-ledger.md)。当前进度：阶段一与阶段二已完成（`320` 文件 / `3,623` nodeid，`AAP_MODULE_DATA_ROLE_ACCEPTANCE` 残留归零，`skipif` 标记由 `55` 降至 `1`；远程 CI JUnit 待推送后复核），正在执行阶段三。

## 各阶段共同验收

- [ ] **先记录基线。** 保存实际起点提交、受影响文件的 `pytest --collect-only -q` 输出和原有执行层级。区分常规 PR、仅全量、显式忽略和条件跳过。参数化用例按完整 nodeid 记录，不能只数函数。
- [ ] **逐项说明去向。** 在执行记录中列出旧 nodeid、风险或可观察结果、处置、目标 nodeid 或删除依据、迁移前后层级、验证结果。批量纯改名可按规则生成映射；拆分、合并和参数变化逐项核对。辅助文件记录入口和引用证据。
- [ ] **先证明再删。** 只允许删除已退役的行为、已有同风险替代的用例或只检查实现且无独立行为断言的用例。前者给出退役依据；替代用例须先运行通过；混合用例先迁移有效断言。跳过、文件小、依赖 Mock、名称含 `legacy` 均不能单独作为删除依据。
- [ ] **核对实际执行。** 每批运行目标文件和受影响调用方，记录 passed、failed、skipped、deselected。未执行不能记为通过。对比迁移前后收集清单，排除重名覆盖、参数丢失、模块级标记或 fixture 改变造成的漏测。
- [ ] **核对 CI 层级。** 复用 `pytest_sharding.py` 按 CI 实际忽略项检查 PR 3 片和全量 4 片。先不传 `--include-tests` 验证日常覆盖，再验证变更文件回拉。原本常规 PR 执行的场景不得降为 `pr.full_only`、忽略或跳过。每个应执行项在相应层级只出现一次。
- [ ] **检查改动。** 运行 `git diff --check`。证据不足时保留原用例，记录具体缺口，不将该项标为完成。

本地从仓库根目录按[工作树隔离规则](../../../.agents/skills/yoao-runtime/references/worktree-isolation.md)确认测试资源。以下为收集和分片验证示例；各批在同一入口下指定对应文件，测试报告不记录凭据。

```sh
pnpm dev:worktree -- doctor --mode test
pnpm dev:worktree -- exec --mode test -- sh -c 'cd apps/api && .venv/bin/python -m pytest --collect-only -q'
pnpm dev:worktree -- exec --mode test -- sh -c 'cd apps/api && .venv/bin/python -m pytest -q -ra tests/test_pytest_sharding.py'
```

## 阶段一：清理一次性采集产物和无调用方的辅助文件

- [x] 从 pytest 入口、fixture、脚本、CI 和应用调用方核对导入、动态加载、子进程命令与文件路径。以下是候选清单，不按预计删除数量验收。

### 1.1 删除 3 个一次性抽取前快照采集脚本（2,835 行）

三个文件均硬编码历史 `_BASE_COMMIT` 与已删除目录（`apps/identity`、`apps/workspace`），依赖双环境变量跳过，常规与 CI 均不执行：

- `apps/api/tests/test_workspace_directory_reads_legacy.py`（798 行）
- `apps/api/tests/test_labeling_class_usage_reads_legacy.py`（976 行）
- `apps/api/tests/test_project_class_rename_legacy.py`（1,061 行）

### 1.2 删除 14 个传递不可达的辅助模块（5,263 行）

在 `apps/api/tests/`、`scripts/`、`.github/`、`apps/api/app/` 与 `apps/api/scripts/` 中复核传递引用。只被同批退役文件使用的辅助模块随调用方一起删除：

- `apps/api/tests/identity_e2e_support.py`（578 行）
- `apps/api/tests/inference_health_observation_helpers.py`（156 行）
- `apps/api/tests/saved_io_live.py`（243 行）
- `apps/api/tests/m2b_business_stack.py`（606 行）
- `apps/api/tests/seed_router_scenarios.py`（531 行）
- `apps/api/tests/seed_owned_scenarios.py`（617 行）
- `apps/api/tests/seed_owner_support.py`（420 行）
- `apps/api/tests/workspace_configuration_helpers.py`（245 行）
- `apps/api/tests/inference_backend_probe_helpers.py`（72 行）
- `apps/api/tests/notifications_publisher_acceptance_helpers.py`（825 行）
- `apps/api/tests/fixtures/training_executor_handoff_peer.py`（498 行）
- `apps/api/tests/seed_attachment_support.py`（186 行）
- `apps/api/tests/inference_pipeline_owner_helpers.py`（173 行）
- `apps/api/tests/workspace_owner_transfer_helpers.py`（113 行）

### 1.3 删除 14 项遗留 fixture 与孤立 peer（5.02 MB）并修剪依赖

- 删除 `apps/api/tests/fixtures/` 下全部 13 个 `*_legacy*` 目录和 JSON 文件：
  - `inference_registry_legacy/`（1.5 MB）
  - `inference_pool_lifecycle_legacy/`（1.3 MB）
  - `named_pipeline_legacy/`（1.1 MB）
  - `project_class_rename_legacy/`（268 KB）
  - `workspace_access_reads_legacy/`（176 KB）
  - `workspace_template_queries_legacy/`（168 KB）
  - `workspace_project_queries_legacy/`（164 KB）
  - `workspace_directory_reads_legacy/`（156 KB）
  - `labeling_class_usage_reads_legacy/`（124 KB）
  - `inference_registry_ingress_legacy/`（112 KB）
  - `workspace_actor_scope_legacy.json`（72 KB）
  - `inference_health_legacy/`（64 KB）
  - `workspace_configuration_legacy/`（48 KB）
- 删除孤立脚本 `apps/api/tests/fixtures/workspace_project_authority_peer.mjs`（4 KB）。
- 删除 `labeling_class_query_helpers.py` 内依赖采集脚本和 `samples.json` 的无调用方逻辑。保留阶段二仍在使用的数据库校验，不能只移除导入。
- 清理 `.github/docs-impact-map.json` 中已不存在的 `test_compat_facades.py`、`test_domain_package_architecture.py`、`test_video_workbench.py` 路径，以及 `.prettierignore` 中已失效的 API 测试快照规则。不要删除其他应用仍在使用的规则。

### 阶段一验收

- [x] 全量收集无错误。与基线相比，只少了有退役依据的采集项；没有可执行用例失去依赖。
- [x] 运行 `node scripts/checks/check-doc-impact.mjs`，另核对配置中的具体文件路径和快照目录。JSON 能解析不代表路径存在。

## 阶段二：退役旧验收环境，保留行为和权限验证

依赖阶段一。先打通独立的 PostgreSQL 验证，再迁移场景，最后删除旧文件和辅助模块。退役的是 `scripts/verify_module_data_boundary.py` 及其资源供应方式，不能由此推断业务约束已消失。

### 2.1 先替换授权测试的执行环境

- [x] `test_grant_namespace_security.py` 保留全部 9 个授权安全测试。`test_project_role_audit.py` 和 `identity_role_audit_helpers.py` 保留角色审计与 CLI 验证。先解除对 `test_asset_storage_cleanup_runtime._verify_postgres`、`workspace_consumer_test_support._grants` 的依赖。
- [x] 复用 `conftest.py` 的测试库校验和 `grant_script.py` 的 SQL 加载逻辑。将两处 `docker exec` 调用改为用本地 `psql` 显式连接已校验的目标，不再读取 `AAP_MODULE_DATA_PG_CONTAINER_ID` 或依赖旧容器标签。保留 SQL 失败退出和权限错误码检查。
- [x] 为授权测试单独创建一次性 PostgreSQL 实例。只使用本次容器的回环端口和随机凭据，先用本机 `psql` 核对实例随机标识、库名和登录身份，再迁移和授权。测试引擎复用同一连接目标，不接受环境变量指定的外部库。`_test` 后缀不是归属证明。
- [x] 角色是 PostgreSQL 实例级资源。使用本次运行独有的角色和对象，失败也要清理；涉及固定角色或全局授权变更的用例使用独占的一次性实例。验证授权前后的允许与拒绝行为，确认清理未影响其他角色。
- [x] CI `Pytest` job 与本地使用同一独占实例入口和本机 `psql`。初始化时撤销 `PUBLIC` 的数据库 `CREATE`、`TEMPORARY` 和 `public` schema `CREATE`，预标注授权测试可在新实例中单独执行。`test_project_role_audit.py` 保留现有 CI 忽略，在独占实例中单独验收。

### 2.2 逐项处理 11 个整文件跳过的测试

以下是必须核对的风险和迁移方向。按共同验收规则处理每个用例，先让保留的行为脱离旧环境，再删除旧模块。没有替代证据的业务场景不得随旧文件删除。

- [x] `test_video_execution_summary.py` → `test_video_tracker_summary.py`。验证并发重投只产生一条摘要、终态进度不重置、身份冲突被拒绝、旧 Worker 失败不覆盖接替者。普通 `db_session` 场景不再依赖角色门控。
- [x] `test_workspace_project_query_transfer_phases.py` → `test_project_transfer.py`。保留提交前解码失败不提交、不留回执，以及提交后重读遇到改名、删除和极端时间值的分支。
- [x] `test_inference_health_data_binding.py` → `test_inference_health_transactions.py`。保留独立会话可见性、flush 时机、两种 autoflush 模式、调用方后续修改与 SAVEPOINT 回滚。优先断言实际数据，不固定内部缓存结构。
- [x] `test_module_data_roles.py` 按追加写入、资产清理、图像 Worker 和输入运行时归类。分别核对最小权限、回执重放、事务回滚和临时表隔离，不用 SQL 文本匹配代替执行结果。
- [x] `test_asset_storage_cleanup_runtime.py` 的租约保护、拒绝提前确认、删除后确认失败及重启恢复迁入 `test_asset_cleanup_worker.py`，使用独占 MinIO 核对目标、原件和相邻前缀。`test_assets_catalog_runtime.py` 核对冻结回执重放。仅淘汰旧容器编排专属逻辑。
- [x] `test_inference_routing_owner_integration.py` 的受限登录能力迁入 `test_inference_routing_permissions.py`；真实 HTTP 路由、调用方事务隔离和丢失确认后按回执恢复迁入 `test_inference_routing_transactions.py`。`test_labeling_class_rename_effect.py` 核对跨模块改名权限、效果范围与空参数拒绝。
- [x] `test_task_creation_handoff.py` 核对进程重启、操作人失效、解绑重绑和部分提交后取消的行为。普通成功路径不能替代故障恢复场景。
- [x] `test_video_tracker_input_roles.py`、`test_video_tracker_input_retention_roles.py` 核对控制端、Worker、私有表、跨模块读取及保留事实的权限边界。仍有效的授权约束迁入受限角色测试。

### 2.3 清理局部门控，并核对实际调用方

- [x] `test_preannotation_result_roles.py` 保留真实权限验证。用现行授权脚本给隔离角色授权，检查预期的 17 个函数可执行、无额外执行能力、不可直读写私有表或列。运行通过后再精简重复的 SQL 正则和报错文案断言。
- [x] `test_mask_ai_observability.py` 保留 API 受限身份读取当前 tracker 和接受记录的验证；`test_storage_job_progress_boundaries.py` 保留无私表读写权仍能记录进度的验证。只移除旧角色供应方式。
- [x] `test_project_transfer.py` 核对所有权转移与角色降级并发时的锁顺序和最终归属，不能用单请求成功替代。移除旧双门控前先运行等价并发场景。
- [x] `test_project_orphan_cleanup_transactions.py` 删除 `_drop_cleanup_world` 中的旧环境分支，确保普通事务清理和失败回滚仍有效。
- [x] `training_consumer_fixtures.py` 核对 `learning_consumer` 的调用方，无引用则整体移除。保留仍被训练、预览、远程通道和已训练模型使用的 `mock_legacy_transport`。

### 2.4 最后回收旧环境依赖

确认没有活调用方后删除以下候选文件及 `conftest.py` 中的 `native_signer` fixture：

- `asset_cleanup_compose_support.py`、`asset_cleanup_native_support.py`、`fixtures/task_creation_executor_peer.py`、`native_signer_support.py`
- `identity_role_test_support.py`、`labeling_class_query_helpers.py`、`workspace_consumer_test_support.py`、`workspace_project_query_helpers.py`

### 阶段二验收

- [x] `rg 'AAP_MODULE_DATA_ROLE_ACCEPTANCE|AAP_MODULE_DATA_PG_CONTAINER_ID' apps/api/tests` 无残留。全量收集无错误，分片测试通过。
- [x] 运行所有迁移目标、5 个局部清理文件及受影响调用方，包括复用 `_login` 的 `test_prediction_commit_boundary.py`。每个旧节点有处置记录。
- [x] 9 个授权测试、角色审计文件、预标注权限测试均在获准环境实际通过，无非预期跳过。验证不匹配目标在写入前失败、受限身份越权被拒绝、异常退出后资源已清理。
- [ ] 根据 CI 的 JUnit 核对授权测试确实执行，单列本地角色审计结果。没有远程结果时不得把本地收集成功写成 CI 通过。

## 阶段三：按业务职责拆分与重命名

依赖阶段二。名称使用 `test_<domain>_<capability>.py`，已有清晰领域名的文件优先复用。职责以被测行为及其失败原因划分，不按开发批次、共用 fixture 或同属一个大模块归组。

### 3.1 数据集接入与播放

- [x] `test_slice1_scan_nodes_and_connection_location.py` → `test_dataset_scan_nodes_and_locations.py`。扫描节点资格、心跳队列、在线状态与连接位置发现。
- [x] `test_slice2a_modality_formats_and_budgets.py` → `test_dataset_modality_inspectors.py`。格式与内容检查留在此处，Agent 扩展读取协商、网关单文件预算分别归入 `test_site_agent_read_limits.py`、`test_storage_gateway_read_budgets.py`。注册续租和失去租约后取消归入 `test_dataset_registration.py`。
- [x] `test_slice2b_multimodal_registration.py` → `test_dataset_multimodal_registration.py`。保留引用与托管两种接入方式。
- [x] 拆分 `test_slice2c_2d_video_spatial_and_playback.py`。帧布局与增量场景归入 `test_dataset_spatial_frames.py`，视频交付与播放身份归入 `test_dataset_video_delivery.py`，项目关联和相机链接权限归入 `test_dataset_camera_link_access.py`。
- [x] 拆分 `test_slice2e_2f_downstream_and_sync_handoff.py`。非图像项目冻结拒绝归入 `test_training_datasets.py`，首次接入后 24 小时同步的幂等与冲突归入 `test_dataset_sync_schedule.py`。

### 3.2 插件、训练器与远端节点

- [x] `test_w2_protocol_master_key_policy.py` 中主密钥初始化和身份隔离归入 `test_plugin_master_key.py`，网络准入与 SSRF 边界归入 `test_plugin_network_policy.py`，协议与清单校验归入 `test_plugin_protocol_identity.py`。
- [x] `test_w3a_availability_and_removal.py` → `test_plugin_availability_and_removal.py`。
- [x] `test_w3b_trainer_auto_verify.py` → `test_trainer_local_discovery_and_verification.py`。人工注册、手动资格验证入口若仍受禁用契约约束，保留相应 HTTP 拒绝验证；否则记录退役依据后删除。
- [x] `test_w4_remote_node_pairing.py` → `test_remote_compute_node_pairing.py`。删除只验证旧 Python 模块无法导入的 `test_legacy_ephemeral_ssh_module_deleted`。拆开 `test_legacy_routes_and_ceremonies_removed`，保留现存任务接口拒绝 `reauth_preflight` 的 422 行为。其余旧路径分别核对是否仍需防止绕过配对，不能整段当作墓碑删除。

### 3.3 状态约束与租约恢复

- [x] `test_ism_dataset_scan_and_sync.py` 中过期扫描回收归入 `test_dataset_scan_lease_recovery.py`，注册重试和同步状态归入 `test_dataset_sync_schedule.py`，相关表的非法状态约束按所属行为保留。
- [x] `test_ism_deployment_and_preview_recovery.py` 中部署检查租约、接管和 `last_ready` 隔离归入 `test_model_deployment_check_lease.py`，预览丢失、恢复与强制释放归入 `test_training_previews.py`。
- [x] `test_ism_identity_and_learning_checks.py` 中账户状态归入 `test_user_lifecycle.py`，邀请互斥归入 `test_invitations.py`，学习研究、策略与触发器约束归入 `test_learning_db_constraints.py`。
- [x] `test_ism_media_leases_and_cache.py` 中媒体租约回收与状态约束归入 `test_media_lease_recovery.py`。过期读租约不应阻止缓存清理的用例归入提供 `cache_world` 的 `test_original_cache.py`，移除原文件对该模块的 `pytest_plugins` 注册及辅助函数导入。
- [x] `test_ism_training_execution_fence.py` → `test_training_execution_lease_fence.py`。
- [x] `test_ism_video_tracker_states.py` 中执行与审核状态约束归入 `test_video_tracker_state_constraints.py`，部分审核归入 `test_video_tracker_partial_review.py`，终态投影归入阶段二的 `test_video_tracker_summary.py`。

### 3.4 拆分 `test_review_fixes_e2e.py`

原文件有 17 个函数，按现有参数表静态展开为 27 个测试项。以下按原函数名分配，每个函数只列一次。括号内为多组参数的预期项数，执行时以实际收集清单为准。共享媒体构造器仅在多文件确实复用时提取。

- `test_dataset_video_delivery.py`
  - `test_p1_1_video_outbox_consumer_and_schema2_media_producer_e2e`
  - `test_live_e2e_video_snapshot_release_slot_allows_concurrent_playback_leases`
- `test_site_agent_read_limits.py`
  - `test_p1_3_site_agent_extended_reads_runner_and_center_acceptance_e2e`
  - `test_live_e2e_agent_default_center_limits_negotiates_extended_reads`（2 项）
- `test_storage_gateway_read_budgets.py`
  - `test_p1_9_gateway_per_file_multimodal_budget_and_p1_2_split_role_isolation`
- `test_dataset_scan_nodes_and_locations.py`
  - `test_p2_5_and_p2_6_heartbeat_consumed_queues_and_registration_timeout`。队列资格留在此处，注册超时断言归入 `test_dataset_registration.py`，在映射中记录一对多拆分。
- `test_dataset_multimodal_registration.py`
  - `test_p1_4_reference_snapshot_derives_modality_for_video_and_point_cloud`
  - `test_p1_5b_and_p2_3_bin_layout_and_source_create_idempotency`
- `test_dataset_spatial_frames.py`
  - `test_spatial_auto_confirmation_requires_whole_new_frames`（9 项）
  - `test_p1_6_multisequence_initial_and_round2_incremental_scenes_and_tasks`（2 项）
  - `test_group_frames_allows_retained_revisions_and_rejects_distinct_duplicate_files`
  - `test_sync_incremental_spatial_tasks_succeeds_when_source_owner_does_not_manage_linked_project`
- `test_dataset_sync_schedule.py`
  - `test_p1_7_confirm_then_finish_enables_24h_sync_with_real_scan_anchor`
- `test_dataset_camera_calibration.py`
  - `test_kitti_calibration_txt_preserves_p2_projection_translation`
- `test_original_reference_lock_concurrency.py`
  - `test_concurrent_reference_lock_guard_does_not_block_original_identity`
  - `test_original_binary_waits_for_short_task_for_update_and_times_out_when_stalled`
  - `test_reference_task_guard_phase3_rejects_binding_change_during_lock_free_io`

最后三项必须留在常规 PR 层。`test_original_binary.py` 列于 `ci-shard-plan.json` 的 `pr.full_only`，不得作为这三项的迁移目标。

### 3.5 清理误导名称、函数编号和引用

- [x] `test_comment_polish.py` → `test_annotation_comment_validation_and_access.py`；`test_system_settings_expanded.py` → `test_system_settings_runtime.py`。
- [x] `test_multimodal_camera_schema_migration.py` → `test_multimodal_camera_constraints_and_stats.py`，覆盖几何约束、唯一索引、统计与空间质量隔离。`test_plugin_legacy_takeover.py` → `test_plugin_untracked_container_takeover.py`。
- [x] 清理以上文件的 `slice*`、`w*`、`ism*`、`p1_*`、`p2_*` 等开发代号。同步检查 `test_plugin_deployments.py` 的 `p2a/p2b`、`test_plugin_updates.py` 的 `r1/r2/r5/r7`、`test_plugin_ssh_deploy.py` 的 `r3/r4`、`test_plugin_offline_bundle.py` 的 `r6`、`test_inference_address_connect.py` 的 `r9`、`test_trainer_trial_qualification.py` 的 `r10`、`test_training_runs.py` 的 `d0d`，以及嵌套编号。函数名改为触发条件和预期行为，删除失效的切片说明。
- [x] 保留真实业务术语，例如标注切割 `test_annotation_slices.py`、S3、KITTI 的 P2 投影矩阵和有业务含义的处理阶段。不要全局替换 `slice`、`p2`、`phase` 或 `legacy`。
- [x] 每次改名同步迁移导入、fixture、命令、CI、`.agents/skills/` 和仍待执行的计划引用。重点检查 `test_comment_attachment_uploads.py` 对评论构造器的导入，以及阶段四 `test_annotation_contributor_recording.py` 对导入测试辅助函数的依赖。已归档的执行记录和历史证据不改写。

### 阶段三验收

- [x] 运行所有迁移目标、受影响调用方和分片测试。按旧 nodeid 逐项核对，17 个函数的全部参数场景均有去向。新增拆分项单列，不以新旧总数相等代替核对。
- [x] 在不回拉变更文件的常规 PR 选集中确认三项原件并发测试及其他原有 PR 场景均被选中。验证锁等待、超时以及无锁 I/O 期间绑定变化的拒绝行为。
- [x] 活跃入口不再引用旧文件名或旧 nodeid。每个目标文件可从名称判断业务职责，不需要先查开发计划。

## 阶段四：按行为价值治理断言与文件组织

依赖阶段三。检查整个 `apps/api/tests/`，下列文件是已知重点，不是质量审查的白名单。

### 4.1 先判定质量，再处理候选

- [x] 盘点读取源码、匹配 SQL 或文案、仅检查符号重导出、只验证内部调用顺序或次数、批量替换被测模块内部实现、仅证明旧入口不存在的测试。逐项判断：行为出错时能否失败？仅改内部实现时能否继续通过？
- [x] 保留权限拒绝、异常回滚、并发、幂等、持久化状态、外部系统收到的请求和对外承诺的稳定值。外部边界替身与纯函数表驱动测试可保留，不为减少 Mock 数量强制改成数据库测试。
- [x] `test_ml_backend_predict_test.py` 与 `test_prediction_inputs.py`、`test_managed_prediction_requests.py` 对照。通过真实 HTTP 和数据库验证空请求与形状归一化、模型参数和类别过滤、受控模型与图像帧号拒绝、视频单帧输入及资源释放。仅替代外部推理等边界，不保留 `_FakeDb` 与整组内部函数桩。
- [x] `test_session_service.py` 对照 `test_open_registration.py`。分别验证已有未验证账户在开关启用时被拒绝、关闭时可登录并更新登录时间。注册时自动验证的账户不能替代后一场景。迁移通过后删除重复 Mock 用例。
- [x] `test_inference_readiness.py` 使用结构化 `key`、`status` 和实际配置分支区分仅观察与强制执行，不依赖中文文案。`test_files_upload_validation.py` 通过 HTTP 验证 `POST /api/v1/files/upload-init` 返回 422 和 `video_direct_upload_unsupported`，保留文件类型识别参数表。
- [x] `test_filesystem_storage.py` 删除仅检查符号 `is` 重导出的断言，保留根目录配置映射与错误边界。`test_plugin_offline_bundle.py` 将 `inspect.getsource()` 搜索 `BytesIO`、`docker.sock`、`subprocess` 的断言改为验证流式处理和无 Docker 权限时的真实行为；确属静态依赖限制的，交由现有架构规则检查。
- [x] 复核阶段二的 SQL 文本断言及阶段三的旧路由断言。不能以移除脆弱断言为由撤掉权限、禁用操作或资源边界的验证。

### 4.2 只合并同一业务行为

- [x] `test_annotator_batch_rework.py` 与 `test_rejected_task_rework_visibility.py` 合并到 `test_batch_rework_visibility.py`，保留整批审核期间单任务退回和继续处理的不同路径。
- [x] `test_user_delete_gdpr.py` 与 `test_users_delete_transfer.py` 归入 `test_user_deletion.py`，保留删除权限、禁止自删、软删除、审计生成和历史信息脱敏。`test_dataset_link_kind_match.py` 的类型匹配归入 `test_dataset_link.py`。
- [x] 其余小文件默认独立。特别保留 `test_task_lock_dedup.py` 与 `test_task_lock.py` 的多行冲突恢复和状态流转边界；两者的 `_seed_project_and_task` 签名和返回值不同。评论分页不并入评论校验；批量属性更新、属性审计和预测接受覆盖不互相合并。
- [x] 不因用例少而合并注册状态与系统设置、导出元数据与媒体包、看板统计与 CSV 导出、任务过滤与排序、用户分组权限与账户生命周期、项目统计与成员绩效。合并前核对同名函数、模块级标记和自动 fixture 的作用域。

### 4.3 统一同域前缀与拼写

- [x] `test_pointcloud_box3d_annotation.py` → `test_point_cloud_box3d_annotation.py`；`test_pointcloud_manifest.py` → `test_point_cloud_manifest.py`。
- [x] `test_datasets_list_has_scenes.py` → `test_dataset_list_has_scenes.py`；`test_projects_pagination.py` → `test_project_pagination.py`。
- [x] `test_plugins_marketplace.py` → `test_plugin_marketplace.py`；`test_annotations_import.py` → `test_annotation_import.py`。
- [x] `test_neighbors_endpoint.py` → `test_task_neighbors_endpoint.py`；`test_neighbor_annotations_endpoint.py` → `test_task_neighbor_annotations_endpoint.py`。保留两个端点的实际语义。

### 阶段四验收

- [x] 运行改写、合并、改名后的文件及其调用方。每项删除都有可核对的依据，保留的失败路径有独立预期。没有因同名覆盖或测试层级变化而静默丢失的场景。
- [x] 核对活动引用，包括 `.agents/skills/yoao-backend-boundaries/references/inference-lifecycle.md`、`.agents/skills/yoao-dataset-storage/SKILL.md` 与 `.agents/skills/yoao-online-learning/SKILL.md`。不为消除历史搜索结果修改旧报告。

## 阶段五：自动检查命名与配置，报告疑似孤立文件

依赖前四阶段。新增无第三方依赖的 `scripts/checks/check_api_test_hygiene.py` 和对应的 `scripts/tests/test_check_api_test_hygiene.py`。自动检查只阻断可以确定的错误。

### 5.1 检查规则

- [x] **命名违规阻断。** 检查 `test_*.py` 的文件主名及 Python AST 中同步、异步和类内测试方法的名称。拒绝明确的开发前缀，如 `slice2a_`、`w3b_`、`ism_`、`ism09_`、`m2b_`、`phase2_`、`wave3_`、`pr5_`、`p2a_`、`r9_`、`d0d_`，以及 `review_fixes`、`_polish`、`_expanded` 等无业务信息的文件名。错误指出文件、行号或符号，建议改为领域和行为。不能笼统禁止数字、`legacy` 或业务术语。
- [x] **确定失效的配置路径阻断。** 校验 `ci-shard-plan.json` 的两层分片与 `pr.full_only`、`scripts/ci/plan-ci.mjs`、`.github/workflows/ci.yml` 和 `test_pytest_sharding.py` 的忽略项、`.github/docs-impact-map.json` 的具体测试路径。区分相对 `apps/api/` 的 `tests/...` 和仓库根路径。识别目录和 glob，不把通配符当作文件名；`.prettierignore` 中已无目标的 API 快照规则列入报告。
- [x] **孤立文件只报告。** 从 pytest、`conftest.py`、脚本和 CI 入口追踪传递引用，列出疑似孤立的辅助模块和 fixture。排除包标记、配置、缓存与生成物。动态加载、路径拼接和独立进程入口需人工复核。仅有孤立提示时退出码为 0，不自动删除、不阻断提交。

### 5.2 接入与验收

- [x] 在 `.pre-commit-config.yaml` 新增本地 `api-test-hygiene` hook，`pass_filenames: false`。覆盖测试、守卫及其单测、上述配置文件和 `.prettierignore`。确保仅删除或改名的变更也由 CI 全量检查。
- [x] 在 `.github/workflows/ci.yml` 的 `Lint` job 执行 `python3 scripts/checks/check_api_test_hygiene.py`。验证本地与 CI 使用同一规则。
- [x] 单测使用独立临时目录。负例覆盖 `test_slice2a_example.py`、`test_p2a_example`、类内异步 `test_r9_example`、失效分片及忽略路径。正例覆盖 `test_annotation_slices.py`、S3、KITTI P2、正常 glob、跨模块间接引用。分别验证确定违规返回非零、仅疑似孤立时报告但成功退出。
- [x] 运行守卫、`uv run --project apps/api pytest scripts/tests/test_check_api_test_hygiene.py`、`node --test scripts/tests/plan-ci.test.mjs` 和 `node scripts/checks/check-workflow-names.mjs --strict`。完成全量收集、分片检查和最终迁移清单核对，逐项处理未解释的差异。

## 文档与收尾

- [x] 在 `YOAO-Labs/YOAO-Docs` 的 `dev/testing` 同步命名、删除判据、守卫行为及隔离验证方式。纯测试整理无用户可见变化，不修改 `CHANGELOG.md`。
- [x] 依照[计划归档规范](../README.md)补充 `## Outcome`，列出落地提交、正式文档路径、覆盖变化、未解决项和执行记录链接。区分本地实际通过、条件跳过和远程 CI 结果。文件数与行数只作附录，不能替代行为验收。
- [x] 合入并确认不再约束后续工作后归档，同步更新指向本计划的链接。

## Outcome

- **落地提交**：`fd29dd781`（PR #273，基于 `dd0a108a2` 分支 `test/test-cleanup` 合入 `dev`）。
- **Release milestone**：Not yet determined（纯测试与 CI 守卫治理，无独立发版要求）。
- **正式文档与台账**：
  - 执行记录与全量处置台账：[api-tests-cleanup-run-ledger.md](../evidence/1798017226_api-tests-cleanup/api-tests-cleanup-run-ledger.md)
  - 开发者测试文档：`third-party/YOAO-Docs/dev/testing.md`（同步了命名约定、清理判据、本机 `psql` 隔离授权验收、`test_project_pagination.py` 引用以及 `check_api_test_hygiene.py` 门禁说明；纯测试整理未修改 `CHANGELOG.md`）。
  - 活动技能与未完成计划同步：`.agents/skills/yoao-backend-boundaries/references/inference-lifecycle.md`、`.agents/skills/yoao-dataset-storage/SKILL.md`、`.agents/skills/yoao-online-learning/SKILL.md`、`docs/plans/1797568504_runtime-governance-cleanup.md`、`docs/plans/1797590641_yoao-personal-desktop.md`。
- **覆盖变化与分层核对**：
  - 退役 3 个一次性历史采集测试、10 个已退役多服务/环境变量门控测试、22 个不可达辅助模块及 13 组旧 fixtures；将 5 个局部清理文件与 13 个目标文件中的真实行为与权限边界全部迁移至隔离数据库/真实 HTTP。
  - `pr_regular` 层带 `skip`/`skipif` 标记的测试项由基线 `55` 降至 `1`（0 项因缺失旧环境变量而静默跳过）。
  - 3 项原件引用并发锁测试（`test_original_reference_lock_concurrency.py`）保留在常规 PR 3 分片中（不在 `pr.full_only`），全量 4 分片与 PR 3 分片无遗漏、无重复，`tier_changes: []`。
  - 全部 dev 切片/批次文件名与函数名已清理为领域+行为命名，并新增无第三方依赖守卫 `scripts/checks/check_api_test_hygiene.py`（当前 `0 blocking, 0 advisory`），接入 `.pre-commit-config.yaml` 与 `.github/workflows/ci.yml` `Lint` job。
- **验证结果区分**：
  - **本地隔离实跑通过**：全部阶段二迁移/授权/角色审计用例、阶段三 43 个改名/拆分/受影响文件、阶段四改写/合并/改名文件及调用方、`test_pytest_sharding.py`（6 passed）、`check_api_test_hygiene.py`（0 blocking, 0 advisory）、`test_check_api_test_hygiene.py`（3 passed）、`plan-ci.test.mjs`（12 passed）、`check-workflow-names.mjs --strict` 与 `git diff --check`。临时隔离容器（`yoao-cleanup-pg`、`yoao-cleanup-redis`）与 `/tmp/yoao-cleanup-bin` 已在验收后销毁。
  - **条件跳过**：常规 PR 层仅余 1 个既有的非本次引入的条件跳过项；CI 忽略列表维持 5 个 `test_gpu_*` 与 1 个需要 `CREATEROLE` 的 `test_project_role_audit.py`（本地已在隔离 `CREATEROLE` 库实跑 4/4 通过）。
  - **远端 CI 结果**：PR #273（`fd29dd781`）在 GitHub Actions 的 `Lint`、`Docs`、`Scripts`、`Pytest 1`、`Pytest 2`、`Pytest 3`、`Verdict` 等检查全部 `SUCCESS` 并已合入 `dev`（按 PR Checks 结论归档，未另行下载 JUnit XML 逐项复查授权测试条目）。
- **附录（文件与用例数变化，不替代行为验收）**：基线 `327` 测试文件 / `3,636` 参数化 nodeids（`pr_regular`: `3,155`、`pr_full_only`: `343`、`ci_ignored`: `138`）→ 复审后 `324` 测试文件 / `3,628` 参数化 nodeids（`pr_regular`: `3,147`、`pr_full_only`: `343`、`ci_ignored`: `138`；Full 4-shard `[79, 66, 85, 88]`，PR 3-shard `[116, 98, 93]`）。

# M4 运行证据台账（存量迁移、离线源码交付与旧 Release 交付链删除）

- Plan: [1798455999_uv-source-direct-install-and-hooks.md](../../1798455999_uv-source-direct-install-and-hooks.md)
- Date: 2026-12-28
- Environment: 本机 Linux x86_64（主仓 `ai-annotation-platform/dev`、`YOAO-Plugins`、`Plugin-SDK`、`YOAO-Docs`）

> 范围更正：以下是首次实现时的历史记录，不是切换许可。原迁移测试只验证回执修改，未验证候选部署、项目切流或进程恢复。原离线演练直接调用辅助函数，未通过平台受管安装入口。M3 的本机服务探活没有完成平台激活。不得用这些记录证明正式 SDK、配对 SSH 真机、冷缓存项目推理或存量迁移已通过。

## 1. 首次实现记录

1. **存量旧包实例盘点、备份、逐实例迁移与恢复工具**：
   - 新增 [migrate_uv_plugin_instances.py](../../../../scripts/ops/migrate_uv_plugin_instances.py)（`inventory` / `migrate` / `restore`）：盘点本机/远端 `receipt.json` 与排队旧包作业，拒绝从 `package_sha256`、版本号或浮动分支头猜测 `commit_sha`，仅在存在确切源码证据或管理员显式授权映射时迁移；迁移前执行 SHA-256 校验备份，失败自动原样恢复且不删除未迁移目录，重复迁移幂等跳过；存在任何未迁移旧实例或旧包作业时阻断最终切换（`cutover_ready=False`）。
2. **离线源码快照导出与断网导入**：
   - 更新 [plugin_offline_bundle.py](../../../../apps/api/app/services/plugin_offline_bundle.py) 与 [plugin_bundle_exporter.py](../../../../scripts/ops/plugin_bundle_exporter.py)：离线导出按 `TargetMachineSpec` 投影多目标 `runtime_targets`，在 `bundle-manifest.json` 写入 `source_tree_sha256`、`selected_extras`、`python_requirement`、`system_dependencies` 与 `source_origin`。
   - 新增 `verify_and_extract_offline_uv_source_bundle()`：先通过 `verify_offline_bundle_tar_gz_path()` 完成全量 `SHA256SUMS` 与敏感信息扫描，再安全解包 `package/` 与 `wheels/`，复核 `source_tree_sha256` 与 `uv.lock` 新鲜度后输出 `local_source` 与 `offline=True` 交由同一安装流程离线执行。
3. **删除旧 Release `uv` 预构建包交付链**：
   - 后端 [admin_plugin_deployments.py](../../../../apps/api/app/api/v1/admin_plugin_deployments.py)、[plugin_deploy_operations.py](../../../../apps/api/app/services/plugin_deploy_operations.py)、[plugin_image_resolver.py](../../../../apps/api/app/services/plugin_image_resolver.py)、[plugin_deployment_candidates.py](../../../../apps/api/app/services/plugin_deployment_candidates.py) 与 [plugin-deployer-runner.py](../../../../scripts/ops/plugin-deployer-runner.py) 全面移除 `uv_venv` 旧版 `package_url`、`package_sha256`、`package_path` 与 `candidate_package_*` 字段，提交旧包参数直接返回 HTTP 422；保留容器部署与 HTTP 直连不受影响。
   - 前端 [adminPluginDeployments.ts](../../../../apps/web/src/api/adminPluginDeployments.ts)、[useInferenceDeployTarget.ts](../../../../apps/web/src/pages/PluginMarket/useInferenceDeployTarget.ts) 与 [InferenceContainerDeployModal.tsx](../../../../apps/web/src/pages/PluginMarket/InferenceContainerDeployModal.tsx) 全面切换至 `git_source` / `local_source` 与源码交付文案。
   - `YOAO-Plugins` 移除 `scripts/build-uv-packages.py` 及 `.github/workflows/plugin-python.yml` 中的 `uv-packages` / `publish-uv` Release 打包上传任务，替换为 `uv-source-contract`（校验 `validate-catalog.py --check`、全量 `uv lock --check`、RapidOCR CPU 源码同步与零未授权 `.onnx` 校验）。
4. **消费者契约与文档同步**：
   - 重新生成 `apps/api/openapi.snapshot.json`、`packages/python-sdk/src/yoao/_operation_catalog.generated.json` 与 `apps/web/src/api/generated/*`；
   - 更新 `CHANGELOG.md` Unreleased 与 `YOAO-Docs`（`plugins/manage/inference-install.md`、`plugins/protocols/extension-manifest.md`）。

## 2. 自动化测试与演练证据

| 检查项                                 | 命令                                                                                                                                                                                                                                                                 | 结果                                                                                                            |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Python SDK uv 与 OpenAPI 契约测试      | `cd packages/python-sdk && .venv/bin/python -m pytest tests/test_plugin_uv.py tests/test_openapi_contract.py -q`                                                                                                                                                     | 34/34 passed                                                                                                    |
| 存量迁移盘点/幂等/失败恢复测试         | `cd apps/api && .venv/bin/python -m pytest tests/test_migrate_uv_plugin_instances.py -q`                                                                                                                                                                             | 2/2 passed                                                                                                      |
| 离线交付包测试                         | `cd apps/api && .venv/bin/python -m pytest tests/test_plugin_offline_bundle.py -q`                                                                                                                                                                                   | 9/9 passed                                                                                                      |
| 市场目录、SSH、部署与更新套件（非 PG） | `cd apps/api && .venv/bin/python -m pytest tests/test_plugin_marketplace.py tests/test_plugin_ssh_deploy.py tests/test_plugin_deployments.py tests/test_plugin_updates.py -k "not postgres and not test_server_frozen_project_scope_enable_retry_and_revocation" -q` | 全部 passed（含已迁移的 10 项旧包用例与旧参数 422 拒绝用例）                                                    |
| 隔离库 PG 集成测试（M3/M4 前置）       | `pnpm dev:worktree -- exec --mode test -- ... -k postgres -q`                                                                                                                                                                                                        | 8/8 passed                                                                                                      |
| Web 市场部署与更新 Vitest              | `pnpm --filter web exec vitest run src/pages/PluginMarket/InferenceContainerDeployModal.test.tsx src/pages/PluginMarket/InferenceUpdateSection.test.tsx`                                                                                                             | 38/38 passed                                                                                                    |
| Web 类型检查与样式令牌门禁             | `pnpm --filter web typecheck && pnpm --filter web lint:css-tokens`                                                                                                                                                                                                   | 0 errors / 0 violations                                                                                         |
| `YOAO-Plugins` 目录契约校验            | `python scripts/validate-catalog.py --check`                                                                                                                                                                                                                         | OK（13/13 插件）                                                                                                |
| M4 离线源码包导出与断网导入演练        | `rapidocr 1.0.0` -> `write_offline_bundle_tar_gz_to_path` -> `verify_and_extract_offline_uv_source_bundle` -> `ensure_isolated_venv(..., offline=True)`                                                                                                              | PASS（`source_tree_sha256=272d2681ab2f2962` 逐位一致，`selected_extras=["cpu"]`，`0` 外联，`0` 未授权插件权重） |
| 跨仓空白与格式检查                     | `git diff --check`（主仓、`YOAO-Plugins`、`Plugin-SDK`、`YOAO-Docs`）                                                                                                                                                                                                | 0 issues                                                                                                        |

## 3. 剩余需维护者配合项

- 待发布包含 `runtime_targets` 的 `Plugin-SDK` 新版本至 PyPI 后，`YOAO-Plugins` 更新 `pyproject.toml` / `uv.lock` 中的 `yoao-plugin-sdk` 锁定版本即可去除本地预发布测试所需的 `--plugin-sdk-source-dir`。
- 已配对 SSH 远端真机生命周期实测与生产存量实例迁移演练需在目标运维环境由维护者审阅恢复证据后执行最终退役。

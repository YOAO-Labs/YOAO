# 本机 GPU 推理插件异常恢复 — 执行与验证台账

> Plan: [`1797906851_local-gpu-plugin-recovery.md`](../../archive/1797906851_local-gpu-plugin-recovery.md)
> 隔离测试库：`gpu_plugin_recovery_test`（测试完成后已删除，未触碰主开发库 `annotation` 或生产库 `annotation_production`）
> 隔离 Redis：`redis://127.0.0.1:6379/14`（测试完成后已清空）
> 脱敏声明：本台账不包含任何私钥、节点令牌、数据库密码、业务原图或预签名 URL。

## 切片交付与验证汇总

| 切片 | 核心交付                                                                                                                                                                                                                                            | 自动化验证结果                                                                                                                                                                                               | 剩余实机 / 现场门禁                                                                       |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| PR1  | `bo0573`（已与原 `bo0574` 合并至单迁移 `0573_local_gpu_plugin_recovery.py`）私有节点表 `plugin_deploy_nodes` 与 6 个 `SECURITY DEFINER` 函数；`desired_state` / `intent_revision` / `owner_node_id` / `host_boot_id` 持久化与采集；独立节点凭据认证 | SDK 契约与收据 39 passed；API 权限与节点身份 10 passed（含 32 实例心跳 `< 64 KiB` 与 `< 15 ms` 增量门禁）                                                                                                    | 无                                                                                        |
| PR2  | 同 `bo0573` 迁移：离线终止证明（`host_reboot` / `legacy_host_reboot_takeover`）、`token_expiry_high_water` 围栏、Redis Lua 定向结清（保留同卡对端租约、兼容空库重建）、旧代次 SAM3 `tracker` / `uncertain` 收口                                     | Inference 83 passed；DB + Redis 真实隔离测试 3 passed；一次性独立 Postgres 容器 `test_gpu_plugin_admission_native.py` 13 passed（含真实最小权限 `yoao_inference_gpu_authority_client` 登录与私有表隔离校验） | 无                                                                                        |
| PR3  | SDK `recover_offline`（归档旧容器快照、端口空闲校验、驱动版本变化时同镜像重跑 `qualify`、未变化时零额外核验容器）；API 恢复前 `pool.enabled` 与 `member.traffic_state` 快照还原                                                                     | SDK 30 passed（含 `test_plugin_offline_recovery.py` 4 passed）；API 池快照与市场回归 41 passed                                                                                                               | 本地真实 Docker `Exited (255)` 驱动变更演练随真机窗口一并复核                             |
| PR4  | 队列按 `(deployment, installation_id)`、`gpu_resource_id`、`host_port` 细粒度隔离；有界指数退避（5s–300s、15m 最多 5 次，依赖等待不扣减次数）；崩溃幂等续办；`PluginMarket` 三态治理展示与只读日志                                                  | API 协调与部署队列 32 passed；Web `lint:css-tokens` + `typecheck` + 48 vitest passed                                                                                                                         | 独立隔离环境的 `agent-browser` 实机视觉巡检待联调环境启动后补齐                           |
| PR5  | 存量无 `host_boot_id` 只读预检与 `super_admin` 一次性 `legacy_host_reboot_takeover`；OpenAPI 快照、SDK 覆盖率清单与离线操作目录同步；ADR-0180、CHANGELOG 与 YOAO-Docs 同步                                                                          | API 存量接管 6 passed；SDK OpenAPI 契约 15 passed；`pnpm codegen` 与 `--check` 通过；`validate_migrations.py` 三阶段全绿                                                                                     | **双 GPU 真机整机 `reboot` 验收矩阵与存量单次接管实机演练**（待维护者批准维护窗口后执行） |

## 分层回归命令记录（2026-12-22）

1. **SDK 与协议契约层**：
   - `packages/python-sdk/.venv/bin/python -m pytest packages/python-sdk/tests/contracts/inference_contract/test_plugin.py packages/python-sdk/tests/test_plugin_receipt.py packages/python-sdk/tests/test_plugin_docker.py packages/python-sdk/tests/test_plugin_offline_recovery.py packages/python-sdk/tests/test_plugin_runtime_evidence.py packages/python-sdk/tests/test_openapi_contract.py -q` → **90 passed**
2. **Inference 路由与 GPU 仲裁层**：
   - `apps/api/.venv/bin/python -m pytest apps/inference/tests/test_gpu_installation_bootstrap.py apps/inference/tests/test_gpu_installation_wire.py apps/inference/tests/test_routing.py -q` → **83 passed**
3. **前向迁移校验（隔离一次性库）**：
   - `validate_migrations.py --json`（隔离一次性 Postgres 容器）→ **passed**（`fresh: base->bo0573`、`forward: base->0173->0174->bo0573`、`snapshot_repair: bo0540->bo0541`，`cleanup_errors: []`，`leftover_owned_databases: []`）
4. **API 综合插件与恢复套件（隔离库 + Redis DB 14）**：
   - `pytest tests/test_gpu_offline_termination.py tests/test_plugin_runner_identity.py tests/test_plugin_control_access.py tests/test_plugin_recovery_pool_snapshot.py tests/test_plugin_recovery_coordination.py tests/test_plugin_legacy_takeover.py tests/test_plugin_deployments.py tests/test_plugins_marketplace.py -q` → **92 passed**
   - 一次性独立 Postgres 容器（`127.0.0.1:55432`，合并后 `bo0573` + 最小权限 `yoao_inference_gpu_authority_client` / `yoao_inference_gpu_collector_client`）运行 `pytest tests/test_gpu_plugin_admission_native.py -v` → **13 passed**（退出后容器已立即销毁）
   - 性能回归实证：消除心跳中 32 次串行 `plugin_installation` 查询（N+1）改为单次 `list_plugin_installations()` 且空闲心跳零 DB 会话后，32 实例心跳增量满足 `< 64 KiB` 与 `< 15 ms` 门禁。
5. **前端令牌、类型与组件测试层（`pnpm codegen` 之后复跑）**：
   - `pnpm --filter web lint:css-tokens` → 通过（无裸色/任意色值，字号/字重/间距符合规范）
   - `pnpm --filter web typecheck` → 通过（0 error）
   - `pnpm --filter web test src/pages/PluginMarket/PluginMarketPage.test.tsx src/pages/PluginMarket/PluginGovernanceDetailModal.test.tsx` → **48 passed**
6. **契约快照、死链与文档格式门禁**：
   - `scripts/ops/export_openapi.py --check` → 通过
   - `node scripts/checks/check-dead-links.mjs` → 通过（扫描全部 markdown 文件，0 死链）
   - `node scripts/checks/check-doc-version-prefix.mjs` → 通过（无产品版本沿革标记）
   - `git diff --check` → 通过

## 待维护者授权的实机验收项

- **禁止擅自重启宿主机**：本次实施未重启任何真实宿主机，也未干扰宿主机现有容器与主开发/生产数据库。
- 获准维护窗口后，按计划 PR5 实机清单依次执行：(1) 存量无 `host_boot_id` 实例只读预检与超管一次性接管；(2) 双 GPU 主机 YOLO + SAM3（含活跃 `tracker` 会话）真机 `reboot` 无人值守恢复（目标 `<= 90 s`）；(3) 管理员手动停止实例对照真机 `reboot` 验证保持 `stopped`。

# 本机 GPU 推理插件异常恢复

> Status: implemented (archived)（PR1–PR5 代码、迁移、契约、文档与隔离层自动化验证已通过 PR #270 / `0f8760c75` 合入 `dev`；双 GPU 真机整机 `reboot` 验收与存量实机接管演练留待维护窗口顺带复核）。
> Release milestone: Not yet determined（由维护者另行确定，不从时间戳或切片顺序推断版本号）。
> Execution ledger: `docs/plans/evidence/1797906851_local-gpu-plugin-recovery/recovery-run-ledger.md`（实施首次运行创建，仅记录脱敏证据；私密回执留存于未跟踪运行目录）。

## 现状复核与范围判定（Promotion Gate 审计结论）

基于仓库当前提交（Alembic 迁移头 [`0572_multimodal_dataset_source_intake.py`](../../../apps/api/alembic/versions/0572_multimodal_dataset_source_intake.py)）、`CHANGELOG.md` Unreleased 记录及既有插件计划的现状核对结果如下：

- **工作树与环境约束**：当前检出无冲突未提交修改；本机主开发环境已启用存储配置守卫（见 [1797909786_primary-dev-storage-guard.md](../1797909786_primary-dev-storage-guard.md)）。实施期间所有数据库迁移与故障注入测试必须绑定独立临时测试库，严禁触碰日常开发库；真机整机重启验收须在获准维护窗口的隔离双 GPU 主机上执行，不得擅自重启共享开发宿主机。
- **既有能力与缺口确认**：
  - `POST /api/v1/admin/ml-integrations/gpu-arbiter/resources/reset-ledger` 已提供整卡紧急重置入口，但会清空整张物理卡账本，不核验宿主机跨开机事实，也不自动拉起新容器或保留原池接流开关，不能替代单安装无感恢复。
  - [插件操作计划 F02](1797742476_plugin-operations-and-recovery.md) 已落地同一次开机内本机 CPU `uv_venv` 进程的 `PluginProcessExit` 恢复，但显式排除了 GPU 与容器模式。
  - 本次线上故障（本机重启后 YOLO 与 SAM3 平台状态仍为 `active`、健康 `error`、Docker `Exited (255)` 且历史收据无 `host_boot_id`）仍未被现有系统覆盖。
- **触发条件与范围复核表**：

| 条目                                                 | 复核结论 | 处理方式                                                                                           |
| ---------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------- |
| 本机 Runner 独占物理 GPU Linux 容器跨开机自动恢复    | 仍然成立 | P0 核心交付（PR1-PR5），沿用 [ADR-0180](../../adr/0180-installable-inference-plugins.md) 终止证明要求 |
| 用户主动停止的实例重启后保持停止                     | 仍然成立 | 新增持久化 `desired_state` 与 `intent_revision`，与临时停流 `status = "disabled"` 解耦             |
| 保留服务池、成员接流开关、权重、项目绑定与资产审批   | 需修代码 | 恢复前快照 `pool.enabled` 与 `member.traffic_state`，激活后按快照还原，跳过无条件开流辅助函数      |
| 宿主机驱动随重启更新时原镜像重新校验 GPU 资格        | 需修代码 | 开放已提交离线终止凭证且镜像未变时的 `disabled` 状态重跑 `qualify`                                 |
| 双 GPU 主机上两个插件独立恢复、单卡阻塞不连坐另一卡  | 需修代码 | 部署队列从整节点串行互斥细化为 `(deployment, installation_id)`、`gpu_resource_id`、`host_port` 锁  |
| 存量无 `host_boot_id` 离线实例“先建基线再二次重启”   | 前提否决 | 改为默认阻塞 + 只读内核启动时间/cgroup 预检 + 超管一次性受审计 `legacy_host_reboot_takeover` 接管  |
| CPU `uv_venv` 同开机退出恢复（F02）                  | 已有覆盖 | 原样保留，不放宽到 GPU、SSH 或 `direct`                                                            |
| 同一次开机内 GPU 容器崩溃/OOM、SSH/远端 Runner、告警 | 继续排除 | 保持在 P1/P2/P3 独立评审，不纳入本计划授权范围                                                     |

**大范围变更声明**：本计划横跨 **5 个组件**（Python SDK 与协议契约、API 与 PostgreSQL Native 函数、Inference 路由与 GPU 仲裁器、宿主机 `plugin-deployer-runner`、Web `PluginMarket`），涉及 **超过 8 个文件**（共约 28 个源码、迁移与测试文件）。为控制审查与回归风险，按 5 个独立可合并、可验证、可回退的 PR 切片顺序交付。

## 架构数据流与状态边界

```text
管理员启停 ──> 安装管理 API ──> 持久化运行意图 (desired_state, intent_revision) 与审计
                                   │
本机 Runner (持久 node_id + 独立节点凭据, 临时 runner_session_id)
    │
    ├── 上报宿主机 boot_id 与已退出容器事实 ──> 安装级恢复作业 (快照原 pool.enabled 与 member.traffic_state)
    │                                              │
    │                                              ▼
    │                        GPU 仲裁器与路由按 termination_kind 核定离线终止
    │                        (越过 token_expiry_high_water -> 定向结清旧代次 Redis 租约 -> 收口旧路由与 tracker 范围)
    │                                              │
    └── SDK 离线候选接管 <──── 已提交的离线终止凭证 ┘
           └──> 驱动变更按需重验 qualify -> 认证探测 -> 路由代次替换 -> GPU 激活 -> 按快照还原池与成员开关
```

### 核心状态与契约定义

1. **运行意图与生命周期状态分离**：
   - `status: Literal["prepared", "active", "disabled", "retired"]` 与 `revision: int` 继续表达当前代次的生命周期与准入围栏。
   - 新增 `desired_state: Literal["running", "stopped"]` 与 `intent_revision: int` 表达管理员期望状态。仅管理员显式启动、停止、卸载、取消预留或自动更新切流退役可修改 `desired_state`。受控重启和异常恢复在停流阶段执行 `disable` 时保持 `desired_state = "running"`。
2. **持久节点身份与临时会话分离**：
   - 新增 PostgreSQL 部署节点注册表，持久化 `node_id: UUID`、`deployment: str`、独立节点令牌 SHA-256 摘要、状态与吊销时间戳；`ml_backend_registry` 安装元数据记录 `owner_node_id: UUID | None`。
   - Runner 每次进程启动随机生成的标识重命名语义为会话级 `runner_session_id`（保留 wire 兼容字段并在心跳绑定已认证 `node_id`）。离线终止证据要求服务端认证出的 `node_id == owner_node_id`，拒绝仅凭共享 `PLUGIN_DEPLOYER_RUNNER_TOKEN`、自报 `deployment` 名称或复制本地 `receipt.json` 的跨节点提交。
3. **显式终止凭证判别联合**：
   - `termination_kind: Literal["live_drain", "host_reboot", "legacy_host_reboot_takeover"]`。
   - `live_drain` 要求在线端点回显挑战并返回签名排空回执（`unloaded=True`）。
   - `host_reboot` 要求认证 `owner_node_id` 一致、原容器 `Running=false` 且身份匹配、已登记 `previous_host_boot_id != current_host_boot_id`，且系统时钟越过 `gpu_backend_fences.token_expiry_high_water`。
   - `legacy_host_reboot_takeover` 专用于缺少历史 `host_boot_id` 的存量已退出容器，额外要求超级管理员签发一次性绑定作业，且本机实测原容器 `StartedAt` / `FinishedAt` 早于当前内核启动时刻、原容器 cgroup 无存活 PID。

## PR 切片落盘顺序与依赖图

```text
trunk (dev)
  └──> PR1 (节点持久身份、运行意图契约与启动 host_boot_id 采证)
         └──> PR2 (GPU 离线终止、Redis 定向结清与路由旧 scope/tracker 收口) [review-gated: DB/GPU Native 权限边界]
                └──> PR3 (SDK 离线候选接管、驱动变更重跑 qualify 与池开关快照还原)
                       └──> PR4 (Runner 安装级并发协调、非阻塞退避与前端三态治理页) [review-gated: 管理页交互与设计门禁]
                              └──> PR5 (存量无 boot_id 单次受审计接管、双 GPU 真机整机重启验收与文档收口) [review-gated: 宿主机维护窗口]
```

所有 PR 串行叠栈、逐个合入主干；每个切片合入后主干保持完整可用，未启用的下游自动恢复路径默认关闭。

---

### PR1：持久节点身份、运行意图契约与启动采证

- **依赖**：无（直接基于 `dev` 主干与当前迁移头 `bo0572`）。
- **单一切片目标**：建立持久节点身份表与独立节点凭据认证，拆分 `desired_state` / `intent_revision`，并在容器启动收据与激活记录中采集持久化 `host_boot_id`，支持只读观察但不触发自动离线恢复。
- **修改文件清单**：
  - `apps/api/alembic/versions/0573_local_gpu_plugin_recovery.py`（前向单迁移 `bo0572 -> bo0573`：新增部署节点凭据表、扩展 `command_plugin_installation` 支持 `desired_state` / `intent_revision` / `owner_node_id` / `host_boot_id` 持久化与存量回填：`active -> running`、其余 `-> stopped`，并同步合并原 PR2 离线终止与路由收口迁移）
  - `apps/api/alembic/sql/0541_private_routines.txt`（若新增私有函数签名则同步登记）
  - `packages/python-sdk/src/yoao_inference_contract/plugin.py`（扩展 `PluginInstallation`、`PluginLaunchReceipt` 与只读容器观察模型，保持缺省历史字段反序列化兼容）
  - `packages/python-sdk/src/yoao/_plugin_receipt.py`、`packages/python-sdk/src/yoao/_plugin_docker.py`、`packages/python-sdk/src/yoao/plugin_deployment.py`（受管容器启动与受控重启写入 `/proc/sys/kernel/random/boot_id`）
  - `apps/api/app/deps.py`、`apps/api/app/api/v1/admin_plugin_deployments.py`、`apps/api/app/api/v1/admin_plugin_installations.py`（支持节点独立凭据认证、节点配对签发与激活绑定 `owner_node_id`；保留旧共享令牌仅限在线兼容路径，禁止提交离线终止证明）
  - `scripts/ops/plugin-deployer-runner.py`、`scripts/ops/yoao-init.py`（读取并持久化本机节点专属凭据，上报 `host_boot_id` 与只读容器退出观察）
  - 测试：`packages/python-sdk/tests/contracts/inference_contract/test_plugin.py`、`packages/python-sdk/tests/test_plugin_receipt.py`、`apps/api/tests/test_plugin_runner_identity.py`、`apps/api/tests/test_plugin_control_access.py`
- **可见结果**：新启动或受控重启的容器收据与平台生命周期记录包含 `owner_node_id`、`host_boot_id`、`desired_state` 与 `intent_revision`；旧收据实例仍可正常查询与在线启停。
- **验证清单**：
  - [ ] **Unit / DB**：在隔离测试库执行 `0572 -> 0573` 升级及受限角色权限断言；覆盖手动启停推进 `desired_state`、`disable` 停流保留 `desired_state = "running"`、伪造节点凭据或复制 `receipt.json` 被 `403/409` 拒绝、新旧收据反序列化共存。
  - [ ] **Live**：在本地隔离 Runner 会话执行节点配对与一次受控容器启动，实测数据库 `extra_params` 与本地 `receipt.json` 的 `host_boot_id` 等于宿主机 `/proc/sys/kernel/random/boot_id`。
  - [ ] **Perf / Bound**：心跳载荷体积上界断言（单节点 32 个受管实例下心跳请求体 `< 64 KiB`，心跳写盘与认证耗时相较基线增量 `< 15 ms`）。
- **回退方式**：关闭节点离线观察开关并执行代码 `git revert`；新增列/JSON 键对旧代码只读忽略，无需回滚已写入的 `desired_state` 数据。

---

### PR2：GPU 离线终止、Redis 定向结清与路由旧代次收口（Review-gated）

- **依赖**：PR1。
- **单一切片目标**：在 GPU 仲裁器与路由层打通 `host_reboot` 和 `legacy_host_reboot_takeover` 离线终止证明、令牌过期时间围栏、同卡单后端 Redis 残留租约结清，以及旧代次 `uncertain` scope 与 SAM3 `tracker` scope 的安全收口。
- **修改文件清单**：
  - `apps/api/alembic/versions/0573_local_gpu_plugin_recovery.py`（合并在同一 `bo0573` 迁移内：扩展 `yoao_inference_gpu_v1.installation_terminal_intents` 记录 `termination_kind` 与离线核验摘要；新增离线终止 Native 动作；同步更新 `gpu_plugin_terminal_proof_valid`、`authorize_plugin_routing_replacement` 与旧 `boot_id` 下 `tracker` scope 宿主机重启丢失终态函数及最小角色 `GRANT`）
  - `packages/python-sdk/src/yoao_inference_contract/gpu.py`、`packages/python-sdk/src/yoao_inference_contract/gpu.schema.json`（新增离线终止控制请求/响应契约与 `termination_kind`，禁止伪造 `unloaded=True`）
  - `apps/inference/src/yoao_inference/gpu/installation_quiescence.py`、`apps/inference/src/yoao_inference/gpu/caller_admin.py`、`apps/inference/src/yoao_inference/gpu/client.py`、`apps/inference/src/yoao_inference/gpu/manager.py`（实现离线终止仲裁入口与 `token_expiry_high_water` 等待/核验）
  - `apps/inference/src/yoao_inference/gpu/ledger/store.py`、`apps/inference/src/yoao_inference/gpu/ledger/scripts/installation_drain.py`（新增持锁离线定向结清分支：越过 `token_expiry_high_water` 与租约 `hard_deadline_ms` 后，仅清理目标 `backend_registry_id` 旧 `source_generation` 的残留 lease 与 `reservation_lease_id`，将该后端 `allocation` 推进至 `unloaded` 与新 `generation`，并兼容 Redis 重启空内存基线重建）
  - `apps/inference/src/yoao_inference/routing.py`、`apps/api/app/services/inference_topology_data.py`、`apps/api/app/api/v1/admin_plugin_installations.py`（`quiesce` 接口接入离线终止证明并推进旧代次已关闭 `uncertain` / 过期 `reserved` / 消亡 `tracker` scope 收口）
  - 测试：`apps/api/tests/test_gpu_plugin_admission_native.py`、`apps/inference/tests/test_gpu_installation_bootstrap.py`、`apps/inference/tests/test_gpu_installation_wire.py`、`apps/inference/tests/test_routing.py`、`scripts/validate_migrations.py`
- **可见结果**：即使旧容器已离线、重启前留有 `closed=true` 的 `uncertain` 推理尝试、SAM3 视频 `tracker` 会话或 Redis 持久化租约，只要通过离线终止证明与令牌高水位围栏，平台即可在不影响同卡其他后端的前提下完成旧代次终止和新代次路由替换授权。
- **验证清单**：
  - [ ] **Unit / DB / Redis**：在隔离 PostgreSQL + Redis 验证：(1) `now <= token_expiry_high_water` 或租约未过 `hard_deadline_ms` 时拒绝结清；(2) 同卡运行后端 B 时，离线结清后端 A 的旧代次 lease（含 `reservation_lease_id`），断言后端 B 的活跃租约、`committed_mb` 与推理请求零中断；(3) Redis 清空重启与 AOF 保留两种状态下均能收敛；(4) 旧代次 SAM3 `tracker` scope 与已关闭 `uncertain` scope 收敛为终态且零业务重放，未关闭的新代次 `active` 控制仍 fail-closed；(5) 旧令牌、过期修订、跨节点、跨安装重放全部拒绝；(6) 受限 PostgreSQL LOGIN 越权访问私有表失败。
  - [ ] **Live**：通过内部测试夹具模拟双后端同卡共享，强制杀死后端 A 并注入新 `host_boot_id` 证据调用 `quiesce`，实测后端 A 进入已证明 `disabled` 状态且后端 B 持续成功推理。
  - [ ] **Perf / Bound**：单安装离线终止 Redis Lua 执行耗时 `< 5 ms`（无全库 `KEYS` 扫描，复杂度仅与该后端自身残留租约数成线性关系，上界受 `max_concurrency` 约束）。
- **回退方式**：在 API 入口禁用非 `live_drain` 终止请求接收；已按离线证明提升的 `generation_high_water` 与 `stopped` 历史保持单调只增，绝不回退旧代次准入。

---

### PR3：SDK 离线候选接管、驱动变更重跑 `qualify` 与池开关快照还原

- **依赖**：PR2。
- **单一切片目标**：让 SDK 支持从已退出容器接管创建新候选并在宿主机 NVIDIA 驱动版本变化时对原镜像重跑 `qualify`，同时在 API 恢复链路中快照并精确还原服务池 `pool.enabled` 与成员 `member.traffic_state`。
- **修改文件清单**：
  - `packages/python-sdk/src/yoao/plugin_deployment.py`、`packages/python-sdk/src/yoao/_plugin_docker.py`、`packages/python-sdk/src/yoao/plugins.py`（新增离线候选恢复方法：核对已提交离线终止凭证、归档已退出旧容器 `docker inspect` 快照至 `launch_history`、校验端口空闲后移除旧容器、创建新候选容器；当 `driver_version` 变化且 `status == "disabled"`、镜像 `image_id` 与 manifest 未变时允许重跑 `_qualify_locked` 并原子更新资格报告）
  - `apps/api/app/api/v1/admin_plugin_installations.py`、`apps/api/app/services/inference_topology_data.py`（恢复认领时持久化恢复前 `pool.enabled` 与 `member.traffic_state` 快照；恢复激活提交前复核 `desired_state == "running"`，提交后按原快照还原池与成员状态，跳过无条件开流的 `_enable_singleton_pool_for_active_plugin`）
  - `packages/python-sdk/api-coverage.toml`、`apps/api/openapi.snapshot.json`（若新增或扩展安装恢复/离线排空 schema 字段则同步更新）
  - 测试：`packages/python-sdk/tests/test_plugin_docker.py`、`packages/python-sdk/tests/test_plugin_runtime_evidence.py`、`apps/api/tests/test_plugins_marketplace.py`
- **可见结果**：已获离线终止凭证的 `Exited (255)` GPU 容器可原位换代激活，驱动升级后自动重验通过，且管理员事先手动排空的成员或手动停用的单例服务池在恢复后保持停流。
- **验证清单**：
  - [ ] **Unit / Integration**：覆盖 (1) 原容器仍 `Running=true` 时离线接管立即报错；(2) `driver_version` 变化触发同镜像重跑 `qualify` 成功，若本地镜像 `image_id` 漂移或无 GPU 则拒绝且不回退 CPU；(3) 恢复前 `member.traffic_state == "draining"` 或单例池 `pool.enabled == False` 时，恢复激活后状态与原快照完全一致；(4) 恢复前 `active` 的成员恢复后重新接流。
  - [ ] **Live**：在本地 Docker 环境构造 `Exited (255)` 测试插件容器与模拟驱动版本变更，驱动 SDK 完成旧容器归档删除、新容器拉起、认证挑战与激活。
  - [ ] **Perf / Bound**：驱动未变化时不重复启动临时 `qualify` 容器（额外容器启动次数 `== 0`）。
- **回退方式**：`git revert` PR3；未启用自动协调前仅由显式恢复动作调用，既有在线 `install` / `restart` / `disable` / `uninstall` 行为保持不变。

---

### PR4：Runner 安装级自动协调、非阻塞退避与管理页三态展示（Review-gated）

- **依赖**：PR3。
- **单一切片目标**：解除部署队列整节点单作业串行阻塞，实现 Runner 启动与周期心跳的安装级自动恢复协调、崩溃续办与非阻塞指数退避，并在插件市场管理页提供期望状态、实际状态与恢复阶段三态展示及核查交互。
- **修改文件清单**：
  - `apps/api/app/services/plugin_deploy_operations.py`、`apps/api/app/api/v1/admin_plugin_deployments.py`（将恢复与启停互斥细化至 `(deployment, installation_id)`、`gpu_resource_id`、`host_port`；支持持久化尝试预算、`next_attempt_at` 与幂等操作键 `(installation_id, previous_boot_id, intent_revision)`；未到 `next_attempt_at` 的退避作业不阻塞其他安装领取）
  - `scripts/ops/plugin-deployer-runner.py`（启动与心跳周期扫描归属安装、区分等待依赖与可重试故障、执行离线终止与候选接管、处理中途并发停止与崩溃后 `restart_candidate` 对账）
  - `apps/web/src/pages/PluginMarket/pluginMarketTypes.ts`、`apps/web/src/pages/PluginMarket/PluginMarketPage.tsx`、`apps/web/src/pages/PluginMarket/PluginGovernanceDetailModal.tsx`、`apps/web/src/pages/PluginMarket/PluginInferenceRuntimeSection.tsx`、`apps/web/src/pages/PluginMarket/PluginDeployJobViews.tsx`（三态展示期望状态、实际运行态与恢复步骤/退避倒计时/缺失依赖/阻塞原因；严格保持查看日志只读；复用现有紧凑语义 token 与平铺分区，不套嵌卡片）
  - 前端生成类型与测试：`apps/api/tests/test_plugin_deployments.py`、`apps/web/src/pages/PluginMarket/PluginMarketPage.test.tsx`、`apps/web/src/pages/PluginMarket/PluginGovernanceDetailModal.test.tsx`
- **可见结果**：双 GPU 节点上 YOLO 与 SAM3 可并行或独立自动恢复，单实例退避或待核查不阻塞另一实例；管理员在插件管理页可清晰查看恢复进度、退避时间、缺失依赖并执行只读日志查看、取消或核查重试。
- **验证清单**：
  - [ ] **Unit / Integration**：覆盖 (1) 实例 A 处于 5 分钟退避或安装级 `requires_inspection` 时，同节点另一张 GPU 上的实例 B 正常创建并完成恢复；(2) 分别在离线终止提交后、候选容器创建后、激活提交后杀死 Runner 或丢弃 HTTP 响应，重启 Runner 后幂等收敛且不创建第二个候选容器；(3) 恢复中途管理员点击停止，`desired_state` 变为 `stopped`，迟到恢复提交被拒绝且候选容器被清理；(4) `pnpm --filter web lint:css-tokens` 与前端单测全绿。
  - [ ] **Live（UI 设计门禁）**：开启独立命名的 `agent-browser` 会话登录隔离环境，真实操作插件管理页与详情弹窗，验证正常运行、退避等待、证据冲突阻塞、主动停止与只读查看日志 5 种状态的渲染层级（无嵌套卡片边框、字号与 `--sc-ctrl-*` 控件高度符合规范）及 `project_admin` 脱敏权限边界。
  - [ ] **Perf / Bound**：退避参数严格受控（5s 起步、指数上限 5m、15m 窗口最多 5 次尝试，等待依赖不扣减次数）；空闲心跳周期无异常实例时额外 API 请求数为 `0`。
- **回退方式**：通过环境变量或系统设置关闭节点自动恢复协调开关（已认领在途作业仅允许对账收尾，不再自动派发新恢复单），或 `git revert` PR4。

---

### PR5：存量无 `host_boot_id` 实例单次受审计接管、双 GPU 真机验收与文档收口（Review-gated）

- **依赖**：PR4，且真机整机重启测试前须取得维护者对目标双 GPU 主机的重启窗口授权。
- **单一切片目标**：交付缺少历史 `host_boot_id` 存量离线实例的只读预检与超管一次性 `legacy_host_reboot_takeover` 接管流程（无需二次整机重启），完成双 GPU 真机 YOLO + SAM3 整机重启验收，并同步全部正式文档与 `CHANGELOG.md`。
- **修改文件清单**：
  - `apps/api/app/api/v1/admin_plugin_installations.py`、`apps/api/app/api/v1/admin_plugin_deployments.py`、`apps/api/app/services/plugin_deploy_operations.py`（新增存量离线实例只读接管预检端点与仅限 `super_admin` 签发的一次性 `legacy_host_reboot_takeover` 作业，强绑定 `(installation_id, expected_revision, expected_intent_revision, container_id, owner_node_id, current_host_boot_id)`）
  - `scripts/ops/plugin-deployer-runner.py`（采集并复核原容器 `Running=false`、`StartedAt` / `FinishedAt` 早于当前内核启动时刻、原容器 cgroup 零存活进程、目标端口空闲，提交 `legacy_host_reboot_takeover` 凭证并在新代次写入正式 `host_boot_id`）
  - `apps/web/src/pages/PluginMarket/PluginGovernanceDetailModal.tsx`、`apps/web/src/pages/PluginMarket/PluginInferenceRuntimeSection.tsx`（存量缺失启动 ID 阻塞提示、只读预检清单查看与超管一次性授权接管确认弹窗）
  - 文档与契约同步：
    - `docs/adr/0180-installable-inference-plugins.md`（补充跨宿主机重启离线终止证明与存量一次性受审计接管边界）
    - `apps/api/openapi.snapshot.json`、`packages/python-sdk/api-coverage.toml`、`packages/python-sdk/src/yoao/_operation_catalog.generated.json`
    - `third-party/YOAO-Docs/plugins/manage/inference-install.md`、`third-party/YOAO-Docs/ops/runbooks/gpu-arbitration-acceptance.md`、`third-party/YOAO-Docs/api/guides/inference-runtime.md`
    - `CHANGELOG.md`（在 `## [Unreleased]` 补充用户可见恢复能力与存量实例接管说明）
    - `docs/plans/1797906851_local-gpu-plugin-recovery.md`（更新状态、补齐 `## Outcome`）与 `docs/plans/evidence/1797906851_local-gpu-plugin-recovery/recovery-run-ledger.md`
- **可见结果**：本次两个缺少历史 `host_boot_id` 的离线实例无需二次重启宿主机即可在超管审阅预检清单后一次性原位恢复并写入新 `host_boot_id` 基线；此后宿主机再次整机重启时全程无人值守自动恢复。
- **验证清单**：
  - [ ] **Unit / Integration**：覆盖存量离线安装默认阻塞、只读预检不改状态、`StartedAt >= kernel_boot_time` 或 cgroup 有残留进程拒绝接管、接管前容器被外部替换拒绝、错误节点拒绝、非 `super_admin` `403` 拒绝，以及接管成功后新收据具备完整 `host_boot_id`。
  - [ ] **Live（存量接管 + 双 GPU 真机整机重启矩阵）**：
    1. **存量单次接管实证**：对缺少旧 `host_boot_id` 的 `Exited (255)` 实例执行只读预检与超管一次性接管，核对原 `installation_id`、`registry_id`、项目绑定与模型卷保留，无需二次重启即完成真实推理。
    2. **双卡整机重启无人值守恢复**：在获准重启的双 GPU 主机上保持 YOLO（检测）与 SAM3（分割 + 活跃视频 `tracker` 会话）运行，执行真实整机 `reboot`（单独重启 Docker 不计通过）。机器启动后不登录管理后台，直接从原绑定项目各发起一次 YOLO 检测、SAM3 分割与新视频跟踪会话，核对检测框、分割掩码、物理 GPU UUID、路由落点、新容器 ID、新插件 `boot_id` 与模型卷零重下。
    3. **主动停止对照整机重启**：由管理员手动停止其中一个实例（`desired_state = "stopped"`），再次整机重启，核实仅 `desired_state == "running"` 的实例自动恢复，手动停止的实例保持 `stopped` 且无容器拉起。
  - [ ] **Perf / Bound**：宿主机 Docker、PostgreSQL、Redis、API 与 NVIDIA 驱动就绪后，双 GPU 实例在首个心跳观察周期起 `<= 90 s`（本地已有镜像与权重缓存基线）内完成离线终止、激活并恢复原项目推理接流。
- **回退方式**：存量一次性接管动作可通过后端开关单独禁用，回退为人工新建替代安装并迁移项目绑定；文档与代码可随 PR5 独立 `git revert`。

---

## 混合版本兼容与数据库迁移策略

| 组合场景                                | 预期行为                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 新 API / DB + 未升级旧 Runner           | 旧 Runner 无节点独立凭据与 `host_boot_id` 采证能力；既有在线部署、在线排空启停正常可用，离线自动恢复保持关闭 |
| 新 Runner + 旧收据（无 `host_boot_id`） | 在线实例在下次受控重启时自动补齐 `host_boot_id`；已离线实例默认阻塞并提示走 PR5 超管一次性接管预检           |
| 恢复中途宿主机二次断电                  | `desired_state = "running"` 已持久化在 PostgreSQL；二次开机后按最新 `host_boot_id` 与中断候选幂等续办        |
| Alembic 前向迁移原则                    | 基于 `bo0572` 递增创建前向迁移，严禁修改历史已合入 SQL 或使用 `alembic stamp` 跳过校验                       |

## 分层验证命令汇总

实施各切片时在隔离测试环境按层执行，不在每次小改后盲跑全量套件，在每个 PR 验收边界跑齐受影响层：

1. **SDK 与协议契约层**：
   - `pytest packages/python-sdk/tests/contracts/inference_contract/test_plugin.py packages/python-sdk/tests/test_plugin_receipt.py packages/python-sdk/tests/test_plugin_docker.py packages/python-sdk/tests/test_plugin_runtime_evidence.py`
2. **Inference 路由与 GPU 仲裁层**：
   - `pytest apps/inference/tests/test_gpu_installation_bootstrap.py apps/inference/tests/test_gpu_installation_wire.py apps/inference/tests/test_routing.py`
3. **API、迁移权限与 Runner 协调层（绑定隔离临时 PostgreSQL / Redis）**：
   - `python3 scripts/validate_migrations.py`
   - `pytest apps/api/tests/test_gpu_plugin_admission_native.py apps/api/tests/test_plugin_runner_identity.py apps/api/tests/test_plugin_control_access.py apps/api/tests/test_plugin_deployments.py apps/api/tests/test_plugins_marketplace.py`
4. **前端类型、样式令牌与组件层**：
   - `pnpm --filter web lint:css-tokens`
   - `pnpm --filter web typecheck`
   - `pnpm --filter web test -- src/pages/PluginMarket/PluginMarketPage.test.tsx src/pages/PluginMarket/PluginGovernanceDetailModal.test.tsx`
5. **文档、契约快照与格式门禁**：
   - `node scripts/checks/check-dead-links.mjs`
   - `node scripts/checks/check-doc-version-prefix.mjs docs/plans/1797906851_local-gpu-plugin-recovery.md`
   - `git diff --check`

## 后续排除范围（不在本计划内实施）

- **P1（同一次开机内的容器崩溃与 OOM）**：需单独证明容器 cgroup/PID namespace 全部进程与 CUDA 上下文均已物理消亡，另立计划评审。
- **P2（远程 Runner、SSH 托管、`uv_venv` GPU 与 `direct` 直连）**：跨主机时钟、网络分区与信任根不同，另立计划评审。
- **P3（按节点自定义退避策略与外部通知渠道自动告警）**：待 P0 真实恢复耗时与故障分类数据稳定后再行立项。

## Outcome

- **Landed commits**：`0f8760c75`（PR #270，已合入 `dev`）。
- **Release milestone**：Not yet determined。
- **落地内容**：已完成 PR1–PR5 全部代码、合并前向数据库迁移（`bo0573`，[0573_local_gpu_plugin_recovery.py](../../../apps/api/alembic/versions/0573_local_gpu_plugin_recovery.py)）、OpenAPI 与 Python SDK 契约同步、Web 插件市场三态治理界面以及正式文档更新（ADR-0180、`CHANGELOG.md` 与 `third-party/YOAO-Docs`）。

- **已完成自动化验证**（详见 [执行与验证台账](../evidence/1797906851_local-gpu-plugin-recovery/recovery-run-ledger.md)）：
  - SDK 与协议契约层 `90 passed`（含 `test_plugin_offline_recovery.py`、`test_plugin_runtime_evidence.py`、`test_openapi_contract.py`）。
  - Inference GPU 与路由层 `83 passed`。
  - 前向迁移校验 `scripts/validate_migrations.py --json` 三阶段（`fresh` / `forward` / `snapshot_repair`）全部通过并完成零残留清理。
  - 隔离 PostgreSQL + Redis API 综合测试 `92 passed`（含离线终止证明、双后端同卡隔离、32 实例心跳尺寸/时延门禁、池快照还原、安装级非阻塞并发与退避、存量预检与超管一次性接管），以及一次性独立 Postgres 容器（最小权限 `yoao_inference_gpu_authority_client` / `yoao_inference_gpu_collector_client` 角色）运行 `test_gpu_plugin_admission_native.py` `13 passed`（跑完已销毁容器）。
  - Web `lint:css-tokens`、`typecheck` 与 `PluginMarket` 组件单测 `48 passed`。
  - `export_openapi.py --check`、`check-dead-links.mjs`、`check-doc-version-prefix.mjs`、`git diff --check` 全部通过。
- **未执行项与前置条件**：
  - 双 GPU 真机整机 `reboot` 验收矩阵与存量实机单次接管演练需维护者批准维护窗口后在目标双 GPU 主机执行；实施期间未重启宿主机，未改动共享开发库或生产库。

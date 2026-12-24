# YOAO 运行时、插件与训练治理清理方案

> Status: superseded (archived)。C0–C7 本地代码清理与单元测试已完成；`bo0562–bo0565` 已并入 `0001_baseline.py`，后续插件与运行时治理已由 [1797924354](../1797924354_plugin-simplification-and-marketplace-unification.md) 替代，C7 精简栈内存/p95 对照基准已转记至 [ROADMAP.md](../../../ROADMAP.md)。基线审查区间 `335309206..7fca778bc`。

目标是让每项对外能力只有一条能跑通的实现。**按文件和调用链清理，不按 G 编号整批回退，也不把旁路类逐个接进主流程。** 先撤销没有证据的交付声明，删除没有生产入口的实现，再修复已经影响注册、领任务和部署的断点。清理结束即停，未交付能力另行批准。

## 1. 执行顺序和停止条件

从被审分支的最新提交切出清理分支，先核对它相对 `7fca778bc` 的变化。C0 是合入前置条件。C1、C2、C5 可在 C0 后分别开展。合入顺序为 C0、C1、C2、C3、C4、C5、C6、C7；有共用文件的后续 PR 从已合入的前置提交起步。

```mermaid
flowchart LR
    C0["C0 更正交付状态"] --> C1["C1 删除旁路"]
    C0 --> C2["C2 收回未闭合入口"]
    C0 --> C5["C5 修复凭据与租约重放"]
    C1 --> C3["C3 修复安装读写"]
    C2 --> C3
    C3 --> C4["C4 统一预检与注册"]
    C5 --> C6["C6 恢复可用的宿主训练入口"]
    C5 --> C7["C7 收敛本体启动配置"]
```

- C0 至 C2 是减法，禁止顺手开发新能力。C1、C2 用已登记的旧实例和已有执行器凭据验证存量行为，新注册和新配置分别在 C3、C5 验。各 PR 按实际合入顺序追加迁移，不预占编号。共用的 OpenAPI、SDK 目录和配置由合入方按最新代码重生成或合并。
- 每次只验收一个用户操作。某个 PR 的运行证据缺失，就保持该项未通过，不用旁路单测抵账。C2、C4 至 C7 的交互或运维变化须维护者审阅；C1、C3 涉及已发布契约时也须审阅。
- 第一批合并后先交付减量报告。清理累计的手写源码净变化必须小于零。删除测试、生成物、文档、迁移或把实现转移到其他仓库都不抵扣。若一项修复变成新产品能力，停止该项，单独评审。

## 2. 先算清能删什么

按 `git diff --numstat 335309206..7fca778bc` 逐文件统计。测试按 `tests/` 目录归类；生成物仅计 OpenAPI 快照和 SDK 操作目录。手写源码含应用、SDK、契约和运维脚本，排除迁移、授权 SQL、Compose、systemd、示例配置和文档。

| 分类                       | 文件 |   新增 | 删除 |   净增 |
| -------------------------- | ---: | -----: | ---: | -----: |
| 手写源码                   |   59 | 11,542 |   97 | 11,445 |
| 测试                       |   18 |  5,853 |    0 |  5,853 |
| 生成物                     |    2 |  1,209 |  168 |  1,041 |
| 迁移、授权、部署配置与文档 |   21 |  1,298 |   51 |  1,247 |
| 合计                       |  100 | 19,902 |  316 | 19,586 |

以下是**候选文件体量，不是承诺净删行数**。静态检查未找到从本仓实际服务、队列、CLI 或部署单元到这些实现的完整调用链。模块间互调、测试导入和外部发行是三件不同的事。

| 原项 | 候选文件，路径相对各自目录                 | 新增行 | 生产行为由谁负责                                                                                                                                             |
| ---- | ------------------------------------------ | -----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| G16  | `gpu/training_handoff.py`                  |    723 | 推理准入、训练租约、节点启动日志。当前不能据此开放共卡                                                                                                       |
| G12  | `gpu/cross_carrier_arbiter.py`             |    706 | [真实准入](../../../apps/inference/src/yoao_inference/gpu/dispatch.py#L493-L515)和 `gpu/ledger/`，不另存余额                                                    |
| G11  | `gpu/non_container_qualification.py`       |    721 | 现有容器资格校验、签名端及部署配钥。没有真实适配器不授予非容器资格                                                                                           |
| G15  | `services/trainer_auto_qualification.py`   |    809 | [训练器注册和校验](../../../apps/api/app/services/trainer_plugins.py#L396-L436)及 `trainer_plugins_data.py`，不建内存注册表                                     |
| G17  | `services/training_dataset_snapshots.py`   |    837 | [冻结发布](../../../apps/api/app/workers/training_dataset.py#L724-L784)与[执行器下载解包](../../../apps/training-executor/training_executor/worker.py#L1143-L1157) |
| G10  | `yoao/local_process_inference.py`          |    389 | 受管推理仍走部署队列。训练的 `local_process` 是独立的既有能力                                                                                                |
| G07  | `yoao_protocol_v2/model_asset_preparer.py` |    307 | 容器启动前 `prepare_assets`、外管直连和资产审批                                                                                                              |
| G07  | `yoao_protocol_v2/model_assets.py`         |    105 | 仅为协议定义，先核对外部 SDK 和插件消费方                                                                                                                    |

前七个实现共 4,492 行。加上 105 行协议是 4,597 行。相关七个测试文件另有 3,249 行，不列为删除目标。`yoao_credentials.py` 和 `yoao_host.py` 有真实命令入口，`yoao_node_agent.py` 只有部分函数被命令使用，均不在上述数字内。

## 3. 清理 PR

### C0 更正交付状态，查清哪些变更已被使用

- [x] 无前置。修改[原计划](1797559153_runtime-and-plugin-governance.md)的状态、勾选和 Outcome，收回 [Unreleased](../../../CHANGELOG.md#L39-L49) 中超出证据的表述。保留原提交索引，在[原验收台账](../evidence/1797559153_runtime-and-plugin-governance/run-ledger.md)末尾追加勘误和旧文件的固定提交引用，不覆盖历史。
- [x] 暂停按“17 项已完成”推广该分支。已部署环境禁止新增共卡、项目自助和未经核验的自动启用。保留现有任务恢复路径。不能把两次 `describe` 当成真实试训，也不能靠关闭新入口解除在途责任。
- [x] 将 G01 至 G06、G08、G09、G13、G14 标为部分接入，G07、G10 至 G12、G15 至 G17 标为主流程未交付。逐条保留已证实的窄结论。例如 G14 已改多卡探测和预览开关，不等于已有常驻 Agent。原计划的联合验收仍未通过。
- [x] 单项检查：对每个 G 记录入口、实际调用方、持久状态、可观察结果和失败用例。检查 Git 之外的入口，包括 `pyproject.toml` 包发现、已发 wheel、外部 Plugin-SDK 和 YOAO-Plugins、脚本、服务单元及运维文档。仓内无导入不证明未发布。
- [ ] 实机只读清点：在获准环境查迁移头、密文和项目私有行是否存在、受管进程记录、待办移除、在途训练与预览、旧卷及已安装服务。未获证据标“未知”，按已使用处理。不得打印密钥，不能拿日常库演练迁移。
- [x] 对照：以审查区间的 100 个文件为基线，用文件清单复算上表并核对 17 项状态。漏项、把模拟写成实机或未明依赖被列为可直接删除，任一项即阻断。此 PR 不改运行时，不测耗时。

### C1 删除并行实现，不删除原有保障

- [x] 依赖 C0。按上表顺序先拆 G16、G12 对 G11、G10 的引用，再删无人使用的生产模块。G15、G17 不把内存记录、第二套冻结流程或手造回执搬进已有服务。G07 先移除下载器，再按发布核对结果处理协议。
- [x] 逐段清理 `gpu/signing.py`、`yoao_lifecycle_contract/__init__.py`、`yoao_inference_contract/plugin_assets.py` 和 `plugin.py` 中仅服务这些分支的新增类型、辅助函数和导出。保留现用 Ed25519 签发与验签、容器收据、资产审批和 G04 的 `observation_token`。禁止整文件还原。
- [x] `bo0564` 已扩展数据库准备函数，不能随 Runner 删除。停止尚不支持的推理 `local_process` 新写入；先处理已存记录和已发布读者，再收窄写契约。未知或已有外部依赖的符号不删，不用占位实现顶替。历史 SQL、`bo0562` 至 `bo0564` 和下游迁移不改。
- [x] 单测：逐个归类 `test_gpu_{training_handoff,cross_carrier_sharing,non_container_qualification}.py`、`test_trainer_auto_qualification.py`、`test_training_dataset_snapshots.py`、`test_local_process_inference.py`、`test_model_assets.py`。能约束现有行为的，先把同风险断言放到真实调用方并跑通。只验证被删对象自洽的随实现退场。未来功能的用例保留在原验收条件，不留空测试。
- [ ] 实机：用安装后的制品跑受管容器预测、普通直连预测、一次训练及 ZIP 输入校验。未受管直连碰撞受管卡仍拒绝。保留现有 GPU 故障恢复和训练取消用例。打印 `CUDA_VISIBLE_DEVICES`、固定显存样本或预填 `train=passed` 不能证明实际执行。
- [x] 对照：用同一路径分类比较 C0 与候选的 `--numstat`，列出每个保留例外及调用方。生产源码净增或持有同一资源的第二套账本仍可启动即不合入。相同输入的预测结果、训练成员和制品摘要校验不得退化。

### C2 收回未完成的移除和项目自助入口

- [x] 依赖 C0。处理 `admin_plugin_installations.py`、`plugin_removal_orchestrator.py`、`ml_backends.py`、`project_direct_inference.py`、相关设置、SDK 和客户端。无已发布依赖且无在途数据时，撤回本分支新增的 `/remove`、状态查询及 `/direct-connect`，同步删除专属表单入口、配置和无人调用的实现。保留数据库历史。
- [x] G05 的[移除路由](../../../apps/api/app/api/v1/admin_plugin_installations.py#L1568-L1591)未提供停止回调，不能替代现有命令。已使用时先停新提交，按操作 ID、修订、启动收据与所属节点逐项核对，保留状态查询直至收尾。现有 [SDK 卸载](../../../packages/python-sdk/src/yoao/plugin_deployment.py#L1456-L1478)先退役再停容器，不能用 `retired` 当退出证据。旧的停用、排空、取消预留和恢复入口保留。
- [x] G06 的依赖返回 [ProjectAccess](../../../apps/api/app/deps.py#L340-L358)，新路由却读取用户 `.id`、请求[超管快照](../../../apps/api/alembic/sql/0488_settings_diagnostics.sql#L102-L111)，并调用不存在的 `set_project_pool_enablement`。已有部署先在服务端拒绝新自助写入，不能只隐藏按钮。发现私有行先隔离其全局发现、绑定、缓存和派发；无法证明隔离就停发，不清空 `scope_project_id`。保留原有项目启用和受控启动权限。
- [ ] 单测：跑 `test_plugin_marketplace.py`、`test_plugin_deployments.py`、`test_inference_routing_permissions.py` 和 SDK `test_openapi_contract.py`。覆盖旧客户端、离线节点、重复提交、旧修订、撤权以及跨项目猜 ID。
- [ ] 实机：用超管和两个项目负责人分别查市场、绑定、试跑和撤销。项目 B 看不到也用不了 A 的私有实例。断开 Runner 再恢复，核对容器、凭据和审计，不删除外部服务、模型卷或历史任务。
- [ ] 对照：在父提交和候选上用同一组授权操作计数。原有授权流程成功数不得下降；跨项目可见或派发、无证明停止、重复停止和重复退役均须为零。

### C3 修复真实安装读写，不把内部摘要加入公开协议

- [x] 依赖 C1、C2。G02 的[写入端](../../../apps/api/app/services/inference_topology_data.py#L475-L480)传入 `auth_token_sha256`，[SQL](../../../apps/api/alembic/sql/0562_inference_plugin_credential_encryption.sql#L89-L107)把它放回 `installation`，而[公开模型](../../../packages/python-sdk/src/yoao_inference_contract/plugin.py#L810-L820)禁止额外字段。修复存储与公开投影的边界，覆盖准备、重放、查询、列表、轮换、激活及退役。不得放宽 `extra="forbid"`。
- [x] 保留真实发送端解密。核对 [500 字符列](../../../apps/api/app/db/models/ml_backend_registry.py#L84)和原有令牌加密后的长度。必要时前向扩容，不截断。`plugin_credential_migration.py` 只有批处理函数，不能把 Alembic 升级当作存量回填。只保留接入受限运维入口的迁移逻辑，按修订条件更新、断点续跑，读回验证后才撤旧钥。
- [x] 单测：`test_inference_plugin_credential_encryption.py` 加真实 SQL 返回值与公开契约组合，覆盖最长存量值、旧明文、密文、错钥、重复准备、并发轮换和退役标记。加密失败不得降级写明文。
- [ ] 实机：在隔离 PostgreSQL 用受限服务账号跑新装和升级，分别接入直连与容器，验证探测、推理、轮换、重启和退役。检查库内值、公开响应及实际收到的鉴权类型，不记录令牌内容。
- [ ] 对照：以旧版可用安装路径为基线，重复同一注册意图只产生一个安装和一个单实例池。公开摘要泄漏、列表解密、错发密文、回填覆写新值均为零。失败先停写，保留双读和旧钥，不回滚到只识别明文的版本。

### C4 预检和注册共用一次定义的探测规则

- [x] 依赖 C3。G03、G04 保留默认 `strict`、分域名单、元数据硬拒绝、固定目标 IP 和现有直连弹窗。删除[预检自写 HTTP 流程](../../../apps/api/app/services/plugin_installation_observation.py#L1011-L1049)，复用[实际健康挑战和回显处理](../../../apps/inference/src/yoao_inference/backend_transport.py#L413-L465)。预检和提交各独立取新证据，不使用上次响应代替复查。
- [x] 两次都对完整观测结果计算摘要，再校验用户批准的子集。删除没有调用方的重复漂移分类。`plugin_egress_settings.py`、`host_guard.py` 中没有接到实际连接端的策略不得显示为已执行。检查探测、推理、控制和退役各自的连接权限，不能借简化默认开放私网、回环或其他扩展域。
- [x] 单测：`test_inference_egress_governance.py`、`test_plugin_precheck_and_drift.py` 和 `PluginMarketPage.test.tsx`。覆盖只批准部分能力、挑战缺失、换 boot、策略变更、重定向、混合 DNS 和撤权。
- [ ] 实机：超管从 `DirectInferenceConnectModal.tsx` 预检真实端点，取消一项回流授权再提交，刷新并实际预测。仅撤回的能力不可用。对端发生漂移时拒绝旧确认，保留不使用预检的合法既有流程。
- [ ] 对照：同端点对比原注册请求记录，每次预检只需一组正常的健康与配置请求，预检写库次数、拒绝目标收到的请求数和未授权能力增量均为零。故障只撤预填入口，不撤安全校验。

### C5 让初始化凭据可消费，保证训练和预览可以重放

- [x] 依赖 C0。G01 保留 `yoao-init.py` 的生成、备份、恢复和轮换。将 `yoao_credentials.py` 的凭据映射与 `config.py`、Compose 和真实进程统一。当前初始化写 `TRAINING_EXECUTOR_TOKEN_PATH` 并清空直值，[执行器](../../../apps/training-executor/training_executor/worker.py#L415-L422)读 `_FILE` 或直值，[API](../../../apps/api/app/api/v1/training_runs.py#L81-L92)读设置值。迁移现有文件引用后去掉无消费者的变量，不换掉已有密钥，不把租约签发钥交给节点。
- [x] G13 新签发分支[先计算令牌再填资源](../../../apps/api/app/services/training_runs.py#L1045-L1057)，[重放](../../../apps/api/app/services/training_runs.py#L876-L895)却用已填资源。训练和预览读取的 `fence_token` 也不是 [SQL 分配的围栏](../../../apps/api/alembic/sql/0525_ism_training_execution_fence.sql#L72-L93)。在 `training_runs.py`、`training_previews.py` 及对应数据访问层统一规则：在同一受锁领取事务确定用途、资源、对象、claim、真实代次与密钥版本，再保存匹配摘要。重放使用原身份和版本，旧钥仅服务已绑定的在途作业。复用现有数据库围栏，不另发一套许可。
- [x] `node_agent_auth.py` 的内存配对表未替换执行器鉴权和 Runner 超管凭据。把仍被使用的子进程环境清洗移到实际启动边界，再删除无消费者的配对和授权模拟。不要把修复租约称为完成节点分权。
- [ ] 单测：`test_yoao_init.py`、`test_training_runs.py`、`test_training_previews.py`、`test_training_execution_lease_fence.py`。覆盖启用独立签发钥、首次响应丢失、轮换、重启、换槽、强制释放、迟到完成与原任务补传。
- [ ] 实机：从新生成配置启动隔离 API 和执行器，分别领取训练和 CPU 预览。提交已落库但响应中断后用同一 claim 恢复，再轮换、上传并完成。换节点、过期围栏及跨用途重放均被拒。
- [ ] 对照：按相同故障序列比较父提交与候选的尝试 ID、制品清单和租约记录。每个领取只产生一次有效执行，错发、重复发布和提前释放均为零。异常时停新领，按原身份收尾，不能清空租约重跑。

### C6 用已有监督器恢复宿主训练，不再造执行器

- [x] 依赖 C5。G14 的 [systemd 单元](../../../infra/systemd/yoao-node-agent.service.in#L7-L14)只执行 `status`，[CLI](../../../scripts/ops/yoao-node-agent.py#L37-L75)打印拓扑后退出。撤掉这个常驻服务声明和未消费的 `TRAINING_SUPERVISOR_MODE`。用已打包的 `python -m training_executor.worker` 作为宿主训练启动命令。状态来自实际 PID、心跳和租约，不来自预设计数。
- [x] `scripts/ops/yoao_node_agent.py` 不再拼 Docker 参数。把必要的本机 daemon、路径、设备和权限检查放到 `worker.py`、`plugin_runner.py` 及共享 `ContainerRuntimePort`。保留按 UUID 选卡、每槽私有状态和锁、日志恢复、进程组回收。仅一个明确指定的监督器启动 CPU 预览，其余关闭内嵌预览。不能全部关闭，也不额外造预览调度器。
- [x] 先停新领，排空旧作业、预览与补传，核对宿主进程组、容器、收据和数据库租约。备份旧卷及身份，按槽迁移完整工作目录并只读对账，不只复制两个 JSON。旧监督器退出后才切换。保留 [Runner 安装脚本](../../../scripts/ops/bootstrap-remote-deployer.sh#L182-L211)和部署循环，直到替代入口实际承担本机和远端任务。已删的 DooD 叠加文件不恢复，桥接 Dockerfile 只在确认没有构建和升级消费者后退役。
- [ ] 单测：执行器的 assignment、预览恢复、作业启动及 `test_plugin_deployments.py`。继续使用 `yoao-trainer/v1` 拉取式一次性作业、断网容器、只读输入和模型、独立可写输出、资源上限、心跳围栏、断点续训和产物哈希。裸进程只允许运维预授权的受信入口，不能证明 OS 隔离时拒绝，不能从容器静默降级。
- [ ] 实机：用宿主绝对路径跑容器训练，另在无 Docker 节点跑受信本地训练。验证输入不可写、输出可回读，训练子进程没有控制凭据和 socket。双槽并行检查 UUID 与唯一预览。杀监督器后恢复、取消、断点继续，另验原 Runner 仍能部署。退出不明保持隔离，回退只用能读现有日志的宿主版本。
- [ ] 对照：用同一冻结版本、同一训练器比较迁移前后的事件、结果和制品。每槽并发有效作业至多一个，每节点预览消费者恰好一个，桥接容器、注入 socket 和未记账占用均为零。此时仍要求推理与训练使用独立物理资源。

### C7 删除重复的本体启动配置

- [x] 依赖 C5。G08 的 [compact 叠加](../../../infra/compose/docker-compose.compact.yml)只调整三个组的并发，不是合并容器。保留默认栈、资源上限、恢复与控制队列专用权限及单例 Beat。`runtime_manifest.py` 只保留真实启动端消费的字段；服务数量和覆盖检查从实际 Compose 配置与队列路由核对，不手写第二份库存。
- [x] G09 的 `yoao-host.py` 会启动进程，不能按死代码删。保留一份进程命令定义，去掉 systemd 直接把 `%i` 当队列名的重复配置。`cpu`、`gpu-control`、`jobs-recovery` 不等于 `ml.cpu`、`gpu.control`、`jobs.recovery`。校对每个角色最终能读到的配置，包含 dotenv 回读。`migrate` 只运行 Alembic，不得宣称已授权；未启动的 Web 网关不得计为就绪。
- [x] 单测：`test_runtime_topology_manifest.py`、`test_assembly_compose_overlays.py`、`test_yoao_host.py`、`test_compose_mail.py` 及重启、恢复脚本用例。核对各栈实际订阅和授权，不能靠放宽恢复脚本的项目识别规则支持 compact。
- [ ] 实机：隔离环境对照默认和精简配置，逐队列投递并读回结果，重启一次验证 Beat 与恢复任务。无 Docker 环境用真实 API 和 Worker 验证启动、退出、权限和日志。仅启动 `sleep` 子进程不算本体可用。
- [ ] 对照：切换前先量同负载默认栈的常驻内存和控制、恢复队列入队至执行的 p95。至少三轮交替；精简栈未降低内存、延迟中位数超过基线的 110%、漏订阅或重复调度均不推广。波动掩盖差异则保留默认栈。回退先排空再恢复原订阅，禁止双 Beat。

## 4. 何时重新做被撤下的能力

> 原[联合治理计划](1797559153_runtime-and-plugin-governance.md)已归档。下表记录清理时的重开条件，不再规定产品优先级。安装与更新的范围和顺序见[新草案](1797580472_plugin-installation-and-updates.md)。

下列条件只约束重新立项，不计入本轮清理。每次最多重开一个用户流程，先交实际入口、调用方和失败用例，再决定是否需要新模块。

| 顺序 | 原项                        | 允许重新开放的证据                                                                                                                                                                                                                                                                                                            |
| ---- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | G13、G14 节点分权与统一安装 | 一次安装管理原 Runner、每槽监督器和唯一预览。本机和远端用限节点、用途、槽与作业的凭据跑通部署、训练、预览和撤权。重启后配对不丢，节点不持有超管通用 Key。迁完调用方再删旧安装入口                                                                                                                                             |
| 2    | G15 训练器自动接入          | 复用 `TrainerContainerOnboardModal.tsx` 与[现有 Runner](../../../scripts/ops/plugin-deployer-runner.py#L1781-L1819)。将第二次 `describe` 换成隔离的 `validate-config` 和真实 `train`，核验成员、事件、结果、权重、取消和退出。标签先锁摘要。失败不得启用，试训产物不可发布。容器和受信本地包均能免填三份 JSON 后，才撤手工主入口 |
| 3    | G16 受管容器与训练交接      | 在原 GPU 准入、Redis 账本、数据库训练租约和节点 `spawn_intent` 上完成同代互斥。先阻止新推理，再排空、签名 `/unload`、验证实际回收、独占训练，确认退出后按需恢复。租约超时、取消和强制释放不算物理退出。故障隔离不影响另一张卡                                                                                                 |
| 4    | G17 同机只读输入            | 可独立于共卡。只给正式冻结版本增加可选只读视图。跨容器、本地和远端 ZIP 核对逐文件字节与实际加载成员。命中时 ZIP 下载和解压为零；未命中可回原路径，篡改、撤权或越根须拒绝。并发占用和崩溃恢复期间禁止回收                                                                                                                      |
| 按需 | G03 至 G06 的扩展授权与移除 | 精确目的和撤权约束实际连接；项目范围贯穿列表、缓存、绑定、路由和执行；所属 Runner 按修订与启动身份提交停止证明。分别验证跨项目拒绝和断线续办后再恢复对应入口                                                                                                                                                                  |
| 按需 | G07、G10、G11、G12          | 有真实 SDK、插件和平台端协商后才恢复按需权重。推理进程先做受管 CPU 安装与卸载，再用真卡证明至少两代加载和卸载，最后接入原仲裁器。未通过的 D1 直连继续拒绝碰撞，不扩大 G16 范围                                                                                                                                                |

## 5. 验收和交付

- 每个 PR 记录父提交、候选提交、实际角色、输入、成功结果和失败结果。父提交已坏的流程以最近可运行版本对照，不能把失败或跳过当成更快。涉及设备、角色、部署方式的结论分别记录，不互相替代。
- 数据库变更只在已核实的临时库运行 `scripts/validate_migrations.py`，覆盖新装、升级、受限账号与旧任务。API 变化同步 OpenAPI、`pnpm openapi:check`、`pnpm codegen`、SDK 分类与操作目录。用安装后的 SDK 验证，不能只测仓库源码。
- Web 变化用独立 `agent-browser` 会话操作真实控件并刷新核对；部署变化用真实终端检查进程、请求、队列与持久状态。按影响更新 `.env.example`、`DEV.md`、`README.md`、`CHANGELOG.md` 和 YOAO-Docs。清理不指定发布版本。
- 最终复跑同一项目的既有流程：安装、试推理、冻结、独立资源训练、中断恢复、产物回读、候选模型试用、授权发布与退役。对照新旧入口数量、手写源码净变化、已迁调用方、仍保留的兼容读取端及其移除条件。**清理通过不等于原 17 项全部交付。**

## 当前状态

已完成全部 8 个清理切片（C0–C7）的本地源码清理、断点修复与本地单测验证；累计相对 `7fca778bc` 手写源码净减 **`-7,112` 行**（总计净减 `-11,213` 行），Alembic 迁移头收敛为单头 `bo0565`。所有需要独立 PostgreSQL、真实浏览器或远端宿主的实机与对照项按约定保持未勾选。完整减量报告与验证记录见 [cleanup-run-ledger.md](../evidence/1797568504_runtime-governance-cleanup/cleanup-run-ledger.md)。

## Outcome

- Landed cleanup commits (on `deploy/deploy-opt` atop `7fca778bc`): C0 (`cbf7b8878`), C1 (`a19daa483`), C2 (`01b705d99`), C3 (`9feff6bae`), C4 (`2d78d746e`), C5 (`1bce653dc`), C6 (`6f9d1622c`), and C7 (current commit)
- Handwritten source net change (`7fca778bc` -> C7): **`-7,112` lines** (`+563 / -7,675`, excluding tests/generated/docs/migrations)
- Release milestone: Not yet determined
- User / Developer documentation: Updated [1797559153_runtime-and-plugin-governance.md](1797559153_runtime-and-plugin-governance.md), [run-ledger.md](../evidence/1797559153_runtime-and-plugin-governance/run-ledger.md), [cleanup-run-ledger.md](../evidence/1797568504_runtime-governance-cleanup/cleanup-run-ledger.md), and `.env.example`
- CHANGELOG: Overstated `[Unreleased]` block withdrawn in C0
- Remaining work: Superseded and archived. `bo0562–bo0565` were squashed into `0001_baseline.py`, and subsequent plugin/runtime governance moved to [1797924354](../1797924354_plugin-simplification-and-marketplace-unification.md). The C7 Compose compact memory/p95 benchmark is carried over to [ROADMAP.md](../../../ROADMAP.md); any withdrawn capability (G05–G07, G10–G12, G15–G17) still requires separate approval per Section 4.

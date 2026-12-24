# YOAO 插件修复与优化：网页操作、更新恢复和远端执行

> Status: superseded (archived)。F01、F02、F03、F06、F07、F08、F11 及 F04 隔离制品实机已通过（详见[执行台账 Run 9](../evidence/1797742476_plugin-operations-and-recovery/operations-run-ledger.md#run-9)）。F05、F13、`bo0569→bo0571` 迁移与联合验收已被 [1797924354](../1797924354_plugin-simplification-and-marketplace-unification.md) 与 `0001_baseline.py` 替代；剩余仍有效的 **F10（容器资产入库与离线导出复用）**、**F12（Runner 平台新鲜认证心跳上线判定）** 与 **F14（SIGTERM 持久化全部 >500 条未确认试训日志）** 已转记至 [ROADMAP.md](../../../ROADMAP.md)，本计划归档不再整份继续验收。

用户点“查看日志”不应启用已停用的实例。网页显示哪个实例，后续操作就作用于哪个实例。平台失去连接时，应能区分操作未发生、已经完成和结果未知。远端节点必须能从网页授权开始，实际领取任务、读取样本并交回结果。

本计划补充[上一轮修复计划](1797655886_plugin-reliability-and-desktop-handoff.md)，不重做已经通过的工作，也不增加日常 PR 合并条件。[上轮 Run 2](../evidence/1797655886_plugin-reliability-and-desktop-handoff/repair-run-ledger.md)已记录双机 GPU、四种更新方式、长日志、标准 MinIO 断线恢复和模型发布。沿用这些结果，补验入口、异常时序和部署差异。独立会话传过字节不等于网页能建立会话，正常完成 563 条日志不等于关机时能恢复未确认批次。

## 怎么执行

- 先做 F01、F02、F06，避免误删实例、意外启用和训练槽位被占用。F03 和 F04 分别依赖通道队列和可信候选，提前并行处理 F11 和 F09。F05 可独立推进。下图表示联合验收的依赖，不要求把改动放在同一 PR。
- 每节独立记录实现、回归、实机三项结果。实施前核对最新代码和已有证据。已修部分先跑同风险用例，只补未覆盖的调用方。下列问题来自静态审查，不把推断写成复现记录。
- 继续使用现有部署作业、Runner、安装收据、训练尝试和存储网关。HTTP 与本地队列共享业务规则。只在网络、进程、设备或存储边界制造故障，不替换正在验收的切流判断、授权、资格校验或完成回执。

```mermaid
flowchart TD
    F01[F01 切流对账] --> F07[F07 新实例操作]
    F02[F02 只读操作与恢复] --> U[更新与管理复验]
    F07 --> U
    F09[F09 可信候选] --> F08[F08 定时顺延]
    F08 --> U
    F09 --> F04[F04 免目录安装]
    F04 --> F10[F10 权重与离线包]
    F10 --> I[安装与导出复验]
    F11[F11 队列隔离] --> F12[F12 节点上线]
    F12 --> F03[F03 通道建立与探测]
    F03 --> F13[F13 撤销与回收]
    F13 --> N[双机传输复验]
    F05[F05 本地包试训] --> T[训练与预览复验]
    F06[F06 分发失败收尾] --> T
    F14[F14 日志恢复] --> T
    N --> T
    U --> G[回填原计划对应证据]
    I --> G
    T --> G
```

## 一、更新、回滚和实例管理

### F01 切流超时后不能把“暂时查不到”当成“未提交”｜R1、R2、R7

- [x] **实现。** [切流接口](../../../apps/api/app/api/v1/admin_plugin_deployments.py)与状态核查按同一作业和实例对加锁，保留现有池锁顺序、项目绑定、修订和审计事务。取锁后重新读取已提交结果和实际引用。锁被占用、记录缺失、读取失败或绑定不一致时，结果为未决。未决作业允许按原身份继续对账。决定放弃时，在同一互斥范围内持久化终止决定，拒绝迟到提交。只有确认原请求不会再提交、候选也无引用时才允许回收。
- [x] **恢复。** [Runner](../../../scripts/ops/plugin-deployer-runner.py) 在发请求前保存切流阶段。已提交则续办排空，不再切流。未决则保留两侧收据、运行实例和节点核查锁。`run_job`、启动恢复和队列顶层 `requires_inspection` 以未决结果及持久记录为准，不按最后一条进度文本解锁。SSH CPU 蓝绿更新也执行同一规则。
- [x] **回归。** 扩展 [test_plugin_updates.py](../../../apps/api/tests/test_plugin_updates.py)。两个独立 PostgreSQL 连接通过事务屏障控制顺序：切流已写未提交时先查询，分别放行提交和回滚。再覆盖核查先于原请求、提交后丢回包、核查超时、作业 ID 配错实例、Runner 崩溃重启。不得用固定等待替代屏障。
- [x] **实机。** 在本机与 SSH 节点分别注入响应丢失。核对原项目请求落点、两侧进程、持久作业和旧任务。结果未明时清理次数为零，限制第二次更新或卸载。已提交作业最多切流一次，未确认停流时不显示已停流。

### F02 查看日志、停止和恢复必须是不同动作｜R3、R4

- [x] **实现。** `PluginMarketPage.tsx` 只为明确的恢复操作传 `reconcile_job_id`，不回退到节点上第一条待核查作业。[队列](../../../apps/api/app/services/plugin_deploy_operations.py)和 Runner 同时约束动作与目标。日志和预检只读，无法安全读取时解释原因。停止或卸载不得转为激活。恢复须核对目标指纹、安装 ID、未决作业和真实启动身份。
- [x] **恢复。** 从生命周期证据 `launch` 按执行方式保存容器 ID 或 uv 的 PID、进程组、启动时钟和代次。禁用前核对提交时修订及身份。本机重启激活已提交但响应丢失时，[SDK](../../../packages/python-sdk/src/yoao/plugin_deployment.py)和 Runner 先比对 `restart_candidate.launch` 与平台结果，不凭旧 `launch` 拒绝已提交的新进程。无法匹配时保留核查状态。
- [x] **回归。** 在 `test_plugin_ssh_deploy.py`、`test_plugin_deployments.py` 和 `PluginMarketPage.test.tsx` 覆盖禁用实例有未决启动时查看日志、预检、停止、明确恢复及跨实例误匹配。覆盖远端 CUDA 资格完成后启动失联且清理失败。启动前持久化阶段，失败后不能因停在 `qualifying` 就解锁。驱动版本变化须重新取得资格报告。
- [x] **实机。** 两个浏览器会话分别持有旧页面和新启动身份。核对日志操作前后流量、修订与进程不变，旧命令不影响新代。断开 SSH 再恢复，仍只有一个受管进程。真卡上核对驱动、镜像与设备证据，禁止退回 CPU。
- [x] **本机异常退出。** 同一次系统启动内，部署节点核实原 CPU uv 进程和进程组均已消失、端口空闲。平台核对所属作业、修订和原启动回执，再按正常排空流程恢复。已从网页重启到新代次并退役。不能用端点超时替代退出证明，也不适用于 GPU 或 SSH 实例。

### F07 切流后详情和写操作一起切换到新实例｜R7、R9

- [x] **实现。** [详情弹窗](../../../apps/web/src/pages/PluginMarket/PluginGovernanceDetailModal.tsx)接收 `InferenceUpdateSection` 的 `onSuperseded`，由详情选中项统一决定标题、版本、权限、修订和操作 ID。旧实例退役后刷新列表和详情。新实例尚未确认时暂停写操作。忽略旧轮询的迟到结果，关闭或切换详情后停止旧轮询。
- [x] **回归。** 在 `PluginGovernanceDetailModal.test.tsx` 和 `InferenceUpdateSection.test.tsx` 从父弹窗触发 A 更新为 B。让 A 的轮询晚于 B 返回，再执行检查、保存策略和二次更新。断言三个实际请求都指向 B。覆盖回滚仍指向 A、连续换版、刷新后恢复和新实例不可见。
- [x] **实机。** 不关闭弹窗完成一次更新和一次策略修改。核对网页、请求和平台记录属于同一安装。退役实例不得收到新的写入。

### F08 定时顺延与检查结果不能被旧作业覆盖｜R5、R7

- [x] **实现。** [更新服务](../../../apps/api/app/services/plugin_update_service.py)分别表达当前作业、最近一次检查和最近一次执行或顺延。`sched-defer-*` 没有队列作业时仍按业务发生时间比较，不要求与旧作业 ID 相等。过期结果不能覆盖较新的成功或失败。保留正在执行的真实作业，不为显示顺延伪造作业。
- [x] **回归。** 扩展 `test_plugin_updates.py`。先完成一次更新，再让 Beat 因忙碌顺延。覆盖上一项为成功或失败、重复顺延、历史作业清理、忙碌解除以及手动与定时同时触发。核对 F09 固定的候选不被非刷新查询覆盖。
- [x] **实机。** 网页刷新后仍显示本次顺延时间和原因。任务排空后只产生一次更新。核对实际运行版本与检查时选定的制品一致。

## 二、官方插件、权重和离线交付

### F09 官方身份绑定到目标机和完整制品｜R5、R6、R7

- [x] **实现。** [目录同步](../../../apps/api/app/services/plugin_catalog_sync.py)、[目标解析](../../../apps/api/app/services/plugin_image_resolver.py)和提交作业共用一次完整的候选选择。记录目录来源、插件 ID、版本、目标系统与架构、设备、运行模式、Python、入口、依赖锁和包摘要或 OCI 摘要。SSH 以远端事实为准。检查时已解析的 OCI 标签不能在提交或定时评估时退回浮动标签。
- [x] **信任边界。** API 不允许请求自带的 `candidate_package_url` 和 `candidate_package_sha256` 取代可信目录证明。Runner 在安装和更新的本机、SSH 两条路径核验实际包、版本及目标。新目录缺包、摘要或匹配目标时清除旧候选并提示原因，保留运行实例。同名、相同入口和锁文件不足以判为可信或 `no_change`。
- [x] **回归。** `test_plugin_target_artifacts.py`、`test_plugin_updates.py` 与 SSH 用例覆盖同标签换摘要、检查后上游变化、新版字段缺失、替换下载地址及自报摘要、同 ID 与锁但包内容不同、目标架构不同。被拒绝的候选不得执行安装脚本或停旧实例。
- [ ] **实机。** 从网页与定时入口分别更新不带手填候选的实例。对照目录发布引用、作业锁定摘要、目标机文件或镜像、实际模型版本。无法取得 `YOAO-Plugins` 正式发布证据时，目录联验保持未通过。

### F04 官方 uv 插件无须手填源码目录｜R5、R6、H1

- [x] **实现。** [安装弹窗](../../../apps/web/src/pages/PluginMarket/InferenceContainerDeployModal.tsx)区分官方自动取包和显式受控目录。字段显示、`required`、按钮禁用、提交和重试使用同一个选择结果。官方包有效时不要求 `allowed_build_roots`。手填路径仍核验受控根目录。切到 SSH 后按远端预检重新解析，不沿用本机结果，也不清空后永久要求路径。
- [x] **回归。** `InferenceContainerDeployModal.test.tsx` 通过表单按钮真实提交，覆盖空路径、空根目录、手填越根、过期草稿、切换设备和目标后旧解析迟到。API 与队列只接受一种包来源。无匹配包时说明哪个目标条件不满足。
- [x] **实机（隔离制品）。** 无预置插件源码和目标包缓存的本机、独立 SSH 节点均已完成安装、试跑、更新和停包源重启。已核对目标机进程、归档摘要与解包文件，未手动复制目录、修改环境文件或填写摘要。未取得正式上游包，不能替代 F09 和「安装与导出」联验。见[台账 Run 6](../evidence/1797742476_plugin-operations-and-recovery/operations-run-ledger.md#run-6)。

### F10 安装、重启和离线导出复用已验证的包与权重｜R6、H1

[Run 8](../evidence/1797742476_plugin-operations-and-recovery/operations-run-ledger.md#run-8) 已验证托管 uv 实例的按需授权、缓存复用和卸载引用。[Run 9](../evidence/1797742476_plugin-operations-and-recovery/operations-run-ledger.md#run-9) 补验两台机器上的 GPU 资格、真实模型推理和撤权拒绝。容器资产入库、离线导出与无外网目标机推理仍按下列条件验收。

- [ ] **实现。** 容器准备资产后复用已核验的 `assets.json` 或 `asset-descriptor.json`，不依赖额外的 `catalog_weights` 或 `pretrained-assets.json`。按资源摘要和安装引用写入[制品缓存](../../../packages/python-sdk/src/yoao/plugin_artifact_cache.py)。[离线导出](../../../scripts/ops/plugin_bundle_exporter.py)按已验证身份查找自动下载的 uv 包和权重，不要求复制到源码根目录，不扫描含令牌的整个安装目录。
- [ ] **回归。** `test_plugin_offline_bundle.py` 与 `test_plugin_artifact_cache.py` 从实际安装产物开始，不另传搜索路径。覆盖仅标准描述符、并发安装、损坏缓存、许可证变化、取消、两个版本共享权重和先卸载其中一个。读取、批准与再分发分别判定。
- [ ] **实机。** 关闭下载源，分别导出自动安装的容器与 uv 插件。在无外网、无缓存目标机启动并实际推理。相同可复用权重的重复下载为零。缺件不标完整，不导出受限权重、平台凭据或私钥，仍在使用的资源不得回收。

## 三、宿主服务与远端数据通道

### F11 普通 Worker 和 Beat 不得改写部署队列｜R8

- [x] **实现。** 调整[生产 Compose](../../../docker-compose.lan-prod.yml)、[部署覆盖文件](../../../infra/compose/docker-compose.plugin-deployer.yml)和实际状态目录。把私有队列与更新策略、通道状态分开。API 和获准的本地 Runner 按职责访问队列。定时消费者通过受限提交入口申请更新，不直接写任意作业。Beat 只调度。批量 Worker 只取得所需的状态或受限操作，不能写队列、节点心跳和安装收据。
- [x] **迁移与回归。** 保留已有未决作业、策略和通道代次。切换路径时禁止新旧目录同时接受写入。检查合并后的 Compose 配置和真实运行账号。分别从普通 Worker、Beat、API、Runner 验证允许操作与拒绝操作，不以令牌变量为空代替文件权限验证。
- [x] **实机。** 全新部署和已有状态升级各跑一次。网页改策略，定时任务读取并按授权执行。单张与批量可读取同一有效授权。普通服务不能创建、覆盖、删除部署作业，也不能读取部署凭据、一次性 SSH 密钥或 Docker Socket。

### F12 Runner 在线以平台收到有效心跳为准｜R8、H1

- [ ] **实现。** [初始化命令](../../../scripts/ops/yoao-init.py)区分配置就绪、服务已安装、进程已启动、平台已配对和可领取。`systemctl --user is-active` 仅证明本机服务状态。使用目标 API 上匹配 `deployment` 和 `runner_id` 的本次新鲜认证心跳判断上线。初始化早于 API 启动时给出待配对状态和复查办法，不循环重装。
- [ ] **回归。** `test_yoao_init.py` 覆盖进程活跃但 API 未启动、令牌错误、旧心跳、同名其他 Runner、启动稍迟、超时后恢复及重复初始化。凭据不得出现在错误信息中。
- [ ] **实机。** 全新 Compose 和无 systemd 的宿主管理模式各验证一次。先让服务启动但无法认证，再恢复连接并从网页领取一个真实作业。经授权重启独立测试宿主，核对节点配对、进程数和未决作业。不得为验收重启共享开发机。

### F03 网页授权后真正建立可用的 SSH 通道｜H2、H3

- [x] **实现。** 从网页的[推理授权](../../../apps/api/app/api/v1/admin_inference_data_channels.py)和[训练授权](../../../apps/api/app/api/v1/training_runs.py)进入现有队列。统一 `open_inference_data_channel`、`close_inference_data_channel`、`open_training_data_channel`、`close_training_data_channel` 的动作白名单、请求类型、节点能力、进度及结果。授权记录绑定目标、Runner、代次和期限。开通时按作业消费一次性凭据，不把密码或私钥写入队列。提交失败不留假连接或可重用凭据。
- [x] **连接与探测。** Runner 独立管理[推理会话](../../../scripts/ops/plugin_data_channel.py)和[训练会话](../../../scripts/ops/training_data_channel.py)。安装连接用完即断。用同代实际消费者读取获准字节，训练另用槽位认证验证控制回程。缺少探测令牌、仅有 PID、心跳失效或旧代上报都不能置为已连接。真实执行远端探测命令并检查返回字节，不用构造成功标志代替。
- [x] **实际消费者。** 宿主 uv 与桥接容器分别验证网络命名空间。远端宿主 `127.0.0.1` 不能直接作为桥接容器的输入地址。只开放指定任务的受限入口。让 `training_node_registry.py`、`training_node_provisioner.py` 和 `plugin_ssh_deployer.py` 把已验证的 `control_channel_port` 交给实际槽位的 `TRAINING_API_URL`。换端口和重连时同步监督器，不重启仍持有有效租约的训练进程。
- [x] **回归。** 补齐 `test_inference_data_channel.py`、`test_training_remote_channel.py`、`test_plugin_ssh_deploy.py` 和节点安装用例。贯穿正式 HTTP 请求、队列领取、一次性凭据消费、会话、状态回报及真实调用方。保留现有独立会话测试，不把直接调用 Runner 私有方法或手工传入 `control_path_verified=True` 作为端到端证据。
- [x] **实机。** 两台独立主机、两个 Docker Daemon、无共享目录。分别验证双向 LAN、仅可出站 SSH、完全阻断回程。网页授权后，实际完成图片解码、单张与批量预标注、远端训练领取、续租、预览和产物回读。回程被阻断时显示失败方向，不签发不可用地址。未授权读取字节、额外管理端口和重复派发均为零。入口与边界见[台账 Run 6](../evidence/1797742476_plugin-operations-and-recovery/operations-run-ledger.md#run-6)。

### F13 等待连接时也能撤销，迟到回执不能重新开启｜H2、H3

- [ ] **实现。** [通道面板](../../../apps/web/src/pages/PluginMarket/InferenceDataChannelPanel.tsx)在 `channel_authorized`、`channel_connecting` 及已连接状态均提供撤销或断开。先使授权失效，再取消待领取作业或关闭原代会话。区分已撤权和远端尚未确认回收。旧代成功回执不得覆盖撤销或新连接。
- [ ] **回归。** `InferenceDataChannelPanel.test.tsx` 与通道接口覆盖刚授权即撤销、连接过程中撤销、重复断开、超时、旧连接迟到、Runner 重启和重新授权。核对刷新后状态。训练取消通道不得伪造进程退出或释放独占租约。
- [ ] **实机。** 在授权、建连、传输三个时点分别撤销。原授权不再允许新读写，确认目标监听端口和会话回收。重连后旧授权仍失效，重试不重复执行推理或训练。

## 四、训练、预览与日志恢复

### F05 可信本地训练器按可领取槽位选择｜R10

- [ ] **实现。** [试训弹窗](../../../apps/web/src/pages/PluginMarket/TrainerContainerOnboardModal.tsx)从获准的在线执行器能力选择本地训练器，提交 `plugin_id` 及指定的 `target_resource_id`，不从容器镜像解析结果借用 ID。切换交付方式时清除旧选择。白名单路径由节点核实，网页路径不能授予信任。
- [ ] **回归。** [资格入口](../../../apps/api/app/api/v1/admin_trainer_plugins.py)在新建和重试时按心跳新鲜度、用途、执行模式、目标槽位与插件身份筛选，和领取条件一致。覆盖仅 A 允许却指定 B、历史离线租约、仅有预览槽、切换镜像后旧 ID 残留、白名单被撤销。入口批准后领取时仍须复核。
- [ ] **实机。** 从空白表单直接选择可信本地包，完成试训、失败重试、正式训练和预览。无需先解析容器镜像。无合格节点时说明原因，不创建永久排队任务。试训不得发布模型。

### F06 领取提交后分发失败必须能收尾｜R10、H3

- [x] **实现。** [训练分发](../../../apps/api/app/services/training_runs.py)和[预览分发](../../../apps/api/app/services/training_previews.py)复用正式失败回执和围栏。材料准备失败使用协议允许的 `preparation_failed` 与 `preparing`，不传未定义的 `material_distribution_failed` 或 `distribution`。使用真实 `process_exited` 语义，不用 `exited=True` 代替证据。仅确认材料从未交付且进程不可能启动时按未启动失败收尾。交付结果未知时按原尝试核实，保留租约。
- [x] **一致性。** 事务回滚后按当前尝试、执行器、启动身份和租约重新核对。检查完成写入结果，再同步业务作业与槽位。补偿失败保留原错误和可恢复记录，不能吞掉异常或提前显示“已释放槽位”。迟到回执不得释放新尝试的租约。
- [x] **登记存储。** 经[存储网关](../../../apps/storage-gateway/src/yoao_storage_gateway_runtime/saved_io_training.py)上传预览时保留 `preview-id`、`input-digest` 和已校验正文的 `sha256`。图片、掩码、报告和检查点按各自许可读写。提交回包丢失后核实原版本和回执，不重复发布，不以 HEAD 成功代替内容校验。
- [x] **回归。** `test_training_runs.py`、`test_training_previews.py`、`test_ism_training_execution_fence.py` 与存储网关用例覆盖领取刚提交就签发失败、回程断开、失败收尾再次失败、响应丢失和已换代。独立读取尝试、业务作业、租约及下一次领取结果。
- [x] **实机。** 用真实登记存储分别验证含实例掩码的冻结集远端训练、相同原图的检测冻结集 CPU 预览。分割预览须按现有协议拒绝。核验实际成员、预览元数据、权重和回读摘要。分别在材料签发、下载和上传时中断。已确认未启动的任务不占槽，状态未知时不允许第二个执行器并发接管。

### F14 SIGTERM 后保留全部未确认试训日志｜R10

- [ ] **实现。** [执行器](../../../apps/training-executor/training_executor/worker.py)沿用 `log_start_seq`、`acked_log_seq` 和现有恢复记录。按服务端确认位置推进。关机时持久化全部未确认批次及终态意图，重启先核对原尝试，再依序补发，每批最多 500 条。只在终态已确认且物理进程已退出后清理。不能只保存余下日志的前 500 条。
- [ ] **回归。** `test_trainer_trial_execution.py` 联合 `test_trainer_trial_qualification.py` 覆盖 499、500、501、1001 条。分别在首次确认前、确认已提交但回包丢失、最后一批发送中、终态提交后触发退出。再测 `422`、旧代回执和重复恢复。比较完整有序日志内容，不能只断言总条数。
- [ ] **实机。** 用会产生多批日志的真实训练器，在未确认日志超过 500 条时向隔离执行器发送 SIGTERM。重启后核对平台首尾内容、批次交界、终态及后续领取。无丢失、无重复、无重复试训，失败诊断可见。

## 联合验收与交接

- [ ] **更新与管理。** 同一项目从 A 切到 B，经历响应丢失、Runner 重启、网页刷新、策略修改、定时顺延、坏版本回滚和安全退役。核对受理时的任务版本与后续新请求落点。平台、本机、远端和网页对同一次操作给出一致结果。
- [ ] **原项目选择复验。** 顺带复验 R9 同入口的三种情况。续办实时探测失败后不能用旧池直接启用。默认流水线 A、试跑 B、手动改选 C 时，请求确实发往 C。B 被撤权且只剩 A 时仍能明确选择 A。覆盖 `ConnectInferenceServiceModal.test.tsx` 和 `ProjectPreannotateWorkspace.test.tsx`，不修改已保存流水线。
- [ ] **安装与导出。** 在无预置源码的本机和 SSH 目标完成官方制品解析、安装、更新、权重复用、离线导出、冷启动和真实推理。记录下载字节、最终摘要、实际加载文件与卸载后的引用。上游正式发布与本地目录测试分开记录。
- [ ] **双机训练。** 从网页授权开始，使用现有正式执行器和登记存储完成冻结、试训、预览、训练、取消恢复、候选试用、发布与原项目推理。分别验证短暂断网和超过租约期限的断网。标准 MinIO 与登记存储结果分列。
- [ ] **数据库与权限。** 沿用[合并后的单条迁移](../../../apps/api/alembic/versions/0571_trainer_trial_logs_and_module_access.py) `bo0569 → bo0571`，不恢复 `bo0570`、不改历史 SQL、不用 `stamp` 跳过中间状态。只在确有新持久化契约时另行评审前向迁移。保留跨模块授权维护者确认项。权限变更须用隔离 PostgreSQL 和真实受限角色验证允许与拒绝路径，不临时补权。
- [ ] **证据。** 使用新命名的 `agent-browser` 会话操作真实控件。每项记录候选提交、入口、环境、作业或尝试 ID、故障时点、独立回读、恢复结果和清理情况。台账保留脱敏失败证据，凭据和原始私密回执不入仓。缺少设备、外部发布或维护者授权时标为未验证，不以其他场景替代。
- [ ] **关闭。** 按影响同步 OpenAPI、生成类型、SDK、部署说明、`CHANGELOG.md` 和 `YOAO-Docs`。按[计划约定](../README.md)补 `Outcome`。以同一候选提交的证据回填[插件安装与更新计划](1797580472_plugin-installation-and-updates.md)的 P0 与 D0a 至 D0d。分别记录物理重启、全新 Compose、正式上游制品、登记存储和授权确认的结论。[桌面计划](../1797590641_yoao-personal-desktop.md)的 D1a、D2a、D3a 按本机适用的 P0、D0a、D0b 和 [W3 本机交接](../1797924354_plugin-simplification-and-marketplace-unification.md#w3-个人版本机交接)验收。双机结果仍是本计划关闭和桌面 D4b 的前置，不阻塞本机交接。本计划不增加桌面专用服务或推定跨平台支持。

## Outcome

- Landed work: F01、F02、F03、F06、F07、F08、F11 的代码修复、回归测试与分项实机验收，以及 F04/F09 隔离制品验证均已完成，详见 [operations-run-ledger.md](../evidence/1797742476_plugin-operations-and-recovery/operations-run-ledger.md)。
- Release milestone: Not yet determined
- Superseded items: F13（`InferenceDataChannelPanel.tsx` 已在 `1797924354` W4 删除，改为配对自动回程与解绑）、F05（已被 `1797924354` W3b `TRAINING_LOCAL_PLUGIN_ROOTS` 自动发现与换包失效替代）、F09 上游发行联验与整份联合验收（归口 [1797924354](../1797924354_plugin-simplification-and-marketplace-unification.md) W2–W5）、`bo0569→bo0571` 迁移（已并入 `0001_baseline.py`）。
- Remaining work (carried over to [ROADMAP.md](../../../ROADMAP.md)):
  - **F10**：容器资产入库复用标准 `assets.json` / `asset-descriptor.json`，以及 `plugin_bundle_exporter.py` 导出已验证包与权重并在无外网目标机推理。
  - **F12**：`yoao-init.py` 以平台收到匹配 `deployment`/`runner_id` 的新鲜认证心跳为准判定 Runner 上线（需结合 W2-K 新凭据体系核对）。
  - **F14**：训练执行器在 SIGTERM 关机时持久化全部超过 500 条的未确认试训日志批次并在重启后按 `acked_log_seq` 顺序补发。

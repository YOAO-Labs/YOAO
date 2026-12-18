# YOAO 插件安装与更新计划草案

> Status: 实施中（P1 至 P5b 全部代码实现、单测、OpenAPI/SDK 同步与临时 PG16 迁移及租约围栏联验已完成；独立实机与浏览器录屏验收待在隔离环境执行）。以 `deploy/deploy-opt` 的 `6d3ac07` 为审查基线。

**已有服务只填 `IP:端口` 就能试跑。本机选插件点安装。远端有 SSH 就直接装，没有 SSH 就把命令或离线包带过去。** 上游发布新版本后，管理员能看到变化、更新实例，失败时能恢复原版本。

[原联合治理计划](archive/1797559153_runtime-and-plugin-governance.md)把保留每一道治理步骤当成前提，结果管理员仍要先懂部署器、白名单和资格审批。本稿改用第一次成功预标注、第一次成功训练和升级后仍能工作来验收。沿用[清理后保留的实现](evidence/1797568504_runtime-governance-cleanup/cleanup-run-ledger.md)，不重开 G01 至 G17 的整套排期。

## 交付顺序

按五个用户场景合入。每个编号对应一个可独立验收的 PR。只有 P1 从当前分支起步，后续从已合入的前置项起步。P3 的两种交付方式互不依赖。P4 可先做本机更新，远端更新随 P3a 联验。

```mermaid
flowchart LR
    P1["P1 地址直连"] --> P2a["P2a 本机 Docker"] --> P2b["P2b 本机 uv"]
    P2b --> P3a["P3a SSH 安装"]
    P2b --> P3b["P3b 手动与离线安装"]
    P2b --> P4["P4 跟踪上游与回滚"]
    P3a --> P5a["P5a 安装训练节点"]
    P3b --> P5a
    P4 --> P5a
    P5a --> P5b["P5b 真实试训与启用"]
```

## 管理员看到什么

插件详情页只问安装位置。**本机**指 YOAO 所在服务器，不是打开网页的电脑。**远程安装**只要求目标和 SSH 认证。**连接已有服务**默认只显示地址，旁边提供手动安装方法。设备默认自动选，端口、镜像源、资源限制和更新策略可以展开调整。

安装过程中显示正在做什么、失败原因和下一步。完成后在原页显示运行位置、实际版本、可用模型和**试跑**。有项目上下文且有权启用时，允许在原页选定项目并试跑。全局注册不自动授权所有项目。刷新页面能继续查看同一次操作，不能把任务已入队、容器已启动或探活成功当成试跑成功。

| 实例归谁管理                 | 日常使用                                   | 可执行操作                                                                         |
| ---------------------------- | ------------------------------------------ | ---------------------------------------------------------------------------------- |
| 用户自行启动，平台只知道地址 | 平台按服务实际支持的协议调用推理           | 试跑、查看版本、解除连接。不能停远端进程、读宿主日志或替用户升级                   |
| 平台在本机或经 SSH 安装      | 推理走 HTTP，断开 SSH 后仍可用             | 在有管理权限时查看日志、重启、更新、回滚和卸载。只有一次性凭据时再次管理需重新认证 |
| 训练节点                     | 宿主监督器领取任务，每次训练独立运行并退出 | 查看进度、取消、恢复、更新训练器。不能把训练器当作 HTTP 推理地址接入               |

### LAN 的实际含义

- 新安装的自托管环境默认选择 `lan`。升级时保留原有效限制，包括以前只把 `lan` 用作展示标识的部署。旧环境须由管理员明确启用新行为。`strict` 保留白名单、必需认证、制品固定和显式审批。两个档位共用安装、推理和恢复代码。
- LAN 允许超管连接私网和本机的 HTTP 推理服务，无需先改全局白名单。连接内网不授予 SSH 或宿主执行权。项目管理员仍只使用已获准的实例。目录源、格式适配器、通知和个人 Webhook 不随之放宽。
- 对推理目标，预检和实际连接执行同一策略。检查解析结果并固定实际连接地址，拒绝云元数据、链路本地地址、危险的 IPv6 映射和重定向绕过。区分容器回环与宿主地址，从实际发请求的进程验证可达性。
- LAN 对可信官方来源的选定权重自动核验并记录批准结果。第三方首次执行前确认来源和权限。来源、权限或模型兼容范围扩大时重新确认。凭据、摘要、GPU UUID、签名材料、能力指纹和报告由系统处理，诊断页只展示脱敏结果。

## 实施与验收

每项先列出要替换的手工操作和现有调用方。直接改生产入口，迁完调用方就删除重复表单和旧分支。新增文件须能指出哪个真实操作调用它。不得新增平行的插件注册表、部署队列、GPU 账本或通用节点 Agent。

每个 PR 的测试、实机、对照都通过后才算交付。实机在独立工作树的隔离环境中，用新命名的 `agent-browser` 会话操作真实控件，核对请求、刷新后的状态和目标机结果。所有交互变更合入前由维护者审阅。对照先在基线记录同一插件、机器、输入和缓存条件下的现有流程。没有自动入口时用等价手动流程，不把失败或跳过计为零耗时。以下是验收门槛，不是已测结果。

### P1 只填地址，完成一次预标注

- [x] 从基线开始。删除 [插件市场旧直连弹窗](../../apps/web/src/pages/PluginMarket/DirectInferenceConnectModal.tsx) 与无用预检令牌胶水 `plugin_precheck_token.py`、`POST /plugins/direct/precheck`，合并为统一 `ConnectInferenceServiceModal.tsx`，并把 [模型市场注册弹窗](../../apps/web/src/pages/ModelMarket/GlobalBackendFormModal.tsx) 收窄为仅编辑既有实例。同步修改 `admin_ml_integrations.py`、`admin_plugin_installations.py`、`plugin_installation_observation.py`、`plugin_egress_settings.py`、`host_guard.py`、`backend_transport.py`、`backend_control_manager.py`、`health_observation_manager.py`、`probe.py`、`__main__.py` 及初始化、配置模板与设置页的真实档位语义（`PLUGIN_SECURITY_PROFILE` + `PLUGIN_LAN_POLICY_ENABLED`）。
- [x] 新增 `POST /admin/ml-integrations/connect/inspect` 与 `POST /admin/ml-integrations/connect`：输入 `192.168.1.100:8080` 自动补全 `http://`，读取 `/health` 和 `/setup`，自动识别名称、模型、设备和兼容能力。服务返回 401/403 时按需弹出令牌输入，认证失败绝不退回匿名，协议不兼容时指出缺失能力且不注册空实例。
- [x] 无控制凭据的服务走既有普通后端注册与外部推理路径（`auth_method="none"`、`auth_token=NULL`、不伪造令牌、不写 `extra_params->'plugin'`），自动落盘能力并启用单实例池；前向迁移 `bo0567` 补齐 `routing_step` 在 `enforce` 模式与 `quiescence` 下对无认证外部后端的契约；新增 `POST /admin/ml-integrations/registry/{id}/disconnect` 仅停止平台派发并保留在途任务、历史依赖与外部进程。
- [x] 测试无认证、认证错误、重复提交、严格档拒绝、存量升级、地址换绑、元数据绕过、非超管 403 拦截与未受管 GPU 冲突检查；并在临时 PostgreSQL 16 容器实测 `alembic upgrade head`、`downgrade bo0566 -> upgrade head` 及真实 HTTP 服务连接/断连。
- [ ] 实机在另一台机器自行启动兼容服务。平台不装远端 Runner、不配白名单，只填地址完成连接。用获准项目执行单张和批量预标注并核对落库结果。解除连接后外部进程仍可独立应答。
- [ ] 对照浏览器录屏和服务请求日志。无认证路径必填项多于一个、必须跳转设置页、同一目标产生重复实例或拒绝目标收到请求，任一发生即失败。

### P2a 本机一键安装和卸载容器

- [x] 依赖 P1。复用 [部署弹窗](../../apps/web/src/pages/PluginMarket/InferenceContainerDeployModal.tsx)、`admin_plugin_deployments.py`、`plugin_deploy_operations.py`、[宿主 Runner](../../scripts/ops/plugin-deployer-runner.py) 和 [部署 SDK](../../packages/python-sdk/src/yoao/plugin_deployment.py)。在 `yoao_credentials.py` / `yoao_host.py` / Compose overlay / systemd 模板一次配置获授权的本机执行组件（`PLUGIN_DEPLOYER_RUNNER_TOKEN_FILE` 仅限 API 与 `plugin-deployer`，API 与普通 Worker 不挂 Docker Socket，不再把通用超管 Key 交给节点）。
- [x] 选定官方插件后自动选空闲端口和可用设备，解析标签、准备所选权重、生成并注入凭据、启动并核对实际制品与能力；LAN 官方插件自动校验并记录权重批准，完成后直接提供查看实例与试跑；无合适 GPU 时明确说明原因且不静默改成 CPU。卸载一次提交，后台停止新请求、检查依赖、排空并核对实例身份后再停止移除，容器未退出或结果不明时标记 `requires_inspection=true`（待核实）且不误删其他容器或共享权重；新增脱敏容器日志查看动作 `logs_inference_container`。
- [x] 测试受限部署器令牌权限边界、CUDA 无卡拒绝、端口冲突、权重不匹配、下载/启动失败仅清理当前尝试资源、卸载残留进入待核实、容器日志脱敏、初始化凭据隔离及前端弹窗一键安装/刷新恢复。
- [ ] 实机分别在全新 Compose 和宿主部署安装同一官方插件，完成试跑、重启、查看日志和卸载。用户不需另外启动 Runner、配置密钥环或批准摘要。
- [ ] 对照安装日志、镜像与权重下载字节。热缓存命中相同内容时重复传输完整制品、一次点击启动多个实例或需要额外手工部署步骤即失败。

### P2b 无 Docker 时使用独立 uv 环境

- [x] 依赖 P2a。扩展同一安装入口、[宿主 Runner](../../scripts/ops/plugin-deployer-runner.py)、[推理安装契约](../../packages/python-sdk/src/yoao_inference_contract/plugin.py)（新增 `uv_venv` 执行模式、`lockfile_sha256`、`PluginProcessLaunchReceipt`）与前向迁移 `bo0568`（`0568_uv_venv_inference_execution_mode.py`），以真实进程身份（`pid`/`pgid`/`start_ticks`/`venv_path`/`lockfile_sha256`/`entrypoint_sha256`）和依赖锁持久化受管进程，不伪造容器 ID。
- [x] 新增 `packages/python-sdk/src/yoao/_plugin_uv.py`：仅允许受信任官方包且必须提供锁文件（`uv.lock` / `requirements.lock`）和合法非 shell 启动入口；原子创建独立虚拟环境并在锁未变更时跳过重建；禁止 root 运行；支持脱敏日志、重启、卸载、宿主重启核对与独占 GPU 绑定。
- [x] 测试依赖安装失败回滚、入口漂移拦截、PID 复用防误杀、进程组子进程完整清理、权限不足、锁未变跳过重建、契约校验与临时 PostgreSQL 16 `bo0568` 升降级及真实 SQL 生命周期流转。
- [ ] 实机在没有 Docker 的主机完成安装、推理、重启和卸载。CPU 与 CUDA 分开验收，CUDA 核对实际设备与退出后的显存回收。
- [ ] 对照环境目录和进程树。锁文件未变的重启重建环境、重复下载整包、卸载后残留该实例的子进程，任一发生即失败。

### P3a 通过 SSH 安装，不预装远端 Runner

- [x] 依赖 P2b。扩展现有部署弹窗（`InferenceContainerDeployModal.tsx` 本机/远程 SSH 切换与指纹核验）、部署作业（`deploy_inference_ssh` / `manage_inference_ssh`）和宿主执行组件（`scripts/ops/plugin_ssh_deployer.py`、`plugin-deployer-runner.py`）。填写地址、端口、账号与密钥或临时密码，首次通过 `POST /admin/plugin-deployments/ssh/fingerprint` 核对并固定 SSH 主机指纹。由获授权的本机执行组件按需连接，只执行固定安装和管理动作，不开放任意命令入口。
- [x] 检查远端架构、驱动、磁盘、端口及镜像仓库连通性。远端已有相同镜像直接复用（0 SSH 字节）、能拉取就直接拉取（0 SSH 字节），否则从本机流式推送已核验镜像。支持安装可信 uv 包；核对远端实际制品后立即断开 SSH，从平台探测服务完成登记，并落盘无凭据的目标映射（`state_root/ssh-targets/*.json`）。
- [x] 新增内存单次 TTL 凭据库（`ssh_ephemeral_credentials.py` 与 `POST /runners/ephemeral-credentials/{id}/consume`），临时密码和一次性密钥绝不进入持久队列、日志、浏览器存储或命令行。测试主机密钥变化、传输中断、远端已启动但回执丢失后按实际状态接管不重复启动、uv 远程安装与固定管理动作、元数据地址拦截与前端凭据不落存储。
- [ ] 实机分别在仅有 Docker 的可联网节点、不能访问仓库的节点和无 Docker 的可信 uv 节点安装。断开 SSH 后试跑。重新认证后能管理原实例，不要求远端常驻 YOAO 部署进程。
- [ ] 对照 SSH 传输字节与远端镜像清单。远端直拉或已有相同镜像时经 SSH 传输完整镜像、产生重复实例或遗留常驻部署器即失败。

### P3b 自行安装和离线交付

- [x] 依赖 P2b，不依赖 P3a。新增 `apps/api/app/services/plugin_offline_bundle.py`、`POST /admin/plugin-deployments/manual-plan` 与 `POST /admin/plugin-deployments/offline-bundle`，并在 [插件详情](../../apps/web/src/pages/PluginMarket/PluginDetailView.tsx) 接入 `ManualAndOfflineInstallPanel.tsx`，共用制品解析与启动参数生成 Docker 命令、Compose 配置、uv 命令和离线包（`.tar.gz`），不再维护另一套手写示例。
- [x] 离线包内含 `bundle-manifest.json`、`SHA256SUMS`、`docker-compose.yml`、`start-offline.sh`（启动前核验 CPU 架构与文件哈希，并以 `--pull never` 启动）和 `README-OFFLINE.md`；受许可限制不可再分发的权重在导出前阻断提示另行准备；禁止包含任何平台密钥，启动后引导回到 P1 地址直连。
- [x] 测试错误架构、缺件、篡改、许可限制、路径穿越/符号链接逃逸、敏感密钥拦截及前端切换与导出交互。
- [ ] 实机从平台无法 SSH 登录的机器分别验证复制命令和离线包；断开外网后启动完整离线包，仅用地址接入并完成预标注，对照目标机网络与包清单确认无联网下载、无需手贴 JSON 或额外安装管理服务。

### P4 发现上游变化，一键更新，失败回滚

- [x] 依赖 P2b，远端联验依赖 P3a。新增 `apps/api/app/services/plugin_update_service.py`、`/admin/plugin-deployments/updates/{status,check,{id}/policy,{id}/apply}` 与 `InferenceUpdateSection.tsx`（挂载于 `PluginGovernanceDetailModal.tsx`），沿用远端目录同步与缓存（`plugin_catalog_sync.py`）、`plugin_image_resolver.py` 和部署作业。分开展示上游可用版本、已安装版本和实际运行版本；仅文档或图标变化分类为 `metadata_only` 不触发重装，同名标签换制品分类为 `tag_digest_drift`；离线时标明上次成功检查时间。
- [x] 默认 `notify_only`（跟随稳定版只提醒）；支持 `auto_compatible_idle`、`follow_dev`（跟踪不等于自动执行）、`pinned` 与 `external_manual`。外部服务仅提示变化，缺少远端 SSH 授权时提示重新认证，严格档保留人工审批。
- [x] `PluginUpdateCoordinator` 与 Runner `update_inference_plugin` 动作在更新前锁定候选制品与原版本，同摘要跳过拉取，检查在途任务并支持忙碌顺延，单卡模式显式说明排空替换中断，经探活与固定样本校验通过后才切流；失败自动回滚旧版本并复测，无法确认恢复时停流告警（`rollback_failed_halted`）绝不报成功。
- [x] 单测覆盖上游不可达、文档变更不重装、标签漂移、并发更新锁、忙碌延期、权限扩大确认、主版本不兼容、外部服务拦截、SSH 欠授权拦截、试跑失败自动回滚与回滚失败停流告警，及前端更新交互。
- [ ] 实机发布一次兼容更新和一次无法通过试跑的更新，分别核对本机和 SSH 节点的实际版本、原项目预标注结果及旧任务身份；对照请求日志和制品下载量，记录单卡停服窗口。

### P5a 选择机器，自动配置训练节点

- [x] 依赖 P3a、P3b、P4。新增 `apps/api/app/services/training_node_registry.py`、`/admin/training/nodes/{,provision,{id}/revoke}`、`provision_remote_training_node`（SSH SFTP `0600` 写入）与 `TrainingNodeSetupPanel.tsx`（挂载于 `TrainerContainerOnboardModal.tsx`），复用 `training_runs.py`、`training_previews.py` 和 `yoao-training-executor@.service.in`。本机/SSH 首次安装自动配置监督器，手动部署生成一次性节点安装命令；重复配置自动复用节点与槽位，不新增同槽监督器或第二个预览进程。
- [x] 按节点、用途（`training` / `preview`）与槽位签发受限令牌（仅落盘 SHA-256 哈希），并在 `training_runs.py` 与 `training_previews.py` 强制校验用途与 `resource_id` 防止跨槽领取；每槽独立状态目录且节点唯一 CPU 预览；租约签发密钥留在平台，绝不恢复 Docker 桥接容器，也不要求远端推理安装监督器。
- [x] 单测与临时 PG16 联验覆盖重复安装幂等、槽位与节点撤权、跨槽/跨用途领取 403、SSH SFTP `0600` 幂等配置、执行器失联与迟到回执围栏保护（`test_ism_training_execution_fence.py`）及前端节点配置交互。
- [ ] 实机从本机、SSH 和手动安装的节点分别领取已有合格训练器的作业，断开 SSH 后完成训练；核对取消与恢复不丢作业、不重复执行，并对照服务清单、进程树和租约。

### P5b 选训练器后自动试训，成功才启用

- [x] 依赖 P5a。新增 `packages/python-sdk/src/yoao/_trainer_trial.py`，升级 [训练器接入弹窗](../../apps/web/src/pages/PluginMarket/TrainerContainerOnboardModal.tsx)、`plugin-deployer-runner.py`、`admin_trainer_plugins.py` 和 `trainer_plugins.py`。支持选择容器镜像或可信官方本地包后自动提取清单，并以 `validate-config` + 只读小型固定样本的真实 `train` 替换第二次 `describe`，彻底告别粘贴三份 JSON。
- [x] 保留 ADR-0189 的 `yoao-trainer/v1` 拉取式一次性作业（容器 `--network=none` + 输入只读，可信本地进程执行等价资源/超时/进程组清理检查），强制校验 `events.jsonl`、`result.json`、权重与检查点 SHA-256 哈希及退出码，禁止试训产物发布（`trial_published=false`）；LAN 核验通过自动启用，严格档保留人工批准。
- [x] `admin_trainer_plugins.py` 接入 `require_plugin_deployer_auth`，并在切换框架新版本或卸载退役训练器时检查在途与待恢复训练任务（有在途任务时返回 409 延后切换或阻断卸载，保护旧任务安全收尾）。
- [x] 单测覆盖 `describe` 正常但 `train` 失败、伪造权重哈希、缺权重、符号链接逃逸、取消清理、OOM（137）、断点恢复校验、缺真实试训报告阻断、试训结果误标发布阻断、在途任务阻断切版与退役，以及全套 8 个 PluginMarket 前端测试（51/51）。
- [ ] 实机以容器和可信本地包分别完成试训、正式训练、产物回读和候选模型试用，对照作业日志与产物清单确认无重复试训且试训权重不进入正式模型列表。

## 范围与当前状态

- **当前只评审草案。** 所有实施项均未验收。优先单独交付 P1，不要求用户等到训练或 GPU 改造完成。每次交付列出删掉的手工步骤、退出的旧入口、实际调用方和失败恢复证据。单测通过不能代替真实安装。
- 保留既有凭据加密、配置初始化、宿主启动、多卡修复、租约与恢复逻辑。项目自助添加任意地址、Compose 瘦身、本体裸机交付、跨载体 GPU 仲裁、训练推理共卡和同机冻结数据复用另行评审。未验证共卡之前使用独立资源。
- 涉及 [ADR-0190](../adr/archive/0190-inference-plugin-generalization-and-direct-tier.md) 的直连、受管进程或控制认证变化，在相应 PR 明确变更边界并取得维护者确认。数据库只追加前向迁移，在隔离库验证新装和升级。公开接口同步 OpenAPI、SDK 和调用方。按影响更新 `.env.example`、`DEV.md`、`README.md`、`CHANGELOG.md` 和 YOAO-Docs。
- 上线先选隔离节点和项目。出现越权、重复启动、任务被换版或无法确认资源退出时，暂停相应新增操作，保留原实例和任务记录，查清状态再恢复。按[计划约定](README.md)记录实际证据，不以旧台账代替本稿验收。

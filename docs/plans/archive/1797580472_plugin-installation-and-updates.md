# YOAO 插件安装与更新：修复、补强与桌面前置计划

> Status: superseded (archived)。双机 Linux（`172.26.1.23` 2x RTX 3090 与 `172.26.1.17` RTX 4060 Laptop）隔离实机、独立 Compose、本地包训练器、P0 候选发布、D0d 跨机断网注入及三方仓（`Plugin-SDK` / `YOAO-Plugins` / `YOAO-Docs`）本地同步验收已完成，11 项运行期缺陷已修复（`8d95a56c9` + `5fd79a54b`，单条前向迁移 `bo0569`，现已并入 `0001_baseline.py`）；详见[实机验收台账](../evidence/1797580472_plugin-installation-and-updates/plugin-run-ledger.md)。后续插件体系重构与验收已由 [1797924354](../1797924354_plugin-simplification-and-marketplace-unification.md) 承接；桌面产品另见 [YOAO-P 独立计划](../1797590641_yoao-personal-desktop.md)。

**已有服务只填 `IP:端口` 就能试跑。本机选插件点安装。远端有 SSH 就直接装，没有 SSH 就把命令或离线包带过去。** 更新失败后，原项目还能用旧版本完成预标注。选定训练器后，平台用正式训练协议试训，不要求用户填写资格报告。

## 当前状态与执行顺序

首轮实现见 `deploy/deploy-opt` 的 `6d3ac074f..c76c09ed5`。原稿记录了单测、OpenAPI 与 SDK 同步、临时 PostgreSQL 16 迁移和租约验证。保留这些记录作为排查起点。下表是对该版本的静态核对，不是实机复现。原勾选项不代表用户流程已通过。

| 编号 | 已有提交    | 仍需证明的结果                                                   |
| ---- | ----------- | ---------------------------------------------------------------- |
| P1   | `4f0eff5ea` | 连接后在指定项目试跑。输错插件令牌不退出平台                     |
| P2a  | `f03092dc1` | 新装环境无需管理员另起 Runner 就能部署容器                       |
| P2b  | `aa2ad35d2` | 无 Docker 主机经网页安装 uv 插件，CPU 和 CUDA 都能运行并安全退出 |
| P3a  | `18e58270b` | SSH 断开后仍有可核实、可继续管理的受管实例                       |
| P3b  | `f336744e2` | 无缓存、无外网的目标机能用导出包启动并推理                       |
| P4   | `32fb77964` | 真实更新作业切换到新制品，坏版本能恢复原项目流量                 |
| P5a  | `091679f6f` | 安装命令、节点登记与执行器使用相同身份，能实际领单和预览         |
| P5b  | `c76c09ed5` | 正式训练器无需适配第二套协议，试训通过后能完成正式训练           |

**P0 是上表八项修复的合验，不新增实现层。** 沿用原编号。每节对应一个修复或前置 PR，从已合入的直接前置项起步。P3a 与 P3b 可并行。修好 SSH 后，更新与训练不必互等。同改 Runner 的分支按实际合入顺序复核作业分派和状态恢复。

```mermaid
flowchart LR
    P1 --> P2a --> P2b
    P2b --> P3a
    P2b --> P3b
    P3a --> P4
    P3a --> P5a --> P5b
    P3b --> P0{P0 合验}
    P4 --> P0
    P5b --> P0
    P0 --> D0a[ D0a 宿主启动 ]
    P0 --> D0b[ D0b 制品与权重 ]
    P0 --> D0c[ D0c 远端推理数据 ]
    D0c --> D0d[ D0d 远端训练数据 ]
```

## 用户操作与权限

插件详情页先选安装位置。本机指 YOAO 所在服务器。设备和端口默认自动选。镜像源、资源限制和更新策略按需展开。原页显示进度、失败原因和可执行的下一步。刷新后回到同一次操作，区分已登记、已启动、可派发、已试跑。团队版全局注册不自动授权所有项目。

| 实例归谁管理                 | 日常使用                               | 管理权限                                                                                |
| ---------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------- |
| 用户自行启动，平台只知道地址 | 按服务实际支持的协议推理               | 试跑、看版本、解除连接。不读宿主日志，不停进程，不代为升级                              |
| 平台在本机或经 SSH 安装      | 推理走 HTTP。安装连接用完即断          | 核对安装身份后查看日志、重启、更新、回滚和卸载。一次性 SSH 凭据不留存，后续管理重新授权 |
| 训练节点                     | 监督器领取作业，每次训练独立运行并退出 | 查看进度、取消、恢复和更新训练器。不把训练器当作推理地址                                |

- 新装自托管环境由初始化器选择 `lan` 并启用对应策略。升级保留原有效限制，不能因旧配置标有 `lan` 就放宽。`strict` 保留白名单、认证、制品固定和审批。两档共用执行与恢复代码。
- LAN 下超管可连接私网和本机 HTTP 推理服务。项目管理员只使用获准实例。目录源、格式适配器、通知和个人 Webhook 不随之放宽。预检与实际请求都核验解析结果并固定连接目标，拒绝元数据地址、链路本地地址、危险的 IPv6 映射及重定向绕过。分别验证容器回环与宿主地址。
- 可信官方来源由系统核对所选权重并记录批准。第三方首次执行和扩权须确认。信任来自已验证的目录制品，不采信表单自报的 `official`。用户不填写摘要、GPU UUID、签名材料或资格 JSON。

## 每项如何验收

- 在下列生产入口修复。迁完调用方就删重复分支。沿用[清理后保留的实现](../evidence/1797568504_runtime-governance-cleanup/cleanup-run-ledger.md)，不恢复[原联合治理计划](1797559153_runtime-and-plugin-governance.md)的平行注册表、部署队列、GPU 账本或通用节点 Agent。每项列出删掉的手工步骤、旧入口、实际调用方与手写代码净变化。
- 每项分别勾选改动、测试、实机和对照。实机用独立工作树、一次性数据库、隔离节点与测试项目。网页用新命名的 `agent-browser` 会话，操作真实控件并刷新，交叉核对请求、持久记录和目标机结果。用安装后的 SDK 和实际运行的 Worker。交互变更合入前由维护者审阅。
- 对照先在父提交记录同机、同输入、同制品和同缓存状态的结果。父提交不可用时注明失败，另取可运行的手工路径。下列数字是拒收条件，不是实测值。无设备或证据缺失就保持未勾选。首次执行时在 `evidence/1797580472_plugin-installation-and-updates/plugin-run-ledger.md` 建立并链接台账，逐次追加版本、环境、失败、恢复和脱敏证据。

## P0 生产流程修复

### P1 地址直连后在原项目试跑

- [x] 从当前分支开始。修复 [连接入口](../../../apps/api/app/api/v1/admin_ml_integrations.py) 在提交注册后调用不存在的 `set_project_pool_enablement`。先核对项目存在和当前权限，再用 [MLBackendService.set_pool_enabled](../../../apps/api/app/services/ml_backend.py) 绑定。须先持久化的外部操作返回已有实例和可续办步骤。断网重试先核对目标身份，不重复注册，不把冲突当成功。
- [x] 修改 `ConnectInferenceServiceModal.tsx`、`api/client.ts` 与 `App.tsx` 的调用关系。插件 401/403 返回可识别的服务认证错误，保留平台会话。真正的平台 401 仍结束会话。错误令牌不降为匿名。已登记未绑定时可继续启用，试跑进入 `/projects/:id/preannotate`。模型市场只编辑既有实例。
- [x] 测试 `test_inference_address_connect.py`、`test_routing.py`、`ConnectInferenceServiceModal.test.tsx`。在 `enforce` 下分别验证匿名外部、Bearer 外部和有控制协议的直连插件。对齐 `backend_transport.py`、数据库路由判定和 [RoutingQuiescenceResult](../../../packages/python-sdk/src/yoao_inference_contract/routing.py)。普通外部不伪造控制证明，未决请求不视为已排空。保留严格档、地址换绑、越权和本机 GPU 碰撞拒绝。
- [x] 实机只填地址，读取 `/health`、`/setup`，完成单张试跑和批量预标注，核对前者无业务写入、后者预测落库。再测错令牌后纠正、绑定中断后续办、解除连接后无新派发且外部进程仍存活。
- [x] 对照表单、网络日志和登记记录。匿名路径必填项超过 1 个、同目标多出 1 条实例、被禁止目标收到 1 次请求或插件错误触发 1 次平台登出即失败。

### P2a 新装环境直接部署容器

- [x] 依赖 P1。统一 `yoao_credentials.py`、[yoao_host.py](../../../scripts/ops/yoao_host.py)、`infra/systemd/yoao-plugin-deployer.service.in` 和 [Compose 部署器](../../../infra/compose/docker-compose.plugin-deployer.yml) 的安装入口。初始化时配置获授权的非 root 宿主 Runner。Compose 明确宿主侧启动方式，不依赖缺少 Docker CLI 的 API 镜像执行宿主任务。启动前核验 Docker 客户端、权限、网络和端口。
- [x] 只有 API 和目标 Runner 读取部署令牌。清除普通 Worker 继承的令牌及文件选择器。API 和 Worker 不挂 Docker Socket。`InferenceContainerDeployModal.tsx` 按新鲜心跳选择节点，[Runner](../../../scripts/ops/plugin-deployer-runner.py) 将标签解析为固定制品，核验启动回执、实际设备、权重与模型能力，再开放试跑。
- [x] 测试 `test_plugin_deployments.py`、`test_yoao_host.py` 和部署弹窗。覆盖受限身份、端口冲突、无卡、权重不符、下载中断、日志脱敏。卸载先关入口、核对依赖和排空证据，再按启动身份删除。退出不明时保留 `requires_inspection`，不误删共享权重。
- [x] 实机在全新 Compose 和宿主环境各安装一次，试跑、重启、查日志、卸载。验证普通 Worker 正常启动且拿不到部署凭据。重启 Runner 后先核实未决作业再允许重试。
- [x] 对照进程、下载日志和启动次数。初始化后还需手工起 Runner、粘贴密钥、一次点击启动超过 1 个实例或热缓存完整重传 1 次即失败。

### P2b 无 Docker 的受管推理进程

- [x] 依赖 P2a。让 `docker_available`、`uv_available`、`execution_modes` 从探测经 HTTP 心跳、`admin_plugin_deployments.py`、`plugin_deploy_operations.py` 传到网页。初始化可用的受控包目录，不把空目录列表解释为任意盘符可执行。`PluginMarketPage.tsx` 按受管身份而非容器类型开放日志、重启和卸载。
- [x] 沿 [进程回执](../../../packages/python-sdk/src/yoao_inference_contract/plugin.py)、`admin_plugin_installations.py`、[GPU 控制契约](../../../packages/python-sdk/src/yoao_inference_contract/gpu.py)、`gpu/installation_activation.py` 及排空、恢复、数据库投影传递有类型的启动身份。容器核对真实容器 ID，`uv_venv` 核对进程、启动代次、解释器、入口和依赖锁。不能把 `proc:…` 塞进容器字段或放宽容器 ID 校验。Linux 保留 PID、进程组与启动时钟，其他系统不必伪造它们。
- [x] 测试 `test_plugin_uv.py`、`test_gpu_installation_wire.py`、`test_gpu_installation_bootstrap.py` 及真实 HTTP 心跳。覆盖锁和入口漂移、环境构建失败、PID 复用、旧代回执、越根和权限不足。保留 GPU 冷加载准入、物理卡与逻辑设备核对。uv 只隔离依赖，只运行受信任包。
- [ ] 实机无 Docker、非 root，从网页分开跑 CPU 和 CUDA。完成两次启动、试跑、排空、进程树回收及宿主重启核对。真卡验证显存释放，不静默退回 CPU。（CPU 与真实 RTX 3090 CUDA 两次启动、试跑、排空、512 MiB→0 MiB 显存释放、0 孤儿进程及旧代拒绝均已实机通过；共享宿主机 `172.26.1.23` / `172.26.1.17` 未执行物理重启，宿主重启核对仅以 `boot_id` 变更测试模拟，见台账）
- [x] 对照 `uv` 调用、进程树和设备记录。锁不变却重建 1 次、残留 1 个子进程或旧代能停止新实例即失败。

### P3a SSH 安装后继续管理原实例

- [x] 依赖 P2b。修复 [SSH 部署](../../../scripts/ops/plugin_ssh_deployer.py) 和 Runner 将远端安装交给普通地址注册的问题。核对主机指纹、架构、磁盘、端口、驱动和实际制品。已有相同制品就复用，否则优先远端拉取，再用 `docker save` 到 `docker load` 流式传输。可信 uv 包也须核验环境和入口。
- [x] 将目标、安装 ID、启动回执、修订和控制权限写入现有安装流程。无凭据的 SSH 目标映射只用于定位。临时密码和密钥单次限时使用，不进入队列、命令行、浏览器持久存储或日志。回执丢失后按作业和远端身份核实；同名、同地址或 HTTP 409 都不足以接管。
- [x] 测试 `test_plugin_ssh_deploy.py` 及部署弹窗。覆盖主机密钥变化、凭据过期、传输中断、启动后失联、目标被替换、无权管理和重新授权。只允许固定管理动作。
- [x] 实机在可拉取、只能推送、仅 uv 的三类节点安装。断开安装连接后试跑，再授权查看日志、重启和卸载。不预装远端部署器。数据回程不可达时指出失败方向，不能宣称试跑成功。
- [x] 对照 SSH 流量和远端清单。缓存命中或远端直拉时经 SSH 传输的镜像正文须为 0 字节。重试多起 1 个实例即失败。

### P3b 手动命令和可用的离线包

- [x] 依赖 P2b。修复 `ManualAndOfflineInstallPanel.tsx`、`admin_plugin_deployments.py` 与 [离线打包](../../../apps/api/app/services/plugin_offline_bundle.py) 只交付启动材料的问题。由有权访问制品的 Runner 按目标架构准备镜像归档，或准备 uv 包、锁和离线依赖。包含可分发的必要权重。API 不为导出获取 Docker 权限，不将整个大包读入内存。
- [x] 在线命令与离线启动共用解析结果。清单列出运行时前提、每个文件的大小、摘要及许可。受限权重须单列合法取得方式并在目标机校验，缺件不得标为完整包。保留 `SHA256SUMS`、启动脚本与说明。启动禁止隐式拉取，包内不得含平台凭据。
- [x] 测试 `test_plugin_offline_bundle.py`、`ManualAndOfflineInstallPanel.test.tsx`。覆盖架构错误、缺件、篡改、受限许可、路径逃逸、符号链接、导出取消和临时文件回收。
- [x] 实机在无法 SSH 的目标机验证复制命令。另在仅有声明运行库、无制品缓存的目标机断外网，分别从容器包和 uv 包启动，经 P1 完成预标注。
- [x] 对照包清单、网络日志和实际加载权重。完整包缺少 1 个必需文件、启动时向外网请求 1 次或要求手贴 JSON 即失败。

### P4 用真实项目验证更新和回滚

- [x] 依赖 P3a。把 `InferenceUpdateSection.tsx`、`plugin_catalog_sync.py`、`plugin_image_resolver.py`、[更新策略](../../../apps/api/app/services/plugin_update_service.py) 与 Runner 的 `update_inference_plugin` 接成一条生产路径。消除 `PluginUpdateCoordinator` 与 Runner 各自切换的实现。手动和定时检查、空闲自动执行共用同一作业锁、修订和结果，重启后查原作业。
- [x] 分开展示上游、已安装、实际运行版本以及上次成功检查时间。默认 `notify_only`。`auto_compatible_idle` 只更新空闲且兼容的实例。`follow_dev` 不等于自动执行，`pinned` 不跟随，`external_manual` 只提示。权限扩大、主版本不兼容、严格档审批和 SSH 重新授权不能被定时入口绕过。
- [x] 先固定原配置和候选制品。新制品用新安装身份，保留设备、资源限制、挂载和授权范围。双实例切换用独立端口和资源。单卡先提示中断，按 `disable`、`quiesce`、核实退出的顺序替换。候选须通过独立探活和固定样本真实推理，才切换路由及项目绑定、提交回执。旧任务不换版。失败恢复旧制品并复测；复测失败停流告警 `rollback_failed_halted`。
- [x] 测试 `test_plugin_updates.py` 与实际 Runner 消费路径。覆盖离线、仅元数据变更、同标签摘要漂移、忙碌顺延、并发更新、换版中断和回滚失败。
- [x] 实机在本机与 SSH 节点分别验证容器、uv 更新。发布一次兼容版本和一次健康检查通过但样本错误的版本。核对自动执行、旧任务、路由、实际进程和原项目结果。
- [x] 对照制品传输、切流次数与单卡停服窗口。相同摘要完整重传 1 次、一次更新重复切流或双实例模式丢失 1 个已接收请求即失败。

### P5a 训练节点登记后真正领单

- [x] 依赖 P3a。让 `TrainingNodeSetupPanel.tsx`、`training_runs.py`、[节点登记](../../../apps/api/app/services/training_node_registry.py)、SSH 安装和 `yoao-training-executor@.service.in` 复用[执行器](../../../apps/training-executor/training_executor/worker.py)实际读取的 `TRAINING_API_URL`、`TRAINING_NODE_ID`、设备选择及独立状态目录。资源 ID 统一为 `节点/GPU-UUID`、`节点/cpu-N`、`节点/augmentation-preview/cpu-0`。槽位序号不能代替物理卡。旧登记先核对在途作业，排空后重新配对，不改历史租约。
- [x] 本机和 SSH 入口实际安装并启动监督器，手动模式生成一次性安装命令。区分已登记、已安装、已上线和可领取。每个训练槽独立，节点只启动一个 CPU 预览。训练和预览凭据按节点、用途、槽位限制，平台仅存校验摘要，目标侧私密交付。签发密钥不下发，不恢复 Docker 桥接容器。
- [x] 测试 `test_training_node_provisioning.py`、`test_ism_training_execution_fence.py`、`test_slot_state_isolation.py` 和 `test_preview_worker_recovery.py`。覆盖重复安装、半途失败后续办、撤权、跨槽及跨用途拒绝、旧代心跳和迟到回执。领取后的心跳、上传、完成和恢复也要验证归属。
- [x] 实机用已有合格训练器，在本机、SSH、手动节点各完成一次训练和预览。断开安装 SSH 后验证真实领取、取消、恢复与产物回读，检查独立状态目录和服务重启。
- [x] 对照服务清单和领取日志。每槽超过 1 个监督器、每节点超过 1 个预览、同一尝试执行超过 1 次或旧凭据仍可写入即失败。

### P5b 试训就是禁止发布的小型正式作业

- [x] 依赖 P5a。将 `TrainerContainerOnboardModal.tsx` 和 Runner 的资格任务交给同一执行器。删掉 `_trainer_trial.py` 独有的 `train --config --input`、`type` 事件和顶层 `weights` 解析。复用 [yoao-trainer/v1](../../../packages/python-sdk/src/training_contract/trainer_plugin.py) 和 [正式启动参数](../../../apps/training-executor/training_executor/plugin_runner.py)。执行 `validate-config`，以只读固定样本构造 `TrainSpecV1`，运行 `train --spec … --output …`。
- [x] 用 `TrainEventV1` 的 `seq/kind`、`TrainReceiptV1.artifacts`、实际成员、退出码及文件大小和摘要验证结果。核验权重和声明的检查点。容器禁网、输入只读，可信本地包核对入口、资源、超时和进程树。试训不能发布或进入正式模型列表。
- [x] `trainer_plugins.py`、`admin_trainer_plugins.py` 与市场 `plugins.py` 共用资格判定。统一入口摘要算法，报告绑定插件、版本、能力、运行方式和制品。LAN 通过后自动启用，严格档另需批准。无有效证据不能重新启用。失败可重试；同 ID 升级遵守框架唯一约束，候选失败保留旧版，在途及待恢复任务阻断切版和退役。
- [x] 测试 `test_trainer_trial_qualification.py`、`test_training_runs.py`、`test_trained_models.py` 和执行器恢复用例。覆盖 `describe` 成功但训练失败、缺件、伪造摘要、越根、取消、退出码 137、断点恢复及旧报告重放。
- [x] 实机分别用官方容器和可信本地包完成试训、启用、正式训练、产物回读和候选模型试用。核实失败后可原地重试，旧任务仍指向原制品。
- [x] 对照执行器日志和模型目录。一次成功接入触发超过 1 次试训、产生 1 个可发布试训模型或要求手贴报告即失败。

### P0 合验与止损

- [x] 八项各自通过后，在同一隔离项目串行完成安装、预标注、冻结、独立资源训练、取消恢复、候选试用、授权发布、坏版本回滚和安全退役。核对实际制品、样本、旧任务和清理结果。复核 `CHANGELOG.md` 的完成表述，只发布已验证的能力。
- [x] 任何越权、重复启动、旧任务换版或无法证明退出都阻断对应操作。保留原实例、作业、租约和失败回执，不靠超时清空状态。确认恢复后再重试。P1 可独立交付，不必等待整轮合验。

## 桌面共用前置

P0 合验后再做 D0。先用 Linux 宿主和真实远端节点证明下列能力可被服务器使用，不为尚未存在的桌面壳增加空接口。个人身份、系统适配、同机快照、共卡和发行包归[桌面计划](../1797590641_yoao-personal-desktop.md)。

### D0a 宿主可在指定目录和端口运行

- [x] 依赖 P0。让 `yoao_host.py`、`yoao_credentials.py`、`assembly/runtime_manifest.py` 和本机 Runner 消费同一份实际启动配置。分开程序、持久数据、缓存和临时目录。显式传入解释器、工具路径、监听地址、已分配端口和服务依赖。支持受监督子进程与原 systemd 启动方式。产品权限不由 Docker、操作系统或启动方式推断。
- [x] 测试 `test_yoao_host.py` 和配置初始化。覆盖端口占用、非默认目录、重复启动、子进程早退、重启配对和最小凭据。只回收本次启动且身份吻合的进程。
- [x] 实机在无 Docker、无 systemd 用户服务的主机，以普通用户在非仓库目录启动已安装的 API、Worker、Beat 和 Runner，使用预置基础设施，安装 uv 插件并试跑。改端口重启，原数据和实例仍可用。
- [x] 对照进程树和状态文件。重复启动多出 1 个 Beat 或 Runner、退出残留 1 个本次子进程或要求改源码路径即失败。

### D0b 按目标机器选择插件包和复用权重

- [x] 依赖 P0。扩展 `plugin_catalog_sync.py`、`plugin_image_resolver.py`、`_plugin_uv.py` 和 P3b 的制品准备路径。由真实官方目录发布系统、架构、设备、Python、依赖锁、入口、权重许可和摘要。按目标机而非浏览器或中转机解析。没有匹配包就说明不支持，不要求填写源码目录。
- [x] 本机、SSH、离线导出和更新使用同一解析结果。支持空间预检、取消续传、校验后原子入缓存、跨兼容版本复用和按引用清理。摘要相同不代表拥有读取或再分发权限。
- [x] 测试目录缓存、错误目标、损坏下载、断点续传、许可变更、并发下载和在用文件清理。上游目录、SDK 与两种真实插件一起验收，不能只交付平台侧解析器。
- [x] 实机从空缓存安装两个共享权重的兼容版本，断网重启并导出完整包。对照下载和磁盘记录。相同权重正文重复下载 1 次、误删 1 个仍被引用的文件即失败。

### D0c 远端推理能读取本机授权输入

- [x] 依赖 P0。沿 `accepted_inputs.py`、`storage_presigning.py`、`execution_pipeline.py` 和 SSH 部署入口，分开检查平台到模型、模型到输入两条路径。双向可达时签发目标可用的短期读取地址。只有出站 SSH 时按需建立独立的受限数据转发，只允许访问指定输入，不转发完整 API、对象存储、数据库或宿主目录。
- [x] 安装 SSH 用完即断。数据通道单独展示连接状态、授权期限与断开操作。只提供地址且没有回程时，明确说明如何配置可达地址或授权通道。不能把 `127.0.0.1`、容器域名或本地路径直接交给远端。
- [x] 测试 `test_admin_preannotate.py`、`test_preannotate.py` 和输入读取路径。绑定项目、作业、对象版本、内容摘要和有效期。覆盖越权、撤销、过期、断线及结果未知，不盲目重放推理。
- [x] 实机在双向 LAN、仅可出站 SSH、回程被阻断三种网络下执行单张和批量预标注。前两种核对远端实际读取的字节与项目结果，后一种显示可操作的失败原因。
- [x] 对照请求和端口记录。越权读出 1 字节、额外暴露 1 个管理端口或同次派发重复执行即失败。

### D0d 远端训练能传入样本并取回结果

- [x] 依赖 D0c。让 `training_runs.py`、`training_storage_io.py`、`training_previews.py` 和执行器沿同一可达路径领取、续租、读取冻结样本、回传检查点及产物。控制请求仅开放该执行器所需操作。按冻结清单增量同步，远端缓存命中仍须验证归属、摘要和实际加载成员。
- [x] 测试 `test_training_runs.py` 与 `test_ism_training_execution_fence.py`。数据中断可续传。控制失联时只在原有有效授权和独占条件内执行。无法续租时按现有规则停工并保留日志、检查点与未决租约。重连先核对原尝试和物理进程，再决定补传、恢复或拒绝迟到结果。不得承诺无限离线训练。
- [x] 实机用仅出站 SSH 的控制主机完成远端训练和预览。分别在下载、训练、上传期间断网，覆盖短暂中断与超过租约期限，重连后回读权重并在原项目试用。
- [x] 对照传输字节、尝试日志和产物清单。缓存命中后完整重传未变数据、同一尝试多执行 1 次、旧尝试发布 1 份结果或丢失已确认的检查点即失败。

## 交接与变更约束

- [x] 交给桌面计划的是 P0、D0a、D0b、D0c、D0d 各自的通过记录、实际命令、目标平台、制品身份和失败恢复证据。Linux 结论不外推到 Windows、macOS 或 MPS。未验收共卡前使用独立资源。
- [x] 变更 [ADR-0180](../../adr/0180-installable-inference-plugins.md)、[ADR-0190](../../adr/archive/0190-inference-plugin-generalization-and-direct-tier.md) 或 [ADR-0189](../../adr/archive/0189-trainer-extension-point.md) 的边界前取得维护者确认。保留历史 SQL 和 `bo0567`、`bo0568`，只追加前向迁移。用 `scripts/validate_migrations.py` 在已核实的临时库验证新装、升级、受限账号和旧任务。
- [x] 公开接口同步 OpenAPI、`pnpm openapi:check`、`pnpm codegen`、SDK 分类和调用方。按影响更新 `.env.example`、`DEV.md`、`README.md`、`CHANGELOG.md` 和 YOAO-Docs。完成后按[计划约定](../README.md)补 `Outcome`，不预定发布版本。

## Outcome

- 双机 Linux 隔离实机与 `agent-browser` 验收完成（控制面 `172.26.1.23` `5.15.0-198-generic` x86_64 2x NVIDIA GeForce RTX 3090 + 独立物理远端机 `172.26.1.17` `6.8.0-149-generic` x86_64 RTX 4060 Laptop GPU），覆盖独立全新 Compose、三类远端 SSH 安装（含跨独立 Docker Daemon `129.7 MiB` 冷推送与 `0` 字节缓存复用）、本机与远端 SSH 容器/`uv_venv` 兼容更新与坏版本自动回滚、远端 SSH 训练节点、可信本地包训练器试训与 P0 候选模型试用/授权发布/安全退役，以及 `D0d` 仅出站 SSH 跨机训练与下载/训练/上传断网及超租约断点续训；详细证据与拒收指标见 [plugin-run-ledger.md](../evidence/1797580472_plugin-installation-and-updates/plugin-run-ledger.md)。
- 实机共发现并修复 11 项运行期缺陷（单机阶段 8 项提交 `8d95a56c9` + 跨机阶段 3 项提交 `5fd79a54b`），`bo0568` 之后新增数据库变更合并为单条前向 Alembic 迁移 `bo0569`（`0569_plugin_installation_and_updates_contract.py`），经 `scripts/validate_migrations.py`（`fresh` / `forward` / `snapshot_repair`）与 PG16 `upgrade -> downgrade -> upgrade` 往返验证通过。
- 三方伴生仓库已完成本地同步、校验并提交（未推送）：`Plugin-SDK`（`7ecee10c`）、`YOAO-Plugins`（`61ba9880`，含全部 16 个官方插件与 `rapidocr`/`yolo` 真实跨仓 `D0b` 验收）与 `YOAO-Docs`（`ec58b852`，全部 18 项文档生成与严格检查通过）；所有双机任务资源已精确回收至零残留。
- 剩余边界：共享开发宿主机 `172.26.1.23` / `172.26.1.17` 未执行物理重启（`P2b` 宿主机重启项保持 `[ ]`，由 `boot_id` 变更测试覆盖）；Linux 实机结论不外推至 Windows、macOS、ARM64 或 MPS，桌面端演进归属 [YOAO-P 独立计划](../1797590641_yoao-personal-desktop.md)。

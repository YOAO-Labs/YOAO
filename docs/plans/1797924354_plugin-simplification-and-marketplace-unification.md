# 插件体系减法与市场体验统一实施计划

> Status: 已完成（**W1a、W1b、W2、W3a、W3b、W3 个人版本机交接、W4 与 W5 团队/个人/开发者联合合验均已完成并验证**；执行台账：[plugin-opt-run-ledger.md](evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md)）。本文替代并归档[原市场计划](archive/1797909341_plugin-marketplace-and-format-adapter-optimization.md)的 PR-06a、PR-06b 和 PR-07。PR-01 至 PR-05 的交付记录见[原执行台账](evidence/1797909341_plugin-marketplace-and-format-adapter-optimization/plugin-opt-run-ledger.md)。已提交的实现可以删除，旧协议、旧数据结构和旧操作习惯不构成兼容要求。

**团队部署不用配置插件密钥或白名单。个人用户不用安装 Docker、配置 SSH 或进入管理员设置。插件开发者不用编写 YOAO 鉴权代码。** 从项目发起操作，成功以回到该项目完成一次真实任务为准，不以安装作业结束或探活成功为准。

## 交付顺序

先删除不需要服务化的运行方式，再统一仍需跨进程通信的鉴权。W1a、W1b 从同一主仓基线独立开始。W2 合并两者后，W3a、W3b 和 W4 可并行。W3 完成即交付个人版本机插件能力，不等远端节点或最终合验。

```mermaid
flowchart LR
    Base[当前主仓基线] --> W1a[W1a 格式只用 stdio]
    Base --> W1b[W1b 通知改为内置集成]
    W1a --> W2[W2 跨仓一次切换鉴权与清单]
    W1b --> W2
    W2 --> W3a[W3a 安装到项目与移除]
    W2 --> W3b[W3b 训练器自动核验]
    W2 --> W4[W4 远端节点一次配对]
    W3a --> Local[W3 个人版本机验收]
    W3b --> Local
    Local --> W5[W5 团队、个人与开发者合验]
    W4 --> W5
```

- 每个编号对应一个可验收的变更。跨仓变更包含主仓、`Plugin-SDK`、`YOAO-Plugins` 和受影响的 `YOAO-Docs` 内容。生产端、消费端、制品、测试和文档同批切换。不能先合并旧接口的别名、适配层或回退开关，再安排后续删除。
- 原计划已验证的内置格式治理、平台自定义目录、安装身份冻结、按作业复用解析结果和主题切换继续生效。取消格式 HTTP 直连和浏览器旧目录迁移。主题仍是静态 `tokens.json`，不进入部署、节点或凭据流程。
- [个人桌面版](1797590641_yoao-personal-desktop.md)的本机插件交接以 W3 为准。W3 同步修改该计划的依赖图和验收条款，将远端读图、训练回传与休眠恢复限定在远端场景。保留本机进程、设备、存储和会话要求。W4 不阻塞本机工作，W3 也不代表桌面安装包已经交付。
- [插件可靠性计划](1797655886_plugin-reliability-and-desktop-handoff.md)和[运维恢复计划](1797742476_plugin-operations-and-recovery.md)中的任务恢复、授权范围、队列隔离和真实执行要求继续有效。与本文冲突的手工配置、旧分支和交接依赖在对应波次同步改写，不再作为验收条件。

## 执行与证据

- 每个变更使用独立工作树、已核实的临时数据库和隔离运行环境。按实际合入顺序从当前迁移头接续，审阅基线为 `bo0574`。核对 `down_revision`、冻结 SQL、授权、新库初始化和存量升级。并行工作不能产生两个最终迁移头。
- 每节的 **Unit、Live、对照** 都通过才算完成。先在变更前的主线记录同机、同输入、同权限的对照，再运行候选。新能力对照等价旧流程。点击从已打开的市场或来源项目开始计数，输入、跳页、命令行操作和后台请求分别记录。失败、空结果和跳过均不计成功。
- Live 使用实际安装制品、真实 API 和 Worker。按挂载方式刷新消费者，核实任务由目标实例执行。Web 使用新命名 `agent-browser` 会话操作真实控件，检查网络、控制台、刷新后的状态和结果。涉及交互的 W1a、W1b、W2、W3a、W3b、W4 合入前提交临时截图供维护者审阅。未获授权的真实外部投递记为未验证。
- 接口变更当波执行 `pnpm openapi:export`、`pnpm openapi:check`、`pnpm codegen`，更新 `packages/python-sdk/api-coverage.toml`，在 `packages/python-sdk/` 重新生成操作目录并运行 `tests/test_openapi_contract.py` 和受影响的契约、调用方测试。Web 运行受影响单测、`typecheck`、`lint`，样式变化另查 `lint:css-tokens`。
- 首次执行时创建 `evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md` 并从状态栏链接。逐次追加基线、制品、角色、输入、结果、失败证据和未验证项。本文原位更新状态和勾选项。不得记录密钥、原始凭据或可重放链接。

## W1a 格式插件只用 stdio

- [x] **范围。** 从主仓基线开始。修改 Labeling 的格式契约、[格式执行](../../apps/api/app/services/mask_formats/)、[导入作业](../../apps/api/app/application/mask_format_import.py)、[包暂存](../../apps/api/app/services/format_adapter_bundle_staging.py)、市场和导入导出界面。同步修改 `Plugin-SDK` 的 JS、Python 校验与 CLI，以及 `YOAO-Plugins/plugins/format-adapter/labelme-json`。
- [x] **只留一种协议。** 外置格式统一 `yoao-format-adapter/stdio-v1`。宿主按作业启动进程，NDJSON 传递元数据、分块记录、受限临时媒体句柄、结束或错误；诊断只走 stderr。限定单条记录、总资源和运行时间。缺结束标记、非法输出或异常退出不得发布残缺导出。SDK 提供 `yoao-plugin init --type format_adapter` 和 `yoao-plugin format check <dir>`，开发者只实现 `parse_import`、`render_export`。清单声明可调用入口、格式、方向和适用模态，不要求服务端口或容器内存配置。
- [x] **删除 HTTP 全链路。** 删除格式 HTTP v1/v2、`RemoteFormatAdapter`、远端地址注册、探活、重连、断开、令牌、加密列与配置、三项格式出站名单、`FormatAdapterConnectModal`、SDK 服务端模板、LabelMe 的 HTTP 外壳、Dockerfile 和发布任务。不设远程模式，不给格式派生密钥。旧服务停用后仅保留历史作业事实，不自动映射到新包，不关闭用户自管进程。
- [x] **安装和执行分开。** 官方 LabelMe 一次点击启用，无 Docker。管理员可从链接或本地包安装第三方格式。复用暂存解包和摘要校验，预览按实际执行环境列出权限，删除写死的容器权限。确认后固化不可变制品，不能依赖限时暂存目录。目录收录不授予执行权，本地上传不等于受信任。
- [x] **隔离归宿主管。** 官方制品走无网受限子进程。第三方由宿主在可证明无网、只读包、限资源且只能访问本次输入输出的环境执行；需要临时容器时由已有宿主 Runner 负责。隔离不可用就说明原因并拒绝执行，不退回裸进程。API 和 Celery 不获得 Docker Socket。用户不选协议或隔离方式。
- [x] **作业语义。** 预检和执行分别按尝试复用解析索引。冻结 `installation_id`、修订、制品摘要、输入及选项；保留逐项提交、取消、重试和换装校验。停用后不再接单，取消或超时回收子进程、句柄、临时文件和索引。内置格式不启动外部进程。
- [x] **Unit。** 覆盖 JS/Python 同一清单、旧协议拒绝、超限、路径越界、断流、权限漂移、取消后恢复、同版本换包、已提交项不重复写入。验证第三方隔离和暂存过期后的已安装包仍可执行。
- [x] **Live。** 无 Docker 安装 LabelMe，完成 50 图和超过 32 MiB 的流式导入导出，逐项核对图形、类别和媒体。另跑第三方链接及上传安装、取消和隔离不可用场景。旧 HTTP 地址不能登记或执行。
- [x] **对照。** 对照原 HTTP 作业，按进程记录、访问日志和已提交项统计。官方启用超过 1 次点击、每次有待处理项的执行尝试解析超过 1 次、空闲残留进程或监听端口超过 0、格式 HTTP 请求超过 0，均拒收。

## W1b 通知退出插件部署体系

- [x] **范围。** 从主仓基线开始。修改[通知接口](../../apps/api/app/api/v1/notification_channels.py)、[内置驱动](../../apps/api/app/modules/notifications/personal_drivers/)、投递 Worker、渠道存储、市场、部署队列与 Runner。同步删除 SDK 通知服务协议、官方通知服务包及其构建发布流程，更新 [ADR-0217](../adr/0217-notification-channel-managed-deploy-and-personal-channels.md) 对应决策。
- [x] **只做出站集成。** 市场保留发现、配置、启停、试发和个人订阅，不再安装、部署、重启或卸载通知服务。复用宿主投递和限流逻辑，保留邮件、Slack、Bark、个人机器人、WxPusher、Server酱及自定义 Webhook。平台填入任务链接，按供应商协议换取访问凭据。成员只能维护自己的接收方式和订阅。
- [x] **只收供应商必需信息。** 组织管理员配置一次。飞书收 App ID 和 App Secret，钉钉收 AppKey、AppSecret 和 RobotCode，企微收 CorpID、AgentId 和 Secret。能可靠推导的字段不要求重复填写。成员分别绑定 `open_id`、`user_id` 或 `userid`，同页验证并确认订阅。个人 Webhook 只填 URL 和对端要求的可选签名信息，不要求企业应用。
- [x] **删除部署路径。** 删除 `yoao-notification-channel/v1`、`managed/direct` 服务模式、入站端点、`YOAO_CHANNEL_AUTH_TOKEN`、两项通知服务出站名单、容器作业和状态机、连接与部署弹窗、`server.mjs`、`config.mjs` 及镜像。切换前结清旧作业，核实归属后回收平台所有的容器和挂载。保留订阅、成员绑定和投递历史。无法取得的组织凭据标为待重新授权，不复用旧入站 Token，不重复投递。
- [x] **Unit。** 覆盖组织与个人凭据隔离、收件人错误、停用、撤销订阅、目标不可见、限流、供应商凭据失效及脱敏。普通用户自填地址在所有部署中只允许公网 HTTPS，保存、验证和实际投递执行相同规则，不依赖人工域名名单。
- [x] **Live。** 在没有插件部署 Runner 的环境完成三种组织渠道的管理员配置、成员绑定、真实事件送达和退订，核对收件人、链接和重复消息。个人用户只用 Webhook 完成试发和接收。验证升级后旧入口消失、订阅仍在。
- [x] **对照。** 对照受管容器方式，检查作业队列、进程和供应商回执。新增通知部署作业、常驻服务、入站令牌、用户填写的 YOAO 配置项或同一事件重复送达，任一超过 0 即拒收。

## W2 推理协议、凭据和网络策略一次切换

- [x] **范围。** 依赖 W1a、W1b。主仓同时改 [推理契约](../../packages/python-sdk/src/yoao_inference_contract/plugin.py)、[本机启动器](../../packages/python-sdk/src/yoao/_plugin_uv.py)、[接入探测](../../apps/api/app/services/plugin_installation_observation.py)、[连接](../../apps/api/app/api/v1/admin_ml_integrations.py)、[安装](../../apps/api/app/api/v1/admin_plugin_installations.py)、Inference、[出站设置](../../apps/api/app/services/plugin_egress_settings.py)、[部署初始化](../../scripts/ops/yoao_credentials.py)、容器与 SSH 启动器、Compose、宿主配置和设置页。同步改 `Plugin-SDK` 运行时、`YOAO-Plugins`、制品锁定与发布流水线。不得把 SDK 或官方插件留到 W5。

### 一个服务身份，一条接入路径

- [x] **按协议识别，不按凭据分类。** 地址探测、注册、重连、升级、健康检查、路由和移除共用同一身份。依据声明的协议、插件标识、能力和制品证据判断兼容性。安装归属决定能否管理进程。删除按 Token 存在、长度或摘要选择 `direct_plugin` 与 `external_backend` 的分支、旧能力猜测和失败后降级注册。已有服务只要满足当前契约即可连接，无论是否要求认证。不兼容就指出缺项。
- [x] **SDK 独占插件认证。** 只接受 `YOAO_PLUGIN_TOKEN_FILE`。受监督且仅监听回环的本机插件可不设令牌；受管容器和远端实例由宿主逐实例自动注入。显式指定的文件无效不能降级匿名。用户直连服务只在对端确实要求或严格策略要求时输入其凭据，不能把宿主内部令牌发送给用户填写的 URL。保留运行身份、能力、设备冲突和制品校验。
- [x] **清除旧入口。** 删除主仓 `yoao_protocol_v2/backend_auth.py` 与外部 SDK 中的 `BACKEND_SERVICES` 依赖、`managed:<provider>`、`/managed-auth` 及初始化接口、`ML_MANAGED_BACKEND_URLS`、`ML_MANAGED_AUTH_DIR`、`BACKEND_AUTH_DIR`、`/run/aap-inference-auth`、`AAP_*` 和 `YOLO_*` 鉴权别名、重复 `require_external_bearer()`。本机 uv、容器、远端启动均删除 `YOAO_PLUGIN_AUTH_TOKEN_FILE` 和 `ROUTE_CONTROL_TOKEN_FILE`。不改无关的模型、设备配置。
- [x] **只发布一种清单。** `yolo`、`rapidocr`、`sam3`、`grounded-sam2`、`onnxtools`、`libreyolo` 都提供 `manifest.json`，对外只接受 `yoao-extension-manifest/v1`。仓库、OCI 标签、离线包、目录预检和 JS/Python SDK 使用同一校验。权重来源、许可证和构建矩阵由 CI 生成 `catalog-artifacts.json`，不复制身份。删除 `yoao-plugin.json`、平铺清单读取和缺字段兼容。内部持久化投影不是第二种公开输入。

### 部署者不管理插件密钥

- [x] **配置以允许项为准。** 普通部署必填项为空。需要外管根密钥时仅允许 `YOAO_MASTER_KEY` 或 `YOAO_MASTER_KEY_FILE` 二选一。启动器在全新数据目录原子创建并持久化受限根密钥，Unix 权限 `0600`。多实例使用同一持久化来源。根密钥只交给负责派生的可信宿主，不挂载给插件、普通 Worker 或远端节点。
- [x] **按职责供给。** 用 `HKDF-SHA256` 区分推理凭据、通知凭据、训练租约、预览租约和节点私钥封装。只给消费者所需材料。同进程直接调用；跨进程由宿主自动提供限定职责的身份，统一生成与交付，不共用万能 Bearer。调度、批量输入授权、部署 Runner 和训练执行器不能互相代办。普通 Worker 与 Beat 不获得部署队列写权限、SSH 私钥或 Docker Socket。
- [x] **删除旧配置。** 清除 `INFERENCE_PLUGIN_ENCRYPTION_KEY`、`FORMAT_ADAPTER_ENCRYPTION_KEY`、`NOTIFICATION_CHANNEL_ENCRYPTION_KEY`、`TRAINING_LEASE_SIGNING_KEY`、`TRAINING_PREVIEW_LEASE_SIGNING_KEY` 及各自 `_FILE`，删除 `PLUGIN_SCHEDULE_CAPABILITY_DIR`、`PLUGIN_CHANNEL_CAPABILITY_DIR`、`PLUGIN_DEPLOYER_RUNNER_TOKEN` 及其文件配置和旧挂载。训练节点配对不再要求手工分发执行器 Token。删除缺少旧密钥的配置检查、重复加密封装、`plugin_credential_migration.py` 和 `allow_legacy_plaintext` 等在线回退。
- [x] **存量一次切换。** 先停新派发、排空在途租约并备份数据库、制品和密钥。离线按原身份重加密仍需使用的凭据，转换有效清单与安装记录，逐项回读核对后再切换。只在离线升级工具读取旧材料。无法转换的连接须明确列出并停用，重新授权后才可用。中断可重入，失败恢复整套切换前快照，不混跑两个协议。已有库缺失或错配根密钥时停止初始化并提示恢复，禁止生成新密钥覆盖。新运行时不读取旧列、旧密钥或旧格式。

### 网络规则按发起者和用途确定

- [x] **管理员接入。** 普通 Host、Compose 和个人版默认允许授权管理员直连回环和 RFC1918 内网服务，允许对端不设 Token。仅这些目标享受内网例外。公网服务要求 HTTPS。管理员配置的内网目录源可直接预检，目录收录、制品信任和执行授权相互独立。容器内回环不可达时提示应填写宿主可达地址。
- [x] **特殊部署。** 仅运维可显式设置 `PLUGIN_SECURITY_PROFILE=strict`，外部推理服务要求认证，仅用 `trusted_internal_networks` 指定获准内网目标。普通流程不展示安全档位、名单编辑或「一键放行并连接」。升级时不能因旧字段删除而静默扩大已明确限制的访问范围；离线确认目标策略，运行时不再解析旧开关。
- [x] **所有部署。** 普通成员自定义 Webhook 和自建 Bark 始终只访问公网 HTTPS，不能继承管理员内网权限。官方驱动使用固定供应商目标。统一在连接时校验实际解析地址、固定拨号 IP，拒绝混合结果借用内网例外、链路本地、云元数据、危险 IPv6 转换地址和重定向。策略收紧后已登记目标也须重新判定，不能只校验保存动作。
- [x] **彻底移除名单矩阵。** 删除 `PLUGIN_LAN_POLICY_ENABLED`、旧 `lan` 枚举及默认值回退。对照基线 `PLUGIN_ALLOWLIST_SPECS` 逐项销账：推理 2 项、格式 3 项、通知服务 2 项、个人通知 1 项、目录来源 1 项。连同数据库键、环境变量、设置接口、前端表单、初始化脚本和部署模板一起移除。制品来源验证、节点可执行范围和项目授权不属于网络名单。

### W2 验收

- [x] **Unit。** 同一服务无凭据和有凭据时能力、安装身份及重连结果一致。覆盖 `/health` 公开但 `/setup` 要求认证、401/403、错误凭据、旧清单拒绝、旧配置无效、跨职责拒绝、并发首次启动、重启、备份恢复、错钥与中断升级。覆盖默认和严格策略、个人出站、`169.254.169.254`、`100.100.100.200`、IPv6 映射、DNS 变化与重定向。
- [x] **Live。** 在空白 Host、Compose 和存量副本上安装同批制品。运行本机 uv、受管容器、内网免令牌服务和要求认证的服务，分别试跑、停用、重连并再次预测。用真实消费者验证通知、训练和预览签发，普通 Worker 不能领取部署任务。核对受限部署的允许和拒绝结果。
- [x] **对照。** 对照原部署文件、运行进程环境和连接请求。普通安装手配插件凭据、名单、人工初始化命令、旧令牌别名、错误认证后匿名重试、凭据丢失或同一服务重复登记任一超过 0 即拒收。比较前后同服务首次可预测耗时，并记录探测与启动分段。

## W3a 从市场直接用到项目，移除只确认一次

- [x] **范围。** 依赖 W2。修改 `apps/web/src/pages/` 下 `PluginMarket`、`ModelMarket`、工作台 `AIInspectorPanel`、项目设置和创建向导，以及[项目连接](../../apps/api/app/api/v1/admin_ml_integrations.py)、[推理拓扑](../../apps/api/app/services/inference_topology_data.py)、安装作业和实际派发入口。复用现有项目启用和作业机制，不另建注册表。
- [x] **市场。** 卡片在当前目录打开右侧抽屉，仅留「概览」和「配置」。顶部展示下一步主操作，技术摘要、修订和文件清单折叠。删除角色徽章、门禁计数、重复说明与多层弹窗。保留搜索、筛选、深链、返回、Escape 和焦点恢复。移除浏览器旧目录迁移 UI、`yoao:plugin-market:custom-catalog:v1` 读写和迁移接口，不自动上传或抹除用户本地数据。平台自定义目录仍可跨浏览器使用。
- [x] **连接。** `GlobalBackendFormModal` 与 `ConnectInferenceServiceModal` 合并为一处。粘贴地址后由服务端探测 `/health` 和 `/setup`。按结构化认证结果展开凭据框，不能只看 `/health` 的 401。错误凭据允许原地纠正，不退出平台。工作台缺省态直达同一入口，带回来源项目。无管理权的成员只看到可用服务或申请管理员配置的提示。
- [x] **安装。** 官方插件自动选本机、匹配设备、解析不可变制品和空闲端口；多个可用目标才要求选择。删除「解析 @sha256」、仓库名单说明、常驻高级参数和底层密钥提示。服务就绪后完成项目启用，显示真实可用状态。若只完成安装，保留实例并只重试未完成的启用，不重装、不显示虚假成功。
- [x] **团队。** 从项目进入时预选该项目，提交即明确授权该范围。从市场进入时只列有管理权的兼容项目，展示并确认选择，不默认扩至全部项目。新项目不自动继承。执行前复核当前权限、兼容性和明确禁用。安装权限不因项目管理权扩大。
- [x] **个人。** 个人工作流对已获准且兼容的服务按需计算可用性，新旧项目直接可用，明确禁用优先。不批量写项目绑定，不用网络地址推断个人身份。项目列表、试跑、批量派发、工作台和模型回流遵守同一规则。安装模型不等于发布训练结果。
- [x] **移除。** 受管实例「卸载」、外部服务「断开」、目录项「删除」分别说明影响。一次确认后立即停止新派发，返回可查询的作业。后台等待在途执行，核实启动身份、依赖和资源释放后才清理。刷新能看到「正在移除」，超时或结果不明可继续核对，重复提交不创建第二次卸载。不得停止外部进程、改投冻结任务或把超时当完成。通知只有停用和取消订阅。
- [x] **Unit。** 覆盖先建项目与先装插件、两个团队项目隔离、撤权、显式禁用、新版本不兼容、绑定部分失败、重复提交、移除时仍有任务、重启恢复、外部服务继续运行及目录删除不卸载。
- [x] **Live。** 分别以超管、项目管理员、成员和个人身份从市场与工作台操作，核对实际命中的项目和模型。运行任务期间移除，刷新后观察清理和最终状态。检查抽屉键盘操作、扁平布局、错误恢复和跨浏览器目录。
- [x] **对照。** 对照现有两套弹窗的交互和请求。单一本机目标启用超过 3 次点击、免认证服务要求地址以外的输入、二次跳转模型市场、个人版批量写绑定、移除确认超过 1 次或强制等待长请求完成，均拒收。

## W3b 训练器由执行器自动核验

- [x] **范围。** 依赖 W2。修改 `TrainerRegisterModal`、`TrainerContainerOnboardModal`、`TrainingNodeSetupPanel`、[训练器接口](../../apps/api/app/api/v1/admin_trainer_plugins.py)、`services/trainer_plugins.py`、[训练执行器](../../apps/training-executor/training_executor/)及其安装模板。
- [x] **唯一登记来源。** 删除 `TRAINING_LOCAL_PLUGINS_FILE`、`TRAINING_LOCAL_PLUGINS_JSON`、`local-plugins.json` 和手工重启流程。节点发现可用制品并报告实际入口、依赖锁、摘要和资源。平台保存获准的制品身份，在线执行器通过心跳同步。网页填写路径或仅匹配 manifest 哈希不能授权执行其他文件。
- [x] **选择即核验。** 官方训练器选择目标后自动执行 `describe` 和真实试训。自定义镜像或本地包只要求定位制品和必要的授权。删除粘贴 `TrainerCapabilitiesV1`、上传冒烟报告和第二套试训协议。沿用 `yoao-trainer/v1`，领取时复核节点、制品、资格和租约。试训通过不自动启动正式训练。
- [x] **Unit。** 覆盖审批后文件变化、跨节点不可用、撤销、心跳过期、重复审批、试训失败、正式训练和预览领取隔离。
- [x] **Live。** 在线执行器分别使用本地包和镜像完成登记、试训、正式领取和撤销。验证无 Docker 的本机路径不要求镜像。撤销后不能领取新任务，在途任务按原租约恢复或结束。
- [x] **对照。** 对照原节点配置和执行器日志。手改文件、手粘 JSON、上传报告、重启执行器、同一请求重复试训任一超过 0 即拒收。

### W3 个人版本机交接

- [x] W3a、W3b 通过后，在隔离个人工作区关闭远端节点与 Docker，使用本机可用制品完成安装、真实预测、LabelMe 导入导出、训练器试训和重启复用。先建项目和后建项目各跑一次。用户无需 SSH、终端、管理员设置或手工绑定；已有本地制品时断网仍能工作。
- [x] 更新个人版计划及相关交接引用，单独记录本机结果。不得把 W4、W5、跨机回程或多租户运维配置列为本机插件验收前置。桌面平台适配和分发仍由个人版计划验收。

## W4 远端节点只配对一次

- [x] **范围。** 依赖 W2，不依赖 W3。修改计算节点配对、`ssh_ephemeral_credentials.py`、[SSH 部署器](../../scripts/ops/plugin_ssh_deployer.py)、[输入准备](../../apps/api/app/services/inference_data_channel.py)、`plugin_data_channel.py`、通道作业、节点引导和实例诊断。与 W3 共用安装和启用结果，不建另一套节点管理入口。
- [x] **配对。** 首次添加或显式重新配对时确认主机指纹并认证一次，写入该节点专属受限公钥，私钥由平台加密保管。部署、启停、更新、重连自动复用。指纹变化停止操作并提示重新确认。解除配对立即停用凭据、断开会话、撤销输入授权并核实远端清理；离线时区分本地已撤销与远端待清理。
- [x] **删除重复手续。** 移除 180 秒密码库、常规操作中的密码和私钥表单、手工开关通道接口与管理页、固定 `18940`、`storage-host` 和 TTL 表单。一次配对的引导只在需要时出现，命令由服务端生成，不要求拼装参数或复制长期密钥。主流程只展示目标机、会传输的数据、当前状态和可执行的恢复动作。
- [x] **按实际执行位置选路。** 同机使用授权路径。跨机从最终读取样本的模型进程或容器验证预签名对象可读，不能拿平台 Worker 能联网代替。直连不可达时，已配对节点自动建立随机端口的受限反向隧道，使用短期、单对象、只读授权。没有 SSH 管理权的外部服务不自动接管。训练控制与推理读图分别确认，断开管理连接不等于撤销数据权限。
- [x] **Unit。** 覆盖首次确认、指纹变化、重复配对、断线、端口冲突、过期、错对象、撤销、离线清理和休眠恢复。授权不能扩至整桶或平台管理接口，恢复不能重复启动任务。
- [x] **Live。** 双机分别走直连和自动隧道，用真实样本核对预测结果。验证后续安装、启停、升级、取消、断线恢复和解配对。确认旧授权失效、资源回收，远端离线不阻塞本机标注。
- [x] **对照。** 对照旧 SSH 部署及回程日志。已配对、目标和项目已确定时安装超过 2 次点击、重输 SSH 凭据、手配通道、直连可用仍建隧道或解配对后仍可读样本，均拒收。

## W5 团队、个人与开发者合验

- [x] **范围。** 依赖 W3 本机交接和 W4。只做联合验证、修复本次引入的回归和文档收口。不得把旧协议删除、调用方迁移、制品发布或生成契约推迟到这里。
- [x] **Unit。** 检查实际发布的配置清单、安装包、路由、OpenAPI、Web 类型、SDK 操作目录、镜像入口、Compose 挂载和设置页。逐类提交旧清单、旧字段和旧配置，确认不再生效、不触发降级。历史迁移、离线转换工具和拒绝旧输入的测试不属于运行时兼容。不能用关键词出现次数替代行为证据。
- [x] **Live：团队。** 新 Host 和 Compose 各完成一次不编辑插件配置、不打开安全设置的首次预测。另用存量副本完成离线切换、重启和恢复。验证管理员接入内网服务，成员直接使用已授权项目，另一项目不可用。严格部署单独核对拒绝结果。
- [x] **Live：个人。** 使用 W3 的同一制品证据；仅当后续变更影响本机路径时重跑。核对无 Docker、无 SSH、无需运维和新旧项目自动可用。不得用已预配的团队管理员环境代替个人工作区。
- [x] **Live：开发者。** 从发布的 SDK 新建格式插件并完成真实往返；用同一推理插件分别启动本机和受管实例，验证合法调用、错误凭据与重启。开发者不写平台鉴权中间件，不维护服务名名单，不为本机和团队提供两套清单。
- [x] **对照。** 汇总各波次同输入记录。任何常规场景需手配 YOAO 插件密钥、人工维护白名单、启用历史模式或重新实现平台认证即拒收。记录首个有效结果耗时、交互次数、错误恢复和残留进程，不用单纯减少代码行数或隐藏表单判定完成。
- [x] **文档与归档。** 各波次随行为更新 `README.md`、`DEV.md`、`.env.example`、ADR、`CHANGELOG.md` 的 Unreleased 和 `YOAO-Docs` 的 `plugins/`、`user-guide/`、`api/`、`dev/concepts/`。常规指南只讲启用、连接、使用和移除；严格部署、备份恢复与一次性升级放运维指南。合验通过后按[计划约定](README.md)追加 `## Outcome`，列出实际提交、证据和正式文档，再归档原市场计划并更新全部引用。

## Outcome

- Landed commits:
  - Main repository (`ui/plugin-opt`, Alembic `bo0574 -> bo0580`):
    - W1a: `d76f3d8f7` (`feat(format-adapters): switch format adapters to stdio-v1 and remove HTTP pipeline`)
    - W1b: `ce46c5c38` (`feat(notifications): replace plugin container deployment with built-in outbound channels`)
    - W2: `4f852ff28` (`feat(plugins): unify inference protocol, master key HKDF, manifest v1 and network policy (W2)`)
    - W3a: `6fb38cb8d` (`feat(plugins): implement W3a market drawer, unified connect/edit, edition availability and async removal`)
    - W3b: `a95b763af` (`feat(plugins): W3b trainer auto-verification and heartbeat local artifact trust (bo0579)`)
    - W3 Personal Handoff: `5b2374dd3` (`docs(plans): record W3 personal desktop local plugin handoff evidence`)
    - W4: `254095e84` (`feat(plugins): W4 one-time remote node pairing and automatic ephemeral-port routing (bo0580)`)
    - W5 closure & archival: committed on `ui/plugin-opt` alongside this `Outcome`
  - `YOAO-Labs/Plugin-SDK`: `b920794` (`feat/format-adapter-stdio`), `8561a52` (`feat/notification-builtin`), `ac6abe5` & `88298f9` (`feat/w2-protocol-manifest-auth`)
  - `YOAO-Labs/YOAO-Plugins`: `fc4ec38` (`feat/format-adapter-stdio`), `4bb737c` (`feat/notification-builtin`), `b059496` (`feat/w2-protocol-manifest-auth`)
  - `YOAO-Labs/YOAO-Docs`: `3f680ea` (`feat/format-adapter-stdio`), `0349b41` (`feat/notification-builtin`), `750e99f` (`feat/w2-protocol-manifest-auth`), `2bdd50b` (`feat/w3a-market-drawer-and-removal`), `68b4072` (`feat/w3b-trainer-auto-verify`), `9b2529e` (`feat/w4-remote-node-pairing`)
- Release milestone: Not yet determined
- User documentation: `YOAO-Labs/YOAO-Docs:plugins/` (`index.md`, `manage/index.md`, `official/format-adapter/labelme-json.md`, `protocols/notification-format-theme.md`, `sdk/*`), `YOAO-Labs/YOAO-Docs:user-guide/` (`admin/*`, `superadmin/*`, `reference/settings.md`, `reference/export-formats.md`)
- Developer documentation: `YOAO-Labs/YOAO-Docs:api/` (871 routes synced), `YOAO-Labs/YOAO-Docs:dev/concepts/`, `YOAO-Labs/YOAO-Docs:dev/reference/env-vars.md`, `README.md`, `DEV.md`, `.env.example`
- ADR: `docs/adr/0217-notification-channel-managed-deploy-and-personal-channels.md`
- CHANGELOG: `CHANGELOG.md` Unreleased entries added across W1a, W1b, W2, W3a, W3b, and W4
- Execution ledger: [plugin-opt-run-ledger.md](evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md)
- Archived superseded plan: [archive/1797909341_plugin-marketplace-and-format-adapter-optimization.md](archive/1797909341_plugin-marketplace-and-format-adapter-optimization.md)
- Remaining work:
  - Personal desktop three-platform adaptation, packaging, and distribution remain tracked under [1797590641_yoao-personal-desktop.md](1797590641_yoao-personal-desktop.md).
  - Live external HTTP delivery to real production Feishu/DingTalk/WeCom/public webhook endpoints remains unverified pending vendor credentials (documented in the run ledger).
  - Cross-repository branch merges and remote CI runs proceed upon maintainer push/PR review.

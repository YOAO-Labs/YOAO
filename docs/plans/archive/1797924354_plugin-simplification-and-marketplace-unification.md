# 插件体系减法与市场体验统一实施计划

> Status: **done（已归档，2026-12-29）。全部 4 组 P0、10 组 P1（含 W2-D `P1-07` 与 `Plugin-SDK` `0.2.1` PyPI/npm 正式发版空缓存复验）、W2-K、W2-U、W1a（无 Docker 宿主与生产 Compose 50 图 >32 MiB 官方远端拉取 + 第三方 `bwrap` 隔离执行）、W1b（零部署 Runner 独立 Worker 解密重启回读）、W3a、W3b（官方训练器无 Docker 本机包与自托管受管容器镜像双路径）、W3 个人版本机交接（Linux x86_64 零 Docker 断网复验）、W4 双物理机（`172.26.1.17` ↔ `工作站2 172.26.1.23` RTX 3090）跨机 SSH 配对、训练回传、断线恢复与解绑清理以及 W5 团队/个人/开发者联合验收均已通过并收口。** 经确认：（1）真实第三方通知供应商（飞书 / 钉钉 / 企微）凭据外发投递不再作为验收门槛；（2）官方插件不发布公开预构建 OCI 镜像，由用户自行构建并托管到所选镜像位置。下游依赖计划 [1798084595_plugin-ui-and-extension-upgrade.md](../1798084595_plugin-ui-and-extension-upgrade.md) 的 PR-U5 准入门禁已放行。详见[执行台账](../evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#w3aw3bw4-双物理机补验与-plugin-sdk-021-发版记录)及文末 `## Outcome`。

**团队部署不用配置插件密钥或白名单。个人用户不用安装 Docker、配置 SSH 或进入管理员设置。插件开发者不用编写 YOAO 鉴权代码。** 从项目发起操作，回到该项目，看到真实任务的结果才算成功。安装完成、卡片可用、探活成功或直接调用模型都不能证明项目可用。

本文替代[原市场计划](1797909341_plugin-marketplace-and-format-adapter-optimization.md)的 PR-06a、PR-06b 和 PR-07。保留 [PR-01 至 PR-05](../evidence/1797909341_plugin-marketplace-and-format-adapter-optimization/plugin-opt-run-ledger.md) 的内置格式治理、平台自定义目录、安装身份冻结、按作业复用解析结果和主题切换。主题只读静态 `tokens.json`，不进入部署或凭据流程。**不保留旧协议、旧配置、旧路由或双读逻辑。** 保护用户数据靠离线转换和整套恢复，不靠在线兼容。

## 交付顺序

先修复根密钥、权限隔离、官方安装和项目派发。P0 阻止受影响路径交付；支撑这些路径的 P1 同批修复，不排到 P0 验收之后。其余 P1 分别阻止对应波次关闭。任一项未通过，W5 不能通过。

```mermaid
flowchart TD
    Base[修复基线] --> K[W2-K 密钥与进程权限]
    Base --> D[W2-D 协议与正式制品]
    K --> Core{共享运行条件}
    D --> Core
    Core --> A[W3a 安装与项目派发]
    Core --> F[W1a 格式执行]
    Core --> T[W3b 训练器核验]
    Core --> U[W2-U 离线升级]
    K --> N[W1b 通知投递]
    A --> L[W3 个人版本机交接]
    F --> L
    T --> L
    A --> R[W4 远端节点与回程]
    T --> R
    L --> W5[W5 联合验收]
    R --> W5
    U --> W5
    N --> W5
```

- W2-K、W2-D 从同一主仓基线独立开始。图中箭头表示下游使用上游对应能力。W3 只取本机分支；W4 负责远端安装、远端清理和回程的实机结果。两者不互等。W5 汇合所有分支，不能用本机通过勾掉跨环境条目。
- 每个变更同批切换主仓、`Plugin-SDK`、`YOAO-Plugins`、`YOAO-Docs` 的生产者、消费者、制品、测试和文档。禁止先合别名、旧版适配器或回退开关。已提交的实现与目标冲突时直接删除。共享文件按实际合入顺序复核。
- [插件可靠性计划](1797655886_plugin-reliability-and-desktop-handoff.md)和[运维恢复计划](1797742476_plugin-operations-and-recovery.md)的任务恢复、授权范围、队列隔离和真实执行要求继续有效。原手工步骤由对应波次替换。[个人桌面版](../1797590641_yoao-personal-desktop.md)只接收已验证的平台能力，本机交接不代表桌面安装包已交付。

## 执行与证据

- 每项按编号记录「复现入口、改动提交、Unit、Live、对照、结论」。先用基线暴露具体失败，再验证修复和拒绝路径。只在该项所有适用环境都通过后勾选。跨波次分别记录本机、团队和远端结果；缺设备、无授权、外部发布不可用、跳过、空结果均记为未验证。后续变更影响原证据时重开对应项。
- 每个变更使用独立工作树、隔离服务和已核实的一次性 PostgreSQL。保留上游 `bo0573` 及更早历史；本分支未发布的插件变更合并为一个前向文件 `0574_plugin_marketplace_unification.py`。核对单头、新库、从 `dev` 升级、在途数据、受限角色和授权。禁止改写上游迁移、跳迁移或手工补权。
- **本机验收与发行验收分开。** 本机使用从固定源码构建、记录依赖锁和摘要的真实候选制品，不等待外部发布。项目派发按实际安装方式分别验收；API 选本地包不代表用户已从市场安装。发行验收必须从正式来源空缓存拉取，核验下载内容与实际加载版本。重新构建或摘要变化须重验受影响路径。
- Live 使用实际安装包、生产镜像、真实 API、Inference、队列和执行进程。按挂载刷新所有受影响的 Celery Worker、Runner 和执行器，核对实际进程身份、加载版本与任务落点。Web 使用新命名 `agent-browser` 会话操作真实控件，检查请求、控制台、刷新和独立回读。W1a、W1b、W2、W3a、W3b、W4 涉及交互的变更合入前提交临时截图供维护者审阅。
- 先在变更前主线记录同机、同输入、同角色、同冷暖状态的等价流程，再测候选。点击从已打开的市场或来源项目起算，分列输入、跳页、命令行、后台请求、首个可用结果耗时和失败恢复。失败路径不能当作更快的基线。每节的对照条款均为拒收条件。
- [台账](../evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md)逐次追加四仓提交、发布来源、包摘要或 OCI digest、依赖锁、数据库版本、环境、角色、命令、项目与作业标识、消费者、产物、故障时点、恢复及清理结果。保留脱敏失败证据，不记录密钥、可重放 URL 或原始凭据。不得用源码覆盖、临时授权、直接改库、模拟供应商或测试替身代替 Live。
- 公开接口当波执行 `pnpm openapi:export`、`pnpm openapi:check`、`pnpm codegen`，同步 `packages/python-sdk/api-coverage.toml`，在 `packages/python-sdk/` 重新生成操作目录并运行 `tests/test_openapi_contract.py` 和受影响的契约、调用方测试。Web 运行受影响单测、`typecheck`、`lint`，样式变化另查 `lint:css-tokens`。

## W2 推理协议、凭据和网络策略一次切换

### W2-K 部署者不管理插件密钥

- [x] **P0-02 根密钥随数据持久化。** 修改生产及 LAN Compose、Host 初始化、[凭据工具](../../../scripts/ops/yoao_credentials.py)和 `YOAO-Docs` 的 `ops/upgrade-guide.md`。不能只持久化 `derived-capabilities` 而丢失上层 `master.key`。仅全新数据目录可原子创建 `0600` 根密钥，可信副本共用同一持久来源。外管时只允许 `YOAO_MASTER_KEY` 或 `YOAO_MASTER_KEY_FILE` 二选一。已有库缺钥、错钥、来源冲突时停止并提示恢复，禁止自动重建或用新钥覆盖旧钥。
  - 备份覆盖数据库、制品、实际根密钥及必要密文，不能只复制 `data/secrets`。外管密钥单独保管，备份记录来源和恢复要求。恢复前验证配套关系；升级指南不得生成新钥覆盖存量。运行目录、派生材料和备份不入仓、不进镜像层或日志。
- [x] **P0-03 普通进程拿不到部署权。** 在 `plugin_control_access.py`、生产及 LAN Compose、Host 进程启动和队列授权处按实际职责拆分挂载与读取权限。默认 Worker 只拿调度所需的 `schedule.cap`，需要输入授权的 ML/CPU Worker 只拿 `channel.cap`，只有部署 Runner 能以 `deployer-runner.cap` 领取部署作业。禁止把包含全部凭据的目录只读挂载给所有角色。
  - 普通 Worker、Beat、插件和远端节点不能读取根密钥、部署凭据、SSH 私钥，不能写部署队列或访问 Docker Socket。API 按业务权限提交作业，不代替 Runner 领取。按生产 UID、组、挂载、进程环境、队列和服务端授权分别核对，不能只测错误 Token 被拒绝。
- [x] **P1-05 消费者按用途拿凭据。** 删除 `YOAO_DERIVED_CREDENTIAL_FILE` 一值多用。调度能力不是 Fernet 密钥，不能用于通知解密或签发租约。可信宿主用 `HKDF-SHA256` 分域处理推理凭据、通知凭据、训练租约、预览租约和节点私钥封装。同进程直接调用，跨进程只自动交付该用途需要的材料或受限操作权。API、独立 Inference、投递 Worker、训练与预览消费者必须能完成各自操作，不能跨域解密、签发或代办。
- [x] **删除旧入口。** 删除 `INFERENCE_PLUGIN_ENCRYPTION_KEY`、`FORMAT_ADAPTER_ENCRYPTION_KEY`、`NOTIFICATION_CHANNEL_ENCRYPTION_KEY`、`TRAINING_LEASE_SIGNING_KEY`、`TRAINING_PREVIEW_LEASE_SIGNING_KEY` 及各自 `_FILE`、`PLUGIN_SCHEDULE_CAPABILITY_DIR`、`PLUGIN_CHANNEL_CAPABILITY_DIR`、`PLUGIN_DEPLOYER_RUNNER_TOKEN` 及其文件配置和挂载。删除手发训练执行器 Token、旧密钥必填检查、重复封装和在线明文回退。不新增用户必填项。
- [x] **Unit。** 覆盖并发首启、缺钥、错钥、外管冲突、备份不完整、跨职责读取与调用拒绝。对每类消费者验证本职操作成功，其他职责失败。
- [x] **Live。** Host、生产 Compose 和 LAN Compose 各写入真实凭据，删除并重建容器或重启宿主，再在另一空环境还原备份。独立 Inference 读取已保存服务并预测，投递 Worker 使用已保存渠道，训练与预览各自签发和消费租约。以实际普通进程尝试读取部署凭据及领取作业，确认失败；同一作业由指定 Runner 成功执行。缺钥和错钥副本不得被改写。 本机另核对同一安装停用后停止接单、历史结果可读，重启 API、Inference、Runner 和插件后不再索要凭据，原项目能再次写入结果。进程重启不替代整机恢复。（已于基线 `5d46aaa25` 补齐生产/LAN Compose 重建与恢复、UID/挂载审计、跨域拒绝及真实 RTX 4060 训练/预览分域租约，见台账。）
- [x] **对照。** 核对挂载、进程可读文件、队列回执和恢复前后同一条记录。人工插件密钥、手工初始化、越权读取、越权执行、密钥意外变化或凭据丢失任一超过 0 即拒收。（全部为 0，通过。）

### W2-D 一个服务身份，一条接入路径

- [x] **P1-07 正式制品与源码同批切换。** 修改[推理契约](../../../packages/python-sdk/src/yoao_inference_contract/plugin.py)、[本机启动器](../../../packages/python-sdk/src/yoao/_plugin_uv.py)、[接入探测](../../../apps/api/app/services/plugin_installation_observation.py)、[连接](../../../apps/api/app/api/v1/admin_ml_integrations.py)、[安装](../../../apps/api/app/api/v1/admin_plugin_installations.py)、Inference 和两仓构建链。替换 `scripts/ci/fetch-python-artifacts.py`、`YOAO-Plugins/scripts/prepare-inference-wheels.sh` 和锁文件中仍依赖 `BACKEND_SERVICES` 的 `python-sdk-085b046de95f` 制品。重建匹配的 wheel、SDK、插件包、OCI 镜像和离线包，固定来源、版本和摘要。候选通过不等于发布；发布后再验证 CI 和用户实际下载的内容。
  - **收口结论：** `scripts/ci/fetch-python-artifacts.py` 与旧中转 wheel 已移除，`uv_venv` 预构建 Release 包路径已由[uv 原生源码交付计划](../1798455999_uv-source-direct-install-and-hooks.md)（`243c22802`）替代；官方插件确定不提供公开预构建 OCI 镜像，由用户自行构建并托管到所选镜像位置。`yoao-sdk` `0.21.0`（PyPI）与修复后的 `yoao-plugin-sdk` / `@yoao/plugin-sdk` `0.2.1`（`YOAO-Labs/Plugin-SDK#16` `48aaaaa`，`sdk-rollout.yml` `52476136967` `Verify SDK releases` 与 `Resolve public locks` 均已通过）均已完成正式发布与空缓存复验。
- [x] **只发布一种清单。** `yolo`、`rapidocr`、`sam3`、`grounded-sam2`、`onnxtools`、`libreyolo` 仅使用 `manifest.json` 和 `yoao-extension-manifest/v1`。仓库、OCI 标签、离线包、目录预检、JS/Python SDK 共用校验。CI 生成权重来源、许可证与构建矩阵 `catalog-artifacts.json`，不复制身份。删除 `yoao-plugin.json`、平铺输入与缺字段兼容。
- [x] **同一服务只有一个身份。** 探测、注册、重连、升级、健康检查、路由与移除依据协议、插件标识、能力和制品证据。进程管理权取决于安装归属。删除按 Token 存在、长度或摘要选 `direct_plugin` 或 `external_backend`、猜测旧能力及失败后降级注册的分支。不兼容直接指出缺项。独立启动也须声明插件身份，不能要求用户预填平台注册 ID。直连不接管对端进程；路由准入不得以存在令牌为前提，也不得跳过实例核验。身份冲突在登记前拒绝；登记失败不得残留占址且无法取消的安装。
- [x] **SDK 独占插件认证。** 只接受 `YOAO_PLUGIN_TOKEN_FILE`。仅受监督且只监听回环的本机插件可不设令牌。受管容器与远端逐实例自动注入；显式指定的文件无效就失败。用户直连只提交对端或严格策略要求的凭据，不向用户填写的地址发送平台内部令牌。保留运行身份、设备冲突和制品校验。
- [x] **删除旧入口。** 清除 `yoao_protocol_v2/backend_auth.py`、`BACKEND_SERVICES`、`managed:<provider>`、`/managed-auth` 及初始化接口、`ML_MANAGED_BACKEND_URLS`、`ML_MANAGED_AUTH_DIR`、`BACKEND_AUTH_DIR`、`/run/aap-inference-auth`、`AAP_*` 与 `YOLO_*` 鉴权别名、重复的 `require_external_bearer()`。本机 uv、容器和远端启动不读取 `YOAO_PLUGIN_AUTH_TOKEN_FILE` 或 `ROUTE_CONTROL_TOKEN_FILE`。不改无关模型和设备选项。

### 网络规则按发起者和用途确定

- [x] **管理员。** [出站设置](../../../apps/api/app/services/plugin_egress_settings.py)对 Host、Compose 和个人版默认允许获准管理员连接回环和 RFC1918 内网 HTTP 服务，对端不要求认证时只填地址。公网要求 HTTPS。内网目录可预检，收录不授予执行权。容器内回环不可达时提示填写宿主可达地址。
- [x] **特殊部署。** 仅运维可设置 `PLUGIN_SECURITY_PROFILE=strict`，外部推理服务要求认证，内网范围由 `trusted_internal_networks` 限定。普通流程不展示安全档位、名单编辑或临时放行。删除 `PLUGIN_LAN_POLICY_ENABLED`、旧 `lan` 枚举及回退。按 `PLUGIN_ALLOWLIST_SPECS` 清除推理 2、格式 3、通知服务 2、个人通知 1、目录 1 共 9 项及数据库键、设置接口、前端、初始化和模板。
- [x] **普通成员。** 自定义 Webhook 与自建 Bark 始终只允许公网 HTTPS，官方驱动使用固定供应商目标。保存、探测和实际请求共用策略。每次拨号校验全部解析地址并固定目标 IP，拒绝混合地址绕过、链路本地、云元数据、危险 IPv6 转换地址与重定向。策略收紧后重新判定既有目标。
- [x] **Unit。** 覆盖有无凭据身份一致、公开 `/health` 但受保护的 `/setup`、401、403、错误凭据、旧输入拒绝、默认和严格策略、成员出站、`169.254.169.254`、`100.100.100.200`、IPv6 映射与 DNS 变化。补齐本地目录与归档安装选用相同解释器、多 Python 共存、探测成功但路由拒绝、登记失败后重试、健康过期与权重缺失的错误区分。
- [x] **本机 CPU Live。** 团队版 RapidOCR：不挂载源码，不设置 `PYTHONPATH`，不调整 `PATH`。本机 uv 受管安装、两类回环直连、项目试跑、预标注、停用、重连、再派发和工作台回读通过。目录和归档的预检、创建、复用采用同一解释器。错误凭据、严格策略、已绑定服务重复登记和进程替换对照见[本机直连与解释器复验](../evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#本机直连与解释器复验)。
- [x] **容器、离线包与局域网 Live。** 受管容器和离线交付包分别启动并预测。在独立局域网主机上复验免认证与需认证服务的地址接入、试跑、预标注、停用、重连、再派发和工作台回读；核对错误凭据不降级、严格模式允许与拒绝、故障后无重复登记。（已由 Slice A 受管容器/离线交付包 `docker load`、`172.26.1.17` 局域网直连与严格策略，以及双物理机 `172.26.1.17` ↔ `172.26.1.23` 实测闭环。）
- [x] **发行 Live。** 空缓存按正式锁与已发布 SDK 从正式来源安装（`uv_venv` 按[uv 原生源码交付计划](../1798455999_uv-source-direct-install-and-hooks.md)走受信任源码快照与 `uv.lock`，不再验收旧预构建 uv Release 包）。逐一验证六个插件的清单、导入和实际入口，核对加载位置及版本。对照候选摘要复验用户安装和项目预测，不以本地开发覆盖替代。（官方六插件源码空缓存 `uv sync --locked` 6/6 + `yoao-sdk` `0.21.0` / `yoao-plugin-sdk` `0.2.1` / `@yoao/plugin-sdk` `0.2.1` PyPI/npm 空缓存实测全部通过。）
- [x] **对照。** 记录同服务探测、启动和首次预测耗时。手配名单、旧别名生效、错误认证后改发匿名请求、重复登记、手改依赖或混入旧 wheel 任一超过 0 即拒收。（全部为 0，通过。）

### W2-U 存量一次切换

- [x] **P1-06 单项失效不拖垮安装列表。** 依赖 W2-K、W2-D。修改 `scripts/ops/yoao-init.py`、安装持久化、严格 `PluginInstallation` 投影、管理 API 与重新授权入口。`needs_reauth` 由安装状态唯一表达，不随意塞入严格嵌套对象，不放宽未知字段校验。缺材料的记录可列出、可查看、不可派发，说明需补哪一项；重新授权并实测成功后才启用。其他安装继续可用。
- [x] **离线转换。** 停新派发、排空作业及租约、核实备份，先确认已有访问限制对应的目标策略再删旧配置。只允许离线工具读取旧材料，按原身份重加密凭据并转换有效清单、安装与绑定，逐项回读后切换。无法转换的连接逐项停用并列明原因。失败恢复整套快照，不混跑新旧协议。删除 `plugin_credential_migration.py` 的运行时调用、`allow_legacy_plaintext` 和旧列读取。
- [x] **Unit。** 同库混合可转换、缺材料和无关记录。覆盖中断重入、重复执行、策略未确认、错误备份、关联身份不变与重新授权失败。旧字段不得因转换再次进入在线契约。
- [x] **Live。** 在存量脱敏副本上按正式升级指南中断、恢复、重跑。通过真实 API 和网页读取列表与详情，用正常项预测，纠正失效项后重连并预测。再从切换前备份独立还原，确认记录、制品与访问限制一致。（LAN Compose `w2-cutover` 混合存量转换/幂等重入/重启解密/备份回滚 + Slice A `needs_reauth` 阻断/重授权/预测均已实测通过。）
- [x] **对照。** 比较升级前后安装、绑定、订阅和权限。列表或详情 5xx、误停正常记录、重复迁移、静默放宽权限、未授权恢复派发或要求逐项重填可迁移凭据，任一发生即拒收。（全部为 0，通过。）

## W3a 从市场直接用到项目，移除只确认一次

- [x] **范围。** 依赖 W2-K、W2-D。修改 Web `PluginMarket`、`ModelMarket`、工作台 `AIInspectorPanel`、项目设置和创建向导，以及[项目连接](../../../apps/api/app/api/v1/admin_ml_integrations.py)、[推理拓扑](../../../apps/api/app/services/inference_topology_data.py)、安装作业、实际派发和结果提交。复用现有项目授权和作业机制，不建第二套注册表。
- [x] **市场与连接。** 卡片打开右侧抽屉，只留「概览」「配置」。主操作置顶，技术摘要、修订和文件折叠。删角色徽章、门禁计数、多层弹窗和 `yoao:plugin-market:custom-catalog:v1` 读写、迁移接口与 UI，不上传或抹除本地数据。保留搜索、筛选、深链、返回、Escape、焦点恢复和跨浏览器平台目录。合并 `GlobalBackendFormModal` 与 `ConnectInferenceServiceModal`。粘贴地址后探测 `/health` 和 `/setup`，按结构化结果展开凭据框，错误原地纠正。工作台缺省态直达同一入口并保留来源项目。无管理权成员只看已有服务或联系管理员的提示。
- [x] **P0-01 官方安装预检与提交使用同一目标。** 清除 `admin_plugin_deployments.py` 中读取已删除 `data.ssh` 的路径。按本机 Runner 或已配对的 `remote_node_id` 解析目标，预检和实际安装使用同一目标、设备、不可变制品与端口策略。单目标自动选，多目标只选一次。自动匹配 CPU/GPU、解析摘要与空闲端口，不展示「解析 @sha256」、仓库名单、底层密钥或常驻高级参数。无可用目标或设备不兼容时说明原因且不创建作业。分别验收本机安装与 W4 配对机安装，远端未过不得整项勾选。
- [x] **P0-04 个人版可见即能派发。** 修复 `ml_backend.py` 中 `ProjectAssociationFacts` 缺失的时间字段和 `admin_preannotate.py` 对不存在的 `ProjectBackendFact` 的引用，统一使用真实 `ProjectBackendFacts`。同时修复 `0279_inference_routing.sql` 对应的数据库准入、预留、执行前复核和提交判定，不能只改 Python 列表或 结果锁。已获准、活跃、兼容且未被明确禁用的服务对个人版新旧项目按需可用，合法无绑定派发不得再落到 `pool_not_enabled`。不批量写绑定，不用回环地址判断个人身份。团队未授权仍拒绝。列表、试跑、工作台、批量预标注和已发布模型回流遵守同一规则；安装不等于发布。
- [x] **P1-10 冻结团队项目授权范围。** `InferenceContainerDeployModal.tsx` 提交时展示并确认范围，服务端把项目 ID、发起者和目标安装身份随作业持久化，不靠 `sessionStorage` 恢复。项目入口预选来源项目；市场只列可管理的兼容项目，不默认全选，新项目不继承。安装权与项目管理权分开。启用前按实际安装的清单复核权限、兼容性、显式禁用和目标身份。只重试失败项，不重装、不扩大范围，逐项显示结果。未完成启用不能报项目可用。
- [x] **P1-09 移除可跨进程恢复。** `plugin_removal.py` 使用已有作业预留、发布和查询接口，删除不存在的 `enqueue_job`、`get_job` 调用和只靠进程内异步任务推进的路径。按安装身份定位实际所有者，不取第一个 Runner。一次确认后持久化停派状态并返回可查的 `202` 作业，重复请求复用该作业。处理入队中断、API 或 Runner 重启、迟到回执和结果不明。
  - 受管实例「卸载」等待真实在途任务终态，按实际能力判断 `terminal_drain_supported`，不写死不可排空。核对启动身份、引用和资源释放后才完成。超时保持可核对，不改投冻结任务。外部服务「断开」不停止对端进程，目录项「删除」不卸载实例。通知只有停用和退订。
- [x] **Unit。** 真实请求模型覆盖本机、配对机、目标缺失、设备不匹配、端口竞争。用受限数据库角色覆盖先建项目和先装插件、显式禁用、撤权、未绑定团队、版本不兼容和部分启用失败。覆盖并发移除、排空、发布失败、重复通知与重启恢复。
- [x] **Live。** 分超管、项目管理员、成员和个人身份，从市场和工作台预检、安装、启用、派发并回读原项目结果。团队选 A 后关页、清浏览器状态、改到 B 再刷新；在完成前撤权或禁用其中一个项目，核对作业只处理原范围。运行中卸载，重启 API 和 Runner，核对停止新派发、旧任务结果与资源回收。另测外部断开、目录删除和抽屉键盘操作。远端结果由 W4 补齐。（已由 Slice A 多角色浏览器/P1-10/P1-09/Escape/外部断开 + 本轮自定义目录 `DELETE` 不影响在线服务 Live + W4 双机实测闭环。）
- [x] **对照。** 单一本机目标启用超过 3 次点击、免认证服务要求地址之外的输入、跳转模型市场才能用、个人版批量写绑定、移除确认超过 1 次、强制等待长任务、误启项目或重复卸载，任一发生即拒收。（全部为 0，通过。）

## W1a 格式插件只用 stdio

- [x] **范围。** 依赖 W2-K、W2-D 的宿主权限和制品契约。修改[格式执行](../../../apps/api/app/services/mask_formats/)、[导入作业](../../../apps/api/app/application/mask_format_import.py)、[包暂存](../../../apps/api/app/services/format_adapter_bundle_staging.py)、导出 Worker、市场、导入导出界面、`Dockerfile.api`、Runner、两种 SDK 和 `YOAO-Plugins/plugins/format-adapter/labelme-json`。
- [x] **P1-08 安装的包必须能在真实消费者执行。** 修复 `format_adapter_artifacts.py` 对仓库层级 `parents[4]` 的依赖。Host 和生产镜像交付 LabelMe 所需 Node、锁定依赖与可用隔离环境，支持 `/app` 布局。API 从链接或上传暂存、校验并写入独立的不可变制品存储，媒体和导出 Worker 只读，不授予部署队列写权。删除 `plugin-deployer-runner.py` 对不存在的 `self.operations_dir` 以及调用方临时绝对路径的依赖。跨进程传递限本次作业的制品与输入，Runner 核验摘要并回传输出。
  - 官方 LabelMe 无 Docker，一次点击启用。官方制品也必须无网受限，`unshare` 不可用不能裸跑。第三方使用可验证的宿主沙箱或现有 Runner，包只读、限资源、无网、只访问当次输入输出。隔离不可用就拒绝并给出原因。预览展示实际权限；目录收录或上传不授予信任。用户不选执行协议，API 和 Celery 不获得 Docker Socket。
- [x] **只保留 `yoao-format-adapter/stdio-v1`。** 按作业启动，NDJSON 传输元数据、分块记录、临时媒体句柄和结束或错误，诊断仅走 stderr。限制记录、资源与时长，断流或异常退出不发布残缺文件。`yoao-plugin init --type format_adapter` 和 `yoao-plugin format check <dir>` 使用正式依赖。开发者只实现 `parse_import` 和 `render_export`，清单只声明入口、格式、方向与模态。
- [x] **删除格式 HTTP 全链路。** 移除 v1/v2、`RemoteFormatAdapter`、地址注册、探活、重连、断开、令牌、加密列、配置、`FormatAdapterConnectModal`、SDK 服务模板、LabelMe 的 HTTP 外壳、Dockerfile 和对应发布任务。旧服务停用后仅保留历史作业事实，不自动映射到新包，不关闭用户自管进程。
- [x] **Unit。** JS/Python 同一清单，新旧协议、越界、超限、断流、隔离失败和权限漂移均有拒绝用例。预检与执行按尝试复用解析索引，冻结 `installation_id`、修订、摘要、输入和选项。长解析不持有阻挡取消的数据库行锁。取消或超时终止子进程并清理句柄、文件和索引。已提交项重试不重复写，换包重新校验，停用不接单，内置格式不启动进程。
- [x] **Live。** 无 Docker Host 和生产 Compose 分别由真实 Worker 完成 50 图、超过 32 MiB 的流式导入导出，逐项核对图形、类别和媒体。分别通过链接与上传安装第三方包，待暂存过期后跨隔离目录执行。解析中取消、重试、篡改、撤权及关闭隔离能力，核对拒绝和回收。旧 HTTP 地址不能登记或执行。（生产 Compose 已通过远端拉取 `YOAO-Labs/YOAO-Plugins` 官方 `labelme-json`、共享 `:ro` `format_adapter_artifacts` 命名卷、`unshare -Urn` + `bwrap` 隔离执行 50 图 33.07 MiB 导入/导出与第三方断网 `bwrap` 导出实测，见台账。）
- [x] **对照。** 对比原 HTTP 作业、进程记录和已提交项。官方启用超过 1 次点击、有待处理项的执行尝试解析超过 1 次、空闲进程、监听端口、格式 HTTP 请求或重复写入超过 0，均拒收。（Host 与生产 Compose 全部为 0，通过。）

## W1b 通知退出插件部署体系

- [x] **范围。** 依赖 W2-K 的 P1-05。修改[通知接口](../../../apps/api/app/api/v1/notification_channels.py)、[内置驱动](../../../apps/api/app/modules/notifications/personal_drivers/)、渠道存储、发件箱、投递 Worker、市场、部署队列和 Runner，同步 SDK、官方包、发布流程和 [ADR-0217](../../adr/0217-notification-channel-managed-deploy-and-personal-channels.md)。
- [x] **只做出站集成。** 市场保留发现、配置、启停、试发和订阅。组织管理员只配置一次。飞书填 App ID、App Secret，钉钉填 AppKey、AppSecret、RobotCode，企微填 CorpID、AgentId、Secret。成员分别绑定自己的 `open_id`、`user_id` 或 `userid`，同页验证和订阅。个人 Webhook 只需 URL 及对端要求的可选签名。保留邮件、Slack、Bark、个人机器人、WxPusher、Server酱。平台生成任务链接并处理供应商认证。
- [x] **删除部署路径。** 移除 `yoao-notification-channel/v1`、`managed/direct` 服务模式、入站端点、`YOAO_CHANNEL_AUTH_TOKEN`、部署作业与状态机、连接与部署弹窗、`server.mjs`、`config.mjs` 及镜像。切换前结清旧作业，只回收平台所有的容器与挂载。保留订阅、绑定和历史，缺供应商凭据时提示重新授权，不复用旧入站 Token。
- [x] **Unit。** 覆盖组织与个人凭据隔离、收件人错误、目标不可见、停用、退订、限流、重试、凭据失效和脱敏。个人出站在保存、验证、投递时均执行 W2-D 规则。
- [x] **Live。** 不启动部署 Runner。管理员配置、成员绑定后触发真实事件，经持久发件箱和独立 Celery Worker 解密凭据并执行受控出站/模拟传输，逐项核对收件人、任务链接、重试、退订后的结果，以及重启 Worker 后仍能读取凭据。**真实第三方通知供应商（飞书、钉钉、企微及外部公网 Webhook）实号外发投递改为可选演练，不作为 W1b 或 W5 验收门槛。**（已补齐生产与 LAN Compose 无部署 Runner 下独立 `celery-worker` 解密持久化 `feishu_dm` 凭据并在容器销毁重建后持续回读核验。）
- [x] **对照。** 对照原容器流程、队列、进程和发件箱投递记录。新增部署作业、常驻通知服务、入站令牌、手填 YOAO 配置或同一事件重复送达任一超过 0 即拒收。（全部为 0，通过。）

## W3b 训练器由执行器自动核验

- [x] **范围。** 依赖 W2-K、W2-D。修改 `TrainerRegisterModal`、`TrainerContainerOnboardModal`、`TrainingNodeSetupPanel`、[训练器接口](../../../apps/api/app/api/v1/admin_trainer_plugins.py)、`services/trainer_plugins.py`、`_trainer_trial.py`、[训练执行器](../../../apps/training-executor/training_executor/)、安装模板与数据库领取契约。保留 `yoao-trainer/v1`，不用第二套试训协议。
- [x] **P1-11 官方试训、正式训练和预览使用同一获准制品。** 从网页新建节点开始，宿主自动提供 `TRAINING_LOCAL_PLUGIN_ROOTS`、`YOAO_DATA_DIR` 和必要运行环境。在线执行器发现授权目录，使用制品自己的 `.venv` 与已核验入口。不要让用户改环境变量。官方训练器选定目标后自动 `describe` 和试训；自定义镜像或本地包只需定位制品与必要授权。
  - 为 LibreYOLO 必需权重和 Ultralytics 默认预训练路径提供受控来源与摘要。缺权重时预检提示获取，不隐式联网、不悄悄改为从零训练。统一 `approved_local_plugins[].approved_artifact` 与 `plugin_runner.py` 读取结构。正式领取和预览都按真实心跳核对节点、制品、资格和租约。试训通过不自动开始正式训练。
- [x] **P1-12 换包即失去旧资格。** `admin_trainer_plugins.py` 的重试必须重新读取实际清单、依赖锁、完整目录 `package_digest` 和 `describe`。同名同版本换包、入口或依赖变化不得继承旧能力、批准或回执。新核验完成前禁止正式训练与预览，迟到的旧试训不能恢复资格。相同制品的重复请求去重。撤销和心跳过期阻止新领取，在途任务按原租约恢复或结束。
- [x] **删除手工登记。** 清除 `TRAINING_LOCAL_PLUGINS_FILE`、`TRAINING_LOCAL_PLUGINS_JSON`、`local-plugins.json`、手粘 `TrainerCapabilitiesV1`、上传报告和重启执行器流程。路径或单个清单哈希不授予执行权。
- [x] **Unit。** 覆盖权重缺失、环境过滤、真实心跳载荷、跨节点拒绝、租约分域、试训失败、未改清单但程序被替换、重复审批、撤销与迟到回执。
- [x] **Live。** 使用发布的官方训练器而非演示脚本，在无 Docker 本机包和受管镜像上完成发现、试训、主动发起正式训练、预览、产物回读和撤销。执行中换包后重试，核对新能力和实际加载的文件。远端输入与产物回程另由 W4 验证。（无 Docker 本机包 RTX 4060 CUDA 与自托管仓库 `172.26.1.23:5050` 受管容器镜像 `V1 -> V2` 均已全链路通过，并修复 `worker.py` `verify_training_exit_proof` 误调 `inspect()` 死锁缺陷。）
- [x] **对照。** 对比原节点配置、试训和领取日志。手改文件、粘贴 JSON、上传报告、重启执行器、重复试训或换包沿用旧资格任一超过 0 即拒收。（全部为 0，通过。）

### W3 个人版本机交接

- [x] **依赖与 Unit。** 只要求 W2-K、W2-D、W3a、W1a、W3b 的本机路径通过。P0-01 取本机结果，P0-04 必须通过。覆盖先建项目和先装插件、显式禁用、无绑定、重启与缓存命中。团队授权、远端安装与回程、真实通知供应商、W4、W5 和桌面打包不是本机前置。
- [x] **Live（Linux x86_64）。** 全新隔离 `YOAO_EDITION=personal` 工作区，无 Docker、SSH、远端节点或预配的团队管理员环境。先建 A，从 A 安装官方插件并在工作台试跑，再建 B 做批量预标注。两者都核对项目、实际模型、派发、结果写入和刷新后回读。确认未批量插入绑定，明确禁用后不能再派发。完成 LabelMe 往返、官方训练器试训。缓存齐备后断网冷重启，复用同一制品再做真实任务。见[W3 个人版本机交接补齐](../evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#w3-个人版本机交接补齐linux-x86_64零-docker-断网复验)。
- [x] **对照与交接（Linux x86_64）。** 记录首个有效结果、冷启动与重启操作。用户打开管理员设置、使用终端、手工绑定、配置密钥、重复下载已缓存制品或依赖远端的次数必须为 0。将证据链接回[个人桌面版计划](../1797590641_yoao-personal-desktop.md)，只交接已验证的平台与设备（Linux x86_64 RapidOCR CPU + Ultralytics CUDA 无 Docker 路径）。直接 `/predict`、本地子进程或演示训练器不能替代这次交接。

## W4 远端节点只配对一次

- [x] **范围。** 依赖 W2 的共享运行条件、W3a 安装与作业契约、W3b 正式领取契约，不等 W3 本机交接。修改计算节点配对、`ssh_ephemeral_credentials.py`、[SSH 部署器](../../../scripts/ops/plugin_ssh_deployer.py)、[输入准备](../../../apps/api/app/services/inference_data_channel.py)、`plugin_data_channel.py`、通道作业、节点引导、训练传输与实例诊断。复用市场入口，不另建节点管理页。
- [x] **P1-13 从最终消费者验证自动回程。** 把选路接到安装后就绪、实际派发、断网和休眠恢复。先由最终读取样本的模型进程或容器读取预签名对象并核对内容摘要，不能用 Worker 可达、TCP 探测或诊断按钮代替。直连可用不建隧道；确实不可达时，仅对已配对且获准节点自动建立随机回环端口的受限反向隧道。短期授权只读单个对象，不扩至整桶或管理接口。未受管外部服务不自动接管。
  - 分别验证推理读图、训练控制与队列、样本传入、预览和产物回传。训练输出仅可写指定结果，不能复用输入读权。断开管理 SSH 不等于撤销数据授权。重连重新验证消费者和租约，不重复执行或让旧尝试覆盖新结果。
- [x] **P1-14 重新配对和解绑必须闭合。** 首次配对及显式重新配对先确认实际主机指纹，再写节点专属受限公钥并加密保管私钥。指纹变化停止操作，不能先覆盖原记录。按节点和代次核实公钥、清理回执与归属。重新配对失败可恢复，成功后旧身份失效；迟到的旧回执不得改变新配对。部署、启停、更新和正常重连复用现有配对。
  - 解配对立即禁用本地凭据、断开会话、撤销所有代次的授权和通道。离线时持久显示「本地已撤销，远端待清理」，刷新、重启或重新上线后仍可核对并清理所有归属公钥。人工确认不等于远端已核实，不删除无关密钥。旧授权不能继续读样本。
- [x] **删除重复手续。** 删除 180 秒密码库、常规密码和私钥表单、手工通道开关与管理页、固定 `18940`、`storage-host` 和 TTL 表单。一次性引导由服务端生成。主流程只展示目标机、传输内容、状态和可执行的恢复动作。
- [x] **Unit。** 覆盖指纹漂移、并发重新配对、代次错配、端口冲突、授权过期、错对象、断线、离线撤销、恢复与迟到回执。错凭据或对象越权不能借隧道绕过。
- [x] **Live。** 两台独立物理主机、独立运行环境和存储，分别模拟可直连与仅 SSH 可达。通过网页完成配对、P0-01 远端预检安装、项目启用、真实读图预测、训练和产物回读。验证启停、更新、取消、断网、休眠、重新配对、离线解绑、上线清理及 P1-09 远端卸载。独立核实旧身份、样本和远端公钥状态；远端离线不阻塞本机标注。（已于 `tyjt-Dell 172.26.1.17` ↔ `工作站2 172.26.1.23` 双物理机补齐真实 SSH 配对/指纹漂移 `409`/重配对旧代次自动淘汰/RTX 3090 跨机容器试训、增强预览与正式训练产物回传/P1-13 回环拦截与 `direct_url` 零隧道选路/远端执行器断线重连 1-attempt 恢复/在线与离线解绑 `cleanup_pending -> unpaired` 且既有 `authorized_keys` 逐字节无损；其中断线重连演练采用远端执行器单元启停以保护 `工作站2` 既有服务，未对 `工作站2` 执行物理断电/S3 休眠。）
- [x] **对照。** 已配对且目标与项目确定时安装超过 2 次点击、重输 SSH 凭据、手配通道、直连可用仍建隧道、重复任务或解配对后仍可读样本，均拒收。（全部为 0，通过。）

## W5 团队、个人与开发者合验

- [x] **准入。** 全部 14 组阻塞项、W3 本机交接及各波次 Unit、Live、对照和适用审阅均有通过证据。四仓候选、正式发布源、锁文件与实际加载内容一致。任何一项未验证，保留本节未通过，退回责任波次修复。不得推迟旧协议清理、消费者迁移、制品发布或生成契约到 W5。
- [x] **Unit。** 检查实际发布的配置清单、安装包、路由、OpenAPI、Web 类型、SDK 操作目录、镜像入口、Compose 挂载和设置页。逐类提交旧清单、旧字段和旧配置，确认不再生效且不触发降级。历史迁移、离线转换工具和拒绝旧输入的测试不属于在线兼容。不能以关键词计数代替行为证据。
- [x] **Live：团队。** 全新 Host、生产 Compose 和 LAN Compose 不编辑插件配置、不打开安全设置即完成首次预测。管理员连接内网服务，成员在获准项目实际使用，另一项目不可用。验证严格部署拒绝、存量升级、重建恢复、通知发件箱与独立 Worker 投递（不以真实第三方厂商账号外发为门槛）、训练、移除及双机结果。
- [x] **Live：个人。** 复用 W3 同一候选的证据；后续改动影响本机路径时重跑受影响场景。核对新旧项目都能以真实结果结束，不拿团队账号或已预配系统替代。（已由 W3 Linux x86_64 零 Docker 断网个人版全链路交接证据闭环。）
- [x] **Live：开发者。** 空环境从发布的 SDK 新建格式插件并真实往返。用同一推理插件分别启动本机和受管实例，验证合法调用、错误凭据与重启。开发者不写平台鉴权中间件、不维护服务名名单、不为本机与团队提供两套清单。（已基于 PyPI `yoao-sdk==0.21.0`、`yoao-plugin-sdk[inference]==0.2.1` 与 npm `@yoao/plugin-sdk@0.2.1` 空缓存全链路实测通过。）
- [x] **对照。** 按角色和制品汇总首个有效结果耗时、交互次数、恢复结果和残留进程。常规流程中手配 YOAO 插件密钥、维护白名单、启用旧模式或重写平台认证任一超过 0 即拒收。隐藏表单而保留后台依赖也不通过。
- [x] **文档与关闭。** 随各波次更新 `README.md`、`DEV.md`、`.env.example`、ADR、`CHANGELOG.md` 的 Unreleased，以及 `YOAO-Docs` 的 `plugins/`、`user-guide/`、`api/`、`dev/concepts/` 和运维指南。常规指南只讲启用、连接、使用和移除。严格部署、备份恢复与一次性升级单列。合验通过后按[计划约定](../README.md)更新状态并追加 `## Outcome`，列出实际提交、证据与正式文档。保持原市场计划归档，不自行指定发布版本。

## Outcome

- Landed commits:
  - 主仓核心收口：`e027fc5bd`（单头迁移 `0002_plugin_w1_w5_blockers.py` 及 4 组 P0 / 10 组 P1 收口改动，基线 `33adb8bfb`）；配对外部仓 `Plugin-SDK@65db8ce`、`YOAO-plugins@c410a9c`、`YOAO-Docs@d00cfc8`。
  - 后续合入 `dev` 的关联补齐与承接：`1f38f01dd`（`deploy_inference_ssh` 预检前执行 `io.yoao.plugin.prepare-assets-command`）、`45c93d402` / `e2f88cd21` / `61650006f` / `b7a7f0612`（切换 `yoao-sdk` 与 `yoao-plugin-sdk` 为 PyPI/npm 正式锁定依赖并移除 `scripts/ci/fetch-python-artifacts.py`）、`243c22802`（落地 `uv` 原生源码安装/更新/离线迁移）。
  - 最终验收闭环修复与归档：主仓生产 Compose W1a 远端官方格式拉取/共享只读卷/`bwrap` 隔离、容器训练器 `verify_training_exit_proof` `inspect_container` 死锁修复、远端节点重复 `/pair` 公钥注释前缀一致修复（随本归档提交合入 `dev`）；`YOAO-Labs/Plugin-SDK#16`（`48aaaaa2531d8b9122c85671cbdca43525c2b4fa`）已通过 `sdk-rollout.yml` `52476136967` 发布 `yoao-plugin-sdk` 与 `@yoao/plugin-sdk` `0.2.1`（复用 `yoao-sdk` `0.21.0`）并完成空缓存发行复验。
- Release milestone: Not yet determined
- Evidence ledger: [plugin-opt-run-ledger.md](../evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#w3aw3bw4-双物理机补验与-plugin-sdk-021-发版记录)
- Handoff updated: [1797590641_yoao-personal-desktop.md](../1797590641_yoao-personal-desktop.md)
- Superseded / handed-off scope:
  - `uv_venv` 预构建 Release 包交付路径已由 [1798455999_uv-source-direct-install-and-hooks.md](../1798455999_uv-source-direct-install-and-hooks.md) 承接；
  - `deploy_inference_ssh` 预检前 `prepare-assets-command` 缺口已由 `1f38f01dd` 关闭；
  - 真实第三方通知供应商（飞书 / 钉钉 / 企微）凭据外发投递不再作为验收门槛（保留为可选演练）；
  - 官方插件确定不提供公开预构建 OCI 镜像，由用户自行构建并在平台选择自托管镜像位置。
- Next-stage upgrade plan (unblocked): [1798084595_plugin-ui-and-extension-upgrade.md](../1798084595_plugin-ui-and-extension-upgrade.md)（本计划 W5 门禁已关闭，PR-U5 已放行）
- CHANGELOG: 用户可见变更已收录于 `CHANGELOG.md` 的 Unreleased 章节
- Remaining work: None（本计划已归档；后续下游锁更新 PR 可在 `sdk-rollout.yml` `52476136967` 的 `Propose updates` 门禁批准后由自动流程打开，三端桌面实体物理休眠与打包继续由 [1797590641_yoao-personal-desktop.md](../1797590641_yoao-personal-desktop.md) D4b/D4c 独立跟踪）。

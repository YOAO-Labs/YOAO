# 推理插件全面迁移至 uv 原生源码交付

> Status: 已完成隔离环境验收，等待维护者审阅和生产切换核对。不得据此退役生产旧实例。
> Release milestone: `YOAO-Plugins` 中所有训练插件和推理插件统一升至 `1.0.0`。`yoao-sdk` 升至 `0.21.0`，`yoao-plugin-sdk` 与 `@yoao/plugin-sdk` 同步升至 `0.2.0`。平台版本不变。

**`uv_venv` 只从受信任的源码安装和更新。** 用户在插件市场选择插件、节点和计算设备，部署器从 Git 或节点受控目录取得源码快照，按项目的 `pyproject.toml` 和 `uv.lock` 创建独立环境并启动服务。官方插件不再为每个系统、架构和设备发布 GitHub Release 安装包。

## 交付顺序与范围

按 M1、M2、M3、M4 顺序提交和验收。M1 从当前开发分支开始，后续每阶段依赖上一阶段。主仓、`YOAO-Plugins` 和 `Plugin-SDK` 的契约变更配套交付。中间阶段在隔离环境验证，不单独上线不匹配的生产者和消费者。M3 的安装与更新交互、M4 的迁移与恢复流程须经维护者审阅再切换。

- **覆盖**本机部署器和已配对 SSH 节点的 `uv_venv` 安装、重启、更新、回滚、卸载与离线交付。先在本机验证，再用同一份源码在远端验证。
- **取消**在线预构建包、自动取包、按包摘要更新和对应的发布流水线。离线导入只搬运源码及其锁定依赖，不提供第二套安装逻辑。
- **不新增**平台安装脚本、安装钩子、脚本审批界面或自定义依赖管理配置。只支持官方及管理员明确授权的可信源码，不承诺安全运行任意第三方仓库。
- **不改变**容器部署、HTTP 直连、`yoao-inference/v2`、单根密钥和 `YOAO_PLUGIN_TOKEN_FILE` 契约。容器镜像构建与更新不在本计划内。取消的是推理插件 Release 安装包，不是 Python 依赖 wheel、SDK 发行或模型权重。

本计划替代[插件体系统一计划](archive/1797924354_plugin-simplification-and-marketplace-unification.md)中依赖预构建包交付 `uv_venv` 的部分。保留单一清单、来源核验、权重许可、进程隔离、资源准入和真实项目推理要求。

## M1：让插件源码完整描述运行条件

**前置问题。** [官方推理插件](https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/inference)的源码清单目前声明 `container`。[打包脚本](https://github.com/YOAO-Labs/YOAO-Plugins/blob/main/scripts/build-uv-packages.py)还会改写入口、设备和模型能力，生成 `weight_plan`，并从 RapidOCR 依赖中移除捆绑模型。直接对现有源码执行 `uv sync` 不能替代这些工作。

### 源码契约

- `manifest.json` 是唯一的插件身份和运行能力声明。沿用 `yoao-extension-manifest/v1`。在同一份清单中声明支持的运行模式、设备及其入口、资源预算、模型能力和权重计划。选择模式和设备后生成一份明确的运行清单，仍只含一个 `execution_mode`。不把 `container` 静默改成 `uv_venv`，不为各目标复制插件身份。
- `pyproject.toml` 负责 `requires-python`、运行依赖、构建后端、依赖源和可选依赖。设备依赖有差异时使用与设备同名的 extra，例如 `cpu`、`cuda`。不需要额外依赖的设备只安装基础项目。不在清单重复声明 Python 版本、依赖列表、锁文件名或安装命令。
- `uv.lock` 必须随源码提交并与项目一致。部署器计算锁文件摘要，写入运行清单和启动回执。插件目录须包含运行与构建所需的本地源码，包括本地路径依赖、补丁和资源声明。禁止引用快照之外的本机文件。

### 实施与验收

- [x] **统一插件版本。** 同步更新训练和推理插件的 `manifest.json`、项目版本及相关锁文件，逐项核对插件市场和运行时报告的版本均为 `1.0.0`。训练插件按新版本重新通过资格验证，不沿用旧版报告，也不改写历史任务冻结的插件版本。
- [x] 同步修改 `YOAO-Plugins/plugins/inference/`、`Plugin-SDK`、[推理契约](../../packages/python-sdk/contracts/inference/plugin.py)、[uv 清单校验](../../packages/python-sdk/src/yoao/_plugin_uv.py)和[目录同步](../../apps/api/app/services/plugin_catalog_sync.py)。目录从源码读取可用目标，不依赖 `catalog-artifacts.json` 的 uv 包矩阵。保留其他运行模式仍需的元数据。
- [x] 逐项迁移 `rapidocr`、`ultralytics-yolo`、`libreyolo`、`sam3`、`grounded-sam2`、`onnxtools`。明确每项支持的系统、架构、设备和系统依赖。把 [SAM3 的构建前补丁](https://github.com/YOAO-Labs/YOAO-Plugins/blob/main/plugins/inference/sam3/Dockerfile)纳入插件源码或标准构建过程。验证 RapidOCR 不会随安装引入未授权的模型文件。
- [x] 用 SDK 契约测试和 `test_plugin_marketplace.py` 验证源码、目录、运行清单的身份、入口、设备、能力和权重摘要一致。缺少目标、权重选择与模型不符、锁文件过期均须拒绝。原有容器清单仍能通过校验。
- [x] 在干净环境中从同一提交分别同步 RapidOCR CPU 和 SAM3 CUDA，执行实际入口并检查运行能力。对照迁移前的权重清单和安装目录，未授权权重文件数、访问插件 Release 下载地址的次数均为 0。

## M2：部署器从固定快照创建和管理独立环境

**依赖 M1。** 复用[部署 API](../../apps/api/app/api/v1/admin_plugin_deployments.py)、[任务队列](../../apps/api/app/services/plugin_deploy_operations.py)、[本机部署器](../../scripts/ops/plugin-deployer-runner.py)、[SSH 部署器](../../scripts/ops/plugin_ssh_deployer.py)和 `ensure_isolated_venv`。平台负责调度和授权，目标节点负责创建环境和运行进程。

### 来源与信任

`deploy_inference_uv` 和 `deploy_inference_ssh` 的 uv 请求只接受以下两种互斥来源：

- `git_source`：仓库、跟踪引用 `ref` 和插件子目录 `subdir`。官方目录由服务端解析来源。检查时固定完整 `commit_sha`，执行时取得并核验该提交，不能只浅克隆最新分支。若分支移动，仍安装已确认的提交；取不到则失败，不能改装其他提交。
- `local_source`：目标节点 `--allowed-build-roots` 内的源码目录。由该节点复制到实例私有目录并计算摘要，不直接运行工作区。原目录后续变化或删除不影响已安装实例。没有 Git 信息时不伪造提交号。

节点校验 Git 主机、目录边界、符号链接和依赖来源。白名单只表示允许访问，不证明代码可信。服务端根据官方目录证据或管理员对具体来源和快照的授权决定是否允许构建；客户端不能自报 `official`。非官方源码变化须重新授权，不继承官方权重自动审批。严格安全档保留人工审批和禁止公网拉取的限制。

虚拟环境只隔离依赖。标准 Python 构建后端也会执行代码，必须在同步前完成来源核验。以受限身份构建，不向构建环境暴露平台密钥、数据库凭据、SSH 凭据或实例令牌。运行时沿用现有沙箱和逐实例令牌文件，节点缺少必要隔离能力时拒绝启动。

### 环境与进程

1. 预检目标系统、设备、资源预算和系统依赖。让 uv 按项目要求选择兼容解释器，不绑定部署器的 `sys.executable`。记录实际 Python 版本和路径。离线缺少解释器或构建依赖时列出缺项，不联网补齐。
2. 每个安装实例独占源码快照、`.venv` 和数据目录。只在相同信任边界内共享 `UV_CACHE_DIR`。根据节点策略使用依赖镜像，保留项目指定的 PyTorch 等专用索引，不改写锁文件。
3. 在快照目录同步依赖。以下为基础命令，部署器按目标追加已声明的 `--extra cpu` 或 `--extra cuda` 等参数，不同时安装互斥 extras。

```sh
UV_PROJECT_ENVIRONMENT="$INSTANCE_DIR/.venv" \
UV_CACHE_DIR="$SHARED_CACHE" \
uv sync --project "$SOURCE_DIR" --locked --no-dev
```

4. 使用环境内的解释器或可执行入口直接启动。保留端口、GPU 绑定、进程身份回执、鉴权、`/health`、`/setup` 和能力核验。按需权重继续在用户选择模型并确认许可后准备，不能由构建过程代办。
5. 重启核验源码、锁文件、解释器、设备和 extras。匹配时直接复用环境，不重新拉取分支或同步依赖。需要重建时只用已确认的快照。卸载只移除该实例拥有的资源，不删除用户源码、其他实例或共享缓存。

### 验收

- [x] 更新 `test_plugin_uv.py`、`test_plugin_deployments.py` 和 `test_remote_plugin_deployer.py`。覆盖引用漂移、路径越界、未授权构建、缺锁或锁过期、设备不支持、同步中断及启动失败。失败不得残留可路由实例、孤儿进程或占用端口。
- [x] 在无 Docker、无插件 Release 访问权限的本机和已配对远端分别走通安装、停止、重启和卸载。验证不同 Python 要求的插件可以共存。移动本地原目录后重启仍运行已安装内容。见 [M2 运行证据台账](evidence/1798455999_uv-source-direct-install-and-hooks/m2-run-ledger.md)。
- [x] 在同一节点记录改造前后的冷安装、热安装和重启耗时，分开记录下载量与缓存命中。用同一快照、解释器和设备复测，健康环境重启时 Git 拉取、依赖同步、网络下载次数均为 0。

## M3：市场一键安装和按源码变化更新

**依赖 M2。** 修改[安装弹窗](../../apps/web/src/pages/PluginMarket/InferenceContainerDeployModal.tsx)、[部署目标选择](../../apps/web/src/pages/PluginMarket/useInferenceDeployTarget.ts)、[更新面板](../../apps/web/src/pages/PluginMarket/InferenceUpdateSection.tsx)、[候选解析](../../apps/api/app/services/plugin_deployment_candidates.py)、[更新判定与状态](../../apps/api/app/services/plugin_update_service.py)和部署器的更新、恢复路径。

- [x] 官方插件直接显示可用节点和设备，不要求填写仓库、包地址或摘要。受信任的自建插件可指定 Git 来源或节点目录。展示来源、实际 Python、设备和部署进度，错误明确指出缺失条件。安装与更新共用同一套来源校验。
- [x] 用 `commit_sha` 定位和审计 Git 快照，用 `source_tree_sha256` 判断实际变化。按稳定的相对路径、文件内容和可执行权限计算插件输入摘要，覆盖清单、项目配置、锁、源码、内置依赖和构建输入。排除版本库元数据、虚拟环境、缓存、日志和实例数据。不使用整个仓库的提交号或只覆盖目录展示文件的 `content_hash` 代替。
- [x] `PluginUpdateStateStore` 分开记录跟踪来源、已安装快照和已检查候选。Git 检查解析 `ref` 后比较插件输入；本地检查重新取得受控快照。仅其他插件变更不提示更新；本插件代码变化即使版本号不变也提示。检查失败不得当作无更新或覆盖已安装身份。
- [x] 含 Git 子模块的插件发布时同时记录主目录和展开子模块后的输入摘要。目录同步校验主目录，部署节点核对固定的子模块提交及展开后的完整源码。GitHub 归档中的空子模块目录不作为完整源码。
- [x] 执行时绑定实例修订、已检查候选、目标和审批。部署器复核快照，候选改变则拒绝。新实例在独立目录准备，切流成功后才提交安装身份和跟踪来源。权限扩大、权重授权变化、严格安全档或非官方源码变更不得自动越过确认。
- [x] 有空闲资源时走 `blue_green`，候选通过探活和鉴权后切流并排空旧实例。单卡 GPU 或同端口走 `drain_and_replace`，先确认停服窗口，再排空和释放资源。失败时从原快照和环境恢复并复测，复测失败则停流并告警。保留在途任务的原实例归属。

### 验收

- [x] 用 `test_plugin_updates.py`、部署器更新测试和市场 Vitest 覆盖同版本代码变化、仅其他插件变化、本地目录变化、检查后分支移动、重复提交、忙时顺延、候选失败和回滚失败。完成 Web 类型检查与 `lint:css-tokens`。
- [x] 在隔离环境用真实浏览器从市场安装 RapidOCR CPU 和 SAM3 CUDA。确认权重许可后，从项目发起真实推理并检查结果。通过卡片、抽屉和实例表检查更新，验证更新成功及失败恢复后项目仍可推理。单卡场景必须展示并确认中断。
- [x] 在同一仓库对照改造前后的更新检查和部署作业记录。只修改 RapidOCR 时，其他插件的误报数、环境重建数和切流次数均为 0。[交互验收结果](evidence/1798455999_uv-source-direct-install-and-hooks/m3-run-ledger.md)供维护者审阅。

## M4：迁移存量实例并删除 Release 交付链

**依赖 M3。** 迁移和删除在同一次切换中完成，不上线长期双读、双写或回退到下载包的路径。

- [x] **迁移前盘点。** 清点本机和远端安装回执、排队作业、来源证据、项目绑定、设备、权重授权及离线备份。停止接收新的包安装和包更新，处理完在途作业。切换前旧实例仍可运行和重启。备份原状态并验证可恢复。
- [x] **逐实例迁移。** 仅在证据足够时关联确切源码快照，不能从包摘要、版本号或当前分支头猜测提交。无法映射的实例列出原因，由管理员选定并授权替代源码。沿用 M3 的候选部署、切流和恢复流程，核对项目绑定、模型许可和真实推理。未迁移或无法恢复的实例阻止最终切换，不删除其目录。
- [x] **离线交付。** 修改[离线导出](../../scripts/ops/plugin_bundle_exporter.py)和[离线校验](../../apps/api/app/services/plugin_offline_bundle.py)。导出固定源码快照、来源与摘要、目标平台所需的锁定依赖和构建依赖，列明兼容解释器及系统前置条件。导入先核验，再作为 `local_source` 使用同一安装流程并强制离线。权重继续单独核验授权。
- [x] **删除旧链路。** 清除 uv 专用的 `package_url`、`package_sha256`、`package_path` 及候选包字段、[制品解析器](../../apps/api/app/services/plugin_image_resolver.py)中的 uv 包分支、目录内置包矩阵、下载解包、SSH 传包、旧重试参数和前端选项。移除 `YOAO-Plugins` 的 uv 打包、Release 上传及目录回写任务，改为验证源码契约、锁文件和目标启动。保留容器及其他插件仍在使用的能力。
- [x] **同步消费者。** 更新 API、OpenAPI 快照、Python SDK 操作覆盖与生成目录、Web 生成类型及相关调用方。更新 `README.md`、`CHANGELOG.md` 的 Unreleased 和 `YOAO-Labs/YOAO-Docs` 的市场安装、插件开发、迁移、离线运维与 API 文档。

### 验收

- [x] 用 `test_plugin_offline_bundle.py`、`test_plugin_ssh_deploy.py`、`test_openapi_contract.py` 和相关部署测试验证旧包请求被拒绝、重复迁移不重复建实例、来源不明时中止、断网缺依赖时明确失败。验证容器部署和 HTTP 直连不受影响。
- [x] 在隔离的存量环境演练迁移、失败恢复和再次迁移。断开外网，在已满足系统前置条件且无预热缓存的目标节点导入离线快照，完成真实项目推理。对照迁移前后的项目绑定、授权、运行设备和服务中断记录。
- [ ] 最终切换要求未处置的旧实例、遗留包任务、对插件 Release 的下载请求和离线安装外联次数均为 0。维护者审阅恢复证据后，才可退役旧安装资源。

## Current status

- 分阶段证据：[M1](evidence/1798455999_uv-source-direct-install-and-hooks/m1-run-ledger.md)、[M2](evidence/1798455999_uv-source-direct-install-and-hooks/m2-run-ledger.md)、[M3](evidence/1798455999_uv-source-direct-install-and-hooks/m3-run-ledger.md)、[M4](evidence/1798455999_uv-source-direct-install-and-hooks/m4-run-ledger.md)。这些记录对应各自的工作区和运行时间，不能合并视为生产验收。
- 2026-12-31：六个推理插件的锁文件已使用正式发布的 Plugin-SDK。RapidOCR CPU 和 SAM3 CUDA 使用固定目录提交，不使用开发源码覆盖。浏览器安装和授权、项目推理、更新及恢复、配对 SSH 断网生命周期、存量迁移与冷缓存断网导入均已实测。
- 剩余门禁：维护者审阅 M3 交互和 M4 恢复记录，在生产范围重新核对四项零值、项目绑定、模型授权和运行状态。未执行生产切换或旧环境退役。

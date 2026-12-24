# 插件机制全栈扩展与工作台 UI 升级实施计划

> Status: in_progress（PR-U1、PR-U2a、PR-U2b、PR-U3、PR-U4 已完成并通过 Unit / Live / 对照验收，其中 U2b 已完成正式源空缓存发行校验，证据见[执行台账](evidence/1798084595_plugin-ui-and-extension-upgrade/plugin-ui-extension-run-ledger.md)；U5–U6b 尚未实施，不分配发布版本）。主仓核对基线为 `dev@1f38f01dd`（2026-12-24）。本计划不替代[插件体系减法与市场体验统一实施计划](1797924354_plugin-simplification-and-marketplace-unification.md)（W1–W5）。
>
> 当前准入：W2-D 单一清单与推理协议代码已落地，PR-U1、PR-U2a、PR-U2b、PR-U3、PR-U4 均已通过验收；W5 联合验收尚未通过（前置计划已有 `Outcome`，不等于所有跨环境与外部发行验收完成）。经维护者批准，已放宽 PR-U3 的 W5 门禁并完成 U3 与下游 U4 的实施与验收；W5 联合验收仍作为 PR-U5 的准入门禁，后续 W5 正式全矩阵发行验收将一并核验含 U3 改动的制品。

## 目标与边界

标注员可以在工作台调整插件参数、切换模型预设、打开质检面板，并在确认后采纳候选或修改属性。插件作者声明参数、模式和视图，不编写宿主画布代码。先验证只读质检，再开放写提案。

- **画布和编辑状态归宿主。** 插件不进入 Konva、Three.js 或 WebGPU 的指针、渲染循环，不注册新的顶层 `ToolId` 或每插件一个 `PanelId`。插件不能直接写标注库。工作台负责预览、确认和撤销，Labeling 负责最终授权、并发检查和事务提交。
- **API 授权，Inference 出站。** API 校验用户、项目、任务和已冻结的安装声明。只有 [Inference](../../apps/inference/README.md) 打开已核准的后端端点并使用该实例的凭据。插件拿不到用户 JWT、数据库 DSN 或平台内部凭据，浏览器不直连插件。
- **首版 RPC 只支持有冻结声明的 HTTP 推理插件。** 不新增 `workflow` 扩展点。格式插件仍走 stdio，训练器仍走执行器，主题只读静态资源，通知仍由内置驱动处理。直连服务不能仅凭实时 `/setup` 自行取得面板或 RPC 权限。
- **展示不授予执行权。** 参数提示、预设名称、图标、面板及其动作都不能扩大模型能力、项目授权或任务可见范围。目录同步、安装、启用、实际执行和结果提交分别验收。依据[插件能力边界研究](../research/51-plugin-capability-boundaries-and-ecosystem.md)。

## 交付顺序与依赖

共 8 个可独立验收的 PR。实线为前置条件，两条分支可以独立推进。虚线只标出后续评审入口，不授权实施。

```mermaid
flowchart TD
    Dev[当前 dev 基线] --> U1[PR-U1 参数展示与指纹隔离]
    W2D[W2-D 单一清单] --> U2a[PR-U2a 图标契约与制品迁移]
    U2a --> U2b[PR-U2b 市场切换与静态资源清理]
    Release[正式制品与空缓存验收] --> U2b
    W5{W5 联合验收通过} --> U5[PR-U5 只读 RPC 与任务授权]
    U1 --> U3[PR-U3 可执行推理预设]
    U2b --> U3
    U3 --> U4[PR-U4 预设选择与会话隔离]
    U2a --> U5
    U5 --> U6a[PR-U6a 布局升级与只读面板]
    U6a --> U6b[PR-U6b 提案接受与并发写入]
    U6b -.-> T3a[Track 3a 沙箱面板]
    U6b -.-> T3b[Track 3b 独立项目视图]
    U4 -.-> T3c[Track 3c 远程 3D 原语]
```

- U2a 可以用固定源码构建的真实候选包验证。U2b 删除静态资源前，须从正式来源空缓存下载并验证含图标的制品，不能用本地源码覆盖代替。
- U5 开始前核对[前置计划的 W5 准入项](1797924354_plugin-simplification-and-marketplace-unification.md)和[验证台账](evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md)。本机、双机或单项修复不替代发行、生产和 LAN 环境的合验。U3 已获准放宽 W5 门禁先行，其对 `Plugin-SDK` 与 `YOAO-Plugins` 制品的改动须在后续 W5 全矩阵发行验收中一并重验。
- 框选 OCR 不作为 U3/U4 验收样例。若要支持，单独评审 OCR 输入与路由、文本属性映射、候选确认、保存和撤销，不通过放宽交互分割校验接入。

## 共用验收与文档要求

- 在独立工作树和隔离环境验证。涉及数据库时先核实为一次性测试库。按需同步主仓、`Plugin-SDK`、`YOAO-Plugins` 和 `YOAO-Docs`，记录实际加载的提交、锁文件、wheel、包或镜像摘要。每个 PR 的 Unit、Live、对照和适用的维护者审阅均通过后才勾选。执行证据按[计划约定](README.md)写入本计划的独立台账，不含密钥或可重放地址。
- 公开 API 或偏好模型变化（包括 U2a、U3、U5、U6a、U6b）当 PR 执行 `pnpm openapi:export`、`pnpm openapi:check`、`pnpm codegen`。更新受影响的快照、Web 类型和手写适配器。新增或删除操作时同步 `packages/python-sdk/api-coverage.toml`，在 `packages/python-sdk/` 运行 `.venv/bin/python scripts/generate_operation_catalog.py` 和 `.venv/bin/python -m pytest tests/test_openapi_contract.py`，另测契约和实际调用方。
- Web 变更运行受影响单测、`pnpm --filter web typecheck` 和 `pnpm --filter web lint`，样式变更另跑 `pnpm --filter web lint:css-tokens`。U1、U2b、U4、U6a、U6b 以及其他可见改动须用新命名 `agent-browser` 会话操作真实控件，检查请求、控制台、刷新回读、键盘、明暗主题和紧凑布局。移除无用容器和嵌套卡片，提交临时截图供维护者审阅。
- 性能阈值是拟定的拒收条件，不是实测结论。变更前后固定设备、浏览器、刷新率、数据、角色、缓存状态和构建模式。记录样本数、分布和实际完成的操作，失败、空结果或被跳过的请求不能作为更快的样本。波动大于判定差异时不判通过。
- 实施 PR 同步 `CHANGELOG.md` 的 Unreleased 及受影响的 `YOAO-Docs` 用户、插件、API 和架构文档。公开 API 变化同步 `README.md`。不在实施前记录已交付结果。

## PR-U1：参数展示与服务池指纹隔离

**依赖：** 当前 `dev`，不等待 W5。**可见结果：** 插件能把常用参数放在工具栏主区，其他参数保留在「模型与参数」，未声明提示的插件和已有示例召回操作不变。

**修改范围：** `apps/inference/src/yoao_inference/` 的 `capabilities.py`、`pool_capability.py`、`health.py` 及相关测试；`apps/web/src/pages/Workbench/` 的 `components/SchemaForm/`、`state/interactiveParams.ts`、`state/useMLCapabilities.ts`、`state/shell/useWorkbenchInteractiveAi.ts`、`state/useInteractiveAI.ts`、`shell/InteractiveToolBar.tsx`、`shell/WorkbenchStageOverlays.tsx` 及相关测试。用 `YOAO-Plugins` 的真实模型声明验证。

- [x] **提示来源。** 在所选模型的 `models[].params.properties` 字段描述符上读取 `x-ui-scope`、`x-ui-placement` 和 `x-ui-widget`。模型没有非空参数定义时才回退顶层 `params`，不合并两套同名字段。`x-ui-scope` 是提示族数组，首版只消费 `point`、`interactive_box`、`scribble`、`exemplar`；`text`、`batch` 留给相应入口，本 PR 不宣称已接入批量表单。
- [x] **只拆展示。** `partitionInteractiveParamsSchema` 根据当前提示族产生主区和高级区视图，各自只带本区的 `required`。`x-ui-placement` 为 `primary` 或默认 `advanced`。`x-ui-widget` 为 `slider`、`segmented`、`select`、`switch`，复用本地控件。未声明、未知或与类型不符时保留基础控件和原有可编辑性，不动态查找组件。
- [x] **请求和偏好独立于布局。** 继续按完整的有效参数契约解析默认值、只读字段、变体和已有偏好。显隐不改变必填约束或请求合法性。只合并本次编辑的字段，不能因另一分区没提交某个键而清空它。参数仍由 `useAiToolParamPrefs` 按后端保存。
- [x] **保留示例召回会话。** 阈值控件可以复用渲染器，但 `exemplarThreshold` 仍由 `useInteractiveAI` 管理。普通参数默认值或历史 `score_threshold` 不进入示例召回。首次和重置后省略该键，修改时防抖重跑已有示例。没有提示的插件仍显示原主区控件且只显示一次。不把删除现有特判作为验收目标。
- [x] **指纹只忽略展示注解。** 仅在参数 schema 的注解位置排除 `x-ui-*`，不得在通用递归函数中按前缀删除 `properties` 下的真实参数名、默认值对象、变体或其他业务键。上线前检查已冻结的池快照；若有旧提示参与哈希，先按 W2-U 做可核对的离线转换，保留真实能力差异，不自动重置池基线。
- [x] **Unit。** 走 `/setup` 数据 → `extract_capabilities` → `capability_fingerprint` 和健康刷新。分别覆盖单模型回退、多模型、纯提示变化不改指纹、真实类型或枚举变化仍改指纹、同前缀参数名不丢失。覆盖四种控件、非法提示、跨分区保存以及 `useInteractiveAI.params.test.tsx` 的阈值省略、重跑与重置。
- [x] **Live。** 真实插件在模型级声明一个主区参数。在 `smart-point`、`smart-box`、`exemplar` 间切换，检查 `/interactive-annotating` 的实际 `context`，刷新回读普通偏好。另用未声明提示的插件验证示例召回首次、拖动和重置请求，确认升级后原服务池成员仍可派发。
- [x] **对照。** 同机切换工具 20 次，以用户触发至对应 React 提交完成为一个样本，分开记录纯分区函数耗时。中位耗时增加超过 3 ms，或 30 个参数下单次渲染超过 16 ms，拒收。

## PR-U2a：图标契约、制品与存量迁移

**依赖：** W2-D 单一清单。**交付结果：** 从清单、目录到已安装制品都能解析同一个已清洗图标。此步不删除静态资源。

**修改范围：** `packages/python-sdk/src/yoao_inference_contract/plugin.py`、`yoao/_plugin_uv.py`；API 的 `plugin_url_inspector.py`、`plugin_catalog_sync.py`、`custom_plugin_catalog.py`、新增 `plugin_icon_store.py`、安装投影与 `api/v1/plugins.py`；格式包校验与暂存、训练器注册、个人主题偏好及相关迁移。同步 `Plugin-SDK` 的 JS/Python 校验和 `YOAO-Plugins` 的清单、构建、发布锁及离线交付流程。

- [x] **统一入口。** `yoao-extension-manifest/v1` 的 `inference`、`trainer`、`format_adapter`、`theme` 支持可选 `icon`。只允许包内规范相对路径及 `.png`、`.webp`、`.svg`；拒绝绝对路径、URL、路径穿越和符号链接越界。推理模型补齐 `InferenceExtensionManifestV1`、`_projected_fields()` 和 `PluginImageManifest` 到安装记录的投影。格式包预检与提交共用 `FormatAdapterManifestV1`。训练器的 `RegisterTrainerPluginRequest.manifest` 是字典，在 `services/trainer_plugins.py` 的注册校验处执行规则，不能只改外层 DTO。
- [x] **制品随清单交付。** 为 13 个官方映射对应的插件补齐声明与资源（4 个主题、6 个推理插件、2 个训练器、1 个格式插件）。不能只靠目录中的 `icon.*` 文件名探测。检查 `scripts/build-uv-packages.py` 产出的 ZIP 确实包含声明路径；对适用的 OCI、离线包和纯包安装明确图标字节来源及其与已核验制品的绑定。没有包文件的直连实例使用分类图标，不向任意地址取图。
- [x] **清洗与托管。** 读取时限制原始字节不超过 64 KiB，检查 PNG/WebP 魔数、格式与后缀。SVG 使用禁用 DTD 和外部实体的 XML 解析器，限定图形元素与安全属性，拒绝脚本、事件、样式、`foreignObject`、`image`、外链和 `url()`。用清洗后实际响应字节的 SHA-256 寻址，不替换原制品、目录内容或审批摘要。
- [x] **读路径。** 提供 `GET /api/v1/plugins/icons/{sha256}.{ext}`，只读取已发布的安全图标，限定 MIME，返回 `Cache-Control: public, max-age=31536000, immutable`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`。托管位置须支持部署中的 API 副本和重启恢复。安装记录按制品身份保留引用，不能按插件 ID 追随最新目录。
- [x] **迁移。** 为官方缓存、第三方 `CustomPluginCatalogEntryOut`、个人主题偏好、安装状态、可管理实例和各域管理投影提供 `icon_url`。一次性重新清洗存量 `icon_data_url` 或从已核验来源重建，不信任旧数据前缀。损坏项记录原因并使用分类图标。新引用可读后再切换快照，不能删除仍被安装或偏好引用的内容。U2a 同步现有消费者读取新字段，不新增长期双读路径。
- [x] **Unit。** 四类清单合法与非法路径、超限字节、伪装格式、事件大小写混淆、XML 实体、外链和非法节点；验证图标摘要、响应头、重复迁移、旧记录损坏、同 ID 不同制品、安装后目录升级及删除。
- [x] **Live。** 从固定候选构建并解包、预检、安装；分别同步官方目录、添加第三方 URL、安装个人主题和无目录的本地包。升级旧库、重启服务后回读图标字节与安装身份。记录包摘要、清单路径和实际消费结果。
- [x] **对照。** 记录迁移前后的 `GET /api/v1/plugins/catalog` 与 `/custom-catalog` 列表大小和延迟，区分空缓存和已同步快照。`/catalog-status` 原本不内联图标，不能作为移除 Base64 的体积基线。迁移改变原审批结论或导致已有插件不可列出即拒收。

## PR-U2b：市场展示与静态资源清理

**依赖：** U2a，且对应正式制品已通过空缓存发行验收。**可见结果：** 市场卡片、详情抽屉和已安装列表展示核验过的图标，离线首次打开也有可用的默认展示。

**修改范围：** `apps/web/src/api/plugins.ts`，`PluginMarket/` 下的 `officialPluginCatalog.ts`、`remoteCatalogMerge.ts`、`pluginMarketTypes.ts`、`CatalogPluginCard.tsx`、`PluginDetailView.tsx`、`ProjectAdminInstancesTab.tsx`、`PluginMarketPage.tsx`、超管实例表和个人主题入口；`apps/web/public/plugin-icons/`、`apps/web/scripts/sync-official-plugins.mjs` 和 `apps/web/package.json`。

- [x] **消费端。** 复用 `PluginBrandMark` 的 `<img>` 与分类图标回退，不内联 SVG 或 HTML。同步生成类型和手写接口。项目管理员与超管的不同数据源都必须携带安装身份对应的图标；纯包安装不以存在市场卡片为前提。未同步时使用已核验的随包资源，确无图标或加载失败才回退分类图标。
- [x] **删旧入口。** 逐项核对 13 个静态 `/plugin-icons/` 映射已有替代来源，再删除相应文件、旧复制脚本和 `sync:official-plugins` 命令。保留 7 个 W1b 内置出站通知驱动及其导入资源。不按目录整批删除。
- [x] **Unit。** 覆盖官方与第三方合并、个人主题、无目录安装、图标加载失败、旧版本与新目录同 ID、空缓存首屏和通知驱动。
- [x] **Live。** 使用正式下载源和全新缓存，验证离线首次打开、同步、安装、刷新、目录升级后，普通成员、项目管理员和超管看到的图标与对应制品一致。检查托管请求 200、响应头、无意外 404 或 CSP 错误，并审阅卡片、抽屉与实例页截图。
- [x] **对照。** 用 U2a 迁移前同一批有内联图标的非空目录作基线，每条列表请求 20 次，记录 JSON 字节数与 P95。`/catalog` 与 `/custom-catalog` 的内联数据未移除、对应体积未下降，或本机单图标实际读取 P95 超过 20 ms，拒收。另记录 `/catalog-status`，不要求它因新增 URL 而变小。

## PR-U3：以实际执行能力约束 `ui_modes[]`

**依赖：** U1、U2b（W5 联合验收门禁已按维护者批准放宽；W5 未完成状态不变）。**交付结果：** 工作台读取的 `/setup` 和能力快照返回相同的有效模式与诊断，不能执行的模式不进入选择器。

**修改范围：** `packages/python-sdk/src/yoao_inference_contract/`、`apps/inference/src/yoao_inference/` 的能力提取和指纹、API 的 `schemas/ml_backend.py`、`api/v1/ml_backends.py`、`services/ml_interaction_proxy.py`，Web 的 `api/ml-backends.ts`、`components/ui/WorkbenchToolIcon.tsx`，以及 `Plugin-SDK` 与 `YOAO-Plugins` 的 SAM3 示例。

`yoao-inference/v2` 的 `/setup` 新增可选 `ui_modes[]`。首个真实示例使用 `sam3-interactive-seg` 的框提示和多边形输出：

```json
{
  "id": "sam3-box-polygon",
  "label": "框选分割",
  "description": "拖框生成多边形候选",
  "prompt_family": "interactive_box",
  "model_id": "sam3-interactive-seg",
  "default_params": { "simplify_tolerance": 1.5 },
  "default_output_geometry": "polygon",
  "icon": { "kind": "host", "id": "smart-box" },
  "suggested_hotkey": null
}
```

- [x] **规范化一次。** 单后端最多 16 条，严格类型 `InferenceUiModeV1` 禁止额外字段。数组超限拒绝整组模式，单条不合法或 ID 重复则排除相关条目，均生成结构化 `CapabilityWarning`，不阻断普通模型能力。`/setup` 保留原参数 schema 和其他合法字段，只替换受控模式与诊断；`/capabilities`、刷新接口和健康快照复用同一校验，`BackendCapabilities` 显式声明新字段。不得只改 `extract_capabilities` 而让工作台继续读取未校验的模式。
- [x] **执行条件。** 目标必须是同一响应中明确声明的 `models[].id`，满足 `task == interactive_seg`、`is_interactive == true`，并同时支持提示、所需输入和输出几何。复用交互代理的能力判定，不放宽实际派发校验。`point` 需 `point_prompt`，`interactive_box` 需 `bbox_prompt`，`scribble` 需 `scribble_prompt`、`mask_prompt` 和原生 Mask 输出，`exemplar` 走现有示例召回。几何只支持 `polygon`、`mask`。`text` 走批量路径，跟踪器、OCR 和 3D 不在本次交互契约内。
- [x] **默认参数。** 只允许目标模型 `params.properties` 中可编辑且符合类型、枚举、范围的值。不得覆盖变体、模型身份、提示、输入来源、输出几何、会话凭据或示例召回专属阈值。无效覆盖不下发，并报告字段原因。
- [x] **图标与指纹。** `host` 仅引用 `WorkbenchToolIconId`。`plugin_svg` 只能引用平台能核对为当前安装制品所有的已清洗单色 SVG，由平台解析出同源 `icon_url`，不接受上游任意 URL。预设是请求构造提示，不是服务池执行能力；不将 `ui_modes` 加入路由指纹，实际模型、输入、输出和参数约束仍参与指纹。
- [x] **Unit。** 覆盖超限、重复 ID、未知模型、任务不符、缺输入、非法几何或默认值、越权图标和未开放提示。验证两个公开端点、强制刷新和 SDK 序列化结果一致，纯展示变化不改变指纹。以 `ocr-e2e` 和支持 `text` 的跟踪器为拒绝样例。
- [x] **Live。** 真实 SAM3 同时发布合法框选模式和错误模型引用。请求 `/projects/{project_id}/ml-backends/{backend_id}/setup` 与 `/capabilities`，核对有效条目、警告及保留的模型参数，再用合法模式发出一次真实交互请求。
- [x] **对照。** 固定同一份模型能力，分别用无模式和 16 条有效模式运行 1,000 次规范化，核对实际输出条目。单次平均新增耗时超过 1 ms 拒收。

## PR-U4：预设选择、路由绑定与会话失效

**依赖：** U3。**可见结果：** 从 `ToolDock` 子菜单或 `InteractiveToolBar` 选择「框选分割」，请求发往声明该模式的后端，候选仍走原生确认和撤销流程。

**修改范围：** `Workbench/` 的 `shell/ToolDock.tsx`、`shell/InteractiveToolBar.tsx`、`state/useBackendRouting.ts`、`state/useMLCapabilities.ts`、`state/useInteractiveAI.ts`、`state/shell/useWorkbenchInteractiveAi.ts`、模型与参数偏好、工具图标及对应测试。不改画布指针循环。

- [x] **选择是一次状态变更。** 在当前项目内绑定 `backend_id + mode_id + model_id`，同时确定提示工具、临时参数覆盖和有效输出几何。选择前核对后端仍可用，模型仍属于该后端；若不匹配则退出预设并提示，不得静默换到首个模型或其他后端继续使用原预设名。服务池内实际副本仍由平台路由选择。
- [x] **按上下文筛选。** 图片和视频当前帧沿用各自已有的事件。笔迹仅在图片选中已保存、未锁定且可精修的原生 Mask 时开放。精修要求同时满足当前提示输入、`mask_prompt` 与 `mask`。示例召回按实际 `output` 与 `output_geometry` 判定，不能展示会被请求层改写为另一几何的预设。视频不展示笔迹或独立文本模式。
- [x] **偏好和并发。** 预设参数覆盖普通偏好，预设内临时编辑优先，恢复预设默认只清除临时编辑，退出后恢复用户偏好。切换预设或有效参数、后端停用、能力失效、切项目时更新会话代次，复用 `cancel()` 作废在途请求、待确认候选、重试、缓存和精修输入。即便模型、提示和几何都没变，也不能接收旧响应。
- [x] **呈现。** 复用宿主工具图标，单色托管图标使用 CSS `mask-image` 和 `currentColor`，失败回退宿主图标。`suggested_hotkey` 仅作建议，遵循[个人快捷键计划](1797769957_yoao-personal-hotkeys.md)，不覆盖固定键、用户绑定或另起监听器。
- [x] **Unit。** 两个后端有同名模型、同模型两个模式只差参数、旧响应晚到、重新选择原模式、停用和切项目、视频与精修条件变化、恢复偏好、图标加载失败及按键冲突。
- [x] **Live。** 在图片和视频当前帧分别检查真实请求地址、`context.model_id`、展开的参数与几何。接受并回读候选，验证撤销和重做。请求期间切换同模型预设，确认旧候选不可接受；停用后刷新，普通工具仍可用。
- [x] **对照。** 同一任务、同一模型，普通 `smart-box` 和预设各持续拖拽 3 秒，记录实际指针事件和 `requestAnimationFrame` P95 帧间隔。在固定 60 Hz 环境下，退化超过 1.5 ms 或超过 16.7 ms 拒收。

## PR-U5：只读面板声明与任务级 RPC

**依赖：** W5 联合验收通过、U2a。**交付结果：** 项目成员只能对自己可见的任务获取已授权插件的只读质检视图。本 PR 不接收候选或属性修改。

**修改范围：** 主仓共享推理契约、`Plugin-SDK` 的 JS/Python 清单与服务端认证、`YOAO-Plugins` 示例插件；API 的 `plugin_url_inspector.py`、安装投影与观察、`schemas/plugin_ui.py`、`services/plugin_rpc_proxy.py`、`api/v1/plugin_ui_rpc.py` 和 `assembly/modules/` 的路由声明；`apps/inference` 的受控操作、端点、传输与相应权限配置。覆盖本机和独立 Inference 部署。

- [ ] **声明与冻结。** 只对 `extension_point: inference` 开放 `yoao-extension-manifest/v1.ui`。同步顶层白名单、严格模型、OCI/uv 投影、预检、安装批准与重启后的读取。安装时冻结面板、方法和制品身份；升级重新核准。无冻结授权的直连安装不展示面板。实时声明不能替换已批准的方法。
- [ ] **只读类型。** `panels[]` 最多 4 个，包含唯一 `id`、不超过 32 字的 `title`、`slot: workbench.inspector`、`renderer: declarative`、非空 `contexts`、可调用的 `methods` 和 `initial_method`。上下文仅 `annotate:image`、`annotate:video`、`review:image`、`review:video`。`rpc_methods[]` 最多 16 个，方法名唯一且为单段受控标识，`0 < timeout_ms <= 15000`，声明有界 `input_schema`。首版仅允许 `read_only: true` 与 `output_kind: ui_view`。面板只能引用已声明的只读方法，初始方法必须属于本面板。拒绝任意 `data`、写意图、外部 schema 引用和未声明动作。
- [ ] **发现。** `GET /api/v1/projects/{project_id}/plugin-ui/panels` 返回可用安装的公开面板、安装修订与适用上下文，不返回地址、凭据或内部配置。复用 `MLBackendService` 和项目可用性规则，区分个人版按需可用与团队版显式授权。显式禁用、池或成员停派、卸载中、模态不符均不可用。发现结果不是调用授权。
- [ ] **请求。** `POST /api/v1/projects/{project_id}/plugins/{installation_id}/rpc/{method}` 的宿主信封包含 `task_id`、适用的 `video_segment_id`、`frame_index`、`panel_id`、安装修订和独立 `input`。身份从认证会话解析。服务端验证任务归属和 `task_access.assert_task_visible`、任务阶段、批次与分配、视频分段和帧范围、当前用户权限及适用的 API Key scopes。根据实际任务和允许的上下文核对面板、方法与安装修订，不能信任客户端自报审核模式。必要的选中项摘要从有权读取的任务数据构建，不转发任意前端快照或伪造身份。
- [ ] **执行。** API 只提交有类型的操作和授权上下文，不解密后端令牌、不接收任意目标 URL。Inference 按确切安装与修订打开端点，执行现有网络策略和实例认证，固定调用 `POST /plugin-rpc/{method}`。方法不能拼接任意路径或重定向。只读视图不得借此触发模型执行、GPU 加载或生命周期命令；需要推理时另走已有模型执行准入。停用阻止新请求，排空跟踪已准入调用，超时不等于已停止，不自动重放。
- [ ] **返回。** 请求和响应各限 256 KiB，读取时执行限制。按 U6a 所列闭合节点契约校验 `yoao-ui-view/v1`，深度不超过 4、总节点不超过 200。递归验证表单、动作栏及嵌套节点的方法引用，禁止只读视图返回提案或写动作。不透传请求凭据、上游头或原始错误体。返回前重新检查账号、任务可见性、安装可用性和修订，撤权或停用后丢弃结果。审计记录操作者、项目、任务、安装修订、方法、耗时和结果，不记录敏感内容。
- [ ] **Unit。** 覆盖非成员、跨项目、同项目他人任务、失效分段、伪造身份、审核嵌套写动作、错误初始方法、未声明方法、无授权直连、在途撤权和停用。验证不可见任务返回 404、权限不足 403、过期修订 409、非法输入 422、超限请求 413、非法上游响应 502、超时 504，拒绝路径不泄漏上游凭据或写标注。
- [ ] **Live。** 从实际安装包启用只读 `inspect` 面板，经过真实 API 和独立 Inference 请求质检视图。对比获准任务与同项目不可见任务、另一项目、审核任务和停用中实例。核对插件只收到允许的上下文及本实例认证，没有用户 JWT；验证超时、迟到结果和卸载排空。
- [ ] **对照。** 用同一只读检查、载荷和连接状态采样 100 次，分开记录 API 授权、Inference 出站和插件处理耗时。以每次端到端耗时减当次插件处理耗时计算附加 P95，超过 15 ms 拒收。不得用不同推理工作的总耗时相减。

## PR-U6a：布局协议升级与只读质检面板

**依赖：** U5。**可见结果：** 在适用项目和任务中打开右侧「插件面板」，查看质检结果、定位标注或跳转视频帧。停用插件不破坏用户的布局与命名预设。

**修改范围：** API 的 `modules/identity/workbench_workspace.py`、`preference_models.py`、偏好读写及生成类型；工作台的 `layout/workbenchLayoutSnapshot.ts`、`workbenchLayoutPresets.ts`、`workbenchPanelRegistry.tsx`、`workbenchLayoutExecutor.ts`、`WorkbenchDockWorkspace.tsx`，`state/useWorkbenchWorkspaceLayout.ts`、`useWorkbenchNamedPresets.ts`、`state/shell/buildWorkbenchLayoutProps.tsx`；新增 `PluginInspectorHostPanel`、`DeclarativePluginView` 和 `useWorkbenchPluginBridge`，配套真实质检示例。

- [ ] **协议升级。** Dockview 引擎仍为 `dockview@8`，宿主快照 `schemaVersion` 从 8 升到 9。前后端统一新增唯一 `plugin-panel`，面板集合从 12 个变为 13 个，`returns` 上限从 11 增至 12。同步检查分组、分支、节点、返回索引、锚点、最大化路径及可见性规则。旧版本仍严格验证原集合；保留 64 KiB、树深和最多 5 个命名预设的约束。
- [ ] **迁移与恢复。** 旧快照 1–8 按各自版本升级，版本 8 已有 `track-workbench`，不能重复插入。新面板只出现一次，默认放在隐藏的 `parking`，首次打开停靠右侧。当前布局与命名预设都要能迁移和写回，保留预设修订检查、损坏或更新格式只读恢复、切换上下文前的原属写回。无插件、无匹配上下文、3D 或卸载时仅隐藏，不从快照删除，不把项目可用性写成个人偏好。
- [ ] **视图。** 只在当前上下文有可用面板时显示入口。内部按安装与面板切换并隔离渲染错误。U5 与 Web 共用 `yoao-ui-view/v1` 的闭合类型：`section`、`kv_list`、`table`、`metric_row`、`form`、`action_bar`、`alert`、`markdown`。表单复用 `SchemaForm`，Markdown 只用安全 AST，不执行原始 HTML 或加载任意外部资源。网关拒绝非法视图，客户端遇到不兼容视图只显示错误并允许重试，不执行其动作。
- [ ] **只读桥。** 面板打开时按需获取上下文，切任务、切帧或选择变化立即作废旧请求，防抖只用于发起新请求。关闭、切换用户或安装失效后停止更新。只允许用户触发的 `focus_annotation`、`seek_frame` 和只读 `invoke_rpc`，目标必须在当前可见范围，导航复用离开和草稿保护。定位和跳帧不入编辑历史。不得订阅指针流、自动执行返回动作或显示采纳入口。
- [ ] **Unit。** 覆盖旧快照、最大布局、停靠与悬浮、命名预设、旧客户端读取新快照、损坏数据和并发偏好写入。所有节点验证键盘行为、错误隔离、超限拒绝及表单提交。覆盖从有插件项目切到无插件项目再返回、同任务快速切帧和迟到响应。
- [ ] **Live。** 用旧用户偏好打开真实质检插件，切换两个面板、定位标注、跳帧、浮动再停靠、保存预设。刷新并独立回读 API，验证当前快照和命名预设。切到审核模式、无插件项目并停用插件，入口和内容正确收起，原预设未丢失，无标注写请求。审阅平铺分区、焦点和工作台密度。
- [ ] **对照。** 200 个实际渲染节点的首次挂载超过 50 ms，或与同画布关闭面板相比，平移、缩放 P95 帧间隔退化超过 1.5 ms，拒收。

## PR-U6b：提案确认、并发写入与撤销

**依赖：** U6a 的只读面板、布局迁移和任务级授权验收通过。**可见结果：** 标注员主动请求候选或属性差异，预览并确认后才提交。过期结果不能覆盖当前编辑，已接受的结果可撤销、重做。

**修改范围：** 扩展 U5 的共享清单、SDK、网关与 Inference 操作；API `schemas/plugin_ui.py`、Labeling 的创建、属性更新、采纳与历史恢复入口；Web `useWorkbenchPluginBridge`、`DeclarativePluginView`、`state/useInteractiveAI.ts`、`state/shell/useWorkbenchHistoryAndAttributes.ts`、`state/useAnnotationHistory.ts`、图片和视频的候选接受路径、`hooks/useTasks.ts` 和 `api/tasks.ts`。同步真实插件示例。

- [ ] **意图与授权。** 新增显式 `read_only: false`、`output_kind: proposal_bundle` 的提案方法。面板在冻结清单的 `proposal_methods` 中单独列出获准方法，不能与只读 `methods` 混用。宿主仅在有权标注时显示请求按钮，由用户主动触发，结果由宿主渲染为 `candidate_list` 或属性差异。初始方法仍只读，不能通过只读响应或嵌套动作发起提案。审核上下文从网关到界面都禁止提案和修改。复用当前任务的标注权限、可编辑状态、分配、锁、分段及项目交互开关。若需模型执行，走现有路由、输入授权、GPU 准入和结果来源校验，不用只读 RPC 承载推理。
- [ ] **宿主拥有 `source_revision`。** 每次请求由宿主生成不可复用的请求标识，捕获账号会话、项目、任务、视频分段与帧、安装修订、选中标注 ID 与版本、当前编辑代次。请求开始后换任务、帧、分段、选中项、用户或插件，编辑、撤销、重做或收到影响当前输入的远端变更，都使旧快照失效。切走再切回也不可复用。插件只能回显标识，不能指定目标或新版本；宿主与发起时保留的快照比较，不能用客户端代次替代服务端版本检查。
- [ ] **`ProposalBundleV1`。** 绑定请求标识和 `source_revision`，平台附加已核验的安装、制品、方法与输入来源。按 `kind` 区分 `propose_candidates` 和 `patch_selected_attributes`，禁止混装。前者含 1–500 个 ID 唯一的候选，遵守 256 KiB 上限；只接受当前图片或视频帧上工具允许的矩形及多边形。坐标按原图或原帧宽高归一化到 `[0,1]`，验证有限值、边界、正面积、类别及可编辑属性 schema。原生 Mask 只能引用经平台校验并签发采纳凭据的候选，拒绝插件自报 RLE、伪造来源或自签回执。后者仅含当前目标 ID、原始版本和允许修改的属性差异，不得修改几何、所属任务、锁或系统字段。
- [ ] **两次检查。** 响应到达时及用户确认时分别核对宿主快照和当前权限。过期则移除旧预览，提示「画布已变更，请重新生成」。几何走虚线预览，属性展示修改前后差异。RPC 本身不写库，最终提交仍由 Labeling 在写事务中复核当前账号、可见性、可编辑性、任务锁、安装授权与原始版本。停用、撤权、冲突或来源不符不得写入。
- [ ] **条件写与历史。** 属性更新以发起时的原始版本传 `If-Match`，不能用提交时新读到的版本替换；冲突 409 保留用户当前编辑，不入撤销栈。候选可选单项或多项，确认的集合使用同一个幂等键、同一事务，全部成功才记一条历史，失败整体回滚。复用采纳历史的结果版本、恢复凭据和重试语义。不得用循环调用多次创建伪装原子提交。超时先核对原操作结果，不重复写入；未获服务端确认不记成功、不在离线队列中盲重放。撤销、重做也做版本检查，插件停用后历史仍可读和恢复。
- [ ] **Unit。** 覆盖请求后修改、预览后修改、切帧再返回、切任务或账号、切分段、切选择、丢锁、撤权、停用、审核嵌套动作、空或混合提案、越界几何、无效属性、伪造 Mask 回执。模拟另一用户在本地检查与提交间更新，验证 `If-Match` 冲突不覆盖、不入栈；验证批量部分失败回滚、重复确认幂等和历史恢复冲突。
- [ ] **Live。** 真实图片与视频任务执行「打开面板 → 定位 → 请求 → 预览 → 选择 → 确认 → 独立回读 → 撤销 → 重做」。另测属性差异和第二会话抢先修改、请求中切任务、预览后切帧、插件停用。核对标注、版本、历史与审计，确认拒绝时没有写入。提交交互截图审阅。
- [ ] **对照。** 在大小上限内分别验证单项与 500 个小候选的预览、选择和提交，分开记录网关、渲染和写事务耗时。沿用 U6a 的画布帧间隔门槛。任何重复写入、部分成功、旧提案可接受或失败后多出历史记录均拒收。

## Track 3：触发后另行评审，不排期、不授权实施

1. **沙箱面板（`renderer: webview`）。** 至少一个真实插件证明确实无法用声明式节点表达交互后再评审。静态产物校验清单摘要，使用独立非同源沙箱、`sandbox="allow-scripts"`，禁用 `allow-same-origin`。CSP 默认拒绝并禁止网络直连，仅允许经核验的本地脚本；通过 `MessageChannel` 暴露与 U6a、U6b 相同的受控操作，不放宽上下文或写权限。
2. **独立项目视图（`slot: project.view`）。** 对话排序、图库筛选等非标准画布场景出现实际需求后，再评审 `/projects/:projectId/extensions/:pluginId`。复用公开提案、审核、RBAC 和审计入口，不另建写入或作业账本。
3. **远程 3D 原语。** 遵循[3D AI 候选助手草案](backlog/2026-08-24-3d-ai-candidate-assistant-draft.md)。先验证本地候选状态机，再以至少 500 帧分层人工验证集对比纯人工、本地算法与远程模型。须有可运维后端、明确资产授权与坐标契约、稳定的接受率或耗时收益，以及超时或无 GPU 时的安全回退，才评审 `3d_lasso`、`3d_click_autofit`、`2d_to_3d_transfer`。

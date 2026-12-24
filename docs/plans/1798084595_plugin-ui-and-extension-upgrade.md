# 插件机制全栈扩展与工作台 UI 升级实施计划

> Status: draft (pending approval)。本计划未经维护者批准不授权实施，不分配发布版本，不替代正在收口的[插件体系减法与市场体验统一实施计划](1797924354_plugin-simplification-and-marketplace-unification.md)（W1–W5）。
>
> 基线核对：`dev` 分支 `33adb8bfb`（2026-12-24）。相关约束见[插件能力边界研究](../research/51-plugin-capability-boundaries-and-ecosystem.md)与[3D AI 候选助手草案](backlog/2026-08-24-3d-ai-candidate-assistant-draft.md)。

## 目标与架构判断

本计划将 YOAO 的插件体系从「仅扩展后端推理/训练/格式执行」升级为**三层渐进式全栈扩展架构**，同时守住三条硬不变量：

1. **宿主垄断 60fps 核心画布循环与状态所有权。** 第三方插件不注入 Konva、Three.js 或 WebGPU 指针/渲染循环，也不绕过工作台前端直接写标注数据库。
2. **变更必须经宿主提案流与撤销栈。** 任何插件产生的几何或属性修改，只能作为带 `source_revision` 的候选提案（`ProposalBundle`）或受控意图命令交由工作台前端校验、预览、入 Undo/Redo 栈并最终提交，彻底消除后台直接改库引发的画布覆盖竞态。
3. **凭据与隔离按边界收敛。** 插件前端永远不持有用户 JWT、数据库 DSN 或内部服务地址。所有插件后端调用由 API 网关校验项目权限、插件启用状态与声明的方法白名单后代理转发。

### 代码基线核对（与早期调研的差异）

写计划前对当前仓库 `33adb8bfb` 的只读核对发现四项关键事实，直接决定后续切片范围：

1. **`InteractiveToolBar` 已接入 `<SchemaForm>`。** `33adb8bfb` 已在 `apps/web/src/pages/Workbench/shell/InteractiveToolBar.tsx` 的「模型与参数」区渲染 `<SchemaForm>` 并持久化参数偏好（`interactiveParams.ts`）。当下缺的不是接入表单，而是声明式 `x-ui-scope`、`x-ui-placement`、`x-ui-widget` 控制项，用以替代 `interactiveParams.ts` 中硬编码的 `omitScoreThreshold` 特判和 `InteractiveToolBar.tsx` 中写死的 `exemplarConfidenceControl`。
2. **服务池指纹尚未剥离 `x-ui-*` 提示字段。** `apps/inference/src/yoao_inference/pool_capability.py` 的 `_DISPLAY_ONLY_KEYS` 仅剥离 `label`、`title`、`description` 等基础键，未剥离 `x-ui-*`。若直接往 `/setup.params` 加 `x-ui-*`，相同模型的不同 UI 提示会破坏服务池准入指纹（`409 ml_backend_pool_capability_mismatch`）。PR-U1 必须先在 `pool_capability.py` 剥离 `x-ui-*`。
3. **插件品牌图标链路已完成一半。** `apps/api/app/services/plugin_url_inspector.py` 已允许清单顶层 `icon` 字段并实现 `sanitize_and_encode_icon`，`remoteCatalogMerge.ts` 已优先读取 `remote.icon_data_url`。尚未闭合的是：`packages/python-sdk/src/yoao_inference_contract/plugin.py`、`format_adapter_contract.py` 和 `trainer_plugin.py` 因 `extra="forbid"` 仍拒绝 `icon` 字段；已安装实例未做内容寻址图标托管；`officialPluginCatalog.ts` 仍硬编码 14 个 `/plugin-icons/...` 路径（另有 7 个通知图标属于 W1b 内置出站驱动，不应一并删除）。
4. **3D 交互原语已有独立触发门。** [3D AI 候选助手草案](backlog/2026-08-24-3d-ai-candidate-assistant-draft.md)规定必须先用本地算法闭环验证 3D 候选状态机并在 500 帧验证集证明收益，才开放远程 3D 模型协议。因此本计划的 `ui_modes[]` 仅绑定现有 2D/视频宿主提示原语（`point`、`interactive_box`、`scribble`、`exemplar`、`text`），不在 W5 后提前把 `3d_lasso` 等未验证端点塞进 `yoao-inference/v2`。

### 架构选型对比（两个关键设计决策）

1. **Dockview 插件面板标识（PR-U6）**：
   - _备选方案 A_：为每个插件动态注册顶层 `PanelId`（如 `plugin:<id>:<panel>`）。缺点是 `workbenchLayoutSnapshot.ts` 的 `PANEL_IDS` 必须放宽为开放字符串，插件卸载、停用或切换项目时会污染用户已持久化的 `WorkspaceSnapshot` 和 5 组命名布局预设。
   - _采用方案 B_：在 `PANEL_IDS` 中只新增**一个**宿主拥有的稳定面板 `"plugin-panel"`（`插件面板`，默认隐藏，仅当当前项目启用了声明 `workbench.inspector` 的插件时可用），内部承载该项目的插件面板切换与错误边界。布局快照格式、停靠/悬浮/重置和卸载清理全部保持单一 owner，零快照损坏风险。
2. **工作台侧栏渲染形态（PR-U6 vs Track 3）**：
   - _采用先声明式视图（`yoao-ui-view/v1`）、后按触发门开放沙箱 `iframe`（`WebviewView`）_。声明式视图复现 OpenCode GUI 的受控原语树思路，直接用 YOAO 原生 shadcn/Workbench 组件渲染（表单复用 `SchemaForm`），天然继承暗亮主题、紧凑密度和 WCAG 对比度，零额外内存与 XSS 风险。沙箱 `iframe` 与独立项目视图作为 Track 3 触发门控项，避免在没有真实消费方前先建一套空沙箱基础设施。

## 交付顺序与依赖图

本计划包含 **6 个可独立合入验证的 PR（PR-U1 至 PR-U6）** 与 **3 项触发门控后续方向（Track 3）**。其中 `PR-U1` 可在当前 `dev` 上立即独立推进，不依赖 W1–W5 收口；`PR-U2` 在 W2-D 单一清单落地后即可切出；`PR-U3` 至 `PR-U6` 在 W5 插件减法合验关闭后按序落地。

```mermaid
flowchart TD
    Dev[当前 dev 基线 33adb8bfb] --> U1[PR-U1 Schema UI 提示与指纹隔离]
    W2D[1797924354 W2-D 单一清单] --> U2[PR-U2 清单图标托管与硬编码清理]
    W5[1797924354 W5 联合验收] --> Gate{W5 减法收口}
    U1 --> U3[PR-U3 推理 ui_modes 协议与语义图标词表]
    U2 --> U3
    Gate --> U3
    U3 --> U4[PR-U4 工作台工具预设切换器]
    U2 --> U5[PR-U5 清单 ui 声明与受控 RPC 代理]
    Gate --> U5
    U5 --> U6[PR-U6 宿主 plugin-panel 与声明式视图桥]
    U6 -.触发门.-> T2B[Track 3a 沙箱 iframe 面板]
    U6 -.触发门.-> T3[Track 3b 独立项目视图路由]
    U4 -.3D 500帧门.-> T3D[Track 3c 3D 远程交互原语]
```

### PR 清单、分支关系与审阅门禁

| PR ID   | 目标                                                                | 依赖                   | 可修改范围摘要                                              | UI 交互审阅门禁          |
| ------- | ------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------------- | ------------------------ |
| `PR-U1` | `SchemaForm` 的 `x-ui-*` 扩展与路由指纹剥离                         | `dev`（可独立建分支）  | `apps/inference`、`apps/web` Workbench、`YOAO-Docs`         | 是（工作台工具栏）       |
| `PR-U2` | 清单 `icon` 统一契约、内容寻址托管与硬编码删除                      | `W2-D`                 | `packages/python-sdk`、`apps/api`、`apps/web` PluginMarket  | 是（插件市场卡片）       |
| `PR-U3` | `yoao-inference/v2` 新增 `ui_modes[]` 与安全图标词表                | `W5`、`PR-U1`、`PR-U2` | `packages/python-sdk`、`apps/inference`、`apps/api` OpenAPI | 否                       |
| `PR-U4` | 工作台 `ToolDock` / `InteractiveToolBar` 接入预设模式               | `PR-U3`                | `apps/web` Workbench、`YOAO-Plugins` 示例预设               | 是（工作台工具栏）       |
| `PR-U5` | 清单可选 `ui` 块与项目级受控插件 RPC 代理                           | `W5`、`PR-U2`          | `packages/python-sdk`、`apps/api`、OpenAPI                  | 否                       |
| `PR-U6` | Dockview `plugin-panel`、`yoao-ui-view/v1` 与 `WorkbenchHostBridge` | `PR-U5`                | `apps/web` Workbench、`apps/api`、`YOAO-Plugins` 示例面板   | 是（工作台侧栏与设计门） |

## 通用执行与文档要求

- 任何涉及 API 契约的 PR（`PR-U2`、`PR-U3`、`PR-U5`）必须在当 PR 内同步运行 `pnpm openapi:export`、`pnpm openapi:check`、`pnpm codegen`，更新 `packages/python-sdk/api-coverage.toml`、重新生成 SDK 操作目录并运行 `tests/test_openapi_contract.py`。
- 任何涉及 `apps/web` 样式或组件的 PR（`PR-U1`、`PR-U2`、`PR-U4`、`PR-U6`）必须通过 `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`，并在合入前用新命名 `agent-browser` 会话完成真实交互核验与临时截图审阅，落实设计门（禁止嵌套卡片样式）。
- 每个 PR 同步更新 `CHANGELOG.md`（Unreleased）及受影响的 `YOAO-Labs/YOAO-Docs` 页面（`plugins/`、`user-guide/`、`api/`、`dev/concepts/`）。

---

## PR-U1：`SchemaForm` 的 `x-ui-*` 声明式提示与路由指纹隔离

- [ ] **依赖**：当前 `dev` 基线（`33adb8bfb`），与 W2–W5 无阻塞冲突。
- [ ] **修改文件**：
  - `apps/inference/src/yoao_inference/pool_capability.py`
  - `apps/inference/tests/test_pool_capability.py`（或对应既有单测）
  - `apps/web/src/pages/Workbench/components/SchemaForm/index.tsx`
  - `apps/web/src/pages/Workbench/components/SchemaForm/index.test.tsx`
  - `apps/web/src/pages/Workbench/state/interactiveParams.ts`
  - `apps/web/src/pages/Workbench/state/interactiveParams.test.ts`
  - `apps/web/src/pages/Workbench/state/shell/useWorkbenchInteractiveAi.ts`
  - `apps/web/src/pages/Workbench/shell/InteractiveToolBar.tsx`
  - `apps/web/src/pages/Workbench/shell/InteractiveToolBar.test.tsx`
- [ ] **核心契约与实现**：
  - 在 `pool_capability.py` 的 `_canonicalize_schema_value` 中剥离全部 `x-ui-*` 键，确保 UI 呈现提示不影响服务池能力指纹与副本互换性。
  - 在 `SchemaForm` 的 `JsonSchemaField` 中新增三个受控可选扩展字段，并保持未声明插件的既有渲染不变：
    - `"x-ui-scope"?: ReadonlyArray<"point" | "interactive_box" | "scribble" | "exemplar" | "text" | "batch">`
    - `"x-ui-placement"?: "primary" | "advanced"`（默认 `"advanced"`）
    - `"x-ui-widget"?: "slider" | "segmented" | "select" | "switch"`
  - 为 `segmented` 复用本地 `SegmentedControl`（严格遵守 `--sc-ctrl-h-sm` 与 `leading-none`），为 `switch` 复用本地语义开关控件；未知 `x-ui-widget` 值静默回退到基础类型控件，不做崩溃或任意组件查找。
  - 在 `interactiveParams.ts` 提供 `partitionInteractiveParamsSchema(schema, { activePrompt })`，按 `x-ui-scope` 过滤并拆分为 `primarySchema` 与 `advancedSchema`；在 `InteractiveToolBar.tsx` 的 `renderPrimary` 中渲染 `primarySchema`，消除针对特定字段名的硬编码特判。
- [ ] **可见结果**：推理插件在 `/setup.params` 标注 `x-ui-placement: "primary"` 和 `x-ui-scope: ["exemplar"]` 后，对应高频滑块或分段器直接出现在交互工具栏主区，切换为 `smart-point` 时自动隐藏，低频参数保留在折叠的「模型与参数」区内。
- [ ] **Unit 验证**：
  - 后端单测：两个除 `x-ui-scope` / `x-ui-placement` / `x-ui-widget` 外完全一致的 `/setup` 响应产出相同 `capability_fingerprint`。
  - 前端单测：`SchemaForm` 四种 `x-ui-widget` 渲染与变更、非法扩展值回退、`partitionInteractiveParamsSchema` 作用域拆分与偏好读写保留。
  - 静态门禁：`pnpm --filter web typecheck && pnpm --filter web lint && pnpm --filter web lint:css-tokens`。
- [ ] **Live 验证（独立工作树 + 审阅门禁）**：启动真实 API 与本地推理插件，打开新命名 `agent-browser` 会话进入工作台，在 `smart-point`、`smart-box`、`exemplar` 间切换，确认主区参数随 `x-ui-scope` 显隐、修改后发出真实 `/interactive-annotating` 请求携带新参数、刷新页面偏好保持，且明暗主题和工作台紧凑密度下无布局溢出。提交截图等待维护者审阅。
- [ ] **Perf 验证**：
  - 指标与探针：工作台 `InteractiveToolBar` 切换工具时的 React commit 耗时（`performance.mark` 测量 20 次工具切换中位数）与 `filter/partition` 纯函数耗时。
  - 对比基线：先在变更前 `dev` 同机测得中位数；失败阈值：工具切换中位耗时增加超过 `3ms` 或在 30 个参数 schema 下单次渲染超过 `16ms`。

---

## PR-U2：清单 `icon` 统一契约、内容寻址托管与硬编码删除

- [ ] **依赖**：[1797924354](1797924354_plugin-simplification-and-marketplace-unification.md) 的 W2-D（单一 `manifest.json` 契约收敛）。
- [ ] **修改文件**：
  - `packages/python-sdk/src/yoao_inference_contract/plugin.py`
  - `apps/api/app/modules/labeling/format_adapter_contract.py`
  - `apps/api/app/schemas/trainer_plugin.py`
  - `apps/api/app/services/plugin_icon_store.py`（新增：统一图标清洗与内容寻址存储）
  - `apps/api/app/services/plugin_url_inspector.py`
  - `apps/api/app/services/plugin_catalog_sync.py`
  - `apps/api/app/api/v1/plugins.py`
  - `apps/web/src/pages/PluginMarket/officialPluginCatalog.ts`
  - `apps/web/src/pages/PluginMarket/remoteCatalogMerge.ts`
  - `apps/web/public/plugin-icons/`（仅删除已迁移至清单托管的插件图标）
  - `apps/api/openapi.snapshot.json`、`apps/web/src/api/generated/`、`packages/python-sdk/api-coverage.toml`
- [ ] **核心契约与实现**：
  - 在 `yoao-extension-manifest/v1` 各类清单（`inference`、`trainer`、`format_adapter`、`theme`）补齐可选字段 `icon: StrictStr | None`（仅允许包内相对路径，禁止 `..`、绝对路径、URL，仅允许 `.png`/`.webp`/`.svg`）。
  - 在 `plugin_icon_store.py` 中以严格 XML 解析 + 元素/属性白名单替代正则黑名单清洗 SVG（仅允许安全图形原语与 `viewBox`/`fill`/`stroke`/`d`/`transform`，禁止 `script`、`foreignObject`、`image`、外链 `href`/`url()`、内联事件和 `<style>`）；PNG/WebP 校验魔数与 `<= 64 KiB` 上限。
  - 目录同步与包安装时提取图标写入内容寻址目录，按 `GET /api/v1/plugins/icons/{sha256}.{ext}` 托管，响应头固定 `Cache-Control: public, max-age=31536000, immutable`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`。前端一律走 `<img src>`，禁止内联 `dangerouslySetInnerHTML`。
  - 在 `RemoteCatalogPluginItemOut`、`PublicPluginCatalogStatusItem`、`ManageablePluginInstanceOut` 暴露 `icon_url`；删除 `officialPluginCatalog.ts` 中 14 个可安装插件的硬编码 `/plugin-icons/...` 映射，**保留** 7 个 W1b 内置出站通知驱动的静态图标资源。
- [ ] **可见结果**：官方和第三方插件只要在 `manifest.json` 声明 `icon`，同步或安装后即在插件市场卡片、详情抽屉和已安装列表自动展示图标，新增插件不再修改前端主仓代码。
- [ ] **Unit 验证**：
  - 四类插件清单合法 `icon` 与非法路径（`../`、`https://`、`.gif`、超 64 KiB）测试。
  - SVG 白名单清洗对抗用例（含 `<foreignObject>`、`<use href="https://...">`、大小写混淆 `OnLoad`、XML 实体炸弹）。
  - OpenAPI 契约测试与 SDK 操作目录检查。
- [ ] **Live 验证（独立工作树 + 审阅门禁）**：执行真实目录同步和本地第三方包预检安装，打开 `agent-browser` 访问 `/plugins`，检查市场卡片与详情抽屉图标均由 `/api/v1/plugins/icons/...` 返回 `200` 且带安全响应头，控制台零 404/CSP 错误，内置通知渠道图标仍正常显示。提交截图等待维护者审阅。
- [ ] **Perf 验证**：
  - 指标与探针：`GET /api/v1/plugins/remote-catalog` 与 `GET /api/v1/plugins/catalog-status` 响应体大小（bytes）和 P95 延迟（20 次请求）。
  - 对比基线：变更前带内联 `icon_data_url` 的列表响应体积；失败阈值：切换到 `icon_url` 后列表 JSON 体积不降反增，或单图标静态响应 P95 超过 `20ms`。

---

## PR-U3：`yoao-inference/v2` 新增声明式 `ui_modes[]` 与语义图标词表

- [ ] **依赖**：W5 合验关闭 + `PR-U1` + `PR-U2`。
- [ ] **修改文件**：
  - `packages/python-sdk/src/yoao_inference_contract/plugin.py`（或新增 `ui_modes.py` 导出）
  - `apps/inference/src/yoao_inference/capabilities.py`
  - `apps/inference/src/yoao_inference/pool_capability.py`
  - `apps/api/app/api/v1/ml_backends.py`
  - `apps/web/src/api/ml-backends.ts`
  - `apps/api/openapi.snapshot.json`、`packages/python-sdk/api-coverage.toml`
- [ ] **核心契约与实现**：
  - 在 `yoao-inference/v2` `/setup` 响应新增可选数组 `ui_modes[]`（单后端上限 16 条），每条由强类型 Pydantic 模型 `InferenceUiModeV1`（`extra="forbid"`）校验：
    ```json
    {
      "id": "ocr-line-box",
      "label": "文字行框选 OCR",
      "description": "拖框识别区域内文本并写入属性",
      "prompt_family": "interactive_box",
      "model_id": "ocr-e2e",
      "default_params": { "text_score": 0.6 },
      "default_output_geometry": "polygon",
      "icon": { "kind": "host", "id": "smart-box" },
      "suggested_hotkey": null
    }
    ```
  - 边界校验（fail-closed）：
    - `prompt_family` 仅接受当前宿主 2D/视频原语集合 `{"point", "interactive_box", "scribble", "exemplar", "text"}`；3D 原语暂不开放。
    - `model_id` 必须命中同一 `/setup` 中已声明的 `models[].id`，且该模型必须声明 `is_interactive == true` 并包含对应的 `prompt_family`；不匹配条目在规范化阶段丢弃并写入 `warnings[]`，不污染有效能力。
    - `default_params` 仅保留在目标模型 `params.properties` 中已声明且类型匹配的键。
    - `icon` 采用受控标签联合：`{ kind: "host", id: WorkbenchToolIconId }`（引用 `WorkbenchToolIcon.tsx` 的固定语义词表）或 `{ kind: "plugin_svg", icon_url: string }`（仅允许来自本插件已通过 PR-U2 清洗的单色 SVG 托管地址）。
  - `pool_capability.py` 明确排除 `ui_modes` 展示字段（`label`、`description`、`icon`、`suggested_hotkey`），避免展示文案差异阻断服务池副本复用。
- [ ] **可见结果**：`/projects/{project_id}/ml-backends/{backend_id}/setup` 返回经过规范化与交叉校验的 `ui_modes[]`，非法引用自动降级为结构化 `CapabilityWarning` 而不中断普通推理。
- [ ] **Unit 验证**：
  - 合法多模式、超 16 条截断/拒绝、`model_id` 不存在、`prompt_family` 与模型不匹配、非法 `icon` 类型、含 3D 未开放原语拒绝。
  - 服务池指纹单测：变更 `ui_modes[].label` 不改变 `capability_fingerprint`。
  - OpenAPI 快照与 Python SDK 契约测试通过。
- [ ] **Live 验证**：在隔离工作树用真实本地 RapidOCR 或 SAM 插件暴露 1 条 `ui_modes[]`，通过真实 API 调用 `/setup` 与 `/capabilities`，确认返回规范化条目；故意配置一条指向不存在 `model_id` 的脏条目，确认被过滤并在 `warnings[]` 报告原因。
- [ ] **Perf 验证**：
  - 指标与探针：`extract_capabilities` 规范化含 16 条 `ui_modes[]` 的 `/setup` 载荷单次耗时（pytest benchmark 1000 次循环平均）。
  - 对比基线：无 `ui_modes[]` 时的 `extract_capabilities` 耗时；失败阈值：单次规范化增加超过 `1.0ms`。

---

## PR-U4：工作台 `ToolDock` / `InteractiveToolBar` 接入声明式预设模式

- [ ] **依赖**：`PR-U3`。
- [ ] **修改文件**：
  - `apps/web/src/pages/Workbench/shell/ToolDock.tsx`
  - `apps/web/src/pages/Workbench/shell/InteractiveToolBar.tsx`
  - `apps/web/src/pages/Workbench/state/shell/useWorkbenchInteractiveAi.ts`
  - `apps/web/src/pages/Workbench/state/useAiToolParamPrefs.ts`
  - `apps/web/src/pages/Workbench/components/PluginMonochromeIcon.tsx`（新增：用 CSS `mask-image` 渲染 `plugin_svg` 单色图标，跟随 `currentColor`）
  - 对应单测文件与 `YOAO-Plugins` 一条真实预设样例
- [ ] **核心契约与实现**：
  - 不新增 `ToolId`，不修改 `ImageStage.tsx` / Three.js / WebGPU 60fps 指针状态机。
  - 当项目绑定的交互推理后端返回 `ui_modes[]` 时，在对应宿主工具（如 `smart-box`、`smart-point`）的悬浮子菜单及 `InteractiveToolBar` 顶部提供「预设模式」选择器。
  - 选中预设模式时原子切换四项状态：宿主交互工具（`prompt_family`）、目标 `activeModelId`、`default_params` 覆写层（不破坏用户默认偏好，支持一键「恢复预设默认」）、`singleFrameOutputGeometry`。
  - 快捷键冲突仲裁：`suggested_hotkey` 仅作为无冲突建议，永远不抢占宿主内置工具快捷键，且遵循现有 `1797769957_yoao-personal-hotkeys.md` 快捷键注册表。
  - 图标渲染：`kind === "host"` 直接复用 `WorkbenchToolIcon`；`kind === "plugin_svg"` 通过 CSS `mask-image: url(icon_url)` + `background-color: currentColor` 渲染单色矢量，确保暗亮主题和激活态反白一致且无内联 DOM `<svg>`。
- [ ] **可见结果**：标注员在工作台直接一键切到插件声明的「精抠 / 框选 OCR」等模式，获得原生 60fps 画布手感和候选预览/接受/撤销流，插件作者无需编写前端画布代码。
- [ ] **Unit 验证**：预设切换原子同步 model/params/geometry、后端断开或切换项目时自动清除失效预设态、快捷键冲突不覆盖宿主键、单色图标降级回退到宿主默认图标。`typecheck`、`lint`、`lint:css-tokens` 全绿。
- [ ] **Live 验证（独立工作树 + 审阅门禁）**：启动带真实 `ui_modes[]` 的本地推理插件，在 `agent-browser` 中打开工作台图片任务，从工具栏选择插件预设模式，画布交互生成真实候选，验证请求携带预设的 `model_id` 与 `default_params`，接受候选后回读落库并验证 `Ctrl+Z` 撤销正常；停用插件后刷新，工作台平滑回退无报错。提交截图等待维护者审阅。
- [ ] **Perf 验证**：
  - 指标与探针：画布指针移动帧率（在预设激活态下持续拖拽 3 秒的 `requestAnimationFrame` P95 帧间隔）。
  - 对比基线：同一工作台非预设 `smart-box` 拖拽 P95 帧间隔；失败阈值：P95 帧间隔退化超过 `1.5ms` 或超过 `16.7ms`。

---

## PR-U5：清单可选 `ui` 块与项目级受控插件 RPC 代理

- [ ] **依赖**：W5 合验关闭 + `PR-U2`。
- [ ] **修改文件**：
  - `packages/python-sdk/src/yoao_inference_contract/plugin.py`（及格式/通用扩展清单模型）
  - `apps/api/app/schemas/plugin_ui.py`（新增：`PluginUiContributionV1`、`PluginRpcMethodV1`、`PluginUiViewV1`、`ProposalBundleV1`）
  - `apps/api/app/services/plugin_rpc_proxy.py`（新增：鉴权、白名单校验、出站转发、尺寸与超时围栏）
  - `apps/api/app/api/v1/plugin_ui_rpc.py`（新增路由挂载至 `router.py`）
  - `apps/api/tests/test_plugin_ui_rpc.py`
  - `apps/api/openapi.snapshot.json`、`apps/web/src/api/generated/`、`packages/python-sdk/api-coverage.toml`
- [ ] **核心契约与实现**：
  - 在 `yoao-extension-manifest/v1` 新增可选 `ui` 节（不新增顶层 `extension_point`，现有推理或工作流插件可按需声明）：
    - `panels[]`（上限 4 个）：`id`、`title`（`<= 32` 字）、`slot: "workbench.inspector"`、`renderer: "declarative"`、`contexts: ("annotate:image" | "annotate:video" | "review:image" | "review:video")[]`、`initial_method: str`。
    - `rpc_methods[]`（上限 16 个）：`name`、`read_only: bool`、`timeout_ms`（上限 `15000`）、`input_schema`、`output_kind: "ui_view" | "proposal_bundle" | "data"`。
  - 新增项目级代理端点：
    - `GET /api/v1/projects/{project_id}/plugin-ui/panels`：返回当前项目已启用且 `active` 的插件所声明的面板清单（不含内部 URL 或凭据）。
    - `POST /api/v1/projects/{project_id}/plugins/{installation_id}/rpc/{method}`：
      1. 核验当前用户是该项目有效成员（写意图方法按项目标注权限核验；审阅模式下拒收写提案）。
      2. 核验 `installation_id` 属于已启用于该项目的 `active` 安装，且 `method` 在冻结清单的 `rpc_methods[]` 中。
      3. 校验输入载荷 `<= 256 KiB` 并符合 `input_schema`，剥离任何调用方伪造的身份字段，由网关注入经核验的 `project_id` 与 `task_id` 上下文。
      4. 使用平台托管凭据转发到该插件的 `POST /plugin-rpc/{method}`，严格限制响应体 `<= 256 KiB`、解析为 `PluginUiViewV1` 或 `ProposalBundleV1` 并做边界 Schema 校验（深度 `<= 4`、节点 `<= 200`、候选数 `<= 500`）。
      5. **严禁**该代理直接修改 `annotations` 表；审计日志记录 `installation_id`、`method`、`actor_id`、`project_id` 与耗时/状态码。
- [ ] **可见结果**：已启用插件可通过声明式清单把侧栏能力安全暴露给指定项目，未授权项目、停用插件、未声明方法、超限载荷与非法视图节点均在网关边界明确拒绝（403/404/422/504）。
- [ ] **Unit 验证**：跨项目越权调用拒绝、未在项目启用拒绝、停用/卸载中插件拒绝、未声明 `method` 拒绝、响应超深度/超节点/含非法组件拒绝、上游超时 504、上游返回凭据头被剥离。OpenAPI 与 SDK 测试全绿。
- [ ] **Live 验证**：在隔离工作树运行真实 API + 一个启用了 `POST /plugin-rpc/inspect` 的本地插件服务，用项目成员调用返回合法 `PluginUiViewV1`，用非项目成员与未启用项目调用确认 `403`，确认插件收到的请求不含平台用户 JWT。
- [ ] **Perf 验证**：
  - 指标与探针：代理网关本身开销（本地 echo 插件在回环下端到端延迟减去插件处理耗时，100 次请求 P95）。
  - 对比基线：现有 `POST /projects/{id}/ml-backends/{id}/interactive-annotating` 代理开销；失败阈值：网关附加 P95 延迟超过 `15ms`。

---

## PR-U6：工作台宿主 `plugin-panel`、`yoao-ui-view/v1` 渲染器与 `WorkbenchHostBridge`

- [ ] **依赖**：`PR-U5`。
- [ ] **修改文件**：
  - `apps/web/src/pages/Workbench/layout/workbenchLayoutSnapshot.ts`
  - `apps/web/src/pages/Workbench/layout/workbenchPanelRegistry.tsx`
  - `apps/web/src/pages/Workbench/layout/WorkbenchDockWorkspace.tsx`
  - `apps/web/src/pages/Workbench/shell/PluginInspectorHostPanel.tsx`（新增）
  - `apps/web/src/pages/Workbench/components/DeclarativePluginView/index.tsx`（新增）
  - `apps/web/src/pages/Workbench/state/useWorkbenchPluginBridge.ts`（新增）
  - `apps/web/src/pages/Workbench/state/shell/buildWorkbenchLayoutProps.tsx`
  - 对应单测及 `YOAO-Plugins` 一条真实端到端示例面板（如 OCR 结构化字段校对或质检规则面板）
- [ ] **核心契约与实现**：
  - 在 `PANEL_IDS` 新增唯一稳定面板 `"plugin-panel"`（标题「插件面板」，默认停靠右侧、默认隐藏；仅当当前项目 `GET .../plugin-ui/panels` 非空时出现在可添加面板列表中）。
  - 实现 `DeclarativePluginView`（消费 `yoao-ui-view/v1` 闭合联合类型）：
    - 允许的宿主原语节点：`section`、`kv_list`、`table`、`metric_row`、`form`（直接复用 `SchemaForm`）、`candidate_list`、`action_bar`、`alert`、`markdown`（复用现有安全 AST Markdown 渲染器，剥离原始 HTML）。
    - 强制设计约束：平铺分区 + 细分割线，禁止嵌套卡片，遵循工作台 `13px/18px` 字体与 `--sc-*` 语义色；外部未知节点类型渲染降级提示并记录警告。
  - 实现窄接口 `WorkbenchHostBridge`（`useWorkbenchPluginBridge.ts`）：
    - **只读上下文快照**（仅在面板显式触发、切任务/切帧或选中项变化防抖后按需拉取，绝不接入 60fps 指针流）：`task_id`、`frame_index`、`source_revision`、`selected_annotation_id`、`selected_annotation_summary`、`classes`。
    - **受控宿主意图命令**（全部由工作台状态机校验并纳入现有 Undo/Redo 栈）：
      - `propose_candidates`：携带 `source_revision` 注入工作台现有虚线候选确认流；若用户在此期间已切帧或修改标注导致 `source_revision` 过期，宿主直接丢弃旧提案并提示「画布已变更，请重新生成」，彻底避免覆盖用户当前编辑。
      - `patch_selected_attributes`：校验选中标注 ID 与乐观锁 `version`，经由工作台现有编辑事务与撤销栈落盘。
      - `focus_annotation(id)`、`seek_frame(frame_index)`。
      - `invoke_rpc(method, payload)`：走 PR-U5 代理端点，前端零直连插件地址。
- [ ] **可见结果**：项目启用带 UI 声明的插件后，标注员可在工作台右侧打开「插件面板」，查看结构化检测/OCR/质检结果、点击定位画布标注或一键发起候选提案，在画布预览确认后统一入撤销栈并保存。卸载插件或切换无插件项目时，布局快照零报错、零残留。
- [ ] **Unit 验证**：
  - `WorkbenchLayoutSnapshot` 旧快照向后兼容（不含 `plugin-panel` 的存量用户偏好正常恢复）、卸载插件后自动隐藏面板且不破坏命名预设。
  - `DeclarativePluginView` 所有节点类型渲染、超深度/未知节点安全降级、表单提交触发 `invoke_rpc`。
  - `WorkbenchHostBridge` 竞态单测：发送 RPC 后立即修改画布/切帧，迟到的旧 `source_revision` 提案被拒绝而不覆盖当前画布；合法提案接受后可 `Ctrl+Z` 撤销。
  - `pnpm --filter web typecheck && pnpm --filter web lint && pnpm --filter web lint:css-tokens`。
- [ ] **Live 验证（独立工作树 + 审阅门禁）**：启动真实 API、本地示例插件与前端，在 `agent-browser` 中验证完整链路：打开「插件面板」→ 拉取当前任务分析视图 → 点击 `focus_annotation` 选中画布目标 → 触发 `propose_candidates` 在画布呈现候选 → 接受并刷新回读 → `Ctrl+Z` 撤销 → 制造竞态（请求返回前切到下一任务）确认旧提案被丢弃 → 在市场停用插件后回到工作台确认面板自动收起且布局正常。检查 UI 设计门并提交截图等待维护者审阅。
- [ ] **Perf 验证**：
  - 指标与探针：含 200 个节点的 `DeclarativePluginView` 首次挂载耗时，以及面板打开状态下的画布平移/缩放 P95 帧间隔。
  - 对比基线：未打开 `plugin-panel` 时的画布平移/缩放 P95 帧间隔；失败阈值：200 节点面板挂载超过 `50ms`，或画布交互 P95 帧间隔退化超过 `1.5ms`。

---

## Track 3：触发门控后续演进（当前不排期、不授权实施）

以下三项能力只有在对应业务触发门明确满足并通过评审后，才单独拆出实施计划，避免在无真实消费方时提前引入复杂隔离或协议债务：

1. **Track 3a — 沙箱 `iframe` 面板（`renderer: "webview"`）**
   - _触发门_：至少 1 个真实插件的交互需求被确认无法由 `yoao-ui-view/v1` 表达（如自定义光谱曲线、交互式医疗窗宽曲线编辑器）。
   - _前置安全契约_：预构建静态产物经清单 SHA-256 校验，由独立非同源沙箱域挂载（`sandbox="allow-scripts"`，**禁止** `allow-same-origin`），CSP 固定 `default-src 'none'; connect-src 'none'`，仅通过 `MessageChannel` 暴露与 PR-U6 完全相同的 `WorkbenchHostBridge` 窄接口。
2. **Track 3b — 独立项目视图路由（`slot: "project.view"`）**
   - _触发门_：出现非 2D/3D/视频标准画布的垂类标注/审核场景（如多轮对话排序、海量图库瀑布流筛选）。
   - _前置边界_：挂载在 `/projects/:projectId/extensions/:pluginId`，仅通过平台公开批量提案与审核 REST API 落库，复用现有 RBAC 与审计账本。
3. **Track 3c — 3D 远程交互原语（`3d_lasso`、`3d_click_autofit`、`2d_to_3d_transfer`）**
   - _触发门_：严格受[3D AI 候选助手草案](backlog/2026-08-24-3d-ai-candidate-assistant-draft.md)约束，必须先交付本地 3D 候选状态机并在 500 帧验证集证明远程模型收益，再扩展 `yoao-inference/v2` 的 `prompt_family` 集合。

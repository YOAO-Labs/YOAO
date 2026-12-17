# 宽屏页面布局、共享表单与执行预标实时试跑全量升级计划

> Status: completed (PR-1 through PR-7 landed on `ui/ui-upgrade`; PR-8 deferred by maintainer decision).
> Release milestone: Not yet determined
> Scope note: 维护者已确认按建议推进 PR-1 至 PR-7、保留 `TopBar.tsx`、视频实时试跑按逐帧默认首帧 / 整段追踪提供快速首帧与显式整段双入口，并将非 UI 的 PR-8 延后处理。

## 目标与变更总览

本计划解决 YOAO Web 应用在宽屏视口下的三类系统性布局与交互问题。第一类是全局 `<Page>` 缺少表单宽度档位，导致个人设置页与项目设置表单在 1480px 容器内出现控件过度拉伸或右侧留白割裂。第二类是共享参数表单组件（`SchemaForm`、`VariantSelector`、`PreannotateConfigForm`）沿用工作台 300px 窄栏垂直单列布局，滑块缺少精确数字输入，档位元数据混入原生 `<option>` 标签，违背仓库选择控件规范。第三类是执行预标运行页缺少单张样本实时试跑、项目类别与别名命中对照以及常驻主操作入口，同时在线学习模块仍保留多层独立新建与详情路由跳转。

完成 PR-1 至 PR-7 后，用户将获得以下直接变化。

1. 宽屏表单页统一收敛到 `<Page width="form">`（1040px），消灭个人设置页 1400px 拉伸输入框与项目设置页 672px 表单和 1480px 保存栏错位问题。
2. 推理参数滑块支持拖动与数字框双向精确输入，模型变体在 5 档以内展示为横向 Radio Cards（显式呈现显存、档位、推荐标识与说明），`PreannotateConfigForm` 支持预设栏内置到参数区头部。
3. `/ai-pre` 执行预标页升级为左配置（`minmax(0, 1.55fr)` 扁平分区）加右侧 Sticky 实时试跑与执行摘要面板（`minmax(340px, 420px)`），通过向后兼容扩展后的 `predict-test` 接口实现未保存参数单张试跑看框、本地置信度即时重筛、项目类别与别名命中统计以及常驻执行主按钮。
4. 数据管理任务操作弹窗与项目导出弹窗升级为固定底部动作栏加双列紧凑参数网格，减少纵向滚动。
5. 在线学习新建页（主动学习、样本评估）对齐 `TrainingCreatePage` 的宽模态加右侧摘要模式，血缘与资产末端详情支持在列表页通过右侧 `Sheet` 抽屉查看并保留原有深链。

## 落地顺序与 PR 依赖图

### PR 清单（按推荐合入顺序）

| PR ID        | 主题                                        | 分支起点             | 依赖                       | 交互人工审阅门禁   |
| ------------ | ------------------------------------------- | -------------------- | -------------------------- | ------------------ |
| PR-1         | `ui-infra-width-and-forms`                  | 主干 `ui/ui-upgrade` | 无                         | 是（共享表单组件） |
| PR-2         | `api-predict-test-transient-config`         | 主干 `ui/ui-upgrade` | 无（与 PR-1 并行）         | 否（契约审阅）     |
| PR-3         | `ai-preannotate-live-preview-workbench`     | PR-1 + PR-2 合入后   | PR-1、PR-2                 | 是                 |
| PR-4         | `settings-user-form-layout`                 | PR-1 合入后          | PR-1（与 PR-3/5/6 并行）   | 是                 |
| PR-5         | `project-settings-form-width-and-savebar`   | PR-1 合入后          | PR-1（与 PR-3/4/6 并行）   | 是                 |
| PR-6         | `data-manager-and-export-modals-compact`    | PR-1 合入后          | PR-1（与 PR-3/4/5 并行）   | 是                 |
| PR-7         | `learning-create-modals-and-detail-drawers` | 主干 `ui/ui-upgrade` | 无（与 PR-1 至 PR-6 独立） | 是                 |
| PR-8（可选） | `infra-compose-overlay-consolidation`       | 主干 `ui/ui-upgrade` | 无（独立运维轨道）         | 否（运维审阅）     |

### 依赖图与并行边界

```mermaid
flowchart LR
  TRUNK["主干 ui/ui-upgrade"] --> PR1["PR-1 布局与共享表单基座"]
  TRUNK --> PR2["PR-2 predict-test 临时配置契约"]
  TRUNK --> PR7["PR-7 在线学习弹窗与详情抽屉"]
  TRUNK -. "可选独立轨道" .-> PR8["PR-8 Compose Overlay 收拢"]
  PR1 --> PR3["PR-3 执行预标双栏与单图试跑"]
  PR2 --> PR3
  PR1 --> PR4["PR-4 用户与系统设置表单布局"]
  PR1 --> PR5["PR-5 项目设置表单宽度与吸底保存栏"]
  PR1 --> PR6["PR-6 数据管理与导出弹窗紧凑化"]
```

### 文件所有权矩阵（防止并行 PR 冲突）

| PR ID        | 允许修改的文件范围                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR-1         | `apps/web/src/components/layout/Page.tsx`、`apps/web/src/pages/Workbench/components/SchemaForm/index.tsx`、`apps/web/src/pages/Workbench/components/SchemaForm/index.test.tsx`、`apps/web/src/components/ml/VariantSelector.tsx`、`apps/web/src/components/ml/VariantSelector.module.css`、`apps/web/src/components/ml/VariantSelector.test.tsx`、`apps/web/src/pages/AIPreAnnotate/components/PreannotateConfigForm.tsx`、`apps/web/src/pages/AIPreAnnotate/components/PresetRow.tsx`、`apps/web/src/pages/AIPreAnnotate/components/ProjectDetailPanel.module.css`                                                                                                                                                          |
| PR-2         | `apps/api/app/api/v1/ml_backends.py`、`apps/api/tests/test_ml_backends*.py`、`apps/api/openapi.snapshot.json`、`packages/python-sdk/**`（若合约覆盖清单同步要求）、`apps/web/src/api/ml-backends.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| PR-3         | `apps/web/src/pages/AIPreAnnotate/components/ProjectPreannotateWorkspace.tsx`、`apps/web/src/pages/AIPreAnnotate/components/ProjectPreannotateWorkspace.test.tsx`、`apps/web/src/pages/AIPreAnnotate/components/ClassWhitelistRow.tsx`、以及 `apps/web/src/pages/AIPreAnnotate/components/` 下新增的试跑与类别映射子组件及对应测试                                                                                                                                                                                                                                                                                                                                                                                           |
| PR-4         | `apps/web/src/pages/Settings/SettingsProfilePage.tsx`、`apps/web/src/pages/Settings/SettingsNotificationsPage.tsx`、`apps/web/src/components/notifications/NotificationPreferencesPanel.tsx`、`apps/web/src/pages/Settings/SmtpSettingsBlock.tsx`、`apps/web/src/pages/Settings/ConnectorAllowlistSettings.tsx`、`apps/web/src/pages/Settings/PluginSecuritySettingsSection.tsx` 及对应测试                                                                                                                                                                                                                                                                                                                                  |
| PR-5         | `apps/web/src/pages/Projects/ProjectSettingsPage.tsx`、`apps/web/src/pages/Projects/sections/settingsPrimitives.tsx`、`apps/web/src/pages/Projects/sections/GeneralSection.tsx`、`apps/web/src/pages/Projects/sections/OwnerSection.tsx`、`apps/web/src/pages/Projects/sections/DangerSection.tsx`、`apps/web/src/pages/Projects/sections/VideoSamplingSection.tsx`、`apps/web/src/pages/Projects/sections/RenderingConfigSection.tsx`、`apps/web/src/pages/Projects/sections/RenderingConfigEditor.tsx`、`apps/web/src/pages/Projects/sections/ProjectReadinessSection.tsx`、`apps/web/src/pages/Projects/sections/projectSettingsUnification.test.tsx`                                                                     |
| PR-6         | `apps/web/src/pages/Projects/data-manager/DataManagerTaskActions.tsx`（及拆出的弹窗子组件与测试）、`apps/web/src/pages/Dashboard/ExportModal.tsx`（及拆出的子区块与 `ExportModal.test.tsx`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| PR-7         | `apps/web/src/App.tsx`（仅 `/projects/:id/learning/*` 路由段）、`apps/web/scripts/check-page-shell.mjs`、`apps/web/src/pages/Training/ActiveLearningCreate.tsx`、`apps/web/src/pages/Training/ActiveLearningPage.tsx`、`apps/web/src/pages/Training/SampleEvaluationCreate.tsx`、`apps/web/src/pages/Training/SampleEvaluationPage.tsx`、`apps/web/src/pages/Training/ModelLineagePage.tsx`、`apps/web/src/pages/Training/TrainingDatasetPage.tsx`、`apps/web/src/pages/Training/TrainingModelPage.tsx`、`apps/web/src/pages/Projects/ProjectLearningDataPage.tsx`、`apps/web/src/pages/Projects/ProjectLearningModelsPage.tsx`、`apps/web/src/pages/Projects/ProjectModelsPanel.tsx`（仅抽屉入口与 URL 状态同步）及对应测试 |
| PR-8（可选） | 根目录 `docker-compose.*.yml`、`infra/compose/**`、`apps/api/app/assembly/modules/*.py`、`scripts/ops/*.py`、`scripts/ci/plan-ci.mjs`、`scripts/ci/plan-e2e-suites.mjs`、`scripts/checks/check-product-naming.mjs`、`scripts/tests/**`、`DEV.md`、`.agents/skills/yoao-runtime/SKILL.md`                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## 基线审计差异核对（相对旧版 `2a53ad4` 报告）

在规划前已对 `cef75c9b4` 源码进行全量核验，发现 6 处与旧版审计报告不同的关键事实，本计划全部按当前真实代码基线设计。

1. **`ProjectDetailPanel.tsx` 与 `PipelineGraphCanvas` 已被移除**：提交 `e99e9a3a3`、`68857b4a0`、`37993f0fa`、`7fd26e493` 已将其重构为 4 标签工作区 [ProjectPreannotateWorkspace.tsx](../../apps/web/src/pages/AIPreAnnotate/components/ProjectPreannotateWorkspace.tsx)（1,247 行）、[PreannotateScopePicker.tsx](../../apps/web/src/pages/AIPreAnnotate/components/PreannotateScopePicker.tsx)、[PipelineRibbonComposer.tsx](../../apps/web/src/pages/AIPreAnnotate/components/PipelineRibbonComposer.tsx) 以及卡片网格加弹窗编排器（`ProjectPipelinePanelModal.tsx`、`GlobalPipelinePanelModal.tsx`）。旧 [ProjectDetailPanel.module.css](../../apps/web/src/pages/AIPreAnnotate/components/ProjectDetailPanel.module.css)（580 行）仍被 8 个组件引用，主输入控件已迁移到 `--sc-ctrl-h-sm`（30px）和 `--sc-text-sm`（14px），但残留 36 个未使用的死样式类（如 `.editorTwoCol`、`.runPanel`、`.actions`、`.threshold*`），需在 PR-1 清理。
2. **`predict-test` 端点存在三个后端契约缺口，不能零改动直接接入调参预览**：经核查 [ml_backends.py](../../apps/api/app/api/v1/ml_backends.py#L1224-L1301)，`POST /api/v1/projects/{project_id}/ml-backends/{backend_id}/predict-test?task_id={task_id}` 当前不接受任何请求体，调用 `_execute_model_operation` 时硬编码 `context=None`，无法透传未保存的 `model_id`、`task`、`model_variants`、`params`、`prompt`、`class_filter` 与阈值；响应剥离了 `wall_time_ms`、`inference_time_ms`、`model_version` 与 `cache_hit`；返回的 `result` 是未经 `to_internal_shape` 归一化的原始后端结构；对视频任务执行整段同步推理且无单帧抽样参数。因此单列向后兼容的 PR-2 补齐契约（复用同文件 `predict-frame` 已有的 `build_predict_context` 与 `resolve_model_task`）。
3. **`TopBar.tsx` 已被 `b81f86f70` 升级为统一通知与后台作业抽屉宿主，本计划不删除 TopBar**：提交 `b81f86f70` 刚将 `<NotificationsPopover />` 从左侧 L1 图标轨移至 [TopBar.tsx](../../apps/web/src/components/shell/TopBar.tsx#L226-L239) 右端，与右侧滑出的 `NotificationsDrawer` 形成空间配对；同时 `TopBar` 承载移动端菜单触发器 `#shell-navigation-trigger`、`HistoryNavigation`、桌面 L2 收起后唯一可见的展开按钮（`Ctrl/⌘+B`）以及全局命令面板（`Ctrl/⌘+K`），并被 `NotificationsPopover.test.tsx` 与 3 个 Playwright E2E 规格断言。贸然移除 TopBar 会回退 `b81f86f70` 并破坏移动端与收起态交互，故保留 `TopBar`，将取消 TopBar 列为需独立 ADR 审批的延后议题。
4. **`AGENTS.md` 扁平表面与反嵌套卡片门禁优先于“外层套卡片”建议**：[AGENTS.md](../../AGENTS.md) 明确规定列表、详情与工作区优先使用扁平分区、留白和分割线，禁止用卡片做通用布局包装或嵌套卡片。因此本计划在 `/ai-pre` 左配置栏、`/settings/profile` 与 `/projects/:id/settings/*` 采用扁平分区加分割线，仅在独立侧栏摘要容器（如 `/ai-pre` 右侧 Sticky 试跑摘要卡，对齐 [TrainingCreatePage.tsx](../../apps/web/src/pages/Training/TrainingCreatePage.tsx#L2250)）以及交互式单选卡片组（Radio Cards）使用单层边框与表面色。
5. **`SystemSettingsSection.tsx` 已升级为扁平双栏行结构**：[SystemSettingsSection.tsx](../../apps/web/src/pages/Settings/SystemSettingsSection.tsx#L1241) 已实现 `SettingRow` 左说明加右侧 `minmax(240px,320px)` 控件列，并在 L777 具备 `sticky bottom-0` 保存栏。PR-4 只需将 `SettingsProfilePage`、`NotificationPreferencesPanel`、`SmtpSettingsBlock` 与允许名单表单对齐到同一基线。
6. **`SchemaForm` 复用面大于预期**：当前已有 6 个生产组件调用 [SchemaForm](../../apps/web/src/pages/Workbench/components/SchemaForm/index.tsx)，包含工作台 300px 窄栏（`SecondaryInferenceBar`）与 4 个格式导入导出弹窗（`PredictionImportWizard`、`MaskFormatImportWizard`、`ExportModal`、`DataManagerTaskActions`）。因此 `SchemaForm` 必须默认保持 `columns={1}`，仅通过显式 `columns={2}` 开启双列网格，同时保证滑块旁数字框在 300px 窄栏内不溢出换行。

## 核心架构设计与接口契约

### 1. 页面容器与 Lint 门禁契约

在 [Page.tsx](../../apps/web/src/components/layout/Page.tsx#L7-L11) 中扩展 `PAGE_WIDTHS`：

```ts
const PAGE_WIDTHS = {
  form: "max-w-[1040px]",
  standard: "max-w-[1480px]",
  wide: "max-w-[1800px]",
  full: "max-w-none",
} as const;
```

- [check-page-shell.mjs](../../apps/web/scripts/check-page-shell.mjs#L117-L136) 仅校验 `<Page>` 不传 `className` 且 `layout` 与 `width` 为静态字符串字面量，不硬编码 `width` 白名单。所有调用方均通过静态分支写明 `<Page width="form">`。
- 所有样式严格满足 [check-tw-tokens.mjs](../../apps/web/scripts/check-tw-tokens.mjs) 门禁：非工作台区域仅用 `text-xs`、`text-sm`、`text-heading`；单行控件绑定 `--sc-ctrl-*` 与 `leading-none`；容器内边距绑定 `--sc-pad-*`（禁止 CSS 出现 `>= 24px` 裸 padding 或 `p-6+`）；禁止 `var(--color-*)`、裸色值与 `font-bold`；中文邻接数值统一 `font-sans tabular-nums`。

### 2. 共享表单引擎契约（`SchemaForm`、`VariantSelector`、`PreannotateConfigForm`）

1. **`SchemaFormProps`**（[SchemaForm/index.tsx](../../apps/web/src/pages/Workbench/components/SchemaForm/index.tsx#L77-L82)）：
   - 新增可选属性 `columns?: 1 | 2`（默认 `1`），当 `columns === 2` 时容器使用 `grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2`，长文本字段或布尔项按 `col-span-full` 独占整行，避免短长字段错位。
   - 有界数值字段（`hasRange && v !== undefined`）渲染同一行的 `<input type="range" className="min-h-6 min-w-0 flex-1" />` 与紧凑数字框 `<input type="number" className="h-(--sc-ctrl-h-sm) w-20 shrink-0 tabular-nums ..." />`（在工作台窄栏下 `workbench:w-16`）。输入非法空值时不崩溃，失焦或按 Enter 钳制到 `[min, max]` 并按 `isInt` 取整。
2. **`VariantSelector`**（[VariantSelector.tsx](../../apps/web/src/components/ml/VariantSelector.tsx)）：
   - 保留 `compact={true}` 供工作台工具栏（`InteractiveToolBar`、`SecondaryInferenceBar`）使用，并补齐紧凑模式选择框的下拉指示箭头（复用 `NativeSelect` 或显式 `ChevronDown`）。
   - 非紧凑模式下，若某变体轴可选项数 `<= 5`，使用 `@ui-sdk/react/radio` 的 `RadioGroup` + `Radio` 渲染横向自适应单选卡片网格（`grid-cols-1 sm:grid-cols-2 lg:grid-cols-3` 或按选项数自适应，单层 `border border-border bg-card`，选中态 `border-primary bg-selected`），卡片内清晰分层展示标题、`vram_gb`（`tabular-nums`）、`tier` 语义徽标（`快速` / `均衡` / `精度`）、`recommended` 标记与简短 `note`。
   - 当选项数 `> 5` 时回退到 `<NativeSelect size="sm">`，并且移除 `optionLabel()` 中向 `<option>` 塞入显存和说明的做法（仅显示简洁名称，将 `vram_gb` / `tier` / `recommended` / `note` 留在下方元数据行），直接修复当前违背 `AGENTS.md` 选项文案规范的问题。
   - 多轴联动逻辑 `filterByCombinations` 保持不变，切换上游轴后非法下游轴仍自动清空或回落。
3. **`PreannotateConfigForm`**（[PreannotateConfigForm.tsx](../../apps/web/src/pages/AIPreAnnotate/components/PreannotateConfigForm.tsx)）：
   - 新增可选属性 `layout?: "stack" | "workspace"`（默认 `"stack"`，保护 `AIInspectorPanel`、`StageCard`、`PipelineRibbonComposer` 行为不变；`"workspace"` 启用 `SchemaForm columns={2}` 与预设栏头部集成）。
   - 将 `PresetRow` 支持 `variant?: "field" | "header-inline"`，允许在「推理参数」区块标题栏右侧直接选择或存为预设，减少纵向高度。
   - 将剩余原生 `<select className={styles.selectInput}>`（模型服务、任务模型选择）统一替换为 `<NativeSelect size="sm">`。

### 3. `predict-test` 向后兼容增量契约

在 [ml_backends.py](../../apps/api/app/api/v1/ml_backends.py#L1224-L1301) 中为 `POST /api/v1/projects/{project_id}/ml-backends/{backend_id}/predict-test?task_id={task_id}` 增加可选请求体 `payload: PredictTestRequest | None = Body(default=None)`。

- **向后兼容约束**：当请求体为空或省略时（现有 Python SDK `yoao project-ml predict-test`），行为与现状完全一致（`context=None`，响应继续包含 `results: [{ task_id, result, score }]`）。
- **请求体 `PredictTestRequest` 字段（全部可选）**：
  - `model_id: str | None`、`task: str | None`、`task_type: str | None`
  - `model_variants: dict[str, Any] | None`
  - `params: dict[str, Any] | None`
  - `prompt: str | None`、`prompt_type: str | None`、`output_mode: str | None`
  - `class_filter: list[int] | None`
  - `box_threshold: float | None`、`text_threshold: float | None`
  - `frame_index: int | None`（仅视频任务逐帧预览时指定单帧索引；服务端抽帧走与 `predict-frame` 一致的临时单帧输入与安全上限，避免调参触发整段视频同步推理）
- **受控模型与多阶段边界**：当传入受控模型（`is_controlled(model_id)` 或 `frozen_model_ref`）且后端单次试跑不支持时，显式返回 `422` 说明原因，绝不静默丢弃配置；多阶段流水线暂不并入单次 `predict-test` 端点，前端在切换为「套用项目编排」时于右侧试跑面板明确标注“当前试跑仅预览源阶段单模型输出”。
- **响应增量字段**：
  - 保留原有 `results[].{task_id, result, score}`。
  - 在每个条目补充 `normalized_items: list[dict[str, Any]]`（经 [prediction_shapes.py](../../apps/api/app/services/prediction_shapes.py#L184) `to_internal_shape` 归一化的内部几何与置信度列表，统一坐标为 `[0, 1]`，消除前后端坐标制差异）与 `inference_time_ms: float | None`、`model_version: str | None`、`cache_hit: bool | None`。
  - 顶层补充 `wall_time_ms: float | None`、`frame_index: int | None`。
- **安全与无副作用不变量**：延续 `require_project_owner` 权限校验与 `prediction_inputs` 临时路由租约，绝不写入 `annotations` 或 `predictions` 持久化表。

### 4. 单张试跑前端数据流与类别别名命中模型

```text
当前勾选范围 (PreannotateScopeState)
  ├── 显式选定任务 (sel.kind === "tasks" 或 unbatchedTaskIds) -> 本地任务 ID 队列轮询 + tasksApi.get(id)
  └── 整批选择 (sel.kind === "whole") -> tasksApi.listByProject(projectId, { batch_id, limit: 20, cursor }) 缓冲池 + 「换一张」顺移翻页
            │
            ▼
  useWorkbenchImageSource(sampleTask) ──> 鉴权底图加载
            │
  点击「试跑单张」 ──> AbortController 取消在途请求
            │         mlBackendsApi.predictTest(projectId, backendId, taskId, buildTransientPayload(cfg))
            ▼
  normalized_items (原始置信度保留在本地缓存)
            │
  拖动置信度滑块 ──> 本地按 score >= threshold 即时过滤（零二次网络请求，同时标示“参数已变更，点击重新试跑生效”）
            │
  aliasResolverForUnit(project.classes_config)
            ├── 命中项目主类名 -> 正常着色框/掩码 + 计数
            ├── 通过别名命中 -> 映射为项目类名并标注“别名命中”
            └── 未命中 -> 警示色虚线框 + 汇总栏预警并直达 `/projects/:id/settings/classes`
```

## 分阶段 PR 实施清单

---

### PR-1：`ui-infra-width-and-forms`（布局宽度档位与共享表单升级）

- **Review gate**：是（改动共享组件与样式，合并前需人工审阅交互与工作台回归）
- **Depends on**：
  - [ ] 无前置 PR，直接从 `ui/ui-upgrade` 切出
- **Owned files**：
  - `apps/web/src/components/layout/Page.tsx`
  - `apps/web/src/pages/Workbench/components/SchemaForm/index.tsx`
  - `apps/web/src/pages/Workbench/components/SchemaForm/index.test.tsx`
  - `apps/web/src/components/ml/VariantSelector.tsx`
  - `apps/web/src/components/ml/VariantSelector.module.css`
  - `apps/web/src/components/ml/VariantSelector.test.tsx`
  - `apps/web/src/pages/AIPreAnnotate/components/PreannotateConfigForm.tsx`
  - `apps/web/src/pages/AIPreAnnotate/components/PresetRow.tsx`
  - `apps/web/src/pages/AIPreAnnotate/components/ProjectDetailPanel.module.css`
- **One coherent change**：
  - [ ] 在 [Page.tsx](../../apps/web/src/components/layout/Page.tsx) 的 `PAGE_WIDTHS` 新增 `form: "max-w-[1040px]"`。
  - [ ] 在 [SchemaForm/index.tsx](../../apps/web/src/pages/Workbench/components/SchemaForm/index.tsx) 新增 `columns?: 1 | 2`（默认 `1`），并为有界数值滑块增加同行精确数字框（拖动与键入双向同步，遵循 `min`/`max`/`step` 与整数约束，在工作台 300px 窄栏内保持单行不溢出）。
  - [ ] 重构 [VariantSelector.tsx](../../apps/web/src/components/ml/VariantSelector.tsx) 非紧凑模式：单轴选项数 `<= 5` 时用 `@ui-sdk/react/radio` 渲染单层横向 Radio Cards（展示标题、`vram_gb`、`tier` 语义徽标、`recommended` 与 `note`）；选项数 `> 5` 时改用 `<NativeSelect size="sm">` 且从 `<option>` 文本剥离元数据后缀；保留 `compact` 模式并补齐下拉图标与 `filterByCombinations` 多轴联动。
  - [ ] 升级 [PreannotateConfigForm.tsx](../../apps/web/src/pages/AIPreAnnotate/components/PreannotateConfigForm.tsx) 与 [PresetRow.tsx](../../apps/web/src/pages/AIPreAnnotate/components/PresetRow.tsx)：新增 `layout?: "stack" | "workspace"` 与预设行头部内嵌模式；将剩余原始 `<select className={styles.selectInput}>` 换为 `<NativeSelect size="sm">`；清理 [ProjectDetailPanel.module.css](../../apps/web/src/pages/AIPreAnnotate/components/ProjectDetailPanel.module.css) 中已确认无调用方的 36 个死样式类。
- **Visible result**：
  - 滑块右侧可直接键入 `0.25`、`0.70` 等精确值并即时同步滑块位置；模型尺寸与精度档在执行预标和编排弹窗中以直观单选卡片并排对比；预设选择器收进「推理参数」头部；工作台 `SecondaryInferenceBar` 与 `AIInspectorPanel` 窄栏不发生布局回归。
- **Verification**：
  - [ ] **Unit / Static**：运行 `pnpm --filter web test -- src/pages/Workbench/components/SchemaForm/index.test.tsx src/components/ml/VariantSelector.test.tsx src/pages/AIPreAnnotate/components/ProjectPreannotateWorkspace.test.tsx src/pages/Dashboard/ExportModal.test.tsx src/pages/Projects/data-manager/DataManagerTaskActions.export.test.tsx`，补充滑块双向数字输入越界钳制、`VariantSelector` `<= 5` Radio Cards 键盘方向键切换与 `> 5` 下拉标签纯净度单测；运行 `pnpm --filter web lint`（含 `lint:css-tokens` 与 `lint:page-shell`）与 `pnpm --filter web typecheck` 全绿。
  - [ ] **Live UI**：在隔离 worktree 使用 `agent-browser` 登录管理员账号，分别在 `1440x900` 与 `390x844` 打开 `/ai-pre` 与工作台侧栏 `AIInspectorPanel` + `SecondaryInferenceBar`：通过方向键和点击切换 Radio Cards 验证多轴联动生效，在滑块旁数字框输入 `0.35` 并确认滑块同步移动且提交参数正确，确认无水平滚动条；执行 `AGENTS.md` Design Gate 检查，确认 Radio Cards 外层无多余嵌套边框或冗余背景。
  - [ ] **Perf / Layout Metric**：探针为 `agent-browser` 在 `1440x900` 视口采集 `PreannotateConfigForm` 含 4 个滑块加 4 档变体时的总高度（`getBoundingClientRect().height`）及单个滑块宽度占比。先在主干测基线；PR-1 在 `workspace` 模式下总高度较主干下降至少 20%，且无单个 `<input>`/`<select>` 宽度超过 640px，否则判定不通过。

---

### PR-2：`api-predict-test-transient-config`（`predict-test` 临时配置与归一化响应契约）

- **Review gate**：否（纯后端 API + 前端 API 客户端类型；合并前需完成 OpenAPI 与 SDK 合约校验）
- **Depends on**：
  - [ ] 无前置 PR，直接从 `ui/ui-upgrade` 切出（可与 PR-1 并行）
- **Owned files**：
  - `apps/api/app/api/v1/ml_backends.py`
  - `apps/api/tests/test_ml_backends_predict_test.py`（或既有 `ml_backends` 测试文件）
  - `apps/api/openapi.snapshot.json`
  - `packages/python-sdk/**`（按 `yoao-sdk-contracts` 技能要求同步离线操作目录或类型，如有变动）
  - `apps/web/src/api/ml-backends.ts`
- **One coherent change**：
  - [ ] 为 `POST /api/v1/projects/{project_id}/ml-backends/{backend_id}/predict-test` 增加可选 `PredictTestRequest` 请求体，复用 `build_predict_context` 与 `resolve_model_task` 将临时 `model_id`、`task`、`model_variants`、`params`、`prompt`、`prompt_type`、`output_mode`、`class_filter`、`box_threshold`、`text_threshold` 注入 `_execute_model_operation(..., context=context)`。
  - [ ] 支持视频任务的可选 `frame_index` 参数：当传入 `frame_index` 时复用单帧提取与临时帧输入（受单帧体积上限与 `require_project_owner` 守卫），不触发整段视频同步推理；不传 `frame_index` 时保持原整段行为。
  - [ ] 在响应中保留原有 `results[].{task_id, result, score}`，新增 `results[].normalized_items`（调用 `to_internal_shape` 统一 `[0,1]` 几何结构）、`results[].inference_time_ms`、`results[].model_version`、`results[].cache_hit` 以及顶层 `wall_time_ms`、`frame_index`。
  - [ ] 更新 [apps/web/src/api/ml-backends.ts](../../apps/web/src/api/ml-backends.ts#L233-L236) 中的 `mlBackendsApi.predictTest(projectId, backendId, taskId, payload?, signal?)`，提供强类型 `PredictTestRequest` / `PredictTestResponse` 与 `AbortSignal` 透传。
  - [ ] 重新生成 `apps/api/openapi.snapshot.json` 并按 `yoao-sdk-contracts` 校验 Python SDK 合约覆盖。
- **Visible result**：
  - 既有不带请求体的 `predict-test` 调用与 CLI 行为零回归；携带临时参数调用时，推理服务实际收到未保存的变体、阈值、提示词与类别过滤，并返回可直接前端叠加渲染的归一化框/多边形/掩码与真实耗时，且数据库 `annotations` 与 `predictions` 表零写入。
- **Verification**：
  - [ ] **Unit / Static**：在隔离测试数据库运行后端 pytest（覆盖空 body 兼容、临时 `model_variants`/`params`/`prompt`/`class_filter` 透传到 `context`、受控模型不支持返回 422、视频 `frame_index` 单帧分支、越权角色返回 403、数据库无持久标注副作用、归一化坐标 `[0,1]` 断言）；运行 OpenAPI 快照一致性校验、`yoao-sdk-contracts` SDK 合约测试及 `pnpm --filter web typecheck`。
  - [ ] **Live API / Runtime**：按 `yoao-runtime` 刷新隔离环境 API 进程，向真实已启用的推理服务发送两次带不同 `score_threshold` / `model_variants` 的 `POST .../predict-test?task_id=...`，校验响应中 `normalized_items` 与 `wall_time_ms` 真实变化且数据库 `predictions` / `annotations` 计数前后一致。
  - [ ] **Perf / Latency Metric**：探针为测试脚本记录服务端 `wall_time_ms` 与归一化序列化额外开销（`wall_time_ms - inference_time_ms`）。先在主干对同一样本测基线开销；归一化与响应组装引入的额外开销超过 15 ms 或单帧视频预览响应超过 5 s（热模型态）判定失败。

---

### PR-3：`ai-preannotate-live-preview-workbench`（`/ai-pre` 双栏布局、单张实时试跑与类别映射）

- **Review gate**：是（核心页面布局重构与新增实时试跑交互，合并前需人工实测审阅）
- **Depends on**：
  - [ ] PR-1 合入
  - [ ] PR-2 合入
- **Owned files**：
  - `apps/web/src/pages/AIPreAnnotate/components/ProjectPreannotateWorkspace.tsx`
  - `apps/web/src/pages/AIPreAnnotate/components/ProjectPreannotateWorkspace.test.tsx`
  - `apps/web/src/pages/AIPreAnnotate/components/ClassWhitelistRow.tsx`
  - `apps/web/src/pages/AIPreAnnotate/components/PreannotateLivePreviewCard.tsx`（新建）
  - `apps/web/src/pages/AIPreAnnotate/components/PreannotateClassMappingSummary.tsx`（新建）
  - `apps/web/src/pages/AIPreAnnotate/components/PreannotateSampleOverlay.tsx`（新建）
  - `apps/web/src/pages/AIPreAnnotate/components/useSampleTaskPicker.ts`（新建）
  - 上述新建组件对应的 Vitest 单元测试文件
- **One coherent change**：
  - [ ] 将 [ProjectPreannotateWorkspace.tsx](../../apps/web/src/pages/AIPreAnnotate/components/ProjectPreannotateWorkspace.tsx) 的 `run` 标签页重构为响应式双栏布局（`xl:grid-cols-[minmax(0,1.55fr)_minmax(340px,420px)]`）：左侧保持扁平 `<section>` 分区与 `border-t` 分割线（1. 预标范围、2. 推理方案使用 `PreannotateConfigForm layout="workspace"`、3. 写入策略），不外包冗余卡片；右侧挂载单层 Sticky 面板（`xl:sticky xl:top-4 rounded-xl border border-border bg-card`），内部仅用水平分割线划分三段。
  - [ ] 实现右侧上部 `PreannotateLivePreviewCard` 与 `useSampleTaskPicker`：按当前勾选范围从显式任务列表或整批游标分页池（`tasksApi.listByProject(..., { batch_id, limit: 20 })`）抽取 1 张样本并支持「换一张」；点击「试跑单张」携带当前未保存表单配置调用 `mlBackendsApi.predictTest`（带 `AbortController`，切样本/切模型/卸载自动取消在途请求）；通过 `PreannotateSampleOverlay`（复用 `useWorkbenchImageSource`、轻量化 SVG `[0,1]` 框/多边形/关键点叠层与 `InstanceMaskPreview` 掩码叠层）展示推理结果与耗时徽标；支持本地拖动置信度滑块即时重筛已返回候选，并标注参数改动待重新试跑状态。
  - [ ] 处理视频与多阶段边界：视频项目 `executionUnit === "frame"` 时传递 `frame_index: 0`（或样本首帧索引）执行单帧试跑；`executionUnit === "video"` 时提示整段追踪耗时并提供明确确认触发；选为「套用项目编排」多阶段模式时明确提示单图试跑仅预览源阶段模型，避免误导。
  - [ ] 升级 [ClassWhitelistRow.tsx](../../apps/web/src/pages/AIPreAnnotate/components/ClassWhitelistRow.tsx) 与新增 `PreannotateClassMappingSummary`：传入 `projectClasses` 与 `classes_config[name].alias`，复用 `aliasResolverForUnit` 逻辑在白名单 Chip 与右侧摘要区标注“同名命中 / 别名命中 / 未匹配”，0 类命中时高亮 `text-status-caution` 预警并提供直达 `/projects/:id/settings/classes` 的引导链接。
  - [ ] 将「开始预标注」主操作按钮与范围/并发摘要移至右侧 Sticky 面板底部；在 `<1280px` 视口自动退化为底部 `sticky bottom-0` 操作栏，确保任意屏幕高度下主操作无需翻到底部寻找。同时借拆分将 `ProjectPreannotateWorkspace.tsx` 行数从 1,247 行压降至 1,000 行以内。
- **Visible result**：
  - 用户在 `/ai-pre` 调整模型档位、类别白名单与阈值滑块时，右侧常驻面板可即时抽样试跑单张图片或视频单帧、直观看到检测框/掩码叠加与类别命中对照，并随时点击固定主按钮发起批量预标。
- **Verification**：
  - [ ] **Unit / Static**：运行 `pnpm --filter web test -- src/pages/AIPreAnnotate/`（覆盖 `useSampleTaskPicker` 显式任务/整批游标换图、`AbortController` 竞态取消、置信度滑块本地即时重筛、别名命中与 0 命中预警、视频 `frame`/`video` 模式差异、多阶段提示）；运行 `pnpm --filter web lint` 与 `pnpm --filter web typecheck`。
  - [ ] **Live UI**：在隔离 worktree 使用 `agent-browser` 访问 `/ai-pre`（分别测试 `1440x900`、`1280x720`、`768x1024` 与暗色主题）：先勾选批次并确认自动加载样本缩略图，再点击「换一张」验证图片切换，接着点击「试跑单张」验证发出带当前配置体的 `POST .../predict-test` 并正确绘制检测框、掩码与耗时，随后拖动置信度滑块验证本地框数实时增减，最后向下滚动页面验证右侧面板保持 Sticky 且主操作按钮始终可见；执行 `AGENTS.md` Design Gate，确认左侧无嵌套卡片、右侧内部无二次圆角框套框。
  - [ ] **Perf / Layout Metric**：探针为 `agent-browser` 在 `1440x900` 测量：(a) 试跑返回 100 个框后连续拖动置信度滑块 10 次的主线程单帧耗时（`performance.now()` rAF 差值）；(b) 首屏可视区同时展示范围选择、模型档位、试跑预览与主提交按钮。先在主干记录基线（主干首屏无试跑且主按钮在视口外）；本地重筛帧耗时 p95 超过 16 ms 或 `1440x900` 首屏看不到主操作按钮判定失败。

---

### PR-4：`settings-user-form-layout`（用户资料、通知偏好与系统设置表单收口）

- **Review gate**：是（改动用户高频设置页布局，合并前需人工视觉审阅）
- **Depends on**：
  - [ ] PR-1 合入（需 `<Page width="form">`）
- **Owned files**：
  - `apps/web/src/pages/Settings/SettingsProfilePage.tsx`
  - `apps/web/src/pages/Settings/SettingsProfilePage.test.tsx`（新建）
  - `apps/web/src/pages/Settings/SettingsNotificationsPage.tsx`
  - `apps/web/src/components/notifications/NotificationPreferencesPanel.tsx`
  - `apps/web/src/components/notifications/NotificationPreferencesPanel.test.tsx`（新建）
  - `apps/web/src/pages/Settings/SmtpSettingsBlock.tsx`
  - `apps/web/src/pages/Settings/ConnectorAllowlistSettings.tsx`
  - `apps/web/src/pages/Settings/PluginSecuritySettingsSection.tsx`
- **One coherent change**：
  - [ ] 将 [SettingsProfilePage.tsx](../../apps/web/src/pages/Settings/SettingsProfilePage.tsx) 切换为 `<Page width="form">`，移除 4 个全宽通用布局 `<Card>`（保留危险区语义边框提示），改造为与 [SystemSettingsSection.tsx](../../apps/web/src/pages/Settings/SystemSettingsSection.tsx#L1241) 一致的扁平 `divide-y` 分区加「左侧标题说明 + 右侧 `minmax(280px, 420px)` 控件列」双栏结构，并将手写 `INPUT_CLASS`/原始 `<button>` 统一迁移为共享 `Input` / `Button` 组件。
  - [ ] 将 [SettingsNotificationsPage.tsx](../../apps/web/src/pages/Settings/SettingsNotificationsPage.tsx) 切换为 `<Page width="form">`，调整 [NotificationPreferencesPanel.tsx](../../apps/web/src/components/notifications/NotificationPreferencesPanel.tsx) 内部行对齐与复选框间距，同时保持其在 `WorkbenchSettingsDialog` 内嵌时的窄容器响应式兼容。
  - [ ] 收拢 [SmtpSettingsBlock.tsx](../../apps/web/src/pages/Settings/SmtpSettingsBlock.tsx)（限制双列输入容器最大宽 `max-w-3xl`，避免单个输入框在 1480px 拉至 700px）、[ConnectorAllowlistSettings.tsx](../../apps/web/src/pages/Settings/ConnectorAllowlistSettings.tsx) 与 [PluginSecuritySettingsSection.tsx](../../apps/web/src/pages/Settings/PluginSecuritySettingsSection.tsx) 的添加表单宽度。
- **Visible result**：
  - `/settings/profile`、`/settings/notifications` 与 `/settings/system` 呈现统一的扁平左文右控阅读节奏，个人资料与改密输入框不再在宽屏下横贯整屏。
- **Verification**：
  - [ ] **Unit / Static**：运行 `pnpm --filter web test -- src/pages/Settings/ src/components/notifications/NotificationPreferencesPanel.test.tsx`，补充 `SettingsProfilePage`（改名、改密校验、危险区停用门禁）与 `NotificationPreferencesPanel`（开关切换、外部渠道绑定渲染）单测；运行 `pnpm --filter web lint` 与 `pnpm --filter web typecheck`。
  - [ ] **Live UI**：在隔离 worktree 使用 `agent-browser` 在 `1440x900` 与 `390x844`（明暗双主题）依次访问 `/settings/profile`、`/settings/notifications`、`/settings/system` 以及工作台内的 `WorkbenchSettingsDialog` 通知页签：操作修改昵称与切换通知开关验证请求与刷新持久化，确认移动端自然堆叠为单列无溢出；执行 `AGENTS.md` Design Gate，确认页面无通用布局 `<Card>` 嵌套。
  - [ ] **Perf / Layout Metric**：探针为 `agent-browser` 在 `1440x900` 测量 `/settings/profile` 页面内容区宽度与全部文本输入框宽度。主干基线为容器约 1440px、输入框约 1360px；改后内容区不超过 1040px 且任意单个文本输入框宽度不超过 440px，否则失败。

---

### PR-5：`project-settings-form-width-and-savebar`（项目设置表单宽屏对齐、吸底保存栏与视频采样卡片）

- **Review gate**：是（改动项目设置主壳层与 4 个配置子页，合并前需人工审阅）
- **Depends on**：
  - [ ] PR-1 合入（需 `<Page width="form">`）
- **Owned files**：
  - `apps/web/src/pages/Projects/ProjectSettingsPage.tsx`
  - `apps/web/src/pages/Projects/sections/settingsPrimitives.tsx`
  - `apps/web/src/pages/Projects/sections/GeneralSection.tsx`
  - `apps/web/src/pages/Projects/sections/OwnerSection.tsx`
  - `apps/web/src/pages/Projects/sections/DangerSection.tsx`
  - `apps/web/src/pages/Projects/sections/VideoSamplingSection.tsx`
  - `apps/web/src/pages/Projects/sections/RenderingConfigSection.tsx`
  - `apps/web/src/pages/Projects/sections/RenderingConfigEditor.tsx`
  - `apps/web/src/pages/Projects/sections/ProjectReadinessSection.tsx`
  - `apps/web/src/pages/Projects/sections/projectSettingsUnification.test.tsx`
- **One coherent change**：
  - [ ] 在 [ProjectSettingsPage.tsx](../../apps/web/src/pages/Projects/ProjectSettingsPage.tsx#L70-L165) 区分三类静态字面量壳层分支（满足 `check-page-shell.mjs`）：表格列表页（`batches`、`members`、`datasets`、`ml-backends`）保持 `<Page layout="fill">`；表单与检查单页（`general`、`video-sampling`、`rendering`、`readiness`）切换为 `<Page width="form">`；宽编辑页（`classes`、`annotation-guide`）保持 `<Page>` 标准宽。
  - [ ] 消除 [GeneralSection.tsx](../../apps/web/src/pages/Projects/sections/GeneralSection.tsx)、[OwnerSection.tsx](../../apps/web/src/pages/Projects/sections/OwnerSection.tsx)、[DangerSection.tsx](../../apps/web/src/pages/Projects/sections/DangerSection.tsx)、[VideoSamplingSection.tsx](../../apps/web/src/pages/Projects/sections/VideoSamplingSection.tsx) 与 [RenderingConfigEditor.tsx](../../apps/web/src/pages/Projects/sections/RenderingConfigEditor.tsx) 中内部 `max-w-2xl`（672px）与外层 1480px 分割线/保存栏的视觉断层：在 `1040px` 页面容器内统一对齐左说明加右控件或全栏表单网格，使 `PageSection` 分割线与底部操作栏严格同宽。
  - [ ] 升级 [settingsPrimitives.tsx](../../apps/web/src/pages/Projects/sections/settingsPrimitives.tsx#L30-L110) 中的 `SettingsSaveBar`：在 `status === "dirty" | "saving" | "error"` 时自动启用 `sticky bottom-0 z-base bg-background/95 backdrop-blur-xs`（对齐 `SystemSettingsSection` 保存栏交互），保持与表单容器同宽，避免保存按钮飞向屏幕最右下角。
  - [ ] 将 [VideoSamplingSection.tsx](../../apps/web/src/pages/Projects/sections/VideoSamplingSection.tsx#L161-L198) 的 3 档竖排原生单选框改造为基于 `@ui-sdk/react/radio` 的 3 列横向单层 Radio Cards（不采样、按目标帧率、按固定帧间隔），展示各自适用说明，下方条件输入框与采样预览条保持同宽对齐。
- **Visible result**：
  - 项目设置表单页右半屏不再出现 760px 塌陷黑洞，修改配置后吸底保存栏始终紧贴表单底部可见，视频帧采样三档可横向一眼对比切换。
- **Verification**：
  - [ ] **Unit / Static**：运行 `pnpm --filter web test -- src/pages/Projects/sections/projectSettingsUnification.test.tsx`，补充 `ProjectSettingsPage` 三类 `<Page>` 宽度分支测试、`SettingsSaveBar` 脏态吸底类与 `VideoSamplingSection` Radio Cards 键盘切换及暂存保存测试；运行 `pnpm --filter web lint` 与 `pnpm --filter web typecheck`。
  - [ ] **Live UI**：在隔离 worktree 使用 `agent-browser` 在 `1440x900` 与 `1280x720` 访问图像项目与视频项目的 `/settings/general`、`/settings/video-sampling`、`/settings/rendering`、`/settings/readiness`、`/settings/classes`、`/settings/batches`：修改通用配置与切换视频采样 Radio Cards，验证脏态吸底保存栏出现、点击保存成功持久化、刷新后生效，且列表页 `batches`/`members` 虚拟滚动无回归；执行 `AGENTS.md` Design Gate 检查无嵌套卡片。
  - [ ] **Perf / Layout Metric**：探针为 `agent-browser` 在 `1440x900` 计算 `/settings/general` 中表单主区域右边界与 `SettingsSaveBar` 保存按钮右边界的水平像素差 `Math.abs(formRight - saveBarRight)`。主干基线差值约 768px；改后差值超过 24px 或内容右侧空白黑洞超过容器 15% 判定失败。

---

### PR-6：`data-manager-and-export-modals-compact`（数据管理操作弹窗与导出弹窗紧凑升级）

- **Review gate**：是（改动批量分派、选定预标与导出弹窗交互，合并前需人工审阅）
- **Depends on**：
  - [ ] PR-1 合入（需 `SchemaForm columns={2}` 与 `PreannotateConfigForm layout="workspace"`）
- **Owned files**：
  - `apps/web/src/pages/Projects/data-manager/DataManagerTaskActions.tsx`
  - `apps/web/src/pages/Projects/data-manager/DataManagerAssignModal.tsx`（拆分新建）
  - `apps/web/src/pages/Projects/data-manager/DataManagerExportModal.tsx`（拆分新建）
  - `apps/web/src/pages/Projects/data-manager/DataManagerPreannotateModal.tsx`（拆分新建）
  - `apps/web/src/pages/Projects/data-manager/DataManagerTaskActions.test.tsx`（补充新建）
  - `apps/web/src/pages/Dashboard/ExportModal.tsx`（及拆出的子区块）
  - `apps/web/src/pages/Dashboard/ExportModal.test.tsx`
- **One coherent change**：
  - [ ] 将 [DataManagerTaskActions.tsx](../../apps/web/src/pages/Projects/data-manager/DataManagerTaskActions.tsx)（1,181 行）的三个内联弹窗拆分为独立子组件，全部接入 `<Modal footer={...}>` 固定底部操作栏，避免提交按钮滚出弹窗视口；预标弹窗加宽至 `width={760}` 并传入 `PreannotateConfigForm layout="workspace"`（启用 Radio Cards、双列 `SchemaForm` 与头部预设行）；导出弹窗加宽至 `width={640}` 并传入 `SchemaForm columns={2}`；分派弹窗将原裸 `<select>` 替换为 `<NativeSelect size="sm">`。
  - [ ] 升级 [ExportModal.tsx](../../apps/web/src/pages/Dashboard/ExportModal.tsx)（1,048 行）：加宽至 `width={640}`，将底部手写按钮行迁移至 `<Modal footer={...}>`，为格式参数 `<SchemaForm>` 开启 `columns={2}`，删除文件内重复定义的本地 `cn()`（L43）与自定义 `SELECT_CONTROL_CLASS`（L40），统一改用 `@/lib/utils`、`NativeSelect` 与 `Button`，并按 LiDAR / Video / Format Options 拆出子模块以控制单文件体积。
- **Visible result**：
  - 数据管理批量预标与导出弹窗高度明显收敛，底部确认与取消按钮常驻吸底，不再需要滚动到底部点击操作。
- **Verification**：
  - [ ] **Unit / Static**：运行 `pnpm --filter web test -- src/pages/Projects/data-manager/DataManagerTaskActions.export.test.tsx src/pages/Projects/data-manager/DataManagerTaskActions.test.tsx src/pages/Dashboard/ExportModal.test.tsx`，覆盖新增分派与预标弹窗交互及既有导出格式切换不串状态用例；运行 `pnpm --filter web lint` 与 `pnpm --filter web typecheck`。
  - [ ] **Live UI**：在隔离 worktree 使用 `agent-browser` 在 `1280x720`（模拟笔记本矮屏）打开项目 Data Manager 勾选任务后依次打开分派、导出与预标弹窗，以及项目总览的导出弹窗：验证弹窗打开时底部 footer 按钮无需滚动即可直接点击，切换格式与模型变体后 `SchemaForm` 正常双列渲染并完成提交，Escape 关闭后焦点返回触发按钮；执行 `AGENTS.md` Design Gate。
  - [ ] **Perf / Layout Metric**：探针为 `agent-browser` 在 `1280x720` 视口记录数据管理预标弹窗（含 4 档变体加 4 个参数）和项目导出弹窗的内容滚动高度（`scrollHeight`）。先在主干测基线；PR-6 中预标弹窗内容 `scrollHeight` 较主干下降至少 25%，且两个弹窗 footer 按钮 `getBoundingClientRect().bottom <= window.innerHeight` 恒为真，否则失败。

---

### PR-7：`learning-create-modals-and-detail-drawers`（在线学习新建模态化与末端详情右侧抽屉）

- **Review gate**：是（改动 `/projects/:id/learning/*` 导航与详情承载方式，合并前需人工审阅）
- **Depends on**：
  - [ ] 无强前置依赖，可直接从 `ui/ui-upgrade` 切出（完全独立于 PR-1 至 PR-6）
- **Owned files**：
  - `apps/web/src/App.tsx`（仅 `/projects/:id/learning/*` 路由定义）
  - `apps/web/scripts/check-page-shell.mjs`
  - `apps/web/src/pages/Training/ActiveLearningCreate.tsx`
  - `apps/web/src/pages/Training/ActiveLearningPage.tsx`
  - `apps/web/src/pages/Training/SampleEvaluationCreate.tsx`
  - `apps/web/src/pages/Training/SampleEvaluationPage.tsx`
  - `apps/web/src/pages/Training/ModelLineagePage.tsx`
  - `apps/web/src/pages/Training/TrainingDatasetPage.tsx`
  - `apps/web/src/pages/Training/TrainingModelPage.tsx`
  - `apps/web/src/pages/Projects/ProjectLearningDataPage.tsx`
  - `apps/web/src/pages/Projects/ProjectLearningModelsPage.tsx`
  - `apps/web/src/pages/Projects/ProjectModelsPanel.tsx`（仅列表项点击同步 `?drawer=` 与抽屉挂载）
  - `apps/web/src/pages/Projects/ProjectLearningPage.test.tsx` 及新增抽屉/模态路由单测
- **One coherent change**：
  - [ ] 对齐 [TrainingCreatePage.tsx](../../apps/web/src/pages/Training/TrainingCreatePage.tsx#L1528-L2302) 模式，将 `/projects/:id/learning/active-learning/new` 与 `/projects/:id/learning/evaluations/new` 改为嵌套在 `ActiveLearningPage` 与 `SampleEvaluationPage` 下的 `<Outlet>` 路由：渲染 `<Modal width={1040} footer={...} returnFocusRef={createButtonRef}>`，内部采用 `xl:grid-cols-[minmax(0,1fr)_300px]` 双栏，右侧 Sticky `aside` 常驻候选预算摘要（主动学习）与已核验样本预览（样本评估），提交或关闭回到列表页并恢复焦点。
  - [ ] 将 [ModelLineagePage.tsx](../../apps/web/src/pages/Training/ModelLineagePage.tsx)、[TrainingDatasetPage.tsx](../../apps/web/src/pages/Training/TrainingDatasetPage.tsx) 与 [TrainingModelPage.tsx](../../apps/web/src/pages/Training/TrainingModelPage.tsx) 的主体内容抽为可复用 Panel 组件（`ModelLineagePage` 已有 `ModelLineagePanel`，`TrainingDatasetPage` 已有 `TrainingDatasetInsights`，`TrainingModelPage` 复用 `ProjectModelsPanel mode="detail"`）：在列表页与血缘跳转中默认打开右侧 `Sheet`（`sm:max-w-2xl`，约 672px）并同步 URL 查询参数 `?drawer=lineage:<kind>:<id>`、`?drawer=dataset:<id>`、`?drawer=model:<id>`，抽屉头部提供“新标签/独立页查看”入口，Escape 与浏览器后退可干净关闭并恢复焦点。
  - [ ] **100% 保留既有独立深链路由**：`/learning/lineage/:kind/:nodeId`、`/learning/data/:datasetId`、`/learning/models/:modelId` 及 `returnTo`/`trail` 溯源参数继续可用，确保 `AsyncJobDetailModal` 跳转链接与 `ProjectContextNav.test.tsx` 中 `/learning/lineage/model/model1` 高亮断言零回归。按需在 [check-page-shell.mjs](../../apps/web/scripts/check-page-shell.mjs) 更新 `embeddedPages`。
- **Visible result**：
  - 新建主动学习轮次与样本评估不再跳出列表上下文，右侧可实时对照已核验样本与预算；浏览训练数据集、已注册模型与血缘节点时可在右侧抽屉连续查看多个条目而无需反复前进后退，直接粘贴旧 URL 仍可正常打开。
- **Verification**：
  - [ ] **Unit / Static**：运行 `pnpm --filter web test -- src/pages/Projects/ProjectLearningPage.test.tsx src/components/shell/ProjectContextNav.test.tsx` 及新增的嵌套模态路由与 `?drawer=` 深链同步单测；运行 `pnpm --filter web lint` 与 `pnpm --filter web typecheck`。
  - [ ] **Live UI**：在隔离 worktree 使用 `agent-browser` 在 `1440x900` 访问 `/projects/:id/learning/active-learning`、`/evaluations`、`/data` 与 `/models`：点击新建按钮确认宽模态叠加在列表之上且右侧摘要 Sticky，Escape 关闭后焦点回到新建按钮；直接 `goto` `/learning/active-learning/new` 与 `/learning/lineage/model/<id>` 确认深链直达有效；在数据与模型列表点击多条记录确认右侧 672px `Sheet` 流畅切换且刷新页面后由 `?drawer=` 自动恢复。同时复测 `pnpm --filter web test:e2e -- apps/web/e2e/tests/training-parameter-reset.spec.ts` 确认训练新建模态无回归；执行 `AGENTS.md` Design Gate。
  - [ ] **Perf / Layout Metric**：探针为 `agent-browser` 测量在 `/learning/models` 连续点击 3 个不同模型抽屉时的列表滚动位置保留与页面重挂载次数（`window.__navCount` / 列表容器 DOM 节点引用不变）。主干每次点击都会卸载并重建整页（滚动位置归零）；改后列表容器 DOM 引用保持不变且滚动偏移偏差为 0px，否则失败。

---

### PR-8（可选独立轨道）：`infra-compose-overlay-consolidation`（根目录 Compose Overlay 收拢）

- **Review gate**：否（独立非 UI 工程整洁度迁移，仅在维护者明确同意后立项，不阻塞 PR-1 至 PR-7）
- **Depends on**：
  - [ ] 需维护者明确批准，不依赖任何前端 PR
- **Owned files & Blast Radius**：
  - 根目录 20 个 `docker-compose.*.yml`（保留 `docker-compose.yml`、`docker-compose.prod.yml`、`docker-compose.lan-prod.yml` 在根目录，将其余 17 个模块级 overlay 迁入 `infra/compose/` 或评估 Compose `include`/`profiles`）
  - 17 处后端装配清单注册：`apps/api/app/assembly/modules/{platform,assets,inference,identity,learning,audit}.py` 中的 `ComposeOverlaySpec(file=...)`
  - 运维与 CI 路由脚本：`scripts/ops/{development-restart,ml-backend-runner,production-health-recover}.py`、`scripts/ci/{plan-ci,plan-e2e-suites}.mjs`、`scripts/checks/check-product-naming.mjs`、`scripts/tests/**`、`apps/api/tests/asset_cleanup_compose_support.py`
  - 文档与技能：`DEV.md`、`apps/{media,mask-store,inference,storage-gateway}/README.md`、`.agents/skills/yoao-runtime/SKILL.md` 及 `YOAO-Labs/YOAO-Docs` 运维文档
- **One coherent change**：
  - [ ] 同步迁移模块级 Compose overlay 路径并一次性更新全部清单、脚本正则、单测与文档引用，不保留双份冗余文件。
- **Verification**：
  - [ ] **Unit / Static**：运行 `pytest scripts/tests/ apps/api/tests/asset_cleanup_compose_support.py`、`node --test scripts/tests/*.test.mjs`、`node scripts/checks/check-product-naming.mjs` 及 `docker compose -f ... config -q` 全量语法校验。
  - [ ] **Live Ops**：在隔离环境验证 `scripts/ops/development-restart.py --dry-run`（或受控启动）与 `plan-ci.mjs` 对 `infra/compose/*.yml` 变更的路由命中。
  - [ ] **Perf / Cleanliness Metric**：根目录 `docker-compose*.yml` 数量由 20 个降至 `<= 3` 个，且全仓库 `rg "docker-compose\.[a-z-]+\.yml"` 不存在指向旧路径的悬空引用。

## 明确排除与延后决策项（Non-Goals）

1. **不在本轮删除 `TopBar.tsx`**：鉴于 `b81f86f70` 已将统一通知与后台作业抽屉触发器落地于 `TopBar.tsx` 右端，且 `TopBar` 同时承担移动端抽屉入口、桌面 L2 收起后的展开按钮及全局搜索，本轮保留 44px `TopBar`。若后续仍计划探索桌面端无 TopBar 壳层，应单独立项 ADR 解决通知抽屉锚点、收起态展开入口与移动端顶栏方案。
2. **不顺手拆分与本次改动无关的超大文件**：`PluginMarketPage.tsx`（3,979 行）、`TrainingCreatePage.tsx`（2,549 行）、`ProjectDataManagerPage.tsx`（1,852 行）不在本计划变更面上，遵循仓库范围控制原则不扩大重构半径；仅对本轮直接修改的 `ProjectPreannotateWorkspace.tsx`、`DataManagerTaskActions.tsx` 与 `ExportModal.tsx` 做增量拆解。

## 文档同步、证据留存与回退策略

- **官方文档同步**（按 [AGENTS.md](../../AGENTS.md) 文档映射表）：
  - PR-2 合入时更新 `apps/api/openapi.snapshot.json` 与 `YOAO-Labs/YOAO-Docs` 下 `api/` 对应 `predict-test` 接口说明。
  - PR-3、PR-4、PR-5、PR-6、PR-7 合入后同步更新 `YOAO-Labs/YOAO-Docs` 下 `user-guide/` 对应操作指南（执行预标实时试跑、项目设置、在线学习抽屉），并在顶部 `CHANGELOG.md` 的 `Unreleased` 区记录用户可见改动。
  - 新增 `<Page width="form">` 档位与表单规范后，同步更新 `YOAO-Labs/YOAO-Docs` 的 `dev/reference/design-system`。
- **执行证据留存**：各 PR 的实测基线数据、浏览器验收记录与失败日志追加记录到 `docs/plans/evidence/1797510206_wide-screen-layout-form-and-preannotate-ui-upgrade/rollout-run-ledger.md`，不向仓库提交临时截图或调试脚本。
- **独立回退**：PR-1 至 PR-7 按依赖顺序各自独立合入，任意单个 UI PR 出现回归可直接单 PR 回退而不影响已稳定落地的基础能力；PR-2 向后兼容空请求体，可安全早于 PR-3 独立上线。

## 需要维护者拍板的 3 个问题（执行前确认）

1. **是否确认保留 `TopBar.tsx`**：建议保留，以维持 `b81f86f70` 统一通知/作业抽屉与移动端/收起态控制栏的一致性；若仍希望彻底取消桌面 TopBar，请明确通知抽屉与收起态侧栏按钮的新归宿，以便另起壳层 ADR。
2. **视频项目在 `/ai-pre` 实时试跑的默认策略**：推荐 `executionUnit === "frame"` 时自动传 `frame_index: 0` 抽单帧走约 1 秒级快速试跑，`executionUnit === "video"` 时给出耗时提示并由用户显式确认后再跑整段追踪（或允许点击“仅试跑首帧看检出”）。请确认是否采纳。
3. **是否将 PR-8（根目录 20 个 Compose 文件收拢）纳入本次排期**：建议先专注执行 PR-1 至 PR-7 完成全站 UI 升级，PR-8 留作独立运维排期，避免后端装配清单与 CI 路由变更交叉干扰。

## 当前状态（Status）

- [x] 完成 `cef75c9b4` 源码基线复核与旧报告差异核对
- [x] 维护者确认 3 项决策（保留 `TopBar.tsx`、视频试跑双策略、延后 PR-8）并授权推进
- [x] PR-1 `ui-infra-width-and-forms` 完成实现、单测、lint 与 typecheck（`cc2b4e708`）
- [x] PR-2 `api-predict-test-transient-config` 完成实现、pytest、SDK 测试与 OpenAPI 快照更新（`ffbde51a1`）
- [x] PR-3 `ai-preannotate-live-preview-workbench` 完成实现、136 项单测与实时浏览器视觉核验（`7251de619`）
- [x] PR-4 `settings-user-form-layout` 完成实现、单测与实时浏览器宽/窄屏核验（`61984ca54`）
- [x] PR-5 `project-settings-form-width-and-savebar` 完成实现、单测与实时浏览器脏态吸底/卡片核验（`c1acb9d9f`）
- [x] PR-6 `data-manager-and-export-modals-compact` 完成弹窗拆分、单测与实时浏览器弹窗核验（`8af7ffdb1`）
- [x] PR-7 `learning-create-modals-and-detail-drawers` 完成模态与右侧抽屉、单测及 Design Gate 视觉修正（`13f579e92`）
- [ ] PR-8（可选）`infra-compose-overlay-consolidation`（按维护者指示延后至独立运维排期）
- [x] 完成本仓库 `CHANGELOG.md` 与 `## Outcome` 补全；`YOAO-Labs/YOAO-Docs` 跨仓文档清单已列于 `Remaining work`

## Outcome

- Landed commits:
  - Plan: `258ba808a`
  - PR-1 (`ui-infra-width-and-forms`): `cc2b4e708`
  - PR-2 (`api-predict-test-transient-config`): `ffbde51a1`
  - PR-3 (`ai-preannotate-live-preview-workbench`): `7251de619`
  - PR-4 (`settings-user-form-layout`): `61984ca54`
  - PR-5 (`project-settings-form-width-and-savebar`): `c1acb9d9f`
  - PR-6 (`data-manager-and-export-modals-compact`): `8af7ffdb1`
  - PR-7 (`learning-create-modals-and-detail-drawers`): `13f579e92`
- Release milestone: Not yet determined
- User documentation (follow-up in separate `YOAO-Labs/YOAO-Docs` repo): `YOAO-Labs/YOAO-Docs:user-guide/`（执行预标单张试跑、项目设置表单与视频采样卡片、在线学习弹窗与抽屉）及 `YOAO-Labs/YOAO-Docs:api/`（`predict-test` 临时配置请求体与响应字段）
- Developer documentation (follow-up in separate `YOAO-Labs/YOAO-Docs` repo): `YOAO-Labs/YOAO-Docs:dev/reference/design-system.md`（`<Page width="form">` 1040px 档位与 `SchemaForm`/`VariantSelector` 共享表单规范）
- ADR: 无新增 ADR（保留 `TopBar.tsx` 与既有壳层边界）
- CHANGELOG: 已写入顶部 `Unreleased` 的 `Added` 与 `Changed` 条目（[CHANGELOG.md](../../CHANGELOG.md)）
- Remaining work:
  - 独立仓库 `YOAO-Labs/YOAO-Docs` 同步上述用户/API/设计系统文档页；
  - 独立运维轨道 PR-8（根目录 `docker-compose.*.yml` 收拢）待另行排期；
  - 本分支预存的 3 条无关路由（`inference-readiness`、`backfill-media`、`reset-ledger`）在 `packages/python-sdk/api-coverage.toml` 中的目录漂移与隔离 worktree PostgreSQL 口令配置未在本轮范围修复，待对应所属任务处理；
  - 带有已绑定实时推理后端的完整端到端 `predict-test` 真实推理耗时探针待接入就绪模型服务后补测。

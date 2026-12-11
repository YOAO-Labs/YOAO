# 项目内分页列表虚拟化、游标分页与筛选交互统一规划

> 状态：**已完成**。全部 12 项规划任务（`PR-01` / `PR-02A` / `PR-05` 随 `2f94d4a18` 落地，`PR-02B` 至 `PR-11` 顺序合入至 `ffac56003`）及同级公共文档仓库 `YOAO-Docs` 同步（`faff830`）均已交付并完成验证，详见文末 [Outcome](#outcome)。

## 变更总览

1. **筛选图标统一（`PR-01`）**：从 [Icon.tsx](../../../apps/web/src/components/ui/Icon.tsx) 删除 `Filter` 导入与 `ICON_MAP.filter` 键，全站 6 处 JSX 调用点全部迁移至 `name="slidersHorizontal"`（渲染 `.lucide-sliders-horizontal`），借 TypeScript 静态类型彻底杜绝漏斗图标回流，同步更新 3 组单元测试。
2. **筛选控件升级（`PR-02` 至 `PR-04`）**：确立全站列表工具栏统一规范：常用筛选以 `SegmentedControl` 分段器左对齐（最多 2 个），搜索框与纯图标筛选按钮（仅展示 `slidersHorizontal` 图标）右对齐，其余所有筛选收进 `FilterPanel` 内并以基于 `@ui-sdk/react/combobox` + Animate UI Path C 动效的行内直输式共享 `FilterCombobox` 承载（单输入框直接以占位符承担描述并支持实时检索，零外置或前缀占宽）；消除 3 处重复标签缺陷，覆盖 29 处外置标签违规点、19 处行内无前缀下拉与 5 处工作台懒加载面板。
3. **取消分页机制并切换纯游标三层架构（`PR-05` 至 `PR-11`）**：
   - **渲染层**：泛化项目设置类别列表 [ClassRowViewport.tsx](../../../apps/web/src/pages/Projects/sections/ClassRowViewport.tsx) 的 `@tanstack/react-virtual` 机制（超过 16 项自动虚拟化、`measureElement` 动态测量、`useElementStyle` 合规样式、键盘焦点与首尾锚点保活），封装共享 `VirtualListViewport`、`VirtualTableViewport` 与 `VirtualGridViewport`。
   - **交互层**：以 `useVirtualInfiniteList` 串联 TanStack Query `useInfiniteQuery` 与虚拟滚动视口，在距离已加载末尾 1 至 2 屏时静默预加载下一页（短首屏未达虚拟化阈值时由 `IntersectionObserver` 哨兵兜底），配套骨架行与底部失败重试，彻底移除全站 135 处分页控件。
   - **数据层（纯游标，破坏性移除 `offset`/`page`）**：在 `apps/api/app/core/cursor.py` 建立统一 Keyset 游标编解码器与复合索引迁移，移除全部列表接口的 `offset`/`page`/`page_size`/`pages`（含 80 个 Web 列表接口、2 个既有混合接口 `GET /tasks` 与 `GET /audit-logs`、以及仅 SDK 消费的 5 个偏移/页码接口），统一为 `cursor` + `limit` + `include_total`（默认仅首页算 `total`）+ `next_cursor` / `has_more`；同 PR 同步升级 `apps/identity/`、`apps/workspace/`、`apps/audit/`、`apps/assets-source/` 内部域契约、PostgreSQL `SECURITY DEFINER` 函数及 `packages/python-sdk`（客户端、模型、29 个 CLI 模块、TUI 与测试），并修复 4 处伪游标与 4 处缺少 `id` 稳定次序键的查询。

### 明确不做的范围（Non-goals）

- 不将 2 至 4 项互斥主视图切换（如项目看板 4 态、标注队列 2 态、通知「全部/未读」、任务中心「全部/进行中」）强行改为下拉框，继续保留 `SegmentedControl`。
- 不改动复杂布尔表达式构建器（`FilterBar` 与 `DataManagerExpressionEditor` 的 AND/OR 树结构），仅在需要时升级其内部字段或枚举选择器。
- 不改动表单弹窗与项目设置表单内的普通业务字段（仅顺带修复 `TrainingRecipeLibrary.tsx` 的重复外部标签缺陷）。
- 不为冷启动登录页 `/login`、标注工作台 `/workbench` 与 3D 工作台 `/workbench-3d` 引入新的常驻静态 `@ui-sdk` 或 `motion` 依赖。
- 不在计划中自行指定应用或 Python SDK 的发布版本号；破坏性变更记录在 `CHANGELOG.md` Unreleased 段，版本升级由维护者在发版流程按 [yoao-release](../../../.agents/skills/yoao-release/SKILL.md) 与 [yoao-sdk-contracts](../../../.agents/skills/yoao-sdk-contracts/SKILL.md) 决定。

---

## 现状审计摘要（基于仓库源码核实）

| 维度                   | 实测数量                                             | 关键事实与风险                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 筛选图标               | 6 处 JSX 调用（4 个文件）+ 3 份测试                  | 全仓无直接 `lucide-react` `Filter`/`Funnel` 导入，无自定义 SVG 漏斗，无 Python SDK/TUI 筛选图标。`Icon.tsx` 已导入并映射 `slidersHorizontal: SlidersHorizontal`。当前工作区 `FilterTrigger.tsx:48` 已有未提交改动将 `size-4` 改为 `size-3.5`。                                                                                                                                                                                            |
| 列表筛选控件           | 29 处外置标签违规 + 19 处无前缀下拉 + 11 处保留控件  | `AuditPage.tsx`、`SiteAgentsPanel.tsx`、`TrainingRecipeLibrary.tsx` 存在外部 `<span>` 与 `<ComboboxLabel>` 重复渲染两层标签；`MaskQcPanel.tsx` 存在可见 `FilterGroup` 外置标签；`AIInspectorPanel.tsx:938` 误用 `FilterGroup` 充当标题。`apps/web/scripts/check-filter-ownership.mjs` 静态校验 26 处表面的共享控件归属。                                                                                                                  |
| 前端分页列表           | 135 处分页表面（88 个文件）                          | 76 处服务端 offset/`page`、18 处服务端 cursor/sequence（其中 4 处被 `useInfiniteListPagination` 强行切回单页 `<ListPagination>`）、41 处纯客户端 `.slice()`（含 `ModelDirectoryPanel` 与 `HistoryTable` 循环拉全量再切片）。全仓目前 0 处 `IntersectionObserver`，6 处 `@tanstack/react-virtual`。                                                                                                                                        |
| 后端分页接口           | 119 个 OpenAPI 列表相关接口                          | 18 个真游标/序列接口（其中 `GET /tasks`、`GET /audit-logs` 仍残留旧 `offset`/`page` 兼容分支）、4 个伪游标接口（`project_performance.py` 对 `offset` 做 Base64 编码）、80 个支撑 Web 列表的 offset/`page` 接口、5 个仅 SDK/角标使用的 offset/`page` 接口（`groups/query`、`audit-logs/archives`、`admin/failed-predictions`、`point-cloud-quality/{issues,evaluations}`）、7 个 `limit`-only Top-N 接口（无需游标）、5 个非列表接口排除。 |
| 内部域包与 SQL 函数    | 20 个域契约文件 + 多套 `alembic/sql/*.sql`           | `apps/identity/`（10 文件）、`apps/workspace/`（3 文件）、`apps/audit/`（2 文件）、`apps/assets-source/`（5 文件）及 PostgreSQL `SECURITY DEFINER` 函数强校验 `page`/`page_size`/`pages = ceil(total/page_size)`，必须在移除旧分页的同 PR 内同步更新。                                                                                                                                                                                    |
| 数据库索引与排序稳定性 | 30+ 表缺复合游标索引；4 处缺 `id` 次序键             | `notifications`（`0324`/`0371`）、`admin/failed-predictions`、`dashboard/{annotator,reviewer}/batches` 缺少 `id` 稳定次序键；`projects`、`users`、`user_invitations`、`user_groups`、`bug_reports`、`datasets`、`dataset_items`、`video_tracker_jobs`、`annotation_comments`、`annotation_feedbacks`、`storage_locations`、`trained_model_versions`、`audit_logs` 等缺少覆盖 `ORDER BY` 的复合索引。                                      |
| Python SDK / CLI / TUI | 60 个 `covered` 接口 + 29 个 CLI 文件 + `tui/app.py` | `packages/python-sdk/api-coverage.toml`（快照 `0.26.1`）、`_operation_catalog.generated.json` 与 `tests/test_openapi_contract.py` 强校验请求/响应签名；破坏性移除 `offset`/`page` 必须在每个后端域 PR 内同批迁移对应 SDK 客户端、模型、CLI、TUI 与单测。                                                                                                                                                                                  |

---

## 已确认的架构决策（Locked）

1. **Animate UI Combobox 实现路径（已确认方案 A）**：采用 `@ui-sdk/react/combobox`（`9.2 KB`，已安装）构建共享 `FilterCombobox`，遵守 [eslint.config.js](../../../apps/web/eslint.config.js#L48-L67) 禁止 `@animate-ui/react/primitives/base-ui/*` 规则、[AppMotionProvider.tsx](../../../apps/web/src/components/motion/AppMotionProvider.tsx#L498) 的 `<LazyMotion strict>` 约束和 [.size-limit.json](../../../apps/web/.size-limit.json) 的 `160 KB` `vendor-motion` 上限。在 [motion-overlays.css](../../../apps/web/src/styles/motion-overlays.css#L240-L314) 的 `.sc-menu-surface` 补齐 `[data-slot="combobox-content"]`（0 JS 体积获得 Animate UI 锚点缩放、微模糊与减动效），按需在 `AppMotionProvider.tsx` 补齐 `m.*` 多选标签回流；工作台内经 `DeferredFilterCombobox` 懒加载。
2. **筛选图标键名策略（已确认方案 B）**：从 [Icon.tsx](../../../apps/web/src/components/ui/Icon.tsx#L36) 删除 `Filter` 导入并移除 `ICON_MAP.filter` 键；将全站 6 处 `<Icon name="filter" ... />` 调用全部替换为 `<Icon name="slidersHorizontal" ... />`，由 TypeScript 编译期阻止重新使用 `"filter"`。
3. **后端纯游标改造与破坏性清理（已确认方案 B）**：不保留 `offset`/`page`/`page_size`/`pages` 兼容层。全部列表接口统一改为纯游标协议（请求 `cursor` + `limit` + 可选 `include_total`，响应 `items` + `next_cursor` + `has_more` + 首页 `total`）；每个后端域 PR 同步更新内部域包契约、SQL 函数、`apps/api/openapi.snapshot.json`、前端生成类型以及 `packages/python-sdk` 对应客户端/模型/CLI/TUI/测试，确保每笔 PR 单独过全套 OpenAPI 契约测试。
4. **与同工作区统一通知规划的协同方案（已纳入下方专节）**：明确两个规划的先后落地顺序、文件归属切分、嵌套弹层 z-index/outside-click 技术防线与回退路径。
5. **非数据库与内存聚合接口口径（已确认）**：对 `insights/classes`、`insights/samples/{task_id}`、`training-runs/.../evaluation`、`sample-evaluations/.../samples`、`tasks/{id}/predictions`、`model-catalog`、`performance/members` 排行榜、`dataset-sources/{id}/rules/preview` 这 8 类非单表 SQL 数据源，前后端统一采用稳定主键游标（如 `class_id`、`sample_id`、`model_key`、排序键元组）并移除旧 `offset`/`page`，同时在文档与性能验收中如实区分 65+ 个物理 $O(1)$ SQL Keyset 表接口与这 8 类内存/报告聚合接口。

---

## 与同工作区通知规划（`1796613685`）的已完成状态与后置优化项

[1796613685_unified-notifications-and-jobs-ui.md](1796613685_unified-notifications-and-jobs-ui.md) 已提前完成全部 Slices 1–5 落地，提前交付了本规划的 4 项前置基础改造：

1. **原 `PR-01`（筛选图标全改 `slidersHorizontal`）** → 已完成（`1796613685` Slice 1，同步合并 `Icon.tsx` 的 `absoluteStrokeWidth` 支持）。
2. **原 `PR-02` 初版（`FilterCombobox`、`DeferredFilterCombobox`、`motion-overlays.css`、`ShellPopover` 嵌套 `outside-press` 防护与 3 处重复标签清理）及通知类型筛选** → 已完成初版（`1796613685` Slice 2 与 Slice 5）。
3. **原 `PR-05` 初版（前端 `Virtual*Viewport` / `useVirtualInfiniteList` + 后端 `apps/api/app/core/cursor.py` + SDK 通用游标模型）** → 已完成初版（`1796613685` Slice 3）。
4. **原 `PR-07B` 通知与异步任务子集（`GET /api/v1/notifications`、`GET /api/v1/async-jobs` 纯游标化、域契约、索引、SDK/CLI/TUI，以及 `AIPreAnnotateJobsPage.tsx` 虚拟表格与 `useWorkbenchAiRequest.ts`）** → 已完成（`1796613685` Slice 4）。

### 需按本次 `/state-machine` 审查结论回补优化的 5 项差异（纳入 `PR-02B`）

因 `1796613685` 落地时间早于本次 `/states/virtual-list` 交互审查定稿，源码核查确认以下 5 处须先通过 `PR-02B` 收口对齐，再向其余管理页铺开：

1. **`FilterCombobox.tsx` 与 `DeferredFilterCombobox.tsx` 仍保留容器内前缀标签并缺少直输抛光**：[FilterCombobox.tsx](../../../apps/web/src/components/filters/FilterCombobox.tsx#L219-L224) 与 [DeferredFilterCombobox.tsx](../../../apps/web/src/components/filters/DeferredFilterCombobox.tsx#L77-L79) 仍渲染前置 `<span>{label}</span>` 占用横向空间；[FilterCombobox.tsx:391-392](../../../apps/web/src/components/filters/FilterCombobox.tsx#L391-L392) 展开即 `setTypingQuery("")` 清空当前值；L244 缺 `focus-visible:outline-none!`（会叠加 `shadcn.css:644` 全局双黑框）；L263 展开箭头未随 `data-open` 旋转；L298/L305 未接入 `ComboboxItemText` 匹配高亮与 `sc-checkbox-indicator` 勾选动效。须统一改为行内直输式（以 `placeholder` 承担描述并直接搜索，打开态保留当前值且仅在键入后过滤选项）。
2. **`NotificationInboxTab.tsx` 通知类型筛选同步精简**：[NotificationInboxTab.tsx:391-418](../../../apps/web/src/components/shell/NotificationInboxTab.tsx#L391-L418) 左侧已有 `全部 | 未读` 1 组 `SegmentedControl`（符合「左对齐常用分段器 ≤ 2 个」规则），右侧 `DeferredFilterCombobox` 当前传 `label="类型" placeholder="全部"` 渲染前缀文字；在 `FilterCombobox` 移除前缀后，将通知页签同步更新为自解释占位符（如 `placeholder="筛选类型"`），单框同时承担描述与搜索（注：因通知弹层仅宽 `440px` 且仅有 1 个二级维度，默认保留右对齐紧凑直输框避免双层弹层点击；若需严格统一为纯图标筛选按钮也可一键改为 `slidersHorizontal` 图标触发器）。
3. **`FilterTrigger.tsx` 仍带「筛选」文字**：[FilterTrigger.tsx:17,48-62](../../../apps/web/src/components/filters/FilterTrigger.tsx#L17-L62) 默认渲染 `children = "筛选"` 与行内计数块。须按本次定稿改为默认 `30×30px`（`size-(--sc-ctrl-h-sm)`）纯图标按钮（仅展示 `slidersHorizontal` 图标、`aria-label` + `title="筛选"`、右上角 `-top-1 -end-1` 紧凑计数角标），确保全站工具栏统一为「右对齐搜索框 + 纯图标筛选按钮」。
4. **`VirtualListViewport.tsx` 存在触顶自动连拉下一页的真实缺陷（已影响通知与后台任务页签）**：[VirtualListViewport.tsx:137,205-214](../../../apps/web/src/components/ui/VirtualListViewport.tsx#L205-L214) 在 `rangeExtractor` 中固定了末行 `items.length - 1` 作为键盘 Tab 锚点，却仍用 `virtualItems[virtualItems.length - 1].index` 通知 `onVisibleRangeChange`，导致任意超过 16 条的列表在 `scrollTop === 0` 时即持续触发 `fetchNextPage()`。须改为读取 `virtualizer.range?.endIndex ?? -1`（并同步核查 `VirtualTableViewport.tsx:96-98` 与 `VirtualGridViewport.tsx` 统一读取 `virtualizer.range?.endIndex`），补齐 `VirtualListViewport.test.tsx` 回归单测。
5. **`AIPreAnnotateJobsPage.tsx` 工具栏留待 `PR-04` 对齐**：[AIPreAnnotateJobsPage.tsx:225-254](../../../apps/web/src/pages/AIPreAnnotate/AIPreAnnotateJobsPage.tsx#L225-L254) 已由 `1796613685` Slice 4 切换为 `VirtualTableViewport`，但其顶部仍为旧 `FilterGroup` + `FilterSelect` + 原生 `<input>`，将在 `PR-04` 按「左分段器 ≤ 2 个 + 右搜索与纯图标筛选按钮 + `FilterPanel` 内 `FilterCombobox`」统一重构。

因此，本规划的执行顺序调整为：**先落地 `PR-02B` 完成上述已合入基础层与通知页签的回补优化，跳过已完成的 `PR-01`/`PR-02`/`PR-05`，再依次推进 `PR-03`、`PR-04`、`PR-06`、`PR-07A`、`PR-07B`（跳过通知、异步任务与 `AIPreAnnotateJobsPage` 虚拟表）、`PR-08` 至 `PR-11`**。

---

## 核心契约与共享基础设施设计

### 1. 前端虚拟无限列表层（`PR-05`）

- **`VirtualListViewport`**（`apps/web/src/components/ui/VirtualListViewport.tsx`）：泛化自 `ClassRowViewport.tsx`：
  - `items.length <= 16`（可配 `virtualizeThreshold`）时直接顺序渲染，零定位开销；超出阈值启用 `@tanstack/react-virtual` `useVirtualizer`。
  - 保留 `rangeExtractor` 锚点保活（`[0, count - 1, focused - 1, focused, focused + 1, pinnedIndex]`）、`measureElement` 动态行高测量、`useElementStyle`（遵守 `eslint.config.js` 禁止 JSX `style` 属性规则）、`aria-posinset`/`aria-setsize` 与 `scrollToIndex` 精准定位（替代 `useFocusedListPagination`）。
  - 底部状态区替代 `<ListPagination>`：显示 `已加载 X / 共 Y 条`（无 `total` 时显示 `已加载 X 条`）、加载中 2 至 3 行 `Skeleton`、单页加载失败行内重试按钮（保留已加载数据不清空）、以及「已加载全部」尾标。
- **`VirtualTableViewport` 与 `VirtualGridViewport`**：
  - 列表页主表优先采用 `<Page layout="fill">` + `listStyles.viewport` 有界滚动视口，表头使用容器内原生 `sticky top-0 z-local-1`，淘汰依赖外层 `<main>` 同步 `translateY` 的 `usePageTableHeader`。
  - 嵌入式流式页（`<Page layout="flow">` 内的明细表、弹窗、抽屉）使用有界 `ScrollArea`（`max-h-[min(65dvh,48rem)]`）。
  - 宽表需要横向滚动对齐时使用 `<table>` 顶部/底部垫片 `<tr>` 虚拟化；固定列高密度表（如 `AuditPage`）使用 CSS Grid `role="table"` 虚拟行。
  - 多列卡片网格（看板网格、数据管理网格、样本画廊）使用 `ResizeObserver` 计算列数并按「行」虚拟化，每行渲染 `columns` 张卡片。
- **`useVirtualInfiniteList`**（`apps/web/src/hooks/useVirtualInfiniteList.ts`）：
  - 封装 `useInfiniteQuery` + 虚拟器可见末尾索引监控（读取 `virtualizer.range?.endIndex`，而非会被 `rangeExtractor` 末尾锚点污染的 `virtualItems` 末元素）：当可见末行进入末尾 `Math.max(10, Math.ceil(viewportHeight / estimateSize) * 1.5)` 条（约 1 至 2 屏）时自动调用 `fetchNextPage()`；非虚拟化短首屏且 `hasNextPage` 为真时由底部 `IntersectionObserver` 哨兵触发。
  - 单飞门控（`!isFetchingNextPage && hasNextPage && !isFetchNextPageError`），筛选/搜索/排序键变化时重置游标并滚动至顶部 `0`。
  - 轮询型列表（`BackgroundJobsTab`/`JobsBell`、`SiteAgentsPanel`、`TrainingPage`、`ProjectLearningPolicyPanel`、`TrainingRecipeLibrary`、`DirectoryRegistrationProgress`）采用首页刷新或受限页数刷新策略，不重置当前滚动位置，不随已滚页数放大轮询请求数。
  - URL 查询参数不再写入 `page` / `page_size`；对旧书签携带的 `page`/`page_size` 静默忽略，保留筛选、排序、视图与详情深链参数。
  - 批量勾选统一明确语义为「已选 M 项 / 全选已加载 N 项」，保留 `ProjectDataManagerPage` 等既有服务端全量作用域动作。

### 2. 后端纯 Keyset 游标、索引与 Python SDK 同步层（`PR-05` + `PR-07A` 至 `PR-10`）

- **`apps/api/app/core/cursor.py`**：替代目前分散在 9 个模块中的手写编解码函数（`model_lineage.py`、`feedback.py`、`task_discussion.py`、`data_management/cursor.py`、`mask_qc/service.py`、`audit_logs.py`、`annotation_comments.py`、`tasks/_shared.py`、`video_tracker_jobs.py`）：
  - URL-safe Base64 JSON 编码，强制携带排序指纹（`order` / `fields` / `directions`）与末条唯一键 `id`；排序变更或篡改游标统一返回 `422`。
  - 提供 `keyset_after(...)` SQLAlchemy 谓词生成器，支持多列混合升降序与 `NULLS LAST` 空值比较。
  - 提供 `slice_cursor_page(rows, limit, encode)` 辅助函数：一律查 `limit + 1` 条，返回 `(items[:limit], next_cursor, has_more)`。
  - 统一 `total` 策略：提供 `include_total: bool | None = None` 参数；默认当 `cursor is None` 时返回精确 `total`（供首屏徽章与状态栏展示），当 `cursor` 非空且未显式要求 `include_total=true` 时跳过 `COUNT(*)` 返回 `total = None`，避免深滚被全表计数拖回 $O(N)$。
- **破坏性移除旧分页参数的锁步规范**：
  - 路由参数删除 `offset`、`page`、`page_size`，响应 Schema 删除 `offset`、`page`、`page_size`、`pages`，统一为 `items`、`next_cursor: str | None`、`has_more: bool`、`total: int | None`（并保留各业务自有摘要字段如 `unread_count`、`counts`、`rates`）。
  - 内部域包（`apps/identity/`、`apps/workspace/`、`apps/audit/`、`apps/assets-source/`）的 JSON Schema 与契约校验器、PostgreSQL `SECURITY DEFINER` 函数及 Alembic 迁移在同 PR 内同步更新。
  - `packages/python-sdk` 对应域的客户端方法、Pydantic 响应模型、CLI 选项（`--page`/`--page-size`/`--offset` 统一改为 `--cursor`/`--limit`，需要遍历全量的子命令提供清晰游标迭代）、TUI 列表翻页状态（`packages/python-sdk/src/yoao/tui/app.py` 改为游标栈或无限续载）与单测在同 PR 内一并迁移，重生成 `apps/api/openapi.snapshot.json`、`_operation_catalog.generated.json` 与前端生成类型，确保 `pytest packages/python-sdk/tests/test_openapi_contract.py` 每笔 PR 均绿灯通过。
- **复合索引规范**：
  - 为每个游标化大表补齐覆盖过滤前缀与 `ORDER BY (sort_col, id)` 的 B-Tree 复合索引，通过 `EXPLAIN (ANALYZE, BUFFERS)` 验证深页（如第 50,000 条之后）走 `Index Scan` / `Index Only Scan`，零全表回扫。

### 3. 共享 `FilterCombobox` 与工具栏布局契约（`PR-02`）

- **行内直输式外观（同时承担描述与搜索，零额外前缀空间）**：
  - 工具栏默认 `size="sm"`（`h-(--sc-ctrl-h-sm)` = `30px`，工作台密度 `28px`，`leading-none`，`14px` 图标，与 `SegmentedControl`、`SearchInput`、纯图标 `FilterTrigger` 严格等高）；面板/表单内使用 `size="md"`（`32px`）。
  - 对标 Animate UI Combobox：容器本身即为直接可输入的 `ComboboxInput` + 尾端清空 `×` 与旋转展开箭头 `▾`。未选时以占位符（如 `选择状态`、`选择类型`、`选择存储位置`）说明筛选维度；点击或直接键入即实时过滤下方弹层，无需外置 `<label>`、无需前缀分隔标签，也不在弹层内重复放第二个搜索框。
  - 选中态打开弹层时展示全部可选项（仅当用户开始键入 `typingQuery !== null` 时才过滤列表并高亮匹配片段），Escape 或失焦未选时自动恢复当前选中文本；始终以 `aria-label` 保持完整无障碍命名。
- **工具栏统一布局（左分段器 ≤ 2 个，右搜索 + 纯图标筛选）**：
  - 列表工具栏左侧仅放置最高频的 1 至 2 个核心切换维度，统一采用 `SegmentedControl` 分段器（例如数据集「活动 | 已归档 | 全部」、项目看板 4 态、通知「全部 | 未读」），严禁超过 2 个分段器或在工具栏平铺多个下拉框。
  - 工具栏右侧以 `ms-auto` 右对齐「搜索框 + 纯图标筛选按钮」。
  - `FilterTrigger` 默认改为 `30×30px`（`size-(--sc-ctrl-h-sm)`）纯图标按钮，仅展示 `slidersHorizontal` 图标（不显示「筛选」/「更多筛选」文字），通过 `aria-label` / `title` 命名；有已启用二级筛选时在右上角显示紧凑计数徽章。
  - 除左侧 1 至 2 个高频分段器外的其余全部筛选条件，统一收入 `FilterPanel` 弹层内，纵向排列为全宽行内直输式 `FilterCombobox`（无外置 `<label>`），弹层底部提供已启用计数与一键清空。
- **三种模式**：
  - `mode="single"`：单选；直接在输入框内键入检索、上下键选择、回车确认、`×` 清空。
  - `mode="multiple"`：多选；同高度容器内左侧展示单枚紧凑已选摘要徽章（如 `工业质检 AOI +1`），紧接行内输入框继续检索，弹层底部提供已选计数与清空。
  - `mode="async"`：服务端搜索 + 游标无限滚动加载（吸收 `AsyncPaginatedCombobox` 的筛选职责并移除其 `showPager` 翻页器）。
- **嵌套弹层与工作台冷启动保护**：
  - `FilterCombobox` 在非模态 `Popover`（如 `ShellPopover`、`FilterPanel`）内展开与选中时，禁止误触外层 `outside-press` 关闭。
  - 工作台内 `FilterCombobox` 通过 `DeferredFilterCombobox`（`AfterFirstOpen` / `DeferredPopup` 模式）仅在首次点击、聚焦或按键展开时按需加载 `@ui-sdk/react/combobox` 弹层 chunk，保证 `apps/web/scripts/check-ui-sdk-routes.mjs` 在 `/login`、`/workbench`、`/workbench-3d` 零违规。

---

## PR 落地顺序与依赖图

```mermaid
flowchart LR
  DONE["已完成：1796613685（原 PR-01/02/05 + 通知/异步任务游标）"] --> PR02B["PR-02B 基础层与通知页签回补优化（FilterCombobox直输/纯图标FilterTrigger/VirtualListViewport修预加载）"]

  PR02B --> PR03["PR-03 管理端外置标签迁移"]
  PR02B --> PR04["PR-04 无前缀下拉、面板与工作台迁移"]
  PR02B --> PR06["PR-06 41处客户端切片 + 18处已有游标迁移"]

  PR06 --> PR07A["PR-07A 身份/工作区/审计域纯游标 + SDK"]
  PR07A --> PR07B["PR-07B 任务/数据管理/反馈/绩效/预标注域纯游标 + SDK"]
  PR07B --> PR08["PR-08 数据集与质量域纯游标 + SDK"]
  PR08 --> PR09["PR-09 存储/迁移/回收/代理域纯游标 + SDK"]
  PR09 --> PR10["PR-10 训练/模型/评估/目录/点云质检纯游标 + SDK"]

  PR03 --> PR11["PR-11 删除旧分页与防回归守卫、文档收口"]
  PR04 --> PR11
  PR10 --> PR11
```

### 并行与合入说明

- **唯一前置门禁**：先落地 `PR-02B` 完成已合入基础件（`FilterCombobox`、`DeferredFilterCombobox`、`FilterTrigger`、`VirtualListViewport`）与 `NotificationInboxTab` 的回补优化，随后 `PR-03`、`PR-04` 与 `PR-06` 可三条线并行推进。
- **纯游标破坏性改造合入顺序**：`PR-06` 先切走前端对 `GET /tasks` 与 `GET /audit-logs` 的旧参数调用；随后 `PR-07A -> PR-07B -> PR-08 -> PR-09 -> PR-10` 顺序落地（可在独立 worktree 并行开发业务代码，合入主干时顺序生成 `apps/api/openapi.snapshot.json`、Alembic revision head 与 `packages/python-sdk` `_operation_catalog.generated.json`），保证每笔 PR 均通过全量 API + SDK OpenAPI 契约测试。
- **需人工交互评审门禁（Review-gated）**：`PR-02B`、`PR-03`、`PR-04`、`PR-06`、`PR-07A`、`PR-07B`、`PR-08`、`PR-09`、`PR-10` 均改变用户可见交互或对外 API/CLI 契约，须经操作者实机核验后合入；`PR-11`（清理与守卫）按常规 CI 与审查合入。

---

## 分 PR 实施与验收清单（共 12 个 PR）

### PR-01：删除 `filter` 图标键并全站迁移至 `slidersHorizontal`（已迁入 `1796613685` Slice 1）

- [ ] **依赖**：无（直接从主干切出）。
- [ ] **允许修改文件**：
  - `apps/web/src/components/ui/Icon.tsx`（删除 `Filter` 导入与 `ICON_MAP.filter`）
  - `apps/web/src/components/filters/FilterTrigger.tsx`（L48 改为 `name="slidersHorizontal"`）
  - `apps/web/src/components/filters/FilterControls.tsx`（L31 改为 `name="slidersHorizontal"`）
  - `apps/web/src/pages/Projects/ProjectDataManagerPage.tsx`（L1570、L1786 改为 `name="slidersHorizontal"`）
  - `apps/web/src/pages/ModelMarket/CapabilityCatalogPanel.tsx`（L576、L610 改为 `name="slidersHorizontal"`）
  - `apps/web/src/components/filters/FilterTrigger.test.tsx`、`FilterControls.test.tsx`、`apps/web/src/pages/Projects/data-manager/DataManagerFilterBar.test.tsx`
- [ ] **本 PR 构建的单一变更**：彻底移除漏斗图标 `Filter` 与 `"filter"` 键名，全站 6 处调用统一改为 `name="slidersHorizontal"`，更新 3 处断言 `.lucide-funnel` 的测试（并核对 `FilterTrigger.tsx:48` 工作区现有 `size-3.5` 改动）。
- [ ] **可见结果**：全站所有筛选按钮、筛选分组与筛选空态统一显示水平滑块图标 `sliders-horizontal`，且 TypeScript 编译期禁止再次传入 `name="filter"`。
- [ ] **单元测试**：`pnpm --filter web test src/components/filters/ src/pages/Projects/data-manager/DataManagerFilterBar.test.tsx`、`pnpm --filter web typecheck`、`pnpm --filter web lint`；`rg -n "name=[\"']filter[\"']|lucide-funnel|from \"lucide-react\".*\bFilter\b" apps/web/src` 返回 0 匹配。
- [ ] **实机验证（`agent-browser`，独立隔离环境）**：依次打开 `/users`（`FilterTrigger`）、`/projects/:id/data`（筛选触发器与无匹配空态）、`/model-market`（筛选空态）、工作台 `MaskQcPanel`，断言所有筛选图标 SVG 含 `lucide-sliders-horizontal` 且无 `lucide-funnel`，亮/暗双主题及 200% 缩放下描边清晰对齐。
- [ ] **性能指标**：移除 `Filter` 导入不增体积；测量 `pnpm --filter web build && pnpm --filter web size`，`index-*.js` 增量 `<= 0 KB`（以合入前主干构建为基线，超出即失败）。

### PR-02：共享 `FilterCombobox` 基础设施与重复标签修复（已迁入 `1796613685` Slice 2）

- [ ] **依赖**：无（直接从主干切出）。
- [ ] **允许修改文件**：
  - `apps/web/src/styles/motion-overlays.css`
  - `apps/web/src/components/filters/FilterCombobox.tsx`（新增）
  - `apps/web/src/components/filters/FilterCombobox.test.tsx`（新增）
  - `apps/web/src/components/filters/DeferredFilterCombobox.tsx`（新增，工作台懒加载边界）
  - `apps/web/src/components/motion/AppMotionProvider.tsx`、`apps/web/src/components/motion/MotionRuntimeContext.ts`（按需补 `m.*` 多选标签回流动效）
  - `apps/web/src/components/shell/ShellPopover.tsx`（如有需要，保证嵌套 `FilterCombobox` 选值不误触外层 `outside-press` 关闭）
  - `apps/web/src/components/ui/AsyncPaginatedCombobox.tsx`、`AsyncPaginatedCombobox.test.tsx`
  - `apps/web/src/pages/Audit/AuditPage.tsx`、`apps/web/src/components/storage/SiteAgentsPanel.tsx`、`apps/web/src/pages/Training/TrainingRecipeLibrary.tsx`（仅删除 3 处多余外置 `<span>` 重复标签）
  - `apps/web/scripts/check-filter-ownership.mjs`
- [ ] **本 PR 构建的单一变更**：实现基于 `@ui-sdk/react/combobox` + Animate UI Path C 动效令牌的行内直输式共享 `FilterCombobox`（单输入框同时承担占位描述与实时搜索、无外置/前缀标签、单选/多选/异步游标搜索、行内清空、`sm`/`md` 尺寸）、将 `FilterTrigger` 升级为 `30×30px` 纯图标按钮（`slidersHorizontal` + 角标）、为 `motion-overlays.css` 补齐 `[data-slot="combobox-content"]` 动效并接入 `AsyncPaginatedCombobox`、修复 3 处双标签缺陷、扩展 `check-filter-ownership.mjs` 识别 `FilterCombobox`。
- [ ] **可见结果**：`FilterCombobox` 单行输入框直接承载占位描述与输入搜索，展开/收起具备锚点缩放与微模糊弹簧动效；列表工具栏遵循左对齐最多 2 个 `SegmentedControl`、右对齐搜索框与纯图标 `slidersHorizontal` 按钮、其余筛选统一收入 `FilterPanel` 弹层内以 `FilterCombobox` 承载；嵌套在 `ShellPopover`/`FilterPanel` 内可正常选值且不误关外层弹层；3 处重复标签消除。
- [ ] **单元测试**：`FilterCombobox.test.tsx` 覆盖键盘上下键/Enter/Escape、中文 IME `composing` 不误提交、单选/多选/异步搜索与清空、嵌套 `ShellPopover` 选值不误关外层、无障碍名称、`prefers-reduced-motion`；运行 `pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`、`pnpm --filter web lint:filters`、`pnpm --filter web typecheck`。
- [ ] **实机验证（`agent-browser`）**：在独立预览环境操作 `SiteAgentsPanel` 与 `AuditPage` 组合框，验证展开动画来源锚点正确、输入筛选高亮首项、回车选中、点击 `×` 重置、Escape 关闭并恢复焦点、开启 `emulateMedia({ reducedMotion: 'reduce' })` 后无位移但显隐正常，无控制台错误。
- [ ] **性能指标**：运行 `pnpm --filter web build && pnpm --filter web size` 与 `node apps/web/scripts/check-ui-sdk-routes.mjs`。以主干基线先测再比对：`/login` SDK 字节 `= 0`、`/workbench` 静态新增 `@ui-sdk` 模块 `= 0`、`vendor-motion` `<= 160 KB`、管理端目标路径 gzip 增量 `<= 26,932 B`，任一项超标即失败。

### PR-02B：已落地基础层与通知页签回补优化（交互评审门禁，已完成）

- [x] **依赖**：`1796613685` 已完成（直接从当前主干切出）。
- [x] **允许修改文件**：
  - `apps/web/src/components/filters/FilterCombobox.tsx`、`FilterCombobox.test.tsx`、`DeferredFilterCombobox.tsx`
  - `apps/web/src/components/filters/FilterTrigger.tsx`、`FilterTrigger.test.tsx`（及依赖其默认文本断言的既有单测，如 `DataManagerFilterBar.test.tsx`）
  - `apps/web/src/components/shell/NotificationInboxTab.tsx`、`NotificationsPopover.test.tsx`、`NotificationsPopover.navigation.test.tsx`
  - `apps/web/src/components/ui/VirtualListViewport.tsx`、`VirtualTableViewport.tsx`、`VirtualGridViewport.tsx`、`VirtualListViewport.test.tsx`
- [x] **本 PR 构建的单一变更**：按 `/states/virtual-list` 确认定稿回补 `1796613685` 提前落地的共享基础层与通知页签，包括移除 `FilterCombobox`/`DeferredFilterCombobox` 前置 `<span>{label}</span>` 改行内直输（占位符承担描述、展开不清空已选值且仅键入时过滤、`focus-visible:outline-none!`、箭头旋转、`ComboboxItemText` 高亮与 `sc-checkbox-indicator`），将 `FilterTrigger` 升级为 `30×30px` 纯图标 `slidersHorizontal` 按钮配右上角计数角标，更新 `NotificationInboxTab` 类型筛选占位符，并修复 `VirtualListViewport` 因 `rangeExtractor` 末尾锚点引发的触顶自动连拉预加载缺陷。
- [x] **可见结果**：通知中心「通知」页签右侧筛选框无多余前缀文字且支持打开全览/直输检索；全站 `FilterTrigger` 统一为 `30×30px` 纯图标 `slidersHorizontal` 按钮；通知与后台任务列表在顶部静止时不误触发下一页游标请求，滚至底部 1 至 2 屏内才平滑预加载。
- [x] **单元测试**：已通过 `FilterCombobox.test.tsx` (5)、`FilterTrigger.test.tsx` (2)、`VirtualListViewport.test.tsx` (5，含千条静止顶屏 `< 40` 回归用例)、`NotificationsPopover*.test.tsx` (67)、`DataManagerFilterBar.test.tsx` (3) 及 `FilterPanel`/`FilterControls`/`UsersPage`/`AuditPage`/`ProjectFilterControl`/`CapabilityCatalogPanel`/`IssueCenter` 全部单测，以及 `pnpm --filter web lint`、`pnpm --filter web typecheck`（0 错误）。
- [x] **实机验证（`agent-browser`）**：已在独立会话 `pr02b-verify` 验证通知弹层「通知」页签（`全部 | 未读` + 右侧无前缀直输 `DeferredFilterCombobox`，打开展示全部 8 项、输入「标注」过滤选中「标注评论」不误关外层弹层、单层焦点环无双黑框、零控制台错误）与 `/users`、`/audit` 纯图标 `30×30px` `FilterTrigger`。
- [x] **性能指标**：`pnpm --filter web build && pnpm --filter web size` 全部通过（`vendor-motion` `121.5 KB / 160.0 KB`）；`check-ui-sdk-routes.mjs` 对 `/login`、`/workbench`、`/workbench-3d` 校验 0 违规。

### PR-03：管理端外置标签筛选迁移至 `FilterCombobox`（交互评审门禁，已完成）

- [x] **依赖**：`PR-02B`。
- [x] **允许修改文件**：
  - `apps/web/src/pages/Datasets/DatasetsPage.tsx`、`DatasetItemFilters.tsx`、`DatasetSavedViews.tsx`、`DatasetQualityPanel.tsx`、`DatasetProjectStatistics.tsx`、`DatasetSceneFilter.tsx`
  - `apps/web/src/components/datasets/DirectorySourceChanges.tsx`
  - `apps/web/src/pages/Admin/AdminPeoplePage.tsx`、`apps/web/src/pages/Admin/health/ResourceMachines.tsx`
  - `apps/web/src/pages/ModelMarket/ModelDirectoryPanel.tsx`、`CapabilityCatalogPanel.tsx`、`ProtocolCatalogPanel.tsx`、`capability/FilterToolbar.tsx`、`registry/ProjectBindingsSection.tsx`
  - `apps/web/src/pages/Projects/data-manager/ProjectMembersPerformance.tsx`
  - `apps/web/src/pages/Projects/TrainingDatasetInsights.tsx`、`TrainingDatasetSampleComparison.tsx`
  - `apps/web/src/pages/Training/ActiveLearningPage.tsx`、`SampleEvaluationGallery.tsx`、`TrainingRunMonitor.tsx`、`SampleEvaluationPage.tsx`
  - `apps/web/src/components/storage/SiteAgentsPanel.tsx`
  - `apps/web/scripts/check-filter-ownership.mjs` 及对应页面测试文件（并扩展 `SearchInput.tsx`、`AsyncPaginatedCombobox.tsx`）
- [x] **本 PR 构建的单一变更**：移除上述 22 个管理页/面板筛选栏中的外置 `<label>`、`<span>` 与多行开关列表，全部替换为行内 `FilterCombobox` 与「左侧最多 2 个 `SegmentedControl` + 右侧搜索框与纯图标 `FilterTrigger`」工具栏（`capability/FilterToolbar.tsx` 改用多选 `FilterCombobox`，`ProjectBindingsSection.tsx` 移除冗余「视图」前缀文本）。同步更新 `check-filter-ownership.mjs`。
- [x] **可见结果**：列表工具栏不再出现占宽/占高的外置标签文字，所有筛选控件与搜索框、`SegmentedControl` 在同一 `30px` 高度基线对齐；长选项列表（模型类别、项目范围、18 项绩效排序、差异类型）可直接键入检索。
- [x] **单元测试**：全部 21 个受影响页面测试文件 255/255 用例通过，`pnpm --filter web typecheck` 与 `pnpm --filter web lint`（含 `check-tw-tokens`、`check-filter-ownership`、`check-page-shell`）0 错误。
- [x] **实机验证（`agent-browser`）**：已在独立会话 `pr03-verify` 与 `pr03-interactive` 实测 `/datasets`、`/admin/people`、`/model-market`（含展开 `FilterPanel` 与嵌套 `FilterCombobox`），验证单行 `30px` 对齐、零外置标签、嵌套弹层不误关外层且零控制台错误。
- [x] **性能指标**：`check-ui-sdk-routes.mjs` 相对 `PR-02B` 基线校验通过（`model-market` 增量 `+16,087 B <= 26,932 B`；`/login`、`/workbench`、`/workbench-3d` 0 违规）。

### PR-04：管理端无前缀下拉、筛选面板与工作台懒加载 `FilterCombobox` 迁移（交互评审门禁）

- [x] **依赖**：`PR-02B`（通知中心类型筛选已由 `1796613685` Slice 5 落地并在 `PR-02B` 完成回补优化，本 PR 仅处理其余管理端下拉、含 `AIPreAnnotateJobsPage.tsx` 工具栏重构与工作台懒加载面板）。
- [x] **允许修改文件**：
  - 管理端与面板：`apps/web/src/pages/Bugs/BugsPage.tsx`、`pages/Admin/AnalyticsPage.tsx`、`pages/ModelMarket/registry/ServicePoolsSection.tsx`、`BackendInstancesSection.tsx`、`InferencePluginInstallationsSection.tsx`、`IssueCenter.tsx`、`pages/AIPreAnnotate/AIPreAnnotateJobsPage.tsx`、`pages/ModelMarket/VideoTrackerJobsPage.tsx`、`pages/Users/UsersPage.tsx`、`components/users/InvitationListPanel.tsx`、`pages/Audit/AuditPage.tsx`、`pages/Training/TrainingListControls.tsx`、`TrainingQueuePanel.tsx`、`TrainingParameterInventory.tsx`、`pages/Projects/ProjectDataManagerPage.tsx`、`data-manager/EntityDataManagerLens.tsx`、`TrainingDatasetCharts.tsx`、`pages/Dashboard/ProjectFilterPanel.tsx`
  - 工作台懒加载：`apps/web/src/pages/Workbench/shell/MaskQcPanel.tsx`、`OfflineQueueDrawerContent.tsx`、`TaskQueuePanel.tsx`、`CommentsPanel.tsx`、`DiscussionIssuesTab.tsx`、`AIInspectorPanel.tsx`（L938 改回真实 `<h3>`）、`pages/Workbench/stages/three-d/PointCloudQualityPanel.tsx`
  - `apps/web/src/components/filters/FilterCombobox.tsx`（修复清空搜索文本时误清空已选值缺陷）、`apps/web/scripts/check-filter-ownership.mjs` 及受影响测试
- [x] **本 PR 构建的单一变更**：将 18 处无前缀行内下拉与 `FilterPanel` 内部原生 `<FilterSelect>` 迁入 `FilterCombobox` 与「左侧分段器 + 右侧搜索框及图标筛选触发器」工具栏；将工作台 5 处面板改用 `DeferredFilterCombobox`（`DiscussionIssuesTab` 改用 `SegmentedControl`），移除 `MaskQcPanel` 可见 `FilterGroup` 标签与 `OfflineQueueDrawerContent` 外置 `范围：`/`状态：` 文本，`AIInspectorPanel` 恢复语义 `<h3>`。
- [x] **可见结果**：全站管理页、筛选弹层与工作台侧栏下拉筛选语义与动效统一；工作台在窄停靠面板下无挤压换行，首次点击按需挂载 `FilterCombobox`。
- [x] **单元测试**：22 个受影响管理页与工作台面板 Vitest 套件全部 PR-04 用例通过（2 例与本 PR 无关的 `CopyValueButton` 既有基线失败未扩 scope），`FilterCombobox.test.tsx` 新增搜索清空按 Escape 保活回归测试；`pnpm --filter web typecheck`、变更文件 `eslint`、`check-filter-ownership.mjs`、`check-page-shell.mjs`、`check-async-state-antipatterns.mjs` 0 错误。
- [x] **实机验证（`agent-browser`）**：在 `pr04-verify` 与 `pr04-data` 会话实测 `/audit`（打开 `FilterPanel` 键入「登录」筛选 54 项动作）、`/bugs`、`/users`、`/ai-pre/jobs`、`/projects/:id/data` 及标注工作台（验证 `DeferredFilterCombobox` 紧凑呈现、零双框焦点与零控制台错误）。
- [x] **性能指标**：`pnpm --filter web build`、`pnpm --filter web size` 与 `check-ui-sdk-routes.mjs`（相对 `PR-02B` 基线）全部通过；`/login`、`/workbench`、`/workbench-3d` 0 新增静态 `@ui-sdk/react/combobox` 模块（`model-market` 增量 `+22,658 B <= 26,932 B`）。

### PR-05：虚拟无限列表前端基础层与后端通用 Keyset 游标编解码器（已迁入 `1796613685` Slice 3）

- [ ] **依赖**：无（直接从主干切出）。
- [ ] **允许修改文件**：
  - 前端：`apps/web/src/components/ui/VirtualListViewport.tsx`（新增）、`VirtualTableViewport.tsx`（新增）、`VirtualGridViewport.tsx`（新增）、`VirtualListFooter.tsx`（新增）、`apps/web/src/hooks/useVirtualInfiniteList.ts`（新增）、对应 `*.test.tsx`；重构 `apps/web/src/pages/Projects/sections/ClassRowViewport.tsx` 复用共享视口内核。
  - 后端：`apps/api/app/core/cursor.py`（新增）、`apps/api/tests/test_cursor_codec.py`（新增）。
  - Python SDK 公共游标模型：`packages/python-sdk/src/yoao/models.py`（新增/梳理通用游标页基类或 `CursorPage` 辅助工具，供 `PR-07A` 至 `PR-10` 复用）。
- [ ] **本 PR 构建的单一变更**：提供全站统一的虚拟滚动视口（列表、表格、响应式网格）、`useVirtualInfiniteList` 无限滚动预加载钩子（距离底部 1 至 2 屏预加载 + 短首屏 `IntersectionObserver` 兜底 + 失败保留重试 + 筛选重置），以及后端统一 Keyset 游标编解码器、`include_total` 约定与 SDK 游标页公共模型。
- [ ] **可见结果**：项目设置「类别与属性」行为保持完全一致且复用新内核；后续各域 PR 可直接接入纯游标三层架构而无需重复实现。
- [ ] **单元测试**：
  - 前端：`VirtualListViewport.test.tsx`、`VirtualTableViewport.test.tsx`、`VirtualGridViewport.test.tsx`、`useVirtualInfiniteList.test.tsx`、`ClassRowViewport` 测试覆盖 0/16/10,000 条渲染节点上限、动态测量、键盘焦点保活、`scrollToIndex`、单飞去重、筛选重置、错误重试、短首屏 `IntersectionObserver` 触发。
  - 后端：`pytest apps/api/tests/test_cursor_codec.py` 覆盖多列 ASC/DESC、`NULLS LAST`、时间戳精度、UUID/int 主键、排序指纹错配 `422`、非法 Base64 `422`、数据中途插入不重复不漏项、`include_total` 首页与深页行为。
- [ ] **实机验证（`agent-browser`）**：打开 `/projects/:id/settings` 的「类别与属性」配置超过 30 个类别，验证滚动流畅、键盘 Tab 遍历、重命名与删除焦点恢复无回归。
- [ ] **性能指标**：以 Vitest/浏览器基准脚本测量 10,000 条数据渲染时 DOM 节点数：主干全量渲染基线为 `10,000` 个行节点，新视口在 `800px` 容器内常驻 DOM 节点数必须 `<= 40` 个，首帧渲染耗时 `<= 50ms`（超出即失败）。

### PR-06：前端零后端阻塞迁移（41 处客户端切片列表 + 18 处已有游标列表切入虚拟无限滚动）（交互评审门禁）

- [x] **依赖**：`PR-02B`。
- [x] **允许修改文件**：
  - 已有游标页面/面板（18 处）：`AnnotatePage.tsx`、`ReviewPage.tsx`、`EntityDataManagerLens.tsx`、`UnbatchedTasksModal.tsx`、`AuditPage.tsx`（切至后端已有 `cursor` 参数并采用固定高度虚拟视口）、`VideoTrackerJobsPage.tsx`、`ModelLineagePage.tsx`、`ProjectMembersPerformance.tsx`、`DirectoryReferencePanel.tsx`（目录浏览）、`CommentsPanel.tsx`、`DiscussionIssuesTab.tsx`、`DiscussionIssueDetail.tsx`、`MaskQcPanel.tsx`、`DataManagerAnnotationPreview.tsx`、`AdminPeoplePage.tsx`（任务下钻改用 `GET /tasks` 的 `cursor`）、`ExportModal.tsx`、`ProjectLearningPage.tsx` 与 `ProjectModelsPanel.tsx` 的任务选择器（改用 `GET /tasks` 的 `cursor`）。
  - 41 处客户端切片列表：看板（`AnnotatorDashboard`、`MyBatchesCard`、`ReviewerDashboard`、`EmployeeDashboard`、`ViewerDashboard`）、项目设置（`BatchesSection`、`DatasetsSection`、`MembersSection`、`MlBackendsSection`、`ClassInheritancePicker`）、数据管理（`EntityDetailSheet`）、模型市场与注册表（`BackendInstancesSection`、`GPUResourcesSection`、`ServicePoolsSection`、`ProjectBindingsSection`、`IssueCenter`、`ServicePoolRuntimeTable`、`RuntimeObservePanel`、`ProtocolCatalogPanel`、`AIPreAnnotatePage`、`GlobalPipelineLibraryPage`）、管理与用户（`UsersPage` 数据组、`GroupManageModal`、`ApiKeysPanel`、`BugsPage` 评论、`AdminPeoplePage` 人员表、`ServicesView`、`ProjectTemplatesPage`）、训练与评估（`TrainingWarehouseCards`、`TrainingStudyPanel` trials、`ProjectModelsPanel` 分类指标、`ModelClassBindings`、`TrainingRunMonitor` epochs、`TrainingComparisonResults` epochs、`ActiveLearningRound` 候选臂、`SampleEvaluationPage` 分类指标）、数据集详情（关联项目页签、`DatasetProjectStatistics`）。
  - 删除已无调用方的旧钩子：`useInfiniteListPagination.ts`、`useListPagination.ts`、`useFocusedListPagination.ts`、`useCursorListPagination.ts` 及其测试，同步收紧 `check-async-state-antipatterns.mjs` 遗留基线。
  - 更新对应页面单测与 `apps/web/scripts/check-page-shell.mjs`（验证通过）。
- [x] **本 PR 构建的单一变更**：先将全站 59 / 135 处列表（含全部调用 `GET /tasks` 与 `GET /audit-logs` 的页面）迁入虚拟无限滚动，清零对这两个接口旧 `offset`/`page` 参数的前端依赖，并立即删除 4 个不再使用的前端旧分页钩子。
- [x] **可见结果**：标注列表、审核列表、实体透镜、审计日志、视频跟踪任务、工作台评论/问题/掩码质检及全部 41 处配置/指标列表均实现「无分页条、滚到底自动无感续载」，展开聚合行或深链跳转平滑定位。
- [x] **单元测试**：55 个受影响 Vitest 测试套件中全部 PR-06 用例通过，`eslint`（所有改动文件 0 错 0 警告）、`check-filter-ownership.mjs`、`check-page-shell.mjs`、`check-async-state-antipatterns.mjs`、`tsc --noEmit` 通过；4 个旧分页钩子全仓引用为 0。
- [x] **实机验证（`agent-browser`）**：在本地开发栈实测 `/audit`（`GET /api/v1/audit-logs?business_only=true&page_size=50` 首屏加载 50 条、DOM 行节点 17 个，滚底自动触发 `cursor=` 请求续载至 100/1935 条且 DOM 行节点保持 25 个 `<= 50`，零分页条与零报错）、`/annotate`、`/review`、`/project-templates` 零 `data-list-pagination` 与零报错。
- [x] **性能指标**：`/audit` 实测 100 条加载后常驻行 DOM `25 <= 50`，`check-ui-sdk-routes.mjs` 验证 `/login`、`/workbench`、`/workbench-3d` 零意外 combobox 模块。

### PR-07A：身份、工作区与审计核心域纯游标化、内部域契约与 SDK 同步（交互评审门禁）

- [x] **依赖**：`PR-06`。
- [x] **允许修改文件**：
  - 后端与内部域包（破坏性移除 `page`/`page_size`/`pages`/`offset`，统一纯游标）：
    - `apps/api/app/api/v1/projects.py`、`apps/workspace/src/yoao_workspace/`（`project_queries.py`、`project_query_postgres.py`、`configuration_protocol.schema.json`）、`apps/_shared/workspace_contract/` 与对应测试
    - `apps/api/app/api/v1/users.py`、`invitations_admin.py`、`groups.py`、`apps/identity/src/yoao_identity/`（`directory_*`、`group_*`、`invitation_*` 契约、协议 JSON Schema 与 manager）
    - `apps/api/app/api/v1/audit_logs.py`（移除 `GET /audit-logs` 遗留 `page`/`page_size` 与 `GET /audit-logs/archives/{y}/{m}` 的 `offset`）、`apps/audit/src/yoao_audit/`（`query_contract.py`、`query.schema.json`）、`apps/api/app/services/audit_archive_reads.py`、`audit_archive_storage.py`、`apps/api/app/api/v1/batches.py`（`batches/{bid}/audit-logs`）
    - 新增 Alembic 迁移 `bo0536`（`0536_identity_workspace_audit_cursor_pagination.py` + `.sql`/`.previous.sql`，保持冻结历史 SQL `0240`/`0242`/`0243`/`0317`/`0377`/`0423` 不变，新增 6 个复合索引并替换 8 个 `yoao_*` 函数；同步 `identity.contracts.json`、`audit.contracts.json` 与 `scripts/verify_module_data_boundary.py`）
  - Python SDK / CLI / 契约目录同步：`packages/python-sdk/src/yoao/`（`client.py`、`users.py`、`groups.py`、`invitations.py`、`audit_logs.py`、`*_models.py`、`__init__.py`）、`cli/`（`projects.py`、`users.py`、`groups.py`、`invitations.py`、`audit_logs.py`、`batches.py`）、`_operation_catalog.generated.json` 与 SDK 测试；重生成 `apps/api/openapi.snapshot.json` 与 `apps/web/src/api/generated/*`。
  - 前端：`DashboardPage.tsx`、`AdminProjectsDashboard.tsx`、`ProjectTable.tsx`、`ProjectGrid.tsx`、`ProjectContextNav.tsx`、`UsersPage.tsx`、`InvitationListPanel.tsx`、`StorageLocationAccessFields.tsx`、`BatchAuditLogDrawer.tsx`、`Sidebar.tsx`、`OverviewProjectsSection.tsx`、`OverviewAuditSection.tsx` 及对应 hooks/URL codecs/tests；删除 `ProjectPagination.tsx`。
- [x] **本 PR 构建的单一变更**：将强依赖内部域包的 7 个核心身份/工作区/审计列表接口彻底升级为纯游标协议（移除 `page`/`page_size`/`pages`/`offset`），补齐复合索引，并同步迁移后端域包、Python SDK/CLI 与前端看板/成员/邀请/项目切换器/批次操作历史。
- [x] **可见结果**：项目看板（表格/卡片双视图）、侧栏项目切换器、成员管理、邀请列表、批次审计日志全部无分页流畅滚动；CLI 对应 `list`/`query` 命令改用 `--cursor`/`--limit`。
- [x] **单元测试**：`apps/audit`（35/35）、`apps/workspace`（473/473）、`apps/identity`（86/86）、`scripts/test_contract_schemas.py`（3/3）、19 个受影响 `apps/api` 数据库集成测试套件与 Python SDK/CLI 套件（含 `test_openapi_contract.py` 15/15）全部通过；前端 19 个 Vitest 套件（含新增 `StorageLocationAccessFields.test.tsx`）、`tsc --noEmit`、变更文件 `eslint`、`lint:css-tokens`、`check-filter-ownership`、`check-page-shell`、`check-async-state-antipatterns`、`pnpm openapi:check` 与 `pnpm lint:python` 全部 0 错误。
- [x] **实机验证（`agent-browser` + CLI）**：在独立测试栈（`bo0536` 迁移的临时 DB `yoao_live_pr07a` + 端口 `18000`/`13000`）实测 `/projects`（表/卡切换与虚拟滚动 18 行 DOM 承载 35/35 条）、侧栏项目切换器、批次审计日志弹窗（设计门禁移除弹窗内嵌套边框）、`/users`（成员跨滚屏多选 `17` 行 DOM 承载 `50 -> 66` 条 + 邀请列表 `21` 行 DOM 承载 `50 -> 65` 条）、`/audit`（零 `page`/`page_size`/`offset` 请求与零报错）；实跑 `yoao projects query`、`users query`、`groups query`、`invitations query`、`audit-logs list`、`batches audit-logs` 游标翻页全通过。
- [x] **性能指标**：在 50,000 条 `audit_logs` 与 10,000 条 `projects`/`users`/`user_invitations`/`groups` 上实测 `EXPLAIN (ANALYZE, BUFFERS)` 全部走 `Index Only Scan` 且耗时 `0.035–0.101 ms <= 15 ms`（详见 `docs/plans/evidence/1796614522_paginated-lists-and-filters-optimization/pr07a-evidence.md`）；`check-ui-sdk-routes.mjs` 相对 `PR-02B` 全路由包体积负增长且 0 意外模块。

### PR-07B：任务、数据管理、问题反馈、绩效与预标注域纯游标化及 SDK 同步（交互评审门禁；通知与异步任务子集已迁入 `1796613685` Slice 4）

- [x] **依赖**：`PR-07A` 与 `1796613685` Slice 4。
- [x] **允许修改文件**：
  - 后端（破坏性移除 `offset`/`page`/`page_size`，统一纯游标）：
    - `apps/api/app/api/v1/tasks/list.py`（移除 `GET /tasks` 遗留 `offset`）、`apps/api/app/api/v1/task_views.py`、`data_manager.py`、`apps/api/app/services/data_management/views.py`、`service.py`
    - `apps/api/app/api/v1/bug_reports.py`、`tasks/predictions.py`、`admin_preannotate.py`、`predictions.py`（`admin/failed-predictions` 补 `id` 次序键并改游标）、`dashboard/annotator.py`、`dashboard/reviewer.py`（补 `id` 次序键并改游标）
    - `apps/api/app/services/project_performance.py`（`events` 升级为真 SQL Keyset 游标，`members` 升级为稳定排序键游标，彻底移除 `_encode_offset`/`_decode_offset` 伪游标）
    - 新增 Alembic 复合索引迁移 `bo0537`（18 个复合键集索引 + `yoao_diagnostics_v1.list_bug_reports_cursor`，并同步 8 个 SQLAlchemy 模型与 4 处权限/边界验证脚本）。
  - Python SDK / CLI / TUI 同步：`packages/python-sdk/src/yoao/`（`client.py`、`task_views.py`、`bug_reports.py`、`task_context.py`、`admin_operations.py`、`failed_predictions.py`、`project_performance.py` 及对应 `*_models.py`）、`cli/`、`scripts/generate_operation_catalog.py`、`_operation_catalog.generated.json`、`AGENT_GUIDE.md`、`README.md`、OpenAPI 快照与前端生成类型。
  - 前端：`ProjectDataManagerPage.tsx`（替换 `usePageTableHeader` 与 `ListPagination`，接入 `VirtualTableViewport` / `VirtualGridViewport` + `VirtualListFooter`）、`TaskMatchesSheet.tsx`、`HistoryTable.tsx` + `ProjectDetailPanel.tsx`（删除循环拉全量 `projectQueue()`）、`BugsPage.tsx`、`BugReportDrawer.tsx`、`SettingsPage.tsx`、`AdminDashboard.tsx` / `Sidebar.tsx`、`useWorkbenchShellModel.tsx` / `ReviewWorkbench.tsx`，及关联 hooks/tests。
- [x] **本 PR 构建的单一变更**：将剩余 12 个任务/数据管理/问题反馈/预标注/绩效接口彻底切换为纯游标协议（通知与异步任务 2 项及 `AIPreAnnotateJobsPage.tsx` 已在 `1796613685` Slice 4 落地），同步升级 SDK/CLI 与前端。
- [x] **可见结果**：数据管理任务表（多列动态排序 + 跨滚屏多选 + 表/画廊虚拟化）、匹配列表、通知与后台任务浮窗、预标注队列与历史、问题反馈、AI 预测面板、绩效事件流全部无分页流畅滚动。
- [x] **单元测试**：15 个受影响后端域 pytest 套件（含并发插入游标、多列排序游标与零 `OFFSET` SQL 断言）全绿；Python SDK/CLI 套件 `1,880 passed, 0 failed`（含 `test_openapi_contract.py`）；`pnpm openapi:check`、`pnpm lint:python`、前端 `tsc --noEmit`、变更文件 `eslint`、`lint:css-tokens`、`check-filter-ownership`、`check-page-shell`、`check-async-state-antipatterns` 与受影响 Vitest 套件均通过（仅 1 例与本变更无关的既有 `ProjectDetailPanel.test.tsx:465` 变体类别索引测试失败）。
- [x] **实机验证（`agent-browser` + CLI）**：在独立测试栈（`bo0537` 迁移的临时 DB `yoao_live_pr07b` + 端口 `18000`/`13000`）实测 `/projects/:id/data-manager`（表/画廊虚拟滚动、跨滚屏多选 `T7B-001` + `T7B-075` 保留、匹配明细抽屉 `100 -> 125` 游标续载）、`/bugs`（`50 -> 65` 游标续载 + 详情面板 + 0 嵌套边框）、`/ai-pre`（uvicorn 日志实证 `HistoryTable` 首屏仅发 **1** 次 `limit=50` 请求，点击加载更多后发第 2 次 `cursor=` 请求加载 `60/60`）、顶栏通知/后台任务浮窗（`scroll-pt-8` 与 0 控制台报错）；实跑 12 条 `yoao` CLI 命令游标翻页全通过（0 `offset`/`page`/`page_size` 键且翻页无重叠）。
- [x] **性能指标**：在 50,000 条 `tasks`、`bug_reports`、`failed_predictions`、`task_batches`、`video_tracker_jobs`、`task_events`、`notifications`、`async_jobs` 样本上对比 `OFFSET 40000/20000` 基线与新游标查询：11 组 `EXPLAIN (ANALYZE, BUFFERS)` 全部走索引扫描且耗时 `0.11–0.18 ms <= 15 ms`（详见 `docs/plans/evidence/1796614522_paginated-lists-and-filters-optimization/pr07b-evidence.md`）；`HistoryTable` 首屏请求数由 `ceil(N/200)` 降为 `1` 次；`check-ui-sdk-routes.mjs` 全通过。

### PR-08：数据集、目录来源、副本与质量域纯游标化及 SDK 同步（交互评审门禁）

- [x] **依赖**：`PR-07B`。
- [x] **允许修改文件**：
  - 后端（破坏性移除 `offset`）：`apps/api/app/api/v1/datasets.py`、`dataset_sources.py`、`dataset_reference_replicas.py`、`dataset_quality.py`、`dataset_quality_review.py`、`apps/api/app/services/dataset_workbench.py`、`dataset_source_rules.py`、`apps/api/alembic/sql/0496_*.sql`、新增复合索引 Alembic 迁移（`datasets`、`dataset_items`、`dataset_sources`、`dataset_scan_runs`、`dataset_scan_entries`、`dataset_quality_runs`、`dataset_quality_review_batches`，并优化 `dataset_quality_results` 排序与索引策略）。
  - Python SDK / CLI / TUI 同步：`packages/python-sdk/src/yoao/client.py`（`datasets.list`、`datasets.list_items`）、`models.py`、`cli/datasets.py`、`tui/app.py`、OpenAPI 快照、`_operation_catalog.generated.json` 与前端生成类型。
  - 前端：`DatasetsPage.tsx`、`DatasetDetailPage.tsx`（文件与训练版本页签）、`DatasetSceneFilter.tsx`（`AsyncPaginatedCombobox` 迁至游标无限滚）、`DatasetQualityPanel.tsx`、`DatasetQualityBulkReview.tsx`、`DirectoryReferencePanel.tsx`（扫描历史与扫描条目）、`DirectoryRegistrationProgress.tsx`、`DirectorySourceChanges.tsx`、`DirectoryMoveConfirmation.tsx`、`DirectorySourceRules.tsx`、`ReferenceReplicas.tsx` 及关联 hooks/tests。
- [x] **本 PR 构建的单一变更**：将数据集域 20 个列表接口彻底升级为纯游标分页并补齐索引，同步迁移 SDK/CLI/TUI 与 17 处前端表/画廊/弹窗列表至虚拟无限滚动。
- [x] **可见结果**：数据集目录、文件表格/缩略图网格、Scene 筛选器、目录扫描与登记差异、移动候选确认、引用副本、质量检测结果与批量复核弹窗全部无分页连续浏览。
- [x] **单元测试**：后端数据集/来源/质量域 pytest、`pytest packages/python-sdk/tests/test_openapi_contract.py` 与 `datasets` SDK/CLI 测试；前端受影响单测、`lint`、`typecheck`。
- [x] **实机验证（`agent-browser`）**：在隔离环境实测 `/datasets` 与 `/datasets/:id`（文件表/网格切换、Scene 筛选器滚动加载、目录扫描条目浏览、质量结果筛选与批量复核弹窗滚动加载），确认筛选/轮询期间滚动位置稳定且无重复行。
- [x] **性能指标**：在 50,000 条 `dataset_items` 测试集上对比主干 `OFFSET 40000` 基线与新游标查询，`EXPLAIN (ANALYZE, BUFFERS)` 命中 `(dataset_id, created_at DESC, id DESC)` 复合索引且耗时 `<= 15ms`；前端网格滚动常驻 DOM 节点 `<= 60` 个。
- **验证台账**：[pr08-evidence.md](../evidence/1796614522_paginated-lists-and-filters-optimization/pr08-evidence.md)

### PR-09：存储位置、绑定、迁移、原图回收与站点代理域纯游标化及 SDK 同步（交互评审门禁）

- [x] **依赖**：`PR-08`。
- [x] **允许修改文件**：
  - 后端与内部域包（破坏性移除 `offset`）：`apps/api/app/api/v1/storage.py`、`storage_locations.py`（含 9 个 `bindings/{purpose}/candidates` 与双列表 `source-summary` 改双游标 `cursor` + `jobs_cursor`）、`storage_reclamation.py`、`storage_migration_inventories.py`、`storage_migration_copies.py`、`storage_migration_windows.py`、`site_agents.py`、`apps/api/app/services/*binding_change.py`、`storage_source_summary.py`、`managed_original_*.py`、`site_agents.py`、`apps/assets-source/src/yoao_assets_source/`（`0495_original_capabilities.sql`、`connections_contract*`、`operator_contract*`、`database.py`）、`apps/api/alembic/sql/0486_storage_fault_owner.sql`、`0497_storage_inventory_capabilities.sql`、`0519_*.sql`、复合索引迁移。
  - Python SDK / CLI 同步：`packages/python-sdk/src/yoao/storage.py`、`cli/storage.py`、`models.py`、OpenAPI 快照、`_operation_catalog.generated.json` 与前端生成类型。
  - 前端：`StoragePage.tsx`、`StorageLocationsConsole.tsx`、`StorageBindingChangeButton.tsx`、`StorageFaultsPanel.tsx`、`StorageLocationSourceSummary.tsx`、`MigrationInventoryPanel.tsx`、`MigrationCopyPanel.tsx`、`MigrationCopyPrepareModal.tsx`、`MigrationCopyGenerationModal.tsx`、`MigrationWindowPanel.tsx`、`ManagedOriginalReclamationPanel.tsx`、`ManagedOriginalRetentionPanel.tsx`、`ManagedOriginalVerificationPanel.tsx`、`ManagedOriginalReclaimPanel.tsx`、`SiteAgentsPanel.tsx` 及关联 hooks/tests。
- [x] **本 PR 构建的单一变更**：将存储域 24 个列表接口（25 个逻辑列表，含双游标 `source-summary`）彻底升级为纯游标分页并补齐 18 个复合索引与 15 个 SQL 函数（`bo0539`），同步更新 `apps/assets-media` 协议契约、SDK/CLI 与 15 个组件 / 22 处前端列表与弹窗。
- [x] **可见结果**：存储位置台账、故障记录、来源汇总与任务、迁移清单/复制计划/失败对象/切换窗口、原图回收与核验记录、站点与代理控制台、视频资产失败全部取消页码，支持连续滚动加载。
- [x] **单元测试**：后端存储/迁移/回收/代理域主套件与次级套件全绿（`apps/assets-source` `393 passed`、`apps/assets-media` `790 passed, 4 skipped`）；Python SDK/CLI 套件 `1,881 passed, 0 failed`（含 `test_openapi_contract.py` 与 `test_storage.py`）；`pnpm openapi:check`、`pnpm lint:python`、前端 `tsc --noEmit`、变更文件 `eslint`、`lint:css-tokens`、`check-filter-ownership`、`check-page-shell`、`check-async-state-antipatterns`、生产构建与 `check-ui-sdk-routes.mjs` 及 20 个受影响 Vitest 套件（`347 passed, 0 failed`）均通过。
- [x] **实机验证（`agent-browser` + CLI）**：在隔离环境（`yoao_live_pr09` `bo0539` + API `18000` + Vite `13000`）走通 `/storage` 全部 6 个页签及位置详情弹窗（故障观测、双游标 `source-summary` 来源/任务独立续载、迁移复制计划/清单/窗口历史、站点代理 `20 -> 35` 续载、视频资产失败 `31/31` 虚拟化），截图通过 Design Gate 检查且零控制台/页面报错；实跑 `yoao storage video-asset-failures --limit 5 --json` + `--cursor` 两页无重叠。
- [x] **性能指标**：在 20,000+ 条 `storage_migration_copy_deltas`（失败对象）与 `storage_fault_states` 样本上对比 `OFFSET 15000` 与游标查询：部分/复合索引扫描分别仅耗时 `0.063ms`（`106x` 加速）与 `0.067ms`/`0.046ms`（`34x` 加速），`SECURITY DEFINER` SQL 函数稳态耗时 `0.882ms` / `5.232ms`（均 `<= 15ms`）。
- **验证台账**：[pr09-evidence.md](../evidence/1796614522_paginated-lists-and-filters-optimization/pr09-evidence.md)

### PR-10：训练、模型、配方、主动学习、样本评估、模型目录与点云质检域纯游标化及 SDK 同步（交互评审门禁）

- [x] **依赖**：`PR-09`。
- [x] **允许修改文件**：
  - 后端（破坏性移除 `offset`/`page`/`page_size`）：`apps/api/app/api/v1/training_hub.py`、`training_datasets.py`、`project_task_datasets.py`、`training_dataset_analysis.py`、`training_runs.py`、`training_recipes.py`、`training_studies.py`、`trained_models.py`、`learning_policies.py`、`active_learning.py`、`sample_evaluations.py`、`model_catalog.py`（支持稳定分组/主键游标，消除前端循环拉全量）、`point_cloud_quality.py`（`issues` 与 `evaluations` 升级纯游标）、`apps/api/app/services/training_evaluations.py`、`labeling_active_learning_sources.py`、`model_catalog.py`、`apps/api/alembic/sql/0491_*.sql`、`0492_*.sql`、`0493_*.sql`、`0354_*.sql`、`0512_*.py`、复合索引迁移（`bo0540`）。
  - Python SDK / CLI / TUI 同步：`packages/python-sdk/src/yoao/`（`training.py`、`learning_automation.py`、`model_management.py`、`point_cloud_quality.py` 及对应 `*_models.py`）、`cli/learning/*.py`（11 个子命令文件）、`cli/point_cloud_quality.py`、`tui/app.py`、OpenAPI 快照、`_operation_catalog.generated.json` 与前端生成类型。
  - 前端：`TrainingPage.tsx`、`ProjectTrainingDataVersions.tsx`、`ProjectLearningPage.tsx`、`TrainingRunTable.tsx`、`TrainingStudyPanel.tsx`、`ProjectModelList.tsx`、`ProjectModelsPanel.tsx`、`ProjectLearningPolicyPanel.tsx`、`TrainingDatasetInsights.tsx`、`TrainingDatasetSampleComparison.tsx`、`TrainingDatasetSamplePreview.tsx`、`TrainingCreatePage.tsx`、`TrainingInitializationSource.tsx`、`TrainingRecipeLibrary.tsx`、`TrainingComparisonPage.tsx`、`TrainingComparisonResults.tsx`、`ActiveLearningPage.tsx`、`ActiveLearningCreate.tsx`、`ActiveLearningRound.tsx`、`SampleEvaluationPage.tsx`、`SampleEvaluationGallery.tsx`、`SampleEvaluationCreate.tsx`、`ModelDirectoryPanel.tsx`、`PointCloudQualityPanel.tsx` 及关联 hooks/tests；删除 `TrainingListPagination` 与 `PickerPage`。
- [x] **本 PR 构建的单一变更**：将训练、模型、配方、研究、策略、主动学习、样本评估、模型目录与点云质检域剩余 25 个分页列表接口彻底升级为纯游标分页并补齐 22 个复合索引与 11 个 SQL 函数及更新后的 `spatial_quality_command`（`bo0540`），同步迁移 SDK/CLI/TUI 与全部 28 处前端列表、表格、画廊与向导选择器。
- [x] **可见结果**：训练中心、项目训练数据版本/实验/模型/发布历史/策略触发器、冻结分析样本画廊与类别筛选、配方库、主动学习轮次与反馈、样本评估与误差画廊、模型市场目录及点云质检问题列表全部无分页流畅滚动。
- [x] **单元测试**：后端 12 个主套件与 15/16 个次级套件全绿（`test_training_dataset_analysis` + `test_point_cloud_quality_api` + `test_point_cloud_quality_evaluation` 复验 `46 passed`；排除既有无关 `test_segmentation_online_loop.py`）；`pnpm lint:python`、`pnpm openapi:check` 与全量 OpenAPI 纯游标扫描通过；Python SDK/CLI/TUI 套件 `1,881 passed, 0 failed`（含 `test_openapi_contract.py`）；前端 `tsc --noEmit`、变更文件 `eslint --max-warnings=0`、`lint:css-tokens`、`check-filter-ownership`、`check-page-shell`、`check-async-state-antipatterns`、生产构建 + `check-ui-sdk-routes.mjs` 及全部 PR-10 Vitest 套件通过。
- [x] **实机验证（`agent-browser` + CLI）**：在隔离环境（`yoao_live_pr10` `bo0540` + API `18000` + Vite `13000`）走通 `/training`、`/projects/:id/learning`（`experiments`/`data`/`models`/`automation`）、`/projects/:id/learning/data/:vid?data_view=samples`、`/active-learning`、`/evaluations`、`/model-market`，截图通过 Design Gate 检查且零 `data-list-pagination` / 零页面报错；实跑 `yoao learning training projects`、`training runs --state all`、`models list`、`datasets list` 游标翻页两页无重叠。
- [x] **性能指标**：在 50,000 条样本上对比深页 `OFFSET` 与游标查询：`training_dataset_analyzed_samples` `0.044ms`（`223x`，存储过程稳态 `1.014ms`）、`point_cloud_quality_issues` 3 分支 `UNION ALL` 索引扫描 `0.221ms`（`36x`，存储过程稳态 `3.584ms`）、`training_runs` `0.037ms`（`154x`），全部远低于 `<= 15ms`；`ModelDirectoryPanel` 首屏消除额外 `limit=1` 重复请求；80 条冻结样本加载后虚拟表常驻 DOM 仅 `17` 行（`<= 60`）。
- **验证台账**：[pr10-evidence.md](../evidence/1796614522_paginated-lists-and-filters-optimization/pr10-evidence.md)

### PR-11：清除旧分页残留、新增前后端防回归守卫、SDK 指南与正式文档收口

- [x] **依赖**：`PR-03`、`PR-04`、`PR-10`。
- [x] **允许修改文件**：
  - 删除前端旧分页代码与测试：`apps/web/src/components/ui/ListPagination.tsx`、`ListPagination.test.tsx`、`apps/web/src/hooks/useOffsetListPagination.ts`、`apps/web/src/hooks/useListPageState.ts`；清理 `apps/web/src/components/ui/listStyles.ts` 死 `[data-list-pagination]` 选择器与 `apps/web/src/components/ui/AsyncPaginatedCombobox.tsx` 中废弃的 `showPager`/`onPageChange`/`page`/`pageCount`/`total` 分支（注：`usePageTableHeader.ts` 负责 `EntityDataManagerLens.tsx` 粘性表头偏移，非分页逻辑，予以保留）。
  - 删除 Python SDK 废弃旧页码模型 `yoao.models.Page` 及导出，更新 `packages/python-sdk/src/yoao/AGENT_GUIDE.md` 并完成 `uv build` wheel/sdist 构建校验。
  - 前后端防回归守卫：
    - 前端：新增 `apps/web/scripts/check-no-legacy-pagination.mjs`（集成至 `apps/web/package.json` `lint` 与 `lint:pagination`）禁止重新引入传统页码分页组件/Hook、`data-list-pagination` 与 Lucide `Filter`/`Funnel` 漏斗导入；清空 `apps/web/scripts/check-async-state-antipatterns.mjs` 的 `LEGACY_ALLOWLIST`（0 项豁免）。
    - 后端/OpenAPI：新增 `apps/api/tests/test_openapi_cursor_pagination_contract.py` 断言 `apps/api/openapi.snapshot.json` 零分页 `offset`/`page`/`page_size` 查询参数与零分页 `offset`/`page`/`page_size`/`pages` Schema 字段（仅显式允许 4 处非分页领域字段：`AgentChunkAck.offset`、`Mention.offset`、`StorageMigrationInventoryLimits.page_size`、`StorageMigrationInventoryCounts.pages`）。
  - 文档与变更日志：`CHANGELOG.md`（Unreleased 段显式标注**破坏性变更**及移除清单）、本计划末尾补写 `## Outcome`，并已在同级公共文档仓库 `../YOAO-Docs` 完成同步（提交 `faff830`）。
- [x] **本 PR 构建的单一变更**：彻底清零前后端与 SDK 遗留分页死代码，建立前后端双端静态防回归守卫，完成文档与变更日志收口。
- [x] **可见结果**：代码库不再存在两套分页体系；CI 自动阻断新 PR 误引入 `offset`/`page` 列表接口、传统分页条或旧漏斗图标。
- [x] **单元测试**：全量 `pnpm --filter web lint`、`pnpm --filter web typecheck`、`pnpm --filter web test`、`pnpm --filter web build`、`pnpm --filter web size`、`node apps/web/scripts/check-ui-sdk-routes.mjs`、`pytest apps/api/tests/test_openapi_cursor_pagination_contract.py`、`pnpm lint:python`、`pnpm openapi:check`、`pytest packages/python-sdk/tests/`、Python SDK `uv build` 校验、`git diff --check`。
- [x] **实机验证（`agent-browser`）**：对全站核心列表路径（含携带旧书签 `?page=2&page_size=50` URL）执行冒烟回归，确认零 `data-list-pagination` 节点残留、零 `.lucide-funnel` 图标残留、无控制台报错或未捕获拒绝，且旧书签正常打开并加载首屏。
- [x] **性能指标**：全站生产构建包体满足 `.size-limit.json` 与 `check-ui-sdk-routes.mjs` 冷启动预算，所有 SQL Keyset 大表深页查询均走索引且 `<= 15ms`。
- **验证台账**：[pr11-evidence.md](../evidence/1796614522_paginated-lists-and-filters-optimization/pr11-evidence.md)

---

## Outcome

全部 12 项规划任务（`PR-01` / `PR-02A` / `PR-05` 提前随 `2f94d4a18` 落地，其余 `PR-02B` 至 `PR-11` 顺序完成）均已在本地 `dev` 分支落地并完成端到端自动化与实机验证：

- **已交付提交链**：
  - `2f94d4a18`：通知中心 + 后台任务纯 Keyset 游标化、筛选图标统一 `sliders-horizontal`（`PR-01` / `PR-02A` / `PR-05`）
  - `8f94488d5`：`PR-02B` 共享筛选基元（容器内 `FilterCombobox`、纯图标 `FilterTrigger`）与虚拟预加载范围修复
  - `9eb768c67`：`PR-03` 22 个管理端筛选工具栏统一迁移
  - `a7b9ef209`：`PR-04` 无前缀下拉、侧栏、弹窗与工作台组合框迁移
  - `f68f261b4`：`PR-06` 59 处客户端切片与既有游标列表迁入虚拟无限滚动
  - `bd58b6ee3`：`PR-07A` 身份、工作区与审计域纯游标化 + 索引（`bo0536`）+ SDK/CLI
  - `48c6e0dbe`：`PR-07B` 任务、数据管理、反馈、绩效与预标注域纯游标化 + 索引（`bo0537`）+ SDK/CLI
  - `9d51728b1`：`PR-08` 数据集、目录源、副本与质量域纯游标化 + 索引（`bo0538`）+ SDK/CLI
  - `7cc53886e`：`PR-09` 存储位置、绑定、迁移、原件回收与站点代理域纯游标化 + 索引（`bo0539`）+ SDK/CLI
  - `fba79e107`：`PR-10` 训练、模型、配方、研究、策略、主动学习、样本评估、模型目录与点云质检域纯游标化 + 索引（`bo0540`）+ SDK/CLI/TUI
  - `ffac56003`：`PR-11` 删除遗留分页代码与 `yoao.models.Page`、建立前后端防回归守卫、收口 `AGENT_GUIDE.md` 与 `CHANGELOG.md`
- **关键性能与契约结果**：
  - `apps/api/openapi.snapshot.json` 全量列表接口 `0` 处残留 `offset`/`page`/`page_size`/`pages` 分页参数或响应字段，并由 `apps/api/tests/test_openapi_cursor_pagination_contract.py` 永久锁定。
  - 各域大表（20k–50k 行）深页 `EXPLAIN (ANALYZE, BUFFERS)` 均命中复合/部分索引，核心 SQL 查询耗时 `0.037ms – 0.221ms`、完整 `SECURITY DEFINER` 存储过程稳态耗时 `0.882ms – 5.232ms`（均远低于 `<= 15ms` 门禁）。
  - 前端全站通过 `check-no-legacy-pagination.mjs`、`check-filter-ownership.mjs`、`check-async-state-antipatterns.mjs`（`LEGACY_ALLOWLIST` 归零）、`.size-limit.json` 与 `check-ui-sdk-routes.mjs`。
- **公共文档仓库同步（已完成）**：已在同级文档仓库 `../YOAO-Docs`（`main` 分支提交 `faff830`）同步更新 20 份文档（覆盖 `dev/reference/{design-system,filtering,data-manager-query}.md`、`dev/testing.md`、`user-guide/`、`api/index.md` 与 7 份 `api/guides/*.md`、`sdk/` 6 份指南），完成 `pnpm gen` 与 `pnpm build`（含 `sync-openapi`、`mirror-changelog`、`generate-llms`、图表与片段校验）及全部变更范围检查（`snippets` / `freshness` / `orphan-images` / `test:references` / `diagrams` / `readability --strict` / `check:codegen` / `dead-links` / `tokens` 全绿；`YOAO-Docs` 既有 `.agents/skills/verify/*.md` 的 frontmatter 与导航覆盖告警属仓库既有无关项，未扩大范围改动）。

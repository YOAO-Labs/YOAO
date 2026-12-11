# 统一通知与后台任务入口并重构通知 UI 规划

> 状态：已完成（Slices 1–5 全部落地并通过自动化门禁、50,000 行游标索引基准与隔离环境实机浏览器验收；运行证据见 [run-ledger.md](../evidence/1796613685_unified-notifications-and-jobs-ui/run-ledger.md)）。

## 目标与范围

将侧栏底部的「通知」与「后台任务」两个独立入口合并为单一「通知」入口，在弹层与窄屏抽屉内以「分栏页签（Tabbed）」承载站内通知流、实时 AI 预标注进度与异步任务操作，并依据 `better-ui` 与仓库设计令牌规范重构通知中心界面。

为避免先写临时 `NativeSelect`、手动「加载更多」按钮和 `offset` 查询随后再推倒返工，本规划直接前置吸纳 `docs/plans/1796614522_paginated-lists-and-filters-optimization.md` 中与通知中心直接耦合的 4 项基础改造，使新通知中心首版即按终态落地：

1. **筛选图标统一（原 `1796614522` `PR-01`）**：从 `Icon.tsx` 移除 `Filter` 导入与 `ICON_MAP.filter`，全站 6 处调用迁至 `slidersHorizontal`，同批为 `Icon.tsx` 补齐可选 `absoluteStrokeWidth` 属性。
2. **共享 `FilterCombobox` 基础设施（原 `1796614522` `PR-02` + `PR-04` 通知类型筛选）**：基于 `@ui-sdk/react/combobox`（原生 top-layer）与 `motion-overlays.css` 动效构建容器内前缀标签的 `FilterCombobox` 与工作台懒加载包装 `DeferredFilterCombobox`，补齐 `ShellPopover` 嵌套 `outside-press` 防护，修复 3 处既有双标签缺陷，供「通知」页签类型筛选直接复用。
3. **虚拟无限列表与通用 Keyset 游标基础层（原 `1796614522` `PR-05`）**：封装共享 `VirtualListViewport`、`VirtualTableViewport`、`VirtualGridViewport`、`VirtualListFooter`、`useVirtualInfiniteList`（泛化自 `ClassRowViewport.tsx`），以及后端 `apps/api/app/core/cursor.py` 与 Python SDK 公共游标模型。
4. **通知与异步任务双域纯游标化（原 `1796614522` `PR-07B` 子集）**：将 `GET /api/v1/notifications`（修复 `0324`/`0371` 缺失 `id` 稳定次序键）与 `GET /api/v1/async-jobs` 破坏性移除 `offset` 切纯游标协议，同步升级 `apps/notifications`、`apps/jobs` 域契约与 PostgreSQL `SECURITY DEFINER` 函数、补齐复合索引、更新 Python SDK/CLI/TUI、重生成 OpenAPI 快照与前端类型，并同步切换仅剩的 2 处 `asyncJobsApi.list` 前端调用点（`AIPreAnnotateJobsPage.tsx` 与 `useWorkbenchAiRequest.ts`）。

### 明确不做的范围（Non-goals）

- 不迁入 `docs/plans/1796614522_paginated-lists-and-filters-optimization.md` 其余 80+ 管理页面与 100+ 非通知/非异步任务接口的迁移（仍由 `1796614522` 复用本规划落地的基础层继续推进）。
- 不将 2 项互斥主视图切换（通知「全部 / 未读」、后台任务「全部 / 进行中」）改为下拉框，继续保留 `SegmentedControl`。
- 不替换 `sonner` 全局 Toast 体系，不改动 `useNotificationSocket` 的 WebSocket 重连与告警去重机制。
- 不重做 `AsyncJobDetailModal` 的内部业务表单，仅对齐其状态徽章语义函数并复用单一懒加载宿主。
- 不为冷启动登录页 `/login`、标注工作台 `/workbench` 与 3D 工作台 `/workbench-3d` 引入新的常驻静态 `@ui-sdk` 或 `motion` 依赖。
- 不自行指定应用或 Python SDK 版本号；破坏性游标变更记入 `CHANGELOG.md` Unreleased 段，由维护者在发版流程决定版本。

---

## 现状 `/better-ui` 与界面审计

基于源码核查（`NotificationsPopover.tsx`、`JobsBell.tsx`、`ShellPopover.tsx`、`RailUtilities.tsx`、`WorkspaceNavigation.tsx`、`Sidebar.tsx`、`NotificationsPopover.helpers.ts`、`Icon.tsx`、`check-filter-ownership.mjs`），当前存在以下缺陷将在本次重构中一并清零：

| 严重度 | 位置                                                      | 现状                                                                                                                                           | 目标修复                                                                                                                                                                                                                               | 原则与用户影响                                                                                |
| ------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| HIGH   | `NotificationsPopover.tsx:321`                            | 删除按钮为 `h-[22px] w-[22px]` 且 `opacity-0 group-hover:opacity-100`，触屏完全不可见且点击区域不足 `24px`                                     | 统一为 `size-7`（`28×28px`），通过 `@media (hover: hover)` 门控悬停显隐，触屏设备常驻可见                                                                                                                                              | `better-ui`（hover 门控）与 WCAG 2.5.8 最小点击目标；触屏用户无法删除通知                     |
| HIGH   | `JobsBell.tsx:255`                                        | 隐藏任务按钮为 `h-[18px] w-[18px]`                                                                                                             | 统一为 `size-7`（`28×28px`）与 `sc-row-reveal-action`                                                                                                                                                                                  | WCAG 2.5.8 最小点击目标；小图标极难命中                                                       |
| HIGH   | `NotificationsPopover.tsx:702-720`                        | 8 个筛选类型硬塞入 `SegmentedControl` 并用 `grid-cols-3 sm:grid-cols-6` 折成 2 行不对称药丸网格                                                | 改为单行 `30px`（`--sc-ctrl-h-sm`）工具栏：左侧 `全部 \| 未读` 2 项 `SegmentedControl`，右侧共享 `FilterCombobox`（单行容器内前缀 `类型：全部`，支持键入筛选与一键清空）                                                               | `better-layout`、`better-ui` 与筛选规范统一；消除胶囊换行、滑动指示器错位和 `@media` 断点误用 |
| MEDIUM | `NotificationsPopover.tsx:723,751`                        | 滚动容器带 `sticky top-0` 时间分组头，但缺少 `scroll-padding-block-start`                                                                      | 通知列表视口增加 `scroll-pt-8`（`32px`）与 `overscroll-contain`                                                                                                                                                                        | `better-ui`（滚动隔离）与 WCAG 2.4.11；键盘反向 Tab 时聚焦项会被吸顶分组头遮挡                |
| MEDIUM | `NotificationsPopover.tsx:262-285`                        | 未读行用 `bg-selected` 但无行悬停反馈；未读圆点用物理 `-right-0.5` 与 `border-popover` 叠在图标框边缘产生光晕断层                              | 改用行级 `hover:bg-accent`，未读圆点移至行尾时间旁并配合标题字重区分，全部物理方向属性改逻辑属性（`start`/`end`/`text-start`）                                                                                                         | `better-ui` 与 `better-layout`；消除悬停无反馈、光晕脏边和 RTL 镜像错位                       |
| MEDIUM | `RailUtilities.tsx:103` 与 `NotificationsPopover.tsx:380` | 侧栏未读角标用 `bg-primary`，工作台独立入口用 `bg-status-danger` 且写死 `right-[-3px] top-[-3px]`                                              | 全站统一为 `bg-primary text-primary-foreground` + 表面隔断环 `ring-2` 与逻辑定位 `-end-0.5 -top-0.5`                                                                                                                                   | `better-ui`（同类细节双标准）与产品主题色合同（普通计数走主墨色，不占用错误红）               |
| MEDIUM | `ShellPopover.tsx:50` 与 `JobsBell.tsx:241,551`           | 弹层使用单层 `border-border shadow-lg`；`NotificationsPopover` 用 `px-3.5`，`JobsBell` 混用 `p-1`/`px-2.5`/`px-3` 产生 4 条错位左边界          | 弹层升级为 `rounded-lg border-transparent surface-shadow-popover`（亮/暗双主题分层阴影环 + 高对比度透明边框）；内部全部对齐单一 `px-(--sc-pad-panel)`（`16px`）边缘                                                                    | `better-ui`（阴影表层级与同心圆角）与 `better-layout`（共享对齐边）                           |
| MEDIUM | `JobsBell.tsx:197-212,244-314`                            | 自建 `StatusPill` 对中文加 `uppercase`，`running` 与 `completed` 共用绿色无法区分；任务标题用 `text-xs`；详情/取消/下载 3 个按钮纵向阶梯堆叠   | 复用共享 `Badge`（`running` 用 `accent` 天蓝 + 脉动点，`completed` 用 `success` 绿）；任务标题升为 `text-sm font-medium`；操作收进单行 `h-(--sc-ctrl-h-xs)` 紧凑操作条                                                                 | `better-ui`、`better-typography` 与组件复用原则；大幅降低单条任务视觉噪音                     |
| MEDIUM | `Icon.tsx:36,265` 与 `WorkspaceNavigation.tsx:139`        | 12px/14px 图标未锁定描边导致渲染偏细；全站 6 处仍用漏斗 `filter` 图标；抽屉返回箭头 `chevLeft` 未处理 RTL 镜像                                 | 删除 `ICON_MAP.filter` 全站迁至 `slidersHorizontal`；为 `Icon` 增加可选 `absoluteStrokeWidth`；方向箭头补齐 `rtl:-scale-x-100`                                                                                                         | `better-ui/icons.md` 与全站筛选图标统一；避免小尺寸发虚与 RTL 方向错误                        |
| LOW    | `NotificationsPopover.tsx:287-309` 与 `JobsBell.tsx:274`  | 业务 ID 未用 `font-mono` 且与长动词同行易折行；摘要单行截断无 `title` 回看且带英文双引号；时间格式不统一；空态/加载态未复用 `Empty`/`Skeleton` | 业务 ID 用 `font-mono whitespace-nowrap` 徽标与 `title` 共居第 2 行（已在 `/variant` 实机验证防折行）；摘要改为 `line-clamp-2` + `title` 回看并去引号；统一 `<time dateTime title>` 相对时间；加载态用骨架行、空态用 `shadcn/ui/empty` | `better-typography`、`AGENTS.md` 与 `better-layout`；信息扫描效率与窄屏防断行提升             |

> 审计说明：上述全部缺陷已在 Slices 1–5 中清零，并在独立隔离环境完成亮/暗双主题、375px/320px 窄屏抽屉、工作台独立入口、键盘焦点与减动效实机验收（详见 [run-ledger.md](../evidence/1796613685_unified-notifications-and-jobs-ui/run-ledger.md)）。

---

## 已锁定的设计方案与架构契约

### 1. 选定方案：分栏页签（`Tabbed`）

经 `/variant` 在真实主壳层与亮/暗双主题实机对比 `Tabbed`、`Pinned`、`Split` 三套结构方案后，操作者已确认采用 **分栏页签（`Tabbed`）**：

- **入口合一与双状态角标**：
  - 侧栏工具区收窄为 2 项：`RailUtility = "notifications" | "account"`，`WorkspaceNavigation` 移除 `<JobsBell />`、`jobs` 插槽与 `PAGE_TITLE.jobs`，`Sidebar.tsx` 工具组 `aria-label` 更新为 `"通知与账户"`。
  - 单一铃铛承载两项物理不碰撞的状态指示：右上角（`-top-0.5 -end-0.5`）为主墨色未读计数（`bg-primary text-primary-foreground`，`1..99+`，`tabular-nums`，表面隔断环 `ring-2`）；右下角（`bottom-1 end-1`）为后台任务运行活跃点（`size-2 rounded-full bg-status-positive`，`motion-safe:animate-pulse`）。
  - 无障碍命名：无活跃任务时保持 `"通知，N 条未读"` / `"通知，未读数暂不可用"`；存在活跃任务时追加 `"，有后台任务进行中"`。
- **弹层与窄屏抽屉结构**：
  - 弹层尺寸 `w-[min(440px,var(--available-width))] h-[min(540px,var(--available-height))]`，表面采用 `rounded-lg border-transparent surface-shadow-popover bg-popover`，内部全部对齐 `px-(--sc-pad-panel)`（`16px`）。窄屏抽屉（`< 1024px`）复用同一主体并隐藏重复弹层标题行，将「通知偏好设置」齿轮按钮置于页签行尾。
  - 顶层 `Tabs`（`shadcn/ui/tabs` + `sc-tabs-indicator` 弹簧滑条）：
    - **「通知」页签**：显示未读数中性徽标；单行 `30px`（`--sc-ctrl-h-sm`）工具栏左侧为 `全部 | 未读` `SegmentedControl`（接入后端 `unread_only` 参数），右侧为共享 `FilterCombobox`（`size="sm"`，前缀 `类型：`，覆盖全部 8 类 `target_type` 并支持键入过滤与一键清空）；标题栏右侧按需展示 `全部已读`、`清空已读` 与 `通知偏好设置`（直达 `settingsSectionPath("notifications")`）。列表接入 `VirtualListViewport` + `useVirtualInfiniteList`（保留吸顶日期分组头 `今天 / 本周 / 更早`、`scroll-pt-8` 与 `overscroll-contain`，无手动「加载更多」按钮）。单行布局采用 `/variant` 验证版：第 1 行「执行者 + 动作 + 右侧相对时间 + 未读圆点」，第 2 行「`font-mono whitespace-nowrap` 业务 ID + 对象标题」，第 3 行「最多 2 行摘要 + `title` 回看」，右侧 `28×28px` 复制错误与删除按钮。
    - **「后台任务」页签**：存在运行中任务时显示绿底脉动点与实时计数徽标；单行 `30px` 工具栏左侧为 `全部 | 进行中` `SegmentedControl`，右侧按需展示 `清空已结束`；列表顶部条件渲染 `AI 预标注进行中`（紫色 `sparkles` + GPU `scaleX` 进度条 + RTL 镜像箭头直达 `/ai-pre?project_id=...`），下方以 `VirtualListViewport` + `useVirtualInfiniteList` 渲染异步任务行（共享 `Badge` 区分 `running` 天蓝与 `completed` 绿，仅活跃任务展示 `h-1` 合成层进度条，单行 `h-(--sc-ctrl-h-xs)` 紧凑操作条承载 `下载` / `查看详情` / `取消`，终态行右侧 `28×28px` 隐藏按钮）。
  - 单一懒加载 `AsyncJobDetailModal` 宿主提升至 `NotificationsPopover.tsx` 并透传 `navigate={go}`，工作台内同样尊重 `GuardedNavigate`。

### 2. 前置基础层契约（迁自 `1796614522`）

- **筛选图标与 `Icon.tsx`**：删除 `Filter` 导入与 `ICON_MAP.filter`，全站 6 处 `<Icon name="filter" />` 改为 `<Icon name="slidersHorizontal" />`，同步新增可选 `absoluteStrokeWidth?: boolean` 供小尺寸图标按字重锁定描边。
- **共享 `FilterCombobox`（`@ui-sdk/react/combobox` + Animate UI Path C）**：
  - 遵守 `eslint.config.js` 禁止 `@animate-ui/react/primitives/base-ui/*`、`AppMotionProvider.tsx` `<LazyMotion strict>` 与 `.size-limit.json`（`vendor-motion <= 160 KB`）约束。
  - 在 `motion-overlays.css` 的 `.sc-menu-surface` 补齐 `[data-slot="combobox-content"]`；支持 `mode="single" | "multiple" | "async"`、`size="sm" | "md"`、容器内前置标签与行内清空 `×`。
  - 工作台内经 `DeferredFilterCombobox` 仅在首次交互时按需加载 `@ui-sdk/react/combobox`，确保 `check-ui-sdk-routes.mjs` 在 `/login`、`/workbench`、`/workbench-3d` 零静态违规。
  - **嵌套弹层防误关契约**：`@ui-sdk/react/combobox` 走浏览器原生 top-layer（天然绘制于 `z-notification: 201` 之上），在 `ShellPopover.tsx` 与 `FilterCombobox.test.tsx` 验证并锁定：嵌套在 `modal={false}` `ShellPopover` 内展开并点击选项时，绝不触发外层 `outside-press` 关闭。
- **虚拟无限列表与后端 Keyset 游标基础层**：
  - `VirtualListViewport` / `VirtualTableViewport` / `VirtualGridViewport` / `VirtualListFooter` / `useVirtualInfiniteList`：超过阈值（默认 16 项）启用 `@tanstack/react-virtual` 动态行高测量、`rangeExtractor` 锚点保活与 `useElementStyle`，距离已加载末尾 1 至 2 屏静默预加载下一页（短首屏由 `IntersectionObserver` 哨兵兜底），单飞去重且单页失败保留已加载数据并提供行内重试；轮询列表（`useBackgroundJobsFeed`）采用首页刷新或受限页数刷新，不重置滚动位置也不随已滚页数放大请求数。
  - 后端 `apps/api/app/core/cursor.py`：URL-safe Base64 JSON 编码，强制携带排序指纹与末条唯一键 `id`（篡改或排序错配返回 `422`）；`keyset_after(...)` 与 `slice_cursor_page(rows, limit, encode)`（查 `limit + 1` 返回 `items`、`next_cursor`、`has_more`）；`include_total: bool | None = None` 默认仅 `cursor is None` 首页计算 `total`，深页跳过 `COUNT(*)` 返回 `None`。
- **通知与异步任务纯游标升级与安全不变量**：
  - `GET /api/v1/notifications`：移除 `offset`，改为 `cursor` + `limit` + `include_total`；修复 `0324_notifications_inbox_query.sql` / `0371_notifications_main_integration.sql` 与 `apps/notifications/src/yoao_notifications/inbox_query_*` 中仅按 `created_at DESC` 排序缺少 `id DESC` 次序键的缺陷，新增 `(user_id, created_at DESC, id DESC)` 及未读部分复合索引；保留响应 `unread` 计数字段与 `include_migration_inventory` 作用域过滤。
  - `GET /api/v1/async-jobs`：移除 `offset`，改为 `cursor` + `limit` + `include_total`；同步更新 `apps/jobs/src/yoao_jobs/async_job_list_query_*`、`0326_jobs_list_query.sql` / `0517_jobs_list_platform_storage.sql`（已有 `ORDER BY job.created_at DESC, job.id DESC`）、`apps/api/app/application/async_job_read.py` 与 `apps/api/app/schemas/async_job.py`，新增覆盖 `(created_at DESC, id DESC)` 与 `(user_id, created_at DESC, id DESC)` 等复合索引；同步更新 Python SDK（`notifications.py`、`notification_models.py`、`client.py`、`models.py`、`cli/notifications.py`、`cli/jobs.py`、`tui/app.py`）、OpenAPI 快照、前端生成类型，以及其余 2 处前端调用点（`AIPreAnnotateJobsPage.tsx` 迁入虚拟无限滚动、`useWorkbenchAiRequest.ts` 改为游标翻页查找）。
  - **完整保留 `JobsBell` 安全与并发不变量**（集中封装至 `useBackgroundJobsFeed.ts`）：`ownerKey = ${userId}:${token}:${role}:${revision}` 切号/降权/token 轮换立即 `AbortSignal` 中止在途请求并清空旧行、关闭 `AsyncJobDetailModal`、忽略迟到取消响应、重建或断开 `/ws/prediction-jobs`；401/403 粘性 `permissionDenied` 围栏不因后续网络错误恢复私密行；保留 `wb:jobsbell:filter:${userId}` 与 `wb:jobsbell:dismissed:${userId}` 键名及滑窗清理；跨页按 `job.id` 去重。

### 3. 默认行为约定（除非操作者另行指定）

1. **默认打开页签**：固定默认打开「通知」页签，同时「后台任务」页签以绿色脉动点与活跃计数徽标提示运行中任务，不因后台任务存在而静默劫持默认页签。
2. **工作台顶栏铃铛轮询策略**：管理端侧栏/抽屉保持 5 秒后台轮询与 `/ws/prediction-jobs` 驱动右下角活跃点；工作台独立顶栏（`surface === "standalone"`）关闭态保持零闲置轮询，点击打开弹层后按需拉取后台任务。
3. **未读角标颜色**：侧栏与工作台全站统一使用产品主墨色 `bg-primary text-primary-foreground`（符合既有产品配色合同，消除工作台红点双标准）。

---

## 实施切片与依赖图

```mermaid
flowchart LR
  S1["Slice 1: 筛选图标统一 + 样式令牌与呈现底座\n(合并原 PR-01)"]
  S2["Slice 2: 共享 FilterCombobox 基础设施\n(迁入原 PR-02)"]
  S3["Slice 3: 虚拟无限列表与 Keyset 游标底座\n(迁入原 PR-05)"]
  S4["Slice 4: 通知与异步任务纯游标 + 索引 + SDK/CLI/TUI\n(迁入原 PR-07B 子集)"]
  S5["Slice 5: 统一通知中心（分栏页签）UI、测试与验收"]

  S1 --> S2
  S3 --> S4
  S1 --> S5
  S2 --> S5
  S4 --> S5
```

### Slice 1：筛选图标统一、弹层样式令牌与共享状态呈现（合并原 `1796614522` `PR-01`）

- [x] **依赖**：无（直接从主干切出，可与 Slice 3 并行）。
- [x] **允许修改文件**：
  - `apps/web/src/components/ui/Icon.tsx`（删除 `Filter` 导入与 `ICON_MAP.filter`，新增可选 `absoluteStrokeWidth?: boolean`）
  - `apps/web/src/components/filters/FilterTrigger.tsx`、`FilterControls.tsx`、`apps/web/src/pages/Projects/ProjectDataManagerPage.tsx`、`apps/web/src/pages/ModelMarket/CapabilityCatalogPanel.tsx`（全站 6 处 `name="filter"` 改为 `name="slidersHorizontal"`）
  - `apps/web/src/components/filters/FilterTrigger.test.tsx`、`FilterControls.test.tsx`、`apps/web/src/pages/Projects/data-manager/DataManagerFilterBar.test.tsx`
  - `apps/web/src/styles/shadcn.css`（新增 `--sc-shadow-popover` 亮/暗双主题分层阴影环、`.surface-shadow-popover` 与 `@media (hover: hover)` 门控的 `.sc-row-reveal-action`）
  - `apps/web/src/components/jobs/asyncJobPresentation.ts`、`AsyncJobDetailModal.tsx`（抽离并共用 `jobStatusBadgeVariant(status)`）
  - `apps/web/src/components/shell/NotificationsPopover.helpers.ts`（统一导出 `relativeTime` 与 `formatFullDateTime`）
- [x] **验收**：
  - `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`、上述 3 组过滤图标测试与 `NotificationsPopover.test.tsx` 全部通过。
  - `rg -n "name=[\"']filter[\"']|lucide-funnel|from \"lucide-react\".*\bFilter\b" apps/web/src` 返回 0 匹配。
  - `pnpm --filter web build && pnpm --filter web size`：`index-*.js` 增量 `<= 0 KB`。

### Slice 2：共享 `FilterCombobox` 基础设施与重复标签修复（迁入原 `1796614522` `PR-02`）

- [x] **依赖**：Slice 1。
- [x] **允许修改文件**：
  - `apps/web/src/styles/motion-overlays.css`（补齐 `[data-slot="combobox-content"]` 动效与减动效保护）
  - `apps/web/src/components/filters/FilterCombobox.tsx`、`FilterCombobox.test.tsx`（新增）
  - `apps/web/src/components/filters/DeferredFilterCombobox.tsx`（新增，工作台懒加载边界）
  - `apps/web/src/components/motion/AppMotionProvider.tsx`、`MotionRuntimeContext.tsx`（按需补多选标签回流）
  - `apps/web/src/components/shell/ShellPopover.tsx`（确保嵌套 `FilterCombobox` 展开选值不误触外层 `outside-press` 关闭）
  - `apps/web/src/components/ui/AsyncPaginatedCombobox.tsx`、`AsyncPaginatedCombobox.test.tsx`
  - `apps/web/src/pages/Audit/AuditPage.tsx`、`apps/web/src/components/storage/SiteAgentsPanel.tsx`、`apps/web/src/pages/Training/TrainingRecipeLibrary.tsx`（删除 3 处多余外置 `<span>` 重复标签）
  - `apps/web/scripts/check-filter-ownership.mjs`（识别 `FilterCombobox`）
- [x] **验收**：
  - `FilterCombobox.test.tsx` 覆盖键盘上下键/Enter/Escape、中文 IME `composing`、单选/多选/异步搜索与清空、**嵌套在 `ShellPopover` 内选值不误关外层**、无障碍名称、`prefers-reduced-motion`。
  - `pnpm --filter web lint`、`lint:css-tokens`、`lint:filters`、`typecheck` 通过。
  - `pnpm --filter web build && pnpm --filter web size` 与 `node apps/web/scripts/check-ui-sdk-routes.mjs`：`/login` SDK 字节 `= 0`、`/workbench` 与 `/workbench-3d` 静态新增 `@ui-sdk/react/combobox` `= 0`、`vendor-motion <= 160 KB`。

### Slice 3：虚拟无限列表前端底座与后端通用 Keyset 游标编解码器（迁入原 `1796614522` `PR-05`）

- [x] **依赖**：无（直接从主干切出，可与 Slice 1 并行）。
- [x] **允许修改文件**：
  - 前端：`apps/web/src/components/ui/VirtualListViewport.tsx`、`VirtualTableViewport.tsx`、`VirtualGridViewport.tsx`、`VirtualListFooter.tsx`、`apps/web/src/hooks/useVirtualInfiniteList.ts` 及对应 `*.test.tsx`；重构 `apps/web/src/pages/Projects/sections/ClassRowViewport.tsx` 复用共享视口内核。
  - 后端：`apps/api/app/core/cursor.py`、`apps/api/tests/test_cursor_codec.py`。
  - Python SDK：`packages/python-sdk/src/yoao/models.py`（梳理通用游标分页基类/工具，供 Slice 4 与 `1796614522` 后续域 PR 复用）。
- [x] **验收**：
  - 前端 `Virtual*Viewport`、`useVirtualInfiniteList`、`ClassRowViewport` 单测通过，验证 10,000 条样本下 `800px` 容器常驻行 DOM `<= 40` 个、首帧渲染 `<= 50ms`。
  - 后端 `pytest apps/api/tests/test_cursor_codec.py` 覆盖多列升降序、`NULLS LAST`、时间戳精度、UUID/int 主键、指纹错配 `422`、非法 Base64 `422`、并发插入不重不漏、`include_total` 首页与深页行为。

### Slice 4：通知与异步任务纯游标升级、索引与 SDK/CLI/TUI 同步（迁入原 `1796614522` `PR-07B` 子集）

- [x] **依赖**：Slice 3。
- [x] **允许修改文件**：
  - 后端与域包（破坏性移除 `offset`，统一纯游标 `cursor` + `limit` + `include_total`）：
    - `apps/notifications/src/yoao_notifications/`（`inbox_query_contract.py`、`inbox_query_postgres.py`、`inbox_query.schema.json`、`sql/`）及测试
    - `apps/jobs/src/yoao_jobs/`（`async_job_list_query_contract.py`、`async_job_list_query.schema.json`、`sql/`）及测试
    - `apps/api/alembic/sql/`（`0324_notifications_inbox_query.sql`、`0371_notifications_main_integration.sql`、`notifications.contracts.json`、`0326_jobs_list_query.sql`、`0517_jobs_list_platform_storage.sql`、`jobs.contracts.json`）及新 Alembic 迁移（补 `notifications` `id` 次序键与 `(user_id, created_at DESC, id DESC)` / 未读部分复合索引，补 `async_jobs` 复合索引）
    - `apps/api/app/api/v1/notifications.py`、`apps/api/app/services/notification.py`、`apps/api/app/api/v1/async_jobs.py`、`apps/api/app/application/async_job_read.py`、`apps/api/app/schemas/async_job.py` 及对应 pytest
  - 契约与 Python SDK / CLI / TUI：
    - `apps/api/openapi.snapshot.json`、`apps/web/src/api/generated/*`
    - `packages/python-sdk/src/yoao/`（`notifications.py`、`notification_models.py`、`client.py`、`models.py`、`cli/notifications.py`、`cli/jobs.py`、`tui/app.py`、`_operation_catalog.generated.json`、`api-coverage.toml`）及对应测试
  - 前端数据层与非铃铛调用点：
    - `apps/web/src/api/notifications.ts`、`apps/web/src/api/asyncJobs.ts`
    - `apps/web/src/hooks/useNotifications.ts`（切换纯游标 + 支持 `unreadOnly`）
    - `apps/web/src/components/shell/useBackgroundJobsFeed.ts`（新建，封装纯游标无限查询、首屏/受限轮询、`ownerKey` 隔离、`AbortSignal`、401/403 粘性围栏、本地筛选/隐藏持久化、取消与实时预标注聚合）
    - `apps/web/src/pages/AIPreAnnotate/AIPreAnnotateJobsPage.tsx`（同 PR 迁入纯游标 + 虚拟无限滚动）与 `apps/web/src/pages/Workbench/state/useWorkbenchAiRequest.ts`（改为游标迭代查找，清零全仓 `asyncJobsApi.list` 的 `offset` 调用）
- [x] **验收**：
  - `apps/notifications`、`apps/jobs`、`apps/api` 受影响 pytest、`pytest packages/python-sdk/tests/test_openapi_contract.py` 与 `notifications`/`jobs` SDK/CLI/TUI 测试全部通过。
  - 前端 `useNotifications`、`useBackgroundJobsFeed`、`AIPreAnnotateJobsPage`、`useWorkbenchAiRequest` 单测、`typecheck`、`lint` 通过。
  - 在独立测试库（50,000 条 `notifications` / `async_jobs` 样本）用 `EXPLAIN (ANALYZE, BUFFERS)` 对比主干 `OFFSET 40000` 基线与新游标深页查询，验证走复合索引扫描且耗时 `<= 15ms`。

### Slice 5：统一通知中心（分栏页签）UI 重构、删除 `JobsBell`、实机验收与文档收口

- [x] **依赖**：Slice 1、Slice 2、Slice 4。
- [x] **允许修改文件**：
  - `apps/web/src/components/shell/ShellPopover.tsx`（应用 `rounded-lg border-transparent surface-shadow-popover`、`w-[min(440px,var(--available-width))] h-[min(540px,var(--available-height))]`，收窄 `id` 为 `"notifications"`）
  - `apps/web/src/components/shell/RailUtilities.tsx`（收窄 `RailUtility = "notifications" | "account"`，双状态角标槽位与 `sc-press`）
  - `apps/web/src/components/shell/NotificationInboxTab.tsx`（新建：「通知」页签，`全部 | 未读` `SegmentedControl` + `FilterCombobox` 类型筛选 + `VirtualListViewport` 吸顶时间分组 + 重构后 `NotifRow` + 骨架与 `Empty`）
  - `apps/web/src/components/shell/BackgroundJobsTab.tsx`（新建：「后台任务」页签，`全部 | 进行中` `SegmentedControl` + `清空已结束` + `ActivePreannotationJobs` + `VirtualListViewport` 重构后 `JobItemRow` + 骨架与 `Empty`）
  - `apps/web/src/components/shell/NotificationsPopover.tsx`（统一触发器、弹层标题行与 `通知偏好设置` 快捷跳转、顶层 `Tabs`、单一懒加载 `AsyncJobDetailModal` 透传 `navigate={go}`、保留 `NotificationTarget` 弹窗）
  - `apps/web/src/components/shell/WorkspaceNavigation.tsx`、`Sidebar.tsx`（移除 `JobsBell` 与 `jobs` 插槽，更新工具组标签为 `"通知与账户"`，补齐抽屉返回图标 `rtl:-scale-x-100`）
  - 删除 `apps/web/src/components/shell/JobsBell.tsx`
  - 更新 `apps/web/scripts/check-filter-ownership.mjs`（第 29–30 行迁至 `NotificationInboxTab.tsx` 与 `BackgroundJobsTab.tsx`）
  - 测试迁移与更新：将 `JobsBell.test.tsx` 完整迁移为 `NotificationsPopover.jobs.test.tsx`（保留全部 20+ 条安全/降权/403 围栏/隐藏/取消/导出/预标注用例），更新 `ShellPopover.test.tsx`、`NotificationsPopover.navigation.test.tsx`、`NotificationsPopover.test.tsx`、`TopBar.test.tsx`、`apps/web/src/pages/Workbench/shell/Topbar.test.tsx`，核验 E2E 用例（`workbench-discussion.spec.ts`、`review-approve-loop.spec.ts`、`layout/workbench-topbar.spec.ts`）合约不变。
  - 文档与变更日志：`CHANGELOG.md`（Unreleased 段记录统一通知入口与通知/异步任务纯游标破坏性变更）、同步 `YOAO-Labs/YOAO-Docs` 受影响的用户指南、API 契约与设计系统文档，并在本计划末尾追加 `## Outcome` 及运行台账 `docs/plans/evidence/1796613685_unified-notifications-and-jobs-ui/run-ledger.md`。
- [x] **验收**：
  - 静态与单测：`pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`、`pnpm --filter web lint:filters`、`node apps/web/scripts/check-ui-sdk-routes.mjs`、`pnpm --filter web size`、全部受影响 Vitest 与 `git diff --check` 通过；全仓确认无残留 `JobsBell` 导入或 `/__variant` 预览代码。
  - 实机验收（独立命名 `agent-browser` 会话）：
    - 亮/暗双主题检查：桌面侧栏（`1440×900`）、窄屏抽屉（`375×812` 与 `320×700`）、`200%` 缩放与工作台顶栏（`[data-density="workbench"]`）。
    - 核心交互走通：铃铛双角标并存、两页签切换与弹簧滑条、`全部 / 未读` 服务端切换、在弹层内展开并选中 `FilterCombobox`（确认位于顶层且不误关通知弹层）、滚到底自动游标续载（确认无手动「加载更多」按钮且不重置滚动）、通知行悬停/点击/删除/复制错误、任务行进度/详情/取消/下载/隐藏/清空已结束、`通知偏好设置` 跳转。
    - 无障碍与设计门禁：纯键盘 Tab / 方向键 / Escape 焦点归位、吸顶分组头 `scroll-pt-8` 不遮挡焦点、触屏仿真下 `28×28px` 删除/隐藏按钮可见、减动效（`prefers-reduced-motion: reduce`）、零嵌套卡片与控制台 0 报错。

---

## Outcome

- Landed commits: Implemented across Slices 1–5 on `dev` (companion docs landed in `YOAO-Labs/YOAO-Docs@9515034`)
- Release milestone: Not yet determined
- Run ledger: `docs/plans/evidence/1796613685_unified-notifications-and-jobs-ui/run-ledger.md`
- User documentation: `YOAO-Labs/YOAO-Docs:user-guide/reference/notifications.md`, `YOAO-Labs/YOAO-Docs:api/guides/async-jobs.md`, `YOAO-Labs/YOAO-Docs:sdk/workflows.md`
- Developer documentation: `YOAO-Labs/YOAO-Docs:dev/reference/design-system.md`, `YOAO-Labs/YOAO-Docs:dev/reference/filtering.md`, `YOAO-Labs/YOAO-Docs:dev/concepts/audit-and-notifications.md`, `YOAO-Labs/YOAO-Docs:dev/concepts/prediction-pipeline.md`, `YOAO-Labs/YOAO-Docs:maintainers/image-checklist.md`
- ADR: None warranted (reuses existing module SQL boundary and UI token architecture)
- CHANGELOG: Unreleased `Changed` entries added in `CHANGELOG.md`
- Remaining work: Continue remaining non-notification/non-job pages under `1796614522_paginated-lists-and-filters-optimization.md` reusing the shared `FilterCombobox`, `Virtual*Viewport`, and `app/core/cursor.py` foundation landed here.

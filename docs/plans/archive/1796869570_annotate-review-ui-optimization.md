# 质检审核与标注工作 UI 优化规划

状态：四阶段实现与本地验收已完成。三条原生审核 E2E 和此前失败的工作台布局用例均已通过。未指定发布里程碑。

## 范围与目标

覆盖标注员与质检员日常最高频的四块前端界面，遵循 `better-ui` 视觉抛光标准、仓库语义令牌规范（`apps/web/src/styles/shadcn.css`）与 `CLAUDE.md` UI 布局/表面规则：

1. **双栏批次队列页**：`/annotate`（`AnnotatePage`、`AnnotateSidebar`、`BatchCardGrid`）、`/review`（`ReviewPage`、`ReviewSidebar`、`ReviewBatchCardGrid`）及共享模块 `apps/web/src/pages/shared/BatchQueue.tsx`、`BatchCardGrid.module.css`、`BatchQueueSidebar.module.css`、`Thumbnail.tsx`。
2. **画布审核/标注壳层**：`Workbench` 顶栏 `Topbar.tsx`、`ReviewerMiniPanel.tsx`、`ReviewClaimNotice.tsx`、`WorkbenchBanners.tsx`、`TaskQueuePanel.tsx`、`QueueRow.tsx`、`StatusBar.tsx`。
3. **质检退回弹窗流**：`rejectReasonDialog.ts`、`ActiveDecisionDialog.tsx`、`alert-dialog.tsx`。
4. **员工工作台入口页**：`AnnotatorDashboard.tsx`、`ReviewerDashboard.tsx`、`MyBatchesCard.tsx`。

不改后端 API 契约（若 Phase 2 的列表搜索/筛选或标注摘要需要额外字段，先确认现有列表参数能力，必要时另行评估接口扩展）。

---

## `better-ui` 与设计系统审计基线

### 1. 表面、层级与语义令牌

| Severity   | Location                                                                                                                                                           | Before                                                                                                                                               | After                                                                                                                                             | Why                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **HIGH**   | `apps/web/src/pages/Review/ReviewerMiniPanel.tsx:18-48`, `apps/web/src/pages/Workbench/shell/Topbar.tsx:453`                                                       | 顶栏内嵌 2 行高 `grid-cols-3 border-b bg-card px-3 py-2.5`，数字使用 `.mono`                                                                         | 改为单行 `inline-flex h-7 items-center gap-2.5 rounded-md border border-border bg-muted/40 px-2.5 text-xs font-sans tabular-nums`，标签与数值同行 | 审核模式下撑高单行顶栏（44px→64px+）、出现悬空底边框，且违反统计数字用 `font-sans tabular-nums` 规范 |
| **MEDIUM** | `apps/web/src/pages/Workbench/components/QueueRow.tsx:23`                                                                                                          | 选中态仅用 `ring-1 ring-inset ring-strong/50`（纯 `box-shadow`）无 `border`                                                                          | 补 `border border-transparent`                                                                                                                    | forced-colors 模式会移除所有 `box-shadow`，无透明边框将丢失选中边界                                  |
| **MEDIUM** | `apps/web/src/pages/shared/BatchCardGrid.module.css:7-49`                                                                                                          | `.card` 无 `-webkit-tap-highlight-color: transparent`、无按压反馈，且 L7-31 残留未使用样式 `.projectSection`/`.projectHeader`/`.projectName`/`.grid` | 对齐交互卡片按压与悬停反馈并屏蔽 tap-highlight；删除 25 行死 CSS                                                                                  | 交互卡片反馈分裂，触屏下存在默认灰闪                                                                 |
| **MEDIUM** | `apps/web/src/pages/Workbench/shell/WorkbenchBanners.tsx:94`, `Topbar.tsx:455-456`, `StatusBar.tsx:284-285,331`, `TaskQueuePanel.tsx:388`, `MyBatchesCard.tsx:394` | 硬编码色板类（`violet-*`、`rose-*`、`amber-*`）                                                                                                      | 统一替换为 `--sc-status-*` 语义类                                                                                                                 | 违反语义令牌规范，亮/暗主题下同类状态配色不统一                                                      |
| **MEDIUM** | `apps/web/src/pages/Review/ReviewClaimNotice.tsx:13-15`                                                                                                            | 容器 `text-xs`，有 `retry` 时文案变为 `text-sm`                                                                                                      | 统一为 `text-sm`（与 `WorkbenchBanners.tsx:6` 一致）                                                                                              | 同一提示条有无按钮时字号跳变                                                                         |
| **LOW**    | `apps/web/src/pages/Annotate/AnnotatePage.tsx:288` vs `MyBatchesCard.tsx:394` vs `WorkbenchBanners.tsx:138`                                                        | 驳回反馈条在三处出现三种视觉写法                                                                                                                     | 收敛为统一语义样式 `border-s-2 border-status-danger bg-status-danger-soft px-3 py-2`                                                              | 同类语义组件存在多套实现                                                                             |

### 2. 同心圆角与视觉对齐

| Severity   | Location                                                                                       | Before                                                                                                                                     | After                                                                                                           | Why                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **MEDIUM** | `apps/web/src/pages/shared/BatchCardGrid.module.css:36-38,51-55` + `Thumbnail.module.css:8`    | 卡片 `padding: 12px` + `border-radius: var(--radius-md)`（8px），内部封面 `border-radius: var(--radius-sm)`（6px），且 `.cover` 为细长竖条 | 卡片改为 `rounded-xl`（14px）+ `p-2`（8px）+ 封面 `rounded-sm`（6px）满足 `14 = 6 + 8`；封面改为 `4:3` 固定比例 | 违反 `outerRadius = innerRadius + padding`；细长竖条严重裁切横屏标注图 |
| **MEDIUM** | `apps/web/src/pages/shared/BatchCardGrid.module.css:105-111` vs `BatchQueue.tsx:138`           | 卡片进度条 `border-radius: 2px`，顶部进度条 `rounded-full`                                                                                 | 统一 `rounded-full`（`h-1.5`）并合并为单条分段进度条                                                            | 同页面进度条圆角与样式两套写法                                         |
| **MEDIUM** | `apps/web/src/pages/shared/BatchQueueSidebar.module.css:22-26,75-79`                           | 选中项用 `border-inline-start: 2px solid` 叠在圆角盒上                                                                                     | 改为 `::before` 内缩圆角竖条（对齐 `QueueRow.tsx:23`）                                                          | 消除圆角处左边框弯折并统一队列选中指示                                 |
| **MEDIUM** | `apps/web/src/components/shadcn/ui/button.tsx:20-23`, `Topbar.tsx:81,86`, `BatchQueue.tsx:229` | `has-[>svg]:px-*` 同时缩减左右 padding；`Topbar` 用 `has-[>svg]:px-2.5` 抵消；`BatchQueue` 手写 `px-2`                                     | 仅图标侧减 `2px`；移除调用侧非令牌 padding 覆盖                                                                 | 满足 `better-ui` 光学对齐规则                                          |
| **LOW**    | `apps/web/src/pages/Annotate/BatchCardGrid.tsx:108`, `ReviewBatchCardGrid.tsx:88`              | 卡片网格带 `p-4`，任务列表贴边 `0px`                                                                                                       | 统一右栏水平留白                                                                                                | 切换批次总览与任务列表时内容左右跳动 16px                              |

### 3. 图片描边、滚动穿透、悬停隔离与图标规范

| Severity   | Location                                                                                                                                                                                                             | Before                                                                                                                                                          | After                                                                                                                                                | Why                                  |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| **MEDIUM** | `apps/web/src/components/Thumbnail.tsx:75-83`, `Thumbnail.module.css:21-29`                                                                                                                                          | 缩略图无内缩描边                                                                                                                                                | 新增 `--sc-image-outline: oklch(0 0 0 / 0.1)`（暗色 `oklch(1 0 0 / 0.1)`），应用 `outline: 1px solid var(--sc-image-outline); outline-offset: -1px;` | 亮底/白底图片边缘在 `bg-card` 上融化 |
| **MEDIUM** | `apps/web/src/pages/shared/BatchQueue.tsx:58`, `TaskQueuePanel.tsx:425`, `alert-dialog.tsx:42`                                                                                                                       | 右侧任务区、工作台任务队列、决策弹窗缺少 `overscroll-contain`                                                                                                   | 三处补齐 `overscroll-contain`，弹窗补 `max-h-[85dvh] overflow-y-auto overscroll-contain`                                                             | 防止滚动穿透到底层页面或画布         |
| **MEDIUM** | `apps/web/src/styles/shadcn.css:699`, `ActiveDecisionDialog.tsx:136`, `BatchQueueSidebar.module.css:5-73`                                                                                                            | `.tab-trigger &:hover` 未包 `@media (hover: hover)`；预设标签手写 `active:scale-95`；侧栏按钮未设 `-webkit-tap-highlight-color: transparent`                    | 包入 `@media (hover: hover)`；改用 `sc-press`；补齐 `-webkit-tap-highlight-color: transparent`                                                       | 防止触屏悬停粘滞与双重按下闪灰       |
| **MEDIUM** | `apps/web/src/components/ui/Icon.tsx:295`, `BatchQueue.tsx:78`, `AnnotatePage.tsx:278`, `ReviewPage.tsx:417,531,535`, `Topbar.tsx:324,338,352,407`, `ReviewerDashboard.tsx:369,526-534`, `MyBatchesCard.tsx:298,412` | `Icon` 默认未开启 `absoluteStrokeWidth`，11–13px 下实际线宽仅 `0.73–0.87px`；`Button size="sm"` 内图标混用 `11/12/13/14px`；混用 `chevron-right` 与 `chevRight` | 开启 `absoluteStrokeWidth` 并按字重匹配线宽（常规 `1.5`，中粗 `1.75–2`）；`sm` 按钮图标统一交由 `size-3.5`（14px）；统一图标名为 `chevRight`         | 消除小尺寸图标发虚与按钮图标尺寸参差 |
| **LOW**    | `Topbar.tsx:324,420`, `BatchQueue.tsx:50`, `AnnotateSidebar.tsx:126`, `ReviewSidebar.tsx:108`, `ReviewerDashboard.tsx:210,369,484`                                                                                   | 方向性箭头缺 `rtl:-scale-x-100`                                                                                                                                 | 给导航/展开箭头统一补 `rtl:-scale-x-100`                                                                                                             | `better-ui` RTL 方向图标规范         |

---

## 核心工作流与信息架构优化

1. **两步串行退回弹窗 → 单步退回弹窗**（`rejectReasonDialog.ts`、`ReviewPage.tsx:301`）
   - 合并 `choiceDialog` + `inputDialog` 为单一 `RejectReasonDialog`（原因单选胶囊支持 `1–4` 快捷键 + 快捷预设标签 + 可选说明 + 跳过原因提示 + `⌘/Ctrl+Enter` 提交），并修复 `ReviewPage.tsx:301` 暴露原始 `**` Markdown 星号的问题。
2. **消除 `ReviewPage` 行级 N+1 标注请求并增强审核效率**（`ReviewPage.tsx:60-79,405-420,563-578`）
   - 取消 `AnnotationPreview` 对每行虚拟列表项单独发起 `useAnnotations(taskId)` 的 N+1 请求与多行 Badge 堆叠；行内展示紧凑摘要 +「标注员跳过」/「返修重提」标识 + `sc-row-reveal-action` 单行快捷 `通过/退回`；将 `整批退回` 与 `打开画布` 拉开视觉间距降低误触风险；补充搜索与筛选。
3. **修正侧栏密度、桌面端误折叠与待标口径**（`BatchQueue.tsx:47-53`、`AnnotateSidebar.tsx:135,161`、`BatchQueueSidebar.module.css:81-99`）
   - 仅窄屏使用 `<details>`，桌面端侧栏常驻固定标题；批次项压缩为紧凑 2 行；修正 `AnnotateSidebar` 将已送审 `review_tasks` 计入「待标」的口径偏差。
4. **共享批次卡片与分段进度条、增强 `AnnotatePage` 筛选**（`AnnotatePage.tsx:318-330`、`BatchCardGrid.tsx`、`ReviewBatchCardGrid.tsx`）
   - 抽取共享 `BatchCard` 与单条分段进度条，标注卡片直接展示 `待重做 N` 与驳回反馈摘要；`AnnotatePage` 扩展状态筛选与搜索。
5. **消除工作台双按钮重复与模式辨识不清**（`Topbar.tsx:326-382`、`WorkbenchBanners.tsx:101-135`）
   - 审核态顶栏增加「审核模式」柔和语义徽标；消除 `Topbar` 与 `WorkbenchBanners` 同时渲染两个 `撤回提交`/`继续编辑` 按钮的重复。

---

## 分阶段实施规划

### Phase 1：基础 Token 与共享组件打底

- 目标文件：`apps/web/src/styles/shadcn.css`、`Thumbnail.tsx/.module.css`、`Icon.tsx`、`button.tsx`、`alert-dialog.tsx`、`ActiveDecisionDialog.tsx`、`QueueRow.tsx`
- 验收标准：
  1. 内容缩略图统一 `1px` 纯黑/纯白内缩描边；
  2. `Icon` 支持 `absoluteStrokeWidth` 且按钮仅图标侧减 `2px`；
  3. 弹窗与队列补齐 `overscroll-contain` 与 forced-colors 透明边框；
  4. 清理硬编码色板类，`pnpm --filter web lint:css-tokens` 通过。

### Phase 2：双栏队列页重构（`/annotate` & `/review`）

- 目标文件：`BatchQueue.tsx`、`BatchQueueSidebar.module.css`、`BatchCardGrid.module.css`、`AnnotatePage.tsx`、`AnnotateSidebar.tsx`、`BatchCardGrid.tsx`、`ReviewPage.tsx`、`ReviewSidebar.tsx`、`ReviewBatchCardGrid.tsx`
- 验收标准：
  1. **统一多选模板**（已先落地于 `ReviewPage`）：使用 `listStyles.selectionHost` + `listStyles.selectionViewportPadding` + `<SelectionBar placement="dock" />`（与 `UsersPage` / `BatchesSection` / `ProjectDataManagerPage` 保持一致）；
  2. **侧栏字号与固定行高**（已先落地）：项目标题 `text-sm font-semibold`（14px）大于子批次项 `text-xs`（12px）；批次标题行（名称 + `batch_display_id` + 徽标）合并单行并固定高度（`52px`），桌面侧栏常驻并修正待标计数口径；
  3. **任务行固定高度且去除冗余「打开」按钮**：`BatchQueueTaskRow` 固定 `64px` 高度，任务主体可点击或用键盘打开画布；摘要只使用任务列表字段，复选框与行末审核操作独立。
  4. 同心圆角 `4:3` 封面卡片 + 单条分段进度条 + 驳回摘要，删除死 CSS；
  5. 去除 `ReviewPage` 行级 N+1 请求，补齐搜索/筛选/跳过&返修标签；修复切换视图 16px 跳动与 `**` 原始星号；单测与类型检查通过。

### Phase 3：画布审核/标注壳层与单步退回弹窗

- 目标文件：`ReviewerMiniPanel.tsx`、`ReviewClaimNotice.tsx`、`Topbar.tsx`、`WorkbenchBanners.tsx`、`TaskQueuePanel.tsx`、`StatusBar.tsx`、`rejectReasonDialog.ts`（新建 `RejectReasonDialog.tsx`）
- 验收标准：
  1. `ReviewerMiniPanel` 单行 `h-7` 融入顶栏，不撑高 Topbar；
  2. 审核模式清晰标识，去除 Topbar/Banner 重复主操作；
  3. 退回弹窗一步完成（`1–4` 速选 + `⌘/Ctrl+Enter` 提交）；
  4. `ReviewerMiniPanel.test.tsx` 等受影响单测同步更新通过。

### Phase 4：员工工作台对齐与浏览器双主题验收

- 目标文件：`AnnotatorDashboard.tsx`、`ReviewerDashboard.tsx`、`MyBatchesCard.tsx`
- 验收标准：
  1. 统一 `MyBatchesCard` 多选提交至 `SelectionBar placement="dock"` 模板，统一图标名/尺寸、驳回反馈条与扁平分区/单层卡片规则；
  2. 使用 `agent-browser` 在亮/暗双主题、1440px 与 768px 下走查所有状态与交互；
  3. 通过 Design Gate（无嵌套卡片与冗余容器装饰）与 `git diff --check`。

---

## 状态机预览 Demo（审查期临时工作台）

- 当前已搭建首个核心组件 `ReviewPage` 的状态机工作台：`/states/review-queue`（源码集中在 `apps/web/src/states/review-queue/`，可在审查结束后一步删除）。
- 后续可按同样方式按需展开：`AnnotatePage`、`Topbar + ReviewerMiniPanel`、`RejectReasonDialog`、`ReviewerDashboard`。

## 本地验收记录

- **队列**：用真实浏览器核对 15 个预览状态，覆盖 1440px / 768px、浅色 / 深色。另以两个普通员工账号登录独立环境，按标注类别筛出 2 个任务，键盘确认批量退回；审核员在员工工作台通过剩余任务，标注员在「待重做」筛选中看到 2 个任务。队列浏览期间没有逐任务 GET 标注请求。
- **数据**：PostgreSQL 集成测试从任务认领、单项退回一直检查到标注员批次接口，确认待重做、进行中和待审核分别为 1、1、0。不改变 API 字段。
- **组件与布局**：运行批次卡、多选、审核概览、决定弹窗、工作台横幅和遮罩写入保护单测；浏览器检查两种队列卡的封面和审核/标注顶栏布局。
- **原生审核闭环**：本地使用仓库的 CI 预构建模式、独立 PostgreSQL 和 MinIO，关闭 Playwright 重试。`review-approve-loop` 验证通过通知，`review-feedback-loop` 验证退回原因与说明持久化，`review-batch-queue` 验证批量退回只影响筛选命中的任务，标注员可见 2 项待重做。最终运行 3/3 通过，夹具正常退出，验收环境已销毁。
- **工作台布局回归**：`workbench-queues` 和 `workbench-status-bar` 原有 15 个布局用例在桌面浅色、桌面深色和移动端全部通过。窄栏的长类别名保留首尾；调整面板宽度时，已展开的操作仍可用；审核图层按钮使用 12px 字号、16px 行高。

## Release milestone

Not yet determined.

## Outcome

- Landed commits: `593214191`, `c903fff5b`, `a0be83cd4`, `95aef560c`, merged via `fdcc63449` on `dev`
- Release milestone: Not yet determined
- User documentation: `YOAO-Labs/YOAO-Docs@7fd5b9b` (`user-guide/review/index.md`, `user-guide/workbench/index.md`)
- Developer documentation: None
- ADR: None
- CHANGELOG: Unreleased `Changed` entry added
- Remaining work: None.

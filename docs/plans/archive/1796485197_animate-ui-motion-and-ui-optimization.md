# 使用 Animate UI 规范优化 Web 动效与 UI 规划

状态：PR-1（`ca45fab24`）、PR-2（`4ffa1ecab`，**Springy 弹性生动** 方案，外加跟进修复 `4b8d77769`）、PR-3（`f0d784d8b`，**Springy 弹性生动** 方案）、PR-4（`3ee022c84`，**Origin Bloom 原点光圈** 方案）、PR-5（`8b88c6cd0`，**More 物理细腻档** 方案）与 PR-6（`b9efa06cd`，**Editorial · 标准物理** 方案）均已完成本地实现、真实浏览器与冷路由验收并提交至 `dev`，设计系统规范已同步至 `YOAO-Labs/YOAO-Docs`（`34c054c`），本计划已归档。项目内已安装 `animate-ui` 技能（[`.agents/skills/animate-ui/SKILL.md`](../../../.agents/skills/animate-ui/SKILL.md)、[`.claude/skills/animate-ui`](../../../.claude/skills/animate-ui) 与 [`skills-lock.json`](../../../skills-lock.json)）。执行记录见 [run-ledger.md](../evidence/1796485197_animate-ui-motion-and-ui-optimization/run-ledger.md)。

## 变更概览与架构判定

本规划为 `apps/web` 建立统一的动效令牌体系、修复现有动效质量缺陷，并在不破坏现有技术边界的前提下升级共享交互控件与高价值微交互。

### 为什么走 Animate UI Path C 与双层混合方案

1. `apps/web/src/components/shadcn/ui` 已全部迁移到 `@ui-sdk/react` `0.1.0-beta.20`（见 [shadcn 与 UI SDK 迁移记录](../1796347874_shadcn-ui-sdk-base.md)），仓库 ESLint 禁止在 `apps/web/src` 直接导入 `radix-ui` 或 `@radix-ui/*`。Animate UI 的 Path A（`@animate-ui/cli animate`）与 Path B（`@animate-ui/react/primitives/radix-ui|base-ui|react-aria`）仅面向 Radix UI、Base UI 和 React Aria，因此不适用于本项目。
2. `@ui-sdk/react` 原生在浏览器 top layer 渲染弹层，内置 `data-starting-style`、`data-ending-style` 退出等待、`TabsIndicator`、`SegmentedControlIndicator` 以及 `Drawer` 物理拖拽与减动效回退。
3. 仓库对冷启动路由有明确约束（`/login`、`/projects/:id/annotate`、`/projects/:id/review` 不允许随意引入常驻运行时依赖），且标注工作台包含 Konva、Three.js/WebGPU 与 Dockview 高频渲染路径。
4. 实查 npm 元数据确认 `@animate-ui/react@2.4.6` 声明 `"motion": "^14.0.0"`，而 npm 最新 `motion` 为 `15.0.1`；其余 9 个 peerDependencies（`radix-ui`、`@base-ui/react`、`react-aria-components` 等）均标记为 `optional: true`。安装运行时必须显式锁定 `"motion": "^14.0.0"` 以避免 peer 冲突。

因此采用双层架构：

- **第一层（零新增 JS，纯 CSS 动效令牌 + `@ui-sdk/react` 原生状态）**：在 `apps/web/src/styles/shadcn.css` 定义单一来源的 `--sc-motion-*` 令牌，覆盖所有高频基础控件（Button、Card、Dialog、AlertDialog、Popover、Tooltip、Select、DropdownMenu、Sheet、SidebarDrawer、Tabs、SegmentedControl、Switch、Checkbox、ProgressBar、Theme 切换）。冷登录页与冷工作台零新增 JS 体积，且不与 `@ui-sdk/react` 抢夺焦点或卸载生命周期。
- **第二层（隔离懒加载 `vendor-motion` chunk，`@animate-ui/react@^2.4.6` + `motion@^14.0.0`）**：仅在 `AppShell` 懒加载子树内启用 `AnimateUIProvider` 与 `ReducedMotionConfig`，承接纯 CSS 难以表达的退出动画、原地模糊图标切换、动态高度测量与少量高语义动态图标（`CopyButton`、`CopyValueButton`、`SelectionBar`、`Sidebar` 收放、精选 `AnimateIcon`、`StatCard` 数字滚动、向导步骤切换）。

### 现有代码基线审计（`pnpm dlx @animate-ui/cli@latest audit apps/web/src --json` + 源码核对）

审计扫描 1,238 个文件，检出 66 个含动效文件和 202 条事实，逐条核对源码后分三类处理：

**已确认需要修复的质量缺陷（A 类规则）**

- `transition-all`（A11，4 处）：`apps/web/src/pages/Workbench/shell/WorkbenchShell.tsx:27`、`apps/web/src/pages/Workbench/shell/ToolGestureHintPill.tsx:257`、`apps/web/src/pages/Workbench/stage/BoxListItem.tsx:330`、`apps/web/src/pages/Workbench/stage/VideoTrackPanel.tsx:469`。
- 悬停缩放与未按指针能力隔离的 hover（A3、B4、A1）：`apps/web/src/components/bugreport/BugReportFAB.module.css:22` 对 `.button:hover` 应用 `scale(1.08)`，未包裹 `@media (hover: hover) and (pointer: fine)` 且无减动效路径。
- 无限循环动画缺少减动效处理（A1、A4）：`apps/web/src/components/shadcn/ui/skeleton.tsx:7`、`spinner.tsx:10`、`apps/web/src/components/shell/TopBar.tsx:171`、`apps/web/src/components/users/OffboardingDialog.tsx:590`、`apps/web/src/pages/Workbench/shell/WorkbenchSkeleton.tsx:18,49`、`apps/web/src/pages/Workbench/stages/three-d/PointCloudQualityPanel.tsx:205`、`apps/web/src/pages/ModelMarket/RuntimeObservePanel.tsx:172`、`apps/web/src/pages/ModelMarket/registry/CapabilityDriftReviewDialog.tsx:100`。
- 布局属性动画与静态 `will-change`（A8）：`apps/web/src/pages/Workbench/stage/shared/Minimap.module.css:69` 过渡 `left`/`top`；`apps/web/src/components/ui/ProgressBar.tsx:89,110`、`apps/web/src/components/shell/JobsBell.tsx:194,366`、`apps/web/src/pages/Workbench/shell/selectionCard/ConfidenceBar.tsx:32`、`apps/web/src/pages/Projects/TrainingDatasetCharts.tsx:219,227` 过渡 `width`；`apps/web/src/pages/Workbench/shell/SelectedAnnotationCard.module.css:7` 常驻 `will-change: transform, opacity` 且退场使用 `cubic-bezier(0.4, 0, 1, 1)`。
- 弹层退出动画失效（`@ui-sdk/react` 状态属性错位）：`apps/web/src/components/shadcn/ui/popover.tsx:23`、`tooltip.tsx:33`、`select.tsx:56` 将退出动画挂在 `data-closed:` 而非 `data-ending-style:`，导致关闭时立刻卸载不播放退场；`dropdown-menu.tsx` 与 `apps/web/src/components/shell/ShellPopover.tsx:50` 完全没有进退场过渡；`apps/web/src/components/ui/Modal.tsx:71` 将 `backdrop-blur-overlay` 叠加在 `opacity` 过渡的遮罩上（违反 B7）。
- 按钮按压反馈三套实现漂移（B4、B8）：`shadcn/ui/button.tsx` 无按压缩放、`ui/Button.tsx:43` 使用 `hover:-translate-y-px active:scale-[0.98]`（缺少禁用排除与减动效门控）、`TopBar.tsx:17` 使用 `hover:-translate-y-px active:scale-[0.96]`、`AnnotationHistoryTimeline.module.css:155` 使用 `scale: 0.96`。
- 主题切换未抑制过渡：`apps/web/src/hooks/useTheme.ts:38` 直接改写 `document.documentElement.dataset.theme`，触发全页 `transition-colors` 同步拖影。

**已核对排除的审计误报（不纳入修改）**

- 24 处 `layout-animation` 告警均经源码核实为非 Motion JSX 属性（`<Page layout="fill">`、Recharts `<BarChart layout="...">`、`<Sidebar layout={...}>`、`<SettingsFieldControl layout={...}>`）。
- `apps/web/src/components/AnnotationHistoryTimeline.module.css:149,164` 两处 `800ms` 告警分别为线性加载旋转与单次新回复高亮衰减，且已包裹在 `@media (prefers-reduced-motion: no-preference)` 中。
- 纯颜色过渡文件（如 `CreateProjectWizard.module.css`、`ProjectDetailPanel.module.css`、`AvatarPickerDialog.tsx`）被工具标为 `no-reduced-motion`；按规则 A1 仅颜色渐变在减动效下允许保留，无需额外包裹。

### 需操作者在实施前确认的产品偏好项

1. **模态框与弹层动效性格（影响 PR-2，已确认）**：
   - 操作者已确认选择 **Springy 弹性生动**（通过 `/variant` 实机对比 `Crisp` / `Fluid` / `Springy` 三套变体选定）：Popover 与 Tooltip 采用 Animate UI `spring.pop` 物理弹簧 `linear()`（~3.7% 过冲，原点缩放），Dialog 与 AlertDialog 采用 3D 俯仰入场（`perspective(500px) rotateX(-16deg) scale(0.84)` + `blur(4px)`，弹簧落位，200ms `ease.away` 加速退场，`@property` 遮罩色值与模糊联动），Menu / Select / CommandPalette 遵循频次门控保持阻尼过渡无 3D 俯仰，Sheet 使用 `SheetPhysics`（`response: 0.38, dampingRatio: 0.84, momentumDampingRatio: 0.78`）。
2. **主题切换动效（影响 PR-4，已确认）**：
   - 操作者经 `/variant` 实机对比 `Instant Snap` / `Curtain Wipe` / `Origin Bloom` 三套变体后选定 **Origin Bloom 原点光圈扩散**：管理端从触发按钮中心通过 View Transition `clip-path: circle(...)`（`520ms ease.inOut`、`types: ['theme']`）扩散切换，并配 `390ms spring.pop` ±90° 日夜旋转模糊图标；工作台密度与减动效模式强制降级为单帧过渡抑制无拖影瞬切。
3. **第二层微交互强度（影响 PR-5、PR-6，已确认）**：
   - 操作者经 `/variant` 实机对比 `Subtle 极简克制档` / `More 物理细腻档` / `Expressive 表现力强档` 三套变体后选定 **More 物理细腻档**：复制确认采用 `260ms` 描边画勾与 `spring.pop` 原地模糊缩放切换，批量选择栏采用 `14px + scale(0.96) + blur(2px) + spring.pop` 弹入与 `150ms popOut` 退场（退场挂 `inert` 且中途重选可打断），侧边栏采用 `280ms ease.inOut` 宽度收放加 `140ms blur(2px)` 面板淡入淡出（拖拽期间瞬时禁用过渡），通知铃铛采用本体摇摆加铃舌跟动，刷新按钮采用 `360°` 弹簧旋转。

### 明确不做的范围（Non-goals）

- 不运行 `@animate-ui/cli animate` 改写现有 `@ui-sdk/react` 组件，不引入 `radix-ui`、`@base-ui/react`、`react-aria-components`。
- 不替换 `sonner` 通知体系（遵循 `AGENTS.md` 与 `shadcn` 技能约束）。
- 不为工作台 Konva/Three.js/WebGPU 画布内部、虚拟滚动表格每一行、或 `ContextToolbar` 之外的快捷键高频操作增加阻塞式入场动画。
- 不为页面首屏主标题增加挂载时隐藏的入场动画（避免首绘白屏，遵循 `animate-ui` 规则 C.5）。

---

## 合入顺序与依赖图

落地顺序为 `PR-1` -> (`PR-2` || `PR-3` || `PR-4`) -> `PR-5` -> `PR-6`。

```mermaid
flowchart LR
  PR1["PR-1 审计修复与 CSS 动效令牌"]
  PR2["PR-2 弹层与命令面板动效统一"]
  PR3["PR-3 控件、滑动指示器与进度条"]
  PR4["PR-4 主题切换防拖影与图标切换"]
  PR5["PR-5 Motion 懒加载层与状态微交互"]
  PR6["PR-6 概览 KPI、向导与设计门禁收尾"]

  PR1 --> PR2
  PR1 --> PR3
  PR1 --> PR4
  PR2 --> PR5
  PR3 --> PR5
  PR5 --> PR6
```

| PR ID  | 依赖前提       | 可并行组           | 核心变更域                                                                                                   | 需要操作者 UI 复审 |
| ------ | -------------- | ------------------ | ------------------------------------------------------------------------------------------------------------ | ------------------ |
| `PR-1` | trunk          | 串行起点           | 动效 CSS 令牌、审计 A 类缺陷、按钮按压统一                                                                   | 是                 |
| `PR-2` | `PR-1`         | 与 PR-3、PR-4 并行 | `@ui-sdk/react` 弹层、Modal、Sheet、CommandPalette                                                           | 是                 |
| `PR-3` | `PR-1`         | 与 PR-2、PR-4 并行 | TabsIndicator、SegmentedControlIndicator、Switch、Checkbox、ProgressBar                                      | 是                 |
| `PR-4` | `PR-1`         | 与 PR-2、PR-3 并行 | `useTheme` 单帧过渡抑制、View Transition、日夜图标旋转切换                                                   | 是                 |
| `PR-5` | `PR-2`, `PR-3` | 串行               | 隔离安装 `motion@^14` 与 `@animate-ui/react@^2`、`CopyButton`、`SelectionBar`、`Sidebar`、精选 `AnimateIcon` | 是                 |
| `PR-6` | `PR-5`         | 串行收尾           | `StatCard` 数字滚动、创建/导入向导切步、空态与全站设计门禁、文档更新                                         | 是                 |

### 文件独占边界（支持 PR-2 / PR-3 / PR-4 并行不冲突）

- `PR-1`：`apps/web/src/styles/shadcn.css`、`apps/web/src/components/shadcn/ui/{button.tsx,skeleton.tsx,spinner.tsx}`、`apps/web/src/components/ui/{Button.tsx,Card.tsx}`、`apps/web/src/components/bugreport/BugReportFAB.module.css`、`apps/web/src/components/shell/TopBar.tsx`（仅 `ICON_BTN_CLASS` 与刷新 spin 减动效）、`apps/web/src/components/users/OffboardingDialog.tsx`、`apps/web/src/components/AnnotationHistoryTimeline.module.css`、`apps/web/src/pages/ModelMarket/{RuntimeObservePanel.tsx,registry/CapabilityDriftReviewDialog.tsx}`、`apps/web/src/pages/Workbench/shell/{WorkbenchShell.tsx,ToolGestureHintPill.tsx,WorkbenchSkeleton.tsx,SelectedAnnotationCard.module.css}`、`apps/web/src/pages/Workbench/stage/{BoxListItem.tsx,VideoTrackPanel.tsx,shared/Minimap.module.css}`、`apps/web/src/pages/Workbench/stages/three-d/PointCloudQualityPanel.tsx`。
- `PR-2`：`apps/web/src/styles/motion-overlays.css`（由 `shadcn.css` 引入）、`apps/web/src/components/shadcn/ui/{dialog.tsx,alert-dialog.tsx,dialog-surface.ts,popover.tsx,tooltip.tsx,select.tsx,dropdown-menu.tsx,sheet.tsx}`、`apps/web/src/components/ui/{Modal.tsx,Tooltip.tsx,TooltipPanel.tsx,DropdownMenu.tsx,OpenMenuSurface.tsx,DropdownFormPanel.tsx}`、`apps/web/src/components/shell/{ShellPopover.tsx,SidebarDrawer.tsx}`、`apps/web/src/components/CommandPalette.tsx` 及对应 `.test.tsx`。
- `PR-3`：`apps/web/src/components/shadcn/ui/{tabs.tsx,toggle-group.tsx,switch.tsx,switch-appearance.ts,checkbox.tsx,progress.tsx}`、`apps/web/src/components/layout/PageTabs.tsx`、`apps/web/src/components/ui/ProgressBar.tsx`、`apps/web/src/components/shell/JobsBell.tsx`、`apps/web/src/pages/Workbench/shell/selectionCard/ConfidenceBar.tsx`、`apps/web/src/pages/Projects/TrainingDatasetCharts.tsx` 及对应 `.test.tsx`（若需新增指标器样式规则，放到独立导入的 `apps/web/src/styles/motion-controls.css` 并由 `shadcn.css` 引入，避免与 PR-4 冲突）。
- `PR-4`：`apps/web/src/hooks/useTheme.ts`、`apps/web/src/styles/theme-transition.css`（由 `shadcn.css` 引入）、`apps/web/src/components/shell/TopBar.tsx`（仅主题按钮区）、`apps/web/src/pages/Workbench/shell/Topbar.tsx`（仅主题按钮区）及对应测试。
- `PR-5`：`apps/web/package.json`、`pnpm-lock.yaml`、`apps/web/vite.config.ts`、`apps/web/.size-limit.json`、`apps/web/eslint.config.js`、`apps/web/vitest.setup.ts`、`apps/web/src/styles/{shadcn.css,motion-controls.css}`、`apps/web/src/components/motion/{MotionRuntimeContext.tsx,AppMotionProvider.tsx}`、`apps/web/src/components/shell/{AppShell.tsx,Sidebar.tsx,TopBar.tsx,NotificationsPopover.tsx}`、`apps/web/src/components/ui/{CopyButton.tsx,CopyValueButton.tsx,SelectionBar.tsx}`、`apps/web/src/components/animate-ui/icons/{icon.tsx,bell.tsx,refresh-cw.tsx,check.tsx}` 及对应测试。
- `PR-6`：`apps/web/src/components/ui/StatCard.tsx`、`apps/web/src/components/shadcn/ui/empty.tsx`、`apps/web/src/components/projects/CreateProjectWizard*`、`apps/web/src/components/datasets/ImportDatasetWizard*`、`CHANGELOG.md` 与对应 `YOAO-Labs/YOAO-Docs` 文档。

---

## 分 PR 执行清单

### PR-1：审计 A 类缺陷修复与 CSS 动效令牌底座

- [x] **依赖**：基于当前 trunk `HEAD` 拉出独立 worktree 实施后集成至当前分支。
- [x] **允许编辑文件**：见上方文件独占边界 `PR-1` 列表（共 20 个文件）。
- [x] **单一核心变更**：
  1. 在 `apps/web/src/styles/shadcn.css` 定义 `--sc-ease-out`（`cubic-bezier(0.23, 1, 0.32, 1)`）、`--sc-ease-soft`（`cubic-bezier(0.215, 0.61, 0.355, 1)`）、`--sc-ease-away`（`cubic-bezier(0.33, 0.17, 0.67, 0.5)`）、`--sc-ease-in-out`（`cubic-bezier(0.77, 0, 0.175, 1)`）、`--sc-ease-draw`（`cubic-bezier(0, 0, 0.58, 1)`）、`--sc-ease-color`（`cubic-bezier(0.25, 0.1, 0.25, 1)`）、`--sc-duration-press`、`--sc-duration-swap`、`--sc-duration-color`、`--sc-duration-dismiss`、`--sc-duration-menu`、`--sc-duration-reveal`、`--sc-duration-disclosure`、`--sc-duration-overlay`、`--sc-scale-press: 0.97`、`--sc-scale-choice: 0.985`、`--sc-lift-card: -2px`，并在 `@media (prefers-reduced-motion: reduce)` 下清零位移动画量与禁用 transform。
  2. 将 4 处 `transition-all` 替换为显式属性列表（`WorkbenchShell.tsx`、`ToolGestureHintPill.tsx`、`BoxListItem.tsx`、`VideoTrackPanel.tsx`）。
  3. 修复 `BugReportFAB.module.css`：移除 `.button:hover` 的 `scale(1.08)`，将 hover 样式放进 `@media (hover: hover) and (pointer: fine)`，补充按压缩放与 `@media (prefers-reduced-motion: reduce)`。
  4. 为 8 处无限循环动画补充减动效规则：骨架屏使用 `motion-reduce:animate-none`；加载旋转图标在 `prefers-reduced-motion: reduce` 下切换为 `motion-reduce:animate-pulse`（避免死帧，遵循 A4）。
  5. 将 `Minimap.module.css` 的 `.viewportRect` 改为 `transform: translate3d(...)` 合成层位移并加减动效保护；移除 `SelectedAnnotationCard.module.css` 静态 `will-change`，入场改为 `--sc-ease-out`，退场改为 `--sc-ease-away`。
  6. 统一全站按钮与卡片按压反馈：在 `shadcn.css` 提供 `:where(.sc-press)` 与 `:where(.sc-card-interactive)`（保持低优先级以免覆盖显式过渡工具类），移除 `ui/Button.tsx` 与 `TopBar.tsx` 图标按钮的 `hover:-translate-y-px`，统一按钮按压为 `0.97`（排除禁用态与 `link` 变体），可点击 `Card` 仅在细指针 hover 抬升 `-2px` 且按压缩放 `0.985`。
- [x] **可见结果**：全站按钮按压手感一致且禁用态不缩放，触屏轻点 FAB 不残留悬停放大，开启系统“减少动态效果”后骨架屏停止闪烁且加载指示保持温和脉动，工作台小地图平移走合成层 `transform`。
- [x] **验证（Unit / Static）**：
  - [x] `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens` 通过。
  - [x] 受影响 Vitest 23 个文件（175 用例）通过；另 3 个文件的既有失败已定位为本机 Node v26 `AbortSignal` 与 `2026-07-20` 过期时间戳（详见 `run-ledger.md`）。
  - [x] 重跑 `pnpm dlx @animate-ui/cli@latest audit apps/web/src --json`，`transition-all`、`hover-scale`、`hover-not-gated`、`ease-in`、静态 `will-change` 与未门控循环动画均已清零。
  - [x] `git diff --check` 与 `prettier --check` 通过。
- [x] **验证（Live 真实浏览器）**：
  - [x] 在命名 `agent-browser` 会话中实测 `/login`、`/overview`（深/浅双主题）与 2D/3D 工作台，覆盖悬停、真实按压、禁用按钮、Bug FAB、`issue-fab`、`tool-gesture-hint-pill` 与放大后的 `Minimap` `.viewportRect`，并在 `reduced-motion` 下验证位移清零与 0 控制台报错（详细测量见 `run-ledger.md`）。
- [x] **验证（Perf / Bundle）**：
  - [x] 实测 trunk 基线与 PR-1 生产构建对比：主包 JS `394.95 kB -> 394.87 kB`（`-0.05 kB` gzip），主包 CSS `202.19 kB -> 205.18 kB`（`+0.54 kB` gzip），`pnpm --filter web size` 4 项预算全部通过；`Minimap` `.viewportRect` 转为合成层 `transform`。
- [x] **操作者 UI 复审**：操作者已确认先提交 PR-1 与规划改动，并选定 PR-2 为 `Springy` 方案。

---

### PR-2：`@ui-sdk/react` 弹层、对话框、抽屉与命令面板动效统一

- [x] **依赖**：依赖 `PR-1` 提供的 `--sc-motion-*` 令牌。
- [x] **允许编辑文件**：见上方文件独占边界 `PR-2` 列表。
- [x] **单一核心变更**：
  1. 在 `apps/web/src/styles/motion-overlays.css`（由 `shadcn.css` 引入）定义 `Springy` 弹簧 `linear()` 曲线（`--sc-spring-pop` `390ms`、`--sc-spring-dialog` `680ms`）与 `@property --sc-backdrop-progress`；修复 `popover.tsx`、`tooltip.tsx`、`select.tsx`：移除 `tw-animate-css` 的 `data-closed:animate-out`，改为 `@ui-sdk/react` 原生 `data-starting-style:` 与 `data-ending-style:` 配合 `origin-(--transform-origin)` 与对应令牌缩放（Popover `0.8` + `spring.pop`、Tooltip `0.7` + `spring.pop`、Select `0.9` + `--sc-duration-menu`），并兼容直调 `@ui-sdk/react` 的 `[data-slot="menu-content" | "select-content" | "popover-content" | "tooltip-content"]`（排除自带 FLIP 动效的 `[data-workbench-context-toolbar]`）。
  2. 为 `dropdown-menu.tsx`（含 `DropdownMenuSubContent`）与 `ShellPopover.tsx`（通知与后台任务浮层）补齐 `origin-(--transform-origin)`、`data-starting-style`、`data-ending-style` 进退场过渡与 `overscroll-behavior: contain`。
  3. 改造 `ui/Tooltip.tsx` + `TooltipPanel.tsx` 与 `ui/DropdownMenu.tsx` + `OpenMenuSurface.tsx` + `DropdownFormPanel.tsx`：保持首击同步且冷启动懒加载边界不变，改用 `@ui-sdk/react` 的 `onOpenChangeComplete` 在退场动画结束后再卸载，并增加模块级 300ms Tooltip 预热分组状态（连续悬停相邻触发器即时切换无重复入场，离开后 300ms 冷却复位，遵循 A14）。
  4. 升级 `dialog.tsx`、`alert-dialog.tsx`、`dialog-surface.ts`、`Modal.tsx`：落地 `Springy` 3D 俯仰入场（`perspective(500px) rotateX(-16deg) scale(0.84)` + `blur(4px)`，`opacity` 340ms `ease.soft` 先行，形变与清晰度 `680ms spring.dialog` 落位，关闭 `200ms ease.away` 加速退场）；遮罩层通过 `@property --sc-backdrop-progress` 同步展开色值与 `backdrop-filter: blur(...)`，禁止在 `backdrop-blur` 上直接做 `opacity` 淡入淡出（遵循 B7）。
  5. 为 `Modal` / `DialogContent` 增加 `surfaceRole="modal" | "palette"`，`CommandPalette.tsx` 使用 `"palette"` 与本地 `open` + `onOpenChangeComplete` 生命周期（退场时立即中止防抖搜索），采用平面无等待快捷面板节奏（`scale(0.9)` + `220ms ease.soft` 入场、`170ms ease.out` 退场，结果列表不 stagger，遵循 `recipes/palette.md`）。
  6. 核对 `sheet.tsx` 与 `SidebarDrawer.tsx`：解耦 `DRAWER_BACKDROP_CLASS` 避免与 `@ui-sdk/core` `sheet-effects` 争抢遮罩透明度，移除 `SidebarDrawer` `DrawerContent` 与 `drawer-viewport` 冲突的 `fixed inset-y-0 start-0`，统一配置 `SHEET_PHYSICS`（`response: 0.38, dampingRatio: 0.84, momentumDampingRatio: 0.78`）。
- [x] **可见结果**：所有 Popover、Tooltip、Select、DropdownMenu、通知/任务浮层均从触发器方向自然生长并完整播放退场；相邻 Tooltip 移动时即时切换且零重叠；`Ctrl/⌘ K` 命令面板平面秒开、退出利落；Modal 与 AlertDialog 3D 俯仰入场沉稳、关闭利落，遮罩模糊从 0 平滑展开。
- [x] **验证（Unit / Static）**：
  - [x] `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`、`pnpm lint:comments`、`prettier --check`、`git diff --check` 全部通过；`@animate-ui/cli audit` 触及文件 0 缺陷。
  - [x] 14 个受影响 Vitest 测试文件（115 用例）全部通过，含新增的 Tooltip 300ms 预热/冷却与退场等待用例、`DropdownMenu` `onOpenChangeComplete` 退场聚焦与中途重开重定目标用例、`Modal` `surfaceRole="palette"` 与退场完成回调用例。
- [x] **验证（Live 真实浏览器）**：
  - [x] 在命名 `agent-browser` 会话 `pr2-motion-verify` 中实测 `/login`（0 懒加载弹层脚本）、`/overview`（`ShellPopover`、`AccountMenu`、`CommandPalette`、`WhatsNew` Modal、亮/暗主题截屏）、`/projects`（`FilterPanel` Popover、行菜单）、`/model-market`（`Sheet`）、项目数据管理（`Select`）、2D 工作台（相邻 `ToolDock` Tooltip 预热/即时切换/150ms 退场/冷却复原、`WorkbenchSettingsDialog`）与 375px 移动端 `SidebarDrawer` 滑动和返回。
  - [x] 实测断言：锚定弹层 `transform-origin` 指向触发器；关闭弹层保留 `data-ending-style` 与 `inert` 完整播放退场；快速连按两次 `Jobs` 浮层无缝重定目标；遮罩 `--sc-backdrop-progress` 真实插值 `0 <-> 1` 且 `opacity` 恒为 `1`；键盘关闭后焦点准确归还；`reducedMotion: "reduce"` 下所有弹层仅 `opacity` `150ms` 淡入淡出、`transform: none`、`filter: none`；控制台报错 `0`。
- [x] **验证（Perf / Bundle）**：
  - [x] 对比 PR-1 生产构建与 `pnpm --filter web size`：`/login` 零新增请求，主包 JS `394.87 kB`（`127.98 kB` gzip，增量 `+0.00 kB` gzip），主包 CSS `205.18 kB -> 211.76 kB`（`+0.71 kB` gzip，远低于 `<= 3 KB gzip` 阈值），4 项体积预算全部通过。
- [x] **操作者 UI 复审**：操作者已确认提交 PR-2，并指定以方式 2（移除 `<TooltipArrow>`）跟进修复既有侧边栏提示气泡菱形残影。

---

### PR-3：共享控件、滑动指示器与合成层进度条

- [x] **依赖**：依赖 `PR-1` 提供的 `--sc-motion-*` 令牌；与 `PR-2`、`PR-4` 互不冲突可并行。
- [x] **允许编辑文件**：见上方文件独占边界 `PR-3` 列表（新增 `apps/web/src/styles/motion-controls.css` 并由 `shadcn.css` 引入）。
- [x] **单一核心变更（操作者选定 `Springy` 方案 + 视觉细化）**：
  1. `shadcn/ui/tabs.tsx`、`shadcn.css` 与 `motion-controls.css`：在 `TabsList`（含 `PageTabsList`）内接入 `@ui-sdk/react/tabs` 的 `TabsIndicator`，采用 `430ms` `spring.thumb` 曲线与 `data-activation-direction="none"` 首帧零位移；横向指示条以 `::after` 渲染 `50%` 固定比例居中圆角底线（支持单行与 `flex-wrap` 换行），垂直指示条以 `::after` 渲染 `1em` 与字高齐平的垂直居中圆角竖条；自动避让 `.border-0` 胶囊型 `TabsList`（如 `SettingsFieldControl`）；`TabsPanel` 仅在非首帧方向切换时触发 `260ms` 轻量方向位移并采用 `backwards` 填充避免残留 `transform` 包含块。
  2. `shadcn/ui/toggle-group.tsx`：升级为 Animate UI Highlight 紧凑胶囊造型（`rounded-[18px] border border-border bg-card p-0.5`，单行呈全圆角胶囊、多行网格保持同心圆角；选项 `h-7 px-2.5 rounded-full` 仅点击跟随），接入 `SegmentedControlIndicator`（`isolation: isolate`、`z-index: 0` 位于文字下层、双 rAF `data-indicator-ready` 抑制首次飞入、点击按压 `var(--sc-scale-press)`、`430ms` `spring.thumb` 弹性跟随）。
  3. `shadcn/ui/switch-appearance.ts` 与 `motion-controls.css`：同步覆盖 `shadcn/ui/switch.tsx` 与 `WorkbenchSwitch.tsx`，滑块采用 `430ms` `spring.thumb` 曲线，按压时 `default`（16px -> 20px）/ `sm`（12px -> 15px）液态拉伸并锚定轨道边缘、整体按压 `scale(0.96)`，兼容 RTL 与减动效瞬时切换。
  4. `shadcn/ui/checkbox.tsx`：补齐半选态 `data-indeterminate` 填充，点击首帧立即响应背景填色（A5），依托 `@ui-sdk/core` 原生 `data-starting-style` / `data-ending-style`（仅用户交互变更后触发，首屏挂载零误播）实现 `430ms` `spring.checkPop` 模糊弹入与 `120ms` 利落退场。
  5. 重构 `ui/ProgressBar.tsx`、`JobsBell.tsx`（`L180-196`、`L363-376`）、`ConfidenceBar.tsx`、`TrainingDatasetCharts.tsx`（`L215-248`）：全部消除 `transition-[width]`，统一通过 `.sc-progress-fill` / `.sc-progress-indicator` 在裁切容器内使用 GPU `scaleX(...)` / `translateX(...)` 与 `430ms` `spring.thumb` 驱动（保留多段 `inProgressValue` + `aiValue` + `value` 与训练/验证堆叠柱状图精准对齐）。
- [x] **可见结果**：所有管理页页签与工作台垂直设置页签均呈现居中比例/字高指示条与弹性跟手滑动；通知筛选、任务筛选、概览统计窗口等分段器统一为紧凑全圆角胶囊滑块；开关按压拉伸与复选框弹跳即时清晰；全站目标进度条全程运行在 GPU 合成层。
- [x] **验证（Unit / Static）**：
  - [x] `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`、`pnpm lint:comments`、`prettier --check`、`git diff --check` 全部通过。
  - [x] 7 个受影响 Vitest 测试文件共 87 用例全部通过（含新增的 `form-controls.test.tsx` Tabs/SegmentedControl 首帧抑制与键盘切换用例，以及 `ProgressBar.test.tsx` 合成层 `scaleX` 叠层与边界裁剪用例）。
  - [x] 重跑 `@animate-ui/cli audit`，目标进度条文件 `width(layout)` 与 `no-reduced-motion` 告警全部清零。
- [x] **验证（Live 真实浏览器）**：
  - [x] 在命名 `agent-browser` 会话 `pr3-live-verify` 中实测 `/overview`（`ProgressBar`、`NotificationsPopover` 2 行同心圆角 `SegmentedControl`、`JobsBell` 单行胶囊 `SegmentedControl`）、`/model-market`（`PageTabsList` 横向 50% 居中指示条与中途快速重定目标）、2D 工作台 `WorkbenchSettingsDialog`（垂直 `13px` 字高指示条、`Switch` 实机按压拉伸 `20px` 不越界、`SettingsFieldControl` 胶囊页签自动隐藏下划线）与 `prefers-reduced-motion: reduce`（指示条/滑块/进度条全部 `transition: none`），控制台报错 `0`。
- [x] **验证（Perf / Bundle）**：
  - [x] 对比 PR-2 生产构建与 `pnpm --filter web size`：主包 JS `394.87 kB`（`127.98 kB` gzip，增量 `+0.00 kB` gzip），主包 CSS `211.76 kB -> 220.31 kB`（`+1.22 kB` gzip，低于 `<= 2 KB gzip` 阈值），4 项预算全部通过；10 次连续 `scaleX` 进度步进耗时 `0.1ms`、零布局重排。
- [x] **操作者 UI 复审**：操作者经 `/variant` 实机微调并选定 `Springy` 方案后已确认提交（`f0d784d8b`）。

---

### PR-4：主题切换防拖影与日夜图标切换

- [x] **依赖**：依赖 `PR-1`；与 `PR-2`、`PR-3` 互不冲突可并行。
- [x] **允许编辑文件**：见上方文件独占边界 `PR-4` 列表（新增 `apps/web/src/styles/theme-transition.css` 并由 `shadcn.css` 引入）。
- [x] **单一核心变更（操作者选定 `Origin Bloom` 原点光圈方案）**：
  1. 在 `apps/web/src/hooks/useTheme.ts` 封装主题应用与多消费者同步机制：
     - 派生同步 `resolved` 并通过模块内订阅集广播，保证 View Transition 快照帧内所有 `useTheme()` 消费者（`TopBar`、`sonner`、图表等）同步换色无一帧滞后。
     - 单帧过渡抑制（`data-theme-switching` 暂停全页 CSS transition，强制 style flush，下一帧或 `transition.ready` 移除，配合递增代际号防快速连点误清理），彻底消除明暗切换色差拖影。
     - 管理端非工作台、支持 `document.startViewTransition` 且 `prefers-reduced-motion: no-preference` 时，通过 `startViewTransition({ update, types: ['theme'] })`（含对象参数抛错时回调回退与整体异常回退）以点击按钮中心坐标扩散 `::view-transition-new(root)` 的圆形 `clip-path`（`520ms ease.inOut`），并在 `theme-transition.css` 中按 `catalog.md § Theme wipe` 临时取消子树 `view-transition-name`。工作台（`[data-density="workbench"]`）与减动效场景强制走单帧过渡抑制。
  2. 在 `components/shell/TopBar.tsx` 与 `pages/Workbench/shell/Topbar.tsx` 升级主题切换按钮：传入 `origin: event.currentTarget`，按钮节点保持挂载确保焦点不丢失且 `aria-label` 同步更新（A17）；日夜图标采用 `390ms spring.pop` 原地模糊加 ±90° 方向旋转切换（首屏挂载不触发、减动效收敛为 `120ms` 纯透明度淡入）。
- [x] **可见结果**：管理端点击日夜按钮以按钮为中心圆环平滑展开新主题且零色差拖影；日夜图标随切换方向弹性旋转；工作台画布与图表切换干净瞬时无帧率抖动。
- [x] **验证（Unit / Static）**：
  - [x] `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`、`pnpm lint:comments`、`prettier --check`、`git diff --check` 全部通过；`@animate-ui/cli audit` 触及 4 文件均具备减动效路径且 0 A 类缺陷。
  - [x] `useTheme.test.ts`（9/9）、`Workbench/shell/Topbar.test.tsx`（11/11）与 `TopBar.test.tsx` 非 Node v26 `AbortSignal` 基线用例（9/9，含新增按钮 `origin` 传参与焦点保持用例）全部通过；新增 `useTheme` 用例完整覆盖 Origin Bloom View Transition、多消费者同步、减动效回退、工作台密度强制跳过、对象参数/抛错回退与连续 5 次快切零残留。
- [x] **验证（Live 真实浏览器）**：
  - [x] 在命名 `agent-browser` 会话 `pr4-live-verify` 中实测 `/overview`（深->浅与浅->深双方向、`types: ["theme"]`、按钮真实坐标 `(1409px, 24px)` 与半径 `1660px`、焦点与 `aria-label` 同步更新）、`/datasets`（连续 5 次切换无残留属性）、`prefers-reduced-motion: reduce`（`startViewTransition` 跳过次数 0、图标收敛为 `sc-theme-icon-reduce`）与 2D 工作台（`[data-density="workbench"]` 强制跳过 View Transition、单帧无拖影切换且焦点保留），控制台报错 `0`。
- [x] **验证（Perf / Bundle）**：
  - [x] 对比 PR-3 生产构建与 `pnpm --filter web size`：主包 JS `394.87 kB -> 397.37 kB`（`+0.69 kB` gzip），主包 CSS `220.31 kB -> 222.63 kB`（`+0.41 kB` gzip），合计增量 `+1.10 kB` gzip（低于 `<= 1.5 KB gzip` 预算），4 项体积预算全部通过；连续切换 5 次后 `document.documentElement` 无残留 `data-theme-switching` 或 `data-theme-transition`。
- [x] **操作者 UI 复审**：操作者经 `/variant` 选定 `Origin Bloom` 方案并确认提交（`3ee022c84`）。

---

### PR-5：引入隔离懒加载 Motion 层与高频状态微交互

- [x] **依赖**：依赖 `PR-2`、`PR-3` 合入（避免共享样式与 shell 组件冲突）。
- [x] **允许编辑文件**：见上方文件独占边界 `PR-5` 列表。
- [x] **单一核心变更（操作者选定 `More 物理细腻档`）**：
  1. 在 `apps/web/package.json` 安装 `"@animate-ui/react": "^2.4.6"` 与 `"motion": "^14.0.0"`（实装 `14.14.0`），校验 `pnpm-lock.yaml` 仅新增 5 个 Motion 相关包，零直接引入 `radix-ui`、`@base-ui/react`、`react-aria-components`。
  2. 在 `apps/web/vite.config.ts` 新增 `vendor-motion` 手动分包，在 `apps/web/.size-limit.json` 新增 `vendor-motion` `160 KB` 必选预算；在 `apps/web/eslint.config.js` 禁止导入 `@animate-ui/react/primitives/{radix-ui,base-ui,react-aria}` 及其子路径。
  3. 用 `.agents/skills/animate-ui/scripts/css-timing.mjs` 从已安装的 `@animate-ui/react` 导出 `spring.press`、`spring.pop`、`spring.selection`、`spring.thumb` 的精确 `linear()` 曲线回填 `shadcn.css`（同步新增 `--sc-duration-collapse: 280ms` 与 `--sc-duration-collapse-label: 140ms`），实现 CSS 第一层与 Motion 第二层令牌严格同源。
  4. 新增零 Motion 依赖的 `MotionRuntimeContext.tsx` 桥接层与 `AppMotionProvider.tsx`，仅在懒加载的 `AppShell.tsx` 根部挂载 `<AnimateUIProvider>` + `<LazyMotion features={domAnimation} strict>` + `<ReducedMotionConfig>`（绝不放入 `main.tsx`、`App.tsx` 或 `FullScreenWorkbench`），使管理端享受 `domAnimation` 轻量物理动效同时保证冷启动工作台与登录页零加载 `vendor-motion`（`vendor-motion` 实测仅 `99.2 KB` / `36.66 kB` gzip）。
  5. 升级 4 组高收益状态微交互：
     - `CopyButton.tsx` 与 `CopyValueButton.tsx`：原地 `copy -> check` 模糊缩放切换（`AnimatePresence mode="popLayout" initial={false}`、`260ms` 描边画勾 + `spring.pop`，冷工作台自动走 CSS 回退），常驻 `role="status"` 区域播报并在 2 秒后同步复原（保证连续复制可重复播报），保持按钮挂载不丢焦点（A17）。
     - `SelectionBar.tsx`：在 `AppMotionProvider` 下使用 `AnimatePresence` + `useIsPresent` 呈现 `14px + scale(0.96) + blur(2px) + spring.pop` 入场与 `150ms popOut` 退场，退场时挂 `inert` 与 `pointer-events-none` 防误聚焦和误点击，中途重选可无缝打断恢复。
     - `Sidebar.tsx`：桌面端展开/收起采用 `280ms ease.inOut` 宽度过渡（`motion-controls.css` `.sc-sidebar-shell`）与 `140ms blur(2px)` 面板淡入淡出（收起挂 `inert`），拖拽调宽期间置 `data-dragging="true"` 即时禁用过渡，`prefers-reduced-motion: reduce` 下以 `:where(...)` 低优先级规则确保立即切换无过渡。
     - 在 `apps/web/src/components/animate-ui/icons/` 引入基于 `LazyMotion`/`m` 与 `@animate-ui/react/utils/motion` 的基础层 `icon.tsx` 及 3 个精选动态 Lucide 图标（`Bell` 用于 `NotificationsPopover`、`RefreshCw` 用于 `TopBar` 刷新按钮且加载中自动暂停悬停旋动、`Check` 用于复制完成态并在减动效下立即以终态显示），统一 `strokeWidth={1.6}` 匹配 `Icon.tsx` 视觉重量。
- [x] **可见结果**：复制操作在点击处立即给到 `copy -> check` 描边画勾确认并保留焦点；全选/取消选择时底部批量栏平滑弹入与退场；侧边栏收放连贯且拖拽跟手；通知铃铛与刷新图标带有克制的物理微反馈；`/login` 与冷启动工作台零加载 `vendor-motion`。
- [x] **验证（Unit / Static）**：
  - [x] `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`、`pnpm lint:comments`、`prettier --check`、`git diff --check` 全部通过；`@animate-ui/cli audit` 扫描 PR-5 触及 14 文件，4/4 动效文件具备减动效路径且 0 A 类缺陷。
  - [x] `CopyValueButton.test.tsx`（8/8）、`CopyableError.test.tsx`（5/5）、`SelectionBar.test.tsx`（8/8）、`Sidebar.test.tsx`（28/28）、`NotificationsPopover.test.tsx`（9/9）共 58 用例全部通过（含新增 `AppMotionProvider` 下复制焦点保留与 2 秒复原、`SelectionBar` 退场 `inert` 与中途重选打断、`Sidebar` 拖拽 `data-dragging` 与收起 `inert` 用例）；`TopBar.test.tsx` 既有 3 条路由导航用例仍为本机 Node v26 `undici` `AbortSignal` 与 `jsdom@25` 环境冲突（与 PR-5 无关）。
  - [x] 静态校验 ESLint 规则：向 `eslint --stdin` 输入 `@animate-ui/react/primitives/radix-ui/dialog` 导入直接报 `no-restricted-imports` 错误（退出码 1）。
- [x] **验证（Live 真实浏览器）**：
  - [x] 在 `agent-browser` 会话 `pr5-live-verify` 与 `pr5-sidebar-reduce` 实测 `/overview`（`CopyValueButton` 真实点击 `copy -> check` 描边画勾、焦点保持、`role="status"` 播报「已复制 ID」与 2 秒复原；`Bell` 与 `RefreshCw` 悬停触发真实 SVG 旋转与铃舌跟动）、`/dashboard`（侧边栏 `280ms` 宽度过渡、收起面板 `inert`、拖拽 `data-dragging="true"` 瞬间归零 `0s`）与 `/projects/.../data-manager`（`SelectionBar` 退场 `inert` + `data-exiting` 及 `40ms` 中途重选无缝打断恢复），控制台报错 `0`。
  - [x] 在 `prefers-reduced-motion: reduce` 下重跑全部 4 组交互，确认 `Bell`/`RefreshCw` `transform: none`、`Check` 图标立即满不透明度显示、侧边栏 `transitionProperty: none`（`0s`）、`SelectionBar` 仅淡入淡出无位移（`transform: none`）且退场保持 `inert`。
  - [x] 在生产构建临时 `vite preview`（`pr5-cold-audit`）分别冷访问 `/login` 与 `/projects/c738b92f-f6f9-4255-a201-ebfeede63abe/annotate`，确认 `performance.getEntriesByType("resource")` 与网络请求面板中 `vendor-motion-*.js` 请求数均为 **0**；进入 `/overview` 时按需懒加载 `vendor-motion-B5U3_d2L.js`。
- [x] **验证（Perf / Bundle）**：
  - [x] 对比 PR-4 生产构建与 `pnpm --filter web size`：`vendor-motion-B5U3_d2L.js` 为 `99.23 KiB`（`101.61 kB` / `36.66 kB` gzip，远低于 `160 KB` 未压缩预算），主包 JS `397.37 kB -> 398.29 kB`（`128.67 -> 128.95 kB` gzip，增量 `+0.28 kB` gzip，远低于 `<= 5 KB` 阈值），主包 CSS `222.63 -> 224.70 kB`（`+0.37 kB` gzip），全部 5 项体积预算通过。
- [x] **操作者 UI 复审**：操作者经 `/variant` 选定 `More 物理细腻档` 并确认提交（`8b88c6cd0`）。

---

### PR-6：概览数字、向导切步、空态润色与设计门禁收尾

- [x] **依赖**：依赖 `PR-5`。
- [x] **允许编辑文件**：见上方文件独占边界 `PR-6` 列表（外加 `MotionRuntimeContext`/`AppMotionProvider`/`WizardStepTransition` 桥接与设计门禁 `sheet.tsx`/`listStyles.ts`）。
- [x] **单一核心变更（操作者选定 `Editorial · 标准物理` 方案）**：
  1. `StatCard.tsx`：新增可选 `animateValue` 属性，通过 `AppMotionProvider` 的 `CountingValueMotion` 封装 `@animate-ui/react/primitives/texts/counting-number`（内置 `<ReducedMotionConfig remount>` 与 `spring.number`），解析整数/千分位/小数/货币/百分比/时长并保持单份 `sr-only` 终值与 `font-sans tabular-nums`；已在 `AdminDashboard`、`OverviewModelCostSection`、`ProjectOverview`、`ViewerDashboard`、`ReviewerDashboard`、`AnnotatorDashboard` 启用，减动效立即显示终值。
  2. `CreateProjectWizard` 与 `ImportDatasetWizard`：接入零 Motion 桥接的 `WizardStepTransition` 与 `WizardActionTransition`，落地 `Editorial` 方向切步（`shift.step` `24px` + `blur.panel` `5px`、`transition.panelOut` `150ms` / `transition.panelIn` `300ms` 延时衔接、`offsetHeight` 免疫 3D 俯仰投影的 `450ms ease.resize` 高度滑移与步骤内 `spring.height` 实时展开），离场步骤挂 `inert` 与 `pointer-events-none`，步骤条连线改用 GPU `scaleX` + `CheckIcon` 描边画勾，底部操作按钮原地 `scale.action + blur.icon` 交换，切步后语义落焦至新步骤标题（A17）；同时将 `ImportDatasetWizard` 进度条改为合成层 `scaleX`。
  3. `shadcn/ui/empty.tsx`：新增可选 `animated`（默认 `true`），在 `AppMotionProvider` 下提供 `8px + blur(2px)` `300ms ease.out` 柔和聚焦入场，冷工作台自动回退为纯 CSS `.sc-empty-enter`（减动效收敛为 `200ms` 纯淡入），不隐藏首屏主标题。
  4. **AGENTS.md 设计门禁清扫**：在真实浏览器逐页巡检 `Overview`、`Dashboard`、`Datasets`、`Projects`、`Settings`（含 `system`/`notifications`）、`ModelMarket`（含 `runtime`/`registry`）、`Training`，确认零冗余嵌套卡片与零水平溢出；为 `CreateProjectWizard`、`ImportDatasetWizard`、`SheetContent` 与 `listStyles.viewport` 补齐 `overscroll-behavior: contain`，统一 `.unitChip` 为 `var(--radius-md)`。
  5. 文档沉淀：更新 `CHANGELOG.md` 的 `Unreleased` 段与 `YOAO-Labs/YOAO-Docs` 的 `dev/reference/design-system.md`（记录 `--sc-motion-*` 令牌、第一层 CSS 与第二层 Motion 边界、冷启动约束及禁用 Path A/B 的原因）。
- [x] **可见结果**：概览与仪表盘关键指标数字自然滚停，新建项目与导入数据集向导切步方向清晰且高度顺滑，空态呈现柔和，7 个目标页面全部通过设计门禁。
- [x] **验证（Unit / Static）**：
  - [x] `pnpm --filter web typecheck`、`pnpm --filter web lint`、`pnpm --filter web lint:css-tokens`、PR-6 触及文件 `pnpm lint:comments` 与 `git diff --check` 全部通过；11 个受影响及新增 Vitest 文件共 112 用例全部通过。
  - [x] 重跑 `@animate-ui/cli audit`，PR-6 触及 11 文件中 4/4 动效文件含减动效路径、零 A 类违规。
- [x] **验证（Live 真实浏览器）**：
  - [x] 在 `agent-browser` 覆盖亮/暗双主题、桌面 `1440×900` 与窄视口 `375×812` 下的 `Overview` KPI 数字、`CreateProjectWizard` 与 `ImportDatasetWizard` 前进/后退切步（含离场 `inert`、步骤内 AI/3D 点云动态高度展开、语义焦点落位与 `reducedMotion: "reduce"`）以及 7 页设计门禁实机巡检，控制台报错 `0`。
- [x] **验证（Perf / Bundle）**：
  - [x] `pnpm --filter web build && pnpm --filter web size` 5 项预算全部通过（`vendor-motion` `121.47 KiB` / `43.46 kB` gzip <= `160 KB`）；冷访问 `/login` 与 `/projects/:id/annotate` `vendor-motion` 传输量为 `0 bytes`；概览页实测 LCP `672ms`。
- [x] **操作者 UI 复审**：操作者经 `/variant` 选定 `Editorial · 标准物理` 方案并确认提交（`b9efa06cd`）。

---

## 尚待实测验证的未知项

以下事项在规划阶段未修改业务代码或安装运行时依赖，须在对应 PR 首个检查点实测确认：

1. 当前 `HEAD` 对应的生产构建精确字节基线（当前仓库残留的 `apps/web/dist/assets/index-DX5jzUnA.js` 为 11 月 21 日构建产物 454 KB，尚未代表 12 月 UI SDK 迁移后的最新主包大小，需在 PR-1 先测 trunk 基线）。
2. `@animate-ui/react@2.4.6` + `motion@14.x` 在 Vite 6 下按子路径导入（`/utils/motion`、`/provider`、`/icons`、`/primitives/effects/auto-height`、`/primitives/texts/counting-number`）的真实 tree-shaking 体积，将在 PR-5 建立 `vendor-motion` chunk 时以 `pnpm --filter web build` 实测为准。
3. `DialogBackdrop` 在 Chromium / Safari / Firefox 下对 `backdrop-filter: blur(...)` 与 `@property` 进度变量联动过渡的实际渲染表现，将在 PR-2 真实浏览器 10% 慢放中验收。
4. `ui/Tooltip.tsx` 与 `ui/DropdownMenu.tsx` 切到 `onOpenChangeComplete` 卸载后，需在工作台高频工具栏场景实测快速连续开关是否存在残留浮层或焦点竞争。

## 完成后必做收尾（遵循 `docs/plans/README.md`）

1. 在本文件末尾追加 `## Outcome` 段，列出合入提交、`YOAO-Labs/YOAO-Docs` 对应路径、`CHANGELOG.md` 变更与剩余事项（发布里程碑由维护者确认，未确认时填“尚未确定”）。
2. 将动效令牌、双层架构边界与冷启动规则写入 `YOAO-Labs/YOAO-Docs` 的 `dev/reference/design-system.md`，不把长期规范留在计划文档中。
3. 完成后可将本计划移至 `docs/plans/archive/` 并同步更新所有引用链接。

## Outcome

- Landed commits：`ca45fab24`（PR-1）、`4ffa1ecab` + `4b8d77769`（PR-2）、`f0d784d8b`（PR-3）、`3ee022c84`（PR-4）、`8b88c6cd0`（PR-5）、`b9efa06cd`（PR-6）；`YOAO-Labs/YOAO-Docs`：`34c054c`。
- Release milestone：尚未确定
- User documentation：`CHANGELOG.md`（`Unreleased` 段）
- Developer documentation：`YOAO-Labs/YOAO-Docs:dev/reference/design-system.md#motion-system`
- ADR：无（架构约束已归档至设计系统参考文档与 ESLint / size-limit 门禁）
- CHANGELOG：已在 `Unreleased` `### Changed` 段记录全站动效统一与减动效行为变更
- Remaining work：无；全系列 PR-1 至 PR-6 均已验收提交并归档至 `docs/plans/archive/`。

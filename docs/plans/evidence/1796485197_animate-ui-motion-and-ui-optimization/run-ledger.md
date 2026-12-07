# PR-1 执行与验收记录

计划文档：[1796485197_animate-ui-motion-and-ui-optimization.md](../../archive/1796485197_animate-ui-motion-and-ui-optimization.md)

## 2026-12-06 PR-1 验收汇总（分支 `dev`，提交 `ca45fab24`）

### 变更范围（20 个前端源码文件）

- 令牌与共享按压工具类：`apps/web/src/styles/shadcn.css`
- 按钮与卡片按压统一：`apps/web/src/components/shadcn/ui/button.tsx`、`apps/web/src/components/ui/Button.tsx`、`apps/web/src/components/ui/Card.tsx`、`apps/web/src/components/shell/TopBar.tsx`、`apps/web/src/components/AnnotationHistoryTimeline.module.css`
- 悬停与触屏隔离：`apps/web/src/components/bugreport/BugReportFAB.module.css`
- 无限循环减动效门控：`apps/web/src/components/shadcn/ui/skeleton.tsx`、`apps/web/src/pages/Workbench/shell/WorkbenchSkeleton.tsx`、`apps/web/src/components/shadcn/ui/spinner.tsx`、`apps/web/src/components/users/OffboardingDialog.tsx`、`apps/web/src/pages/ModelMarket/RuntimeObservePanel.tsx`、`apps/web/src/pages/ModelMarket/registry/CapabilityDriftReviewDialog.tsx`、`apps/web/src/pages/Workbench/stages/three-d/PointCloudQualityPanel.tsx`
- 消除 `transition-all`：`apps/web/src/pages/Workbench/shell/WorkbenchShell.tsx`、`apps/web/src/pages/Workbench/shell/ToolGestureHintPill.tsx`、`apps/web/src/pages/Workbench/stage/BoxListItem.tsx`、`apps/web/src/pages/Workbench/stage/VideoTrackPanel.tsx`
- 工作台合成层与 `will-change` 收敛：`apps/web/src/pages/Workbench/stage/shared/Minimap.module.css`、`apps/web/src/pages/Workbench/shell/SelectedAnnotationCard.module.css`

### 静态、审计与体积测量

| 检查项                                                                                                                                    | 实施前基线                      | PR-1 实测结果                             | 结论            |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------- | --------------- |
| `pnpm --filter web typecheck`                                                                                                             | 退出码 0                        | 退出码 0                                  | 通过            |
| `pnpm --filter web lint`（ESLint + `check-tw-tokens` + `check-filter-ownership` + `check-page-shell` + `check-async-state-antipatterns`） | —                               | 退出码 0（0 errors，改动文件 0 warnings） | 通过            |
| `prettier --check`（PR-1 改动文件）                                                                                                       | —                               | 退出码 0                                  | 通过            |
| `@animate-ui/cli audit` `transition-all`                                                                                                  | 4                               | 0                                         | 清零            |
| `@animate-ui/cli audit` `hover-scale` / `hover-not-gated`                                                                                 | 1 / 1                           | 0 / 0                                     | 清零            |
| `@animate-ui/cli audit` `ease-in`                                                                                                         | 1                               | 0                                         | 清零            |
| `@animate-ui/cli audit` 静态 `will-change`                                                                                                | 1（另 1 处为 `auto` 复位）      | 0（仅保留 `auto` 复位）                   | 清零            |
| `@animate-ui/cli audit` 未门控 `infinite-loop`                                                                                            | 8 处缺 `motion-reduce:`         | 0 处缺 `motion-reduce:`                   | 清零            |
| `Minimap.module.css` 过渡属性                                                                                                             | `left(layout), top(layout)`     | `transform(compositor)`                   | 合成层          |
| 主入口 JS（`dist/assets/index-*.js`）                                                                                                     | `394.95 kB`（`128.03 kB` gzip） | `394.87 kB`（`127.98 kB` gzip）           | `-0.05 kB` gzip |
| 主入口 CSS（`dist/assets/index-*.css`）                                                                                                   | `202.19 kB`（`33.73 kB` gzip）  | `205.18 kB`（`34.27 kB` gzip）            | `+0.54 kB` gzip |
| `pnpm --filter web size`（4 项预算）                                                                                                      | 全部 OK                         | 全部 OK                                   | 通过            |

### 单元测试（Vitest）

- 受影响 26 个测试文件中 23 个文件（175 个用例）全部通过，覆盖 `Modal`、`decisionDialog`、`DropdownMenu`、`ContextMenu`、`CopyValueButton`、`CopyableError`、`Toast`、`Tooltip`、`SelectionBar`、`ListPagination`、`form-controls`、`dropdown-menu`、`select`、`Minimap`、`SelectedAnnotationCard`、`ToolGestureHintPill`、`OffboardingDialog`、`CapabilityDriftReviewDialog`、`PointCloudQualityPanel`、`AnnotationHistoryTimeline` 等。
- 另有 3 个测试文件存在与 PR-1 无关的本地环境/时间既有失败（按仓库规则不扩 scope 顺手修改）：
  - `TopBar.test.tsx`（3 用例）与 `WorkbenchShell.test.tsx`（7 用例）：本机 `node v26.14.0` 的 `undici` `RequestInit` 对 `jsdom@25` `AbortSignal` 报 `TypeError: RequestInit: Expected signal ("AbortSignal {}") to be an instance of AbortSignal`。
  - `RuntimeObservePanel.test.tsx`（3 用例）：用例写死 `generated_at: "2026-07-20T10:00:00Z"`，在当前日期 `2026-12-06` 下超过 3 分钟新鲜窗口导致超时；该文件其余 27 个用例（含“单一刷新按钮”）通过。

### 真实浏览器验证（`agent-browser` 会话 `pr1-motion-6a925a5b5639`，服务 `http://localhost:3000`）

- `/login`（浅色）：读取 `:root` 计算令牌（`--sc-ease-out`、`--sc-scale-press: 0.97`、`--sc-scale-choice: 0.985`、`--sc-lift-card: -2px`）；登录按钮悬停 `transform: none`，真实按下 `matrix(0.97, 0, 0, 0.97, 0, 0)`；切换 `reduced-motion` 后 `--sc-scale-press: 1`、`transitionProperty` 剔除 `transform`、按下 `transform: none`。
- `/overview`（深色 + 切浅色）：BugReportFAB 悬停 `transform: none`（原 `scale(1.08)` 已移除），按下 `matrix(0.97, 0, 0, 0.97, 0, 0)`；TopBar 刷新按钮悬停 `none`，按下 `matrix(0.97, 0, 0, 0.97, 0, 0)`；禁用态后退按钮按下 `transform: none`。
- 工作台（3D 与 2D 项目画布）：全页有效 `transition: all` 计数为 `0`；`[data-testid="tool-gesture-hint-pill"]` 为 `background-color, border-color, color, opacity`（`0.15s`）；`[data-testid="issue-fab"]` 正常动效下为 `background-color, border-color, color, translate, transform, opacity`（`0.3s`，验证 `:where(.sc-press)` 未覆盖显式工具类），减动效下收敛为 `background-color, border-color, color, opacity`；放大 2D 画布呼出 Minimap 后，`.viewportRect` 定位 `top: 0px; left: 0px`，过渡属性为 `transform`（`0.08s`），减动效下为 `none`；控制台页面错误为 `0`。
- 验收结束后已还原测试账号主题并关闭 `agent-browser` 会话。

---

## 2026-12-06 PR-2 验收汇总（分支 `dev`，提交 `4ffa1ecab`，`Springy` 方案）

### 变更范围（19 个前端源码文件 + 3 个测试文件）

- 弹层动效令牌与遮罩进度样式：`apps/web/src/styles/motion-overlays.css`、`apps/web/src/styles/shadcn.css`
- `shadcn/ui` 基础原语：`apps/web/src/components/shadcn/ui/{dialog-surface.ts,dialog.tsx,alert-dialog.tsx,sheet.tsx,popover.tsx,tooltip.tsx,select.tsx,dropdown-menu.tsx}`
- 业务弹层包装与生命周期：`apps/web/src/components/ui/{Modal.tsx,Tooltip.tsx,TooltipPanel.tsx,DropdownMenu.tsx,OpenMenuSurface.tsx,DropdownFormPanel.tsx}`、`apps/web/src/components/shell/{ShellPopover.tsx,SidebarDrawer.tsx}`、`apps/web/src/components/CommandPalette.tsx`
- 补充单元测试：`apps/web/src/components/ui/{Modal.test.tsx,Tooltip.test.tsx,DropdownMenu.test.tsx}`

### 静态、审计与体积测量

| 检查项                                                         | PR-1 基线                       | PR-2 实测结果                                 | 结论            |
| -------------------------------------------------------------- | ------------------------------- | --------------------------------------------- | --------------- |
| `pnpm --filter web typecheck`                                  | 退出码 0                        | 退出码 0                                      | 通过            |
| `pnpm --filter web lint`（含 `check-tw-tokens`、4 项结构检查） | 退出码 0                        | 退出码 0（0 errors，触及文件 0 warnings）     | 通过            |
| `pnpm lint:comments`                                           | 0 新增                          | 0 新增                                        | 通过            |
| `@animate-ui/cli audit`（PR-2 触及文件）                       | —                               | 0 缺陷（全合成层 `opacity/transform/filter`） | 通过            |
| `prettier --check` + `git diff --check`                        | 退出码 0                        | 退出码 0                                      | 通过            |
| 主入口 JS（`dist/assets/index-*.js`）                          | `394.87 kB`（`127.98 kB` gzip） | `394.87 kB`（`127.98 kB` gzip）               | `+0.00 kB` gzip |
| 主入口 CSS（`dist/assets/index-*.css`）                        | `205.18 kB`（`34.27 kB` gzip）  | `211.76 kB`（`34.98 kB` gzip）                | `+0.71 kB` gzip |
| `pnpm --filter web size`（4 项预算）                           | 全部 OK                         | 全部 OK                                       | 通过            |

### 单元测试（Vitest）

- 14 个受影响测试文件共 115 个用例全部通过：`Modal.test.tsx`（14）、`decisionDialog.test.tsx`（19）、`Tooltip.test.tsx`（3）、`DropdownMenu.test.tsx`（5）、`dropdown-menu.test.tsx`（1）、`select.test.tsx`（1）、`ShellPopover.test.tsx`（9）、`DeferredPopup.test.tsx`（1）、`WorkbenchSettingsDialog.test.tsx`（20）、`HotkeyCheatSheet.test.tsx`（21）、`GuidePanel.test.tsx`（6）、`MaskRepairSheet.test.tsx`（6）、`TaskMatchesSheet.test.tsx`（1）、`SensorCalibrationSheet.test.tsx`（8）。

### 真实浏览器验证（`agent-browser` 会话 `pr2-motion-verify`，服务 `http://localhost:3000`）

- 冷启动 `/login`：懒加载弹层脚本（`TooltipPanel`、`ActionMenuPanel`、`DropdownFormPanel`、`CommandPalette`、`vendor-motion`）加载数 `0`，`:root` 读取 `--sc-duration-spring-pop: 390ms`、`--sc-duration-spring-dialog: 680ms`、`--sc-duration-overlay: 400ms`。
- `ShellPopover`（通知 / 后台任务）：`transformOrigin: "0px 480px"`、`overscrollBehavior: "contain"`，入场 `opacity 180ms` + `transform/filter 390ms linear(...)`；Escape 退场保留 `data-ending-style` 与 `inert`、`pointerEvents: "none"` 跑完 `160ms` 后卸载并归还焦点；`Jobs` 浮层退场中途再次点击无缝重定目标回到打开态。
- `AccountMenu` 与 `/projects` 行操作菜单：入场 `220ms`（`origin` 指向触发器，`overscroll: contain`），退场 `150ms` 并归还焦点。
- `CommandPalette`（`surfaceRole="palette"`）：入场为平面缩放（`is3D: false`），聚焦搜索框；Escape 退场 `170ms`（含遮罩 `--sc-backdrop-progress: 1 -> 0`、`backdropFilter` 实时插值 `blur(1.30px)` 且遮罩 `opacity` 恒为 `1`），结束后卸载并归还焦点。
- `Modal`（`WhatsNew` 与 `WorkbenchSettingsDialog`，`surfaceRole="modal"`）：入场 `opacity 340ms` 先行，`transform/filter 680ms linear(...)` 伴随真实 3D `matrix3d(...)` 俯仰落位，静息态 `filter: none`；关闭 `200ms` 加速退场、遮罩 `--sc-backdrop-progress` `400ms` 缓慢清场（`260ms` 采样仍处于退场且 `pointerEvents: "none"`），全部结束后卸载并归还焦点。
- `FilterPanel` Popover、`Select`（项目数据管理）、`Sheet`（模型市场协议详情）：各自命中 `390ms/160ms`、`220ms/150ms` 与 `driver="pointer"` + `DRAWER_BACKDROP_CLASS`（无 `sc-dialog-backdrop` 冲突），键盘 Escape 关闭并归还焦点。
- 2D 工作台相邻 `ToolDock` Tooltip：冷悬停后进入 300ms 预热窗口，直接移到相邻工具按钮在 `30ms` 内即时切换（`data-tooltip-instant=""`、`transitionDuration: 0s`、同时仅 1 个 tooltip 无重叠）；离开空白处播放完整 `150ms` 退场；冷却超过 `300ms` 后恢复 `390ms` `spring.pop` 入场。
- 375px 移动端 `SidebarDrawer`：移除 `fixed` 冲突后由 `[data-slot="drawer-viewport"]` 统一承载定位，`left: 0, width: 320, height: 812`，内部切入通知子页 -> 返回导航 -> Escape 完整滑出卸载并归还焦点至汉堡按钮。
- 减动效（`prefers-reduced-motion: reduce`）：Modal、CommandPalette、ShellPopover、AccountMenu 全部收敛为 `transitionProperty: "opacity"`（`0.15s`）、`transform: "none"`、`filter: "none"`，遮罩 `0.15s` 淡出。
- 亮/暗主题视觉截屏复核通过（`ShellPopover`、`CommandPalette`、`Sheet`、亮色 `Modal`、375px 移动抽屉），控制台与页面报错均为 `0`。

---

## 2026-12-07 PR-3 验收汇总（分支 `dev`，提交 `f0d784d8b`，`Springy` 方案）

### 变更范围（10 个前端源码文件 + 2 个测试文件）

- 控件动效令牌与样式：`apps/web/src/styles/motion-controls.css`、`apps/web/src/styles/shadcn.css`
- `shadcn/ui` 共享控件：`apps/web/src/components/shadcn/ui/{tabs.tsx,toggle-group.tsx,switch-appearance.ts,checkbox.tsx}`
- GPU 合成层进度条重构：`apps/web/src/components/ui/ProgressBar.tsx`、`apps/web/src/components/shell/JobsBell.tsx`、`apps/web/src/pages/Workbench/shell/selectionCard/ConfidenceBar.tsx`、`apps/web/src/pages/Projects/TrainingDatasetCharts.tsx`
- 单元测试：`apps/web/src/components/shadcn/ui/form-controls.test.tsx`、`apps/web/src/components/ui/ProgressBar.test.tsx`

### 静态、审计与体积测量

| 检查项                                                         | PR-2 基线                       | PR-3 实测结果                                  | 结论            |
| -------------------------------------------------------------- | ------------------------------- | ---------------------------------------------- | --------------- |
| `pnpm --filter web typecheck`                                  | 退出码 0                        | 退出码 0                                       | 通过            |
| `pnpm --filter web lint`（含 `check-tw-tokens`、4 项结构检查） | 退出码 0                        | 退出码 0（0 errors，触及文件 0 warnings）      | 通过            |
| `pnpm lint:comments`                                           | 0 新增                          | 0 新增                                         | 通过            |
| `@animate-ui/cli audit`（目标 4 个进度条文件）                 | 6 处 `width(layout)`            | 0 处 `width(layout)`、0 处 `no-reduced-motion` | 清零            |
| `prettier --check` + `git diff --check`                        | 退出码 0                        | 退出码 0                                       | 通过            |
| 主入口 JS（`dist/assets/index-*.js`）                          | `394.87 kB`（`127.98 kB` gzip） | `394.87 kB`（`127.98 kB` gzip）                | `+0.00 kB` gzip |
| 主入口 CSS（`dist/assets/index-*.css`）                        | `211.76 kB`（`34.98 kB` gzip）  | `220.31 kB`（`36.20 kB` gzip）                 | `+1.22 kB` gzip |
| `pnpm --filter web size`（4 项预算）                           | 全部 OK                         | 全部 OK                                        | 通过            |

### 单元测试（Vitest）

- 7 个受影响测试文件共 87 个用例全部通过：`form-controls.test.tsx`（5）、`ProgressBar.test.tsx`（2）、`JobsBell.test.tsx`（27）、`NotificationsPopover.test.tsx`（9）、`TrainingDatasetCharts.test.tsx`（3）、`WorkbenchSettingsDialog.test.tsx`（20）、`HotkeyCheatSheet.test.tsx`（21）。

### 真实浏览器验证（`agent-browser` 会话 `pr3-live-verify`，服务 `http://localhost:3000`）

- `/overview`：项目列表 `ProgressBar` 全部采用 `transform: scaleX(...)`（`transitionProperty: "transform"`, `0.43s`, `width: ""`），10 次连续 `scaleX` 更新耗时 `0.1ms`、无布局属性变更；`NotificationsPopover` 8 项双行网格分段器保持 `borderRadius: 18px` 同心圆角，跨行点击「导出」对齐误差 `0px`（`zIndex: 0 < 1` 不遮字）；`JobsBell` 单行分段器高 `34px` 全圆角胶囊，点击「进行中」对齐误差 `0px`；概览页「近 7 天 / 近 30 天」与「关键变更 / 全部事件」同步升级。
- `/model-market`：`PageTabsList` 首帧 `data-activation-direction="none"`、`transitionProperty: "none"`，横向 `::after` 居中宽 `46px / 92px`（精确 `50%`、`borderRadius: 9999px`），`zIndex: 0 < 1`；点击第 3 项并在 `120ms`（`translate3d(161.182px, 33.5px, 0)`）中途快速改点第 2 项平滑转向 `direction: "left"`，落点对齐误差 `0px`。
- 2D 工作台 `WorkbenchSettingsDialog`：垂直页签指示条首帧 `direction: "none"`，`::after` 高 `13px`（与工作台 `text-sm` 字高一致）、宽 `2.5px` 圆角竖条，切换「标注显示」后 `direction: "down"` 且对齐误差 `0px`；内容区 `SettingsFieldControl`（`.border-0` 胶囊页签）自动隐藏下划线（`display: "none"`）；`Switch` 真实按住（`mouse down`）触发 `matrix(0.96, 0, 0, 0.96, 0, 0)` 与滑块液态拉长 `20px` 且完全位于轨道内（`insideTrack: true`）。
- 减动效（`prefers-reduced-motion: reduce`）：垂直 `TabsIndicator`、`SegmentedControlIndicator`、`SwitchThumb`、`ProgressBar` 全部收敛为 `transitionProperty: "none"`，控制台报错为 `0`。

---

## 2026-12-07 PR-4 验收汇总（分支 `dev`，提交 `3ee022c84`，`Origin Bloom` 方案）

### 变更范围（5 个前端源码文件 + 2 个测试文件）

- 主题切换样式与日夜旋转图标：`apps/web/src/styles/theme-transition.css`、`apps/web/src/styles/shadcn.css`
- 主题应用与 View Transition 编排：`apps/web/src/hooks/useTheme.ts`
- 管理端与工作台顶部栏按钮：`apps/web/src/components/shell/TopBar.tsx`、`apps/web/src/pages/Workbench/shell/Topbar.tsx`
- 单元测试：`apps/web/src/hooks/useTheme.test.ts`、`apps/web/src/components/shell/TopBar.test.tsx`

### 静态、审计与体积测量

| 检查项                                                         | PR-3 基线                       | PR-4 实测结果                                        | 结论            |
| -------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------- | --------------- |
| `pnpm --filter web typecheck`                                  | 退出码 0                        | 退出码 0                                             | 通过            |
| `pnpm --filter web lint`（含 `check-tw-tokens`、4 项结构检查） | 退出码 0                        | 退出码 0（0 errors，触及文件 0 warnings）            | 通过            |
| `pnpm lint:comments`                                           | 0 新增                          | 0 新增                                               | 通过            |
| `@animate-ui/cli audit`（PR-4 触及 4 文件）                    | —                               | 4/4 文件均含减动效路径，0 项 A 类缺陷                | 通过            |
| `prettier --check` + `git diff --check`                        | 退出码 0                        | 退出码 0                                             | 通过            |
| 主入口 JS（`dist/assets/index-*.js`）                          | `394.87 kB`（`127.98 kB` gzip） | `397.37 kB`（`128.67 kB` gzip）                      | `+0.69 kB` gzip |
| 主入口 CSS（`dist/assets/index-*.css`）                        | `220.31 kB`（`36.20 kB` gzip）  | `222.63 kB`（`36.61 kB` gzip）                       | `+0.41 kB` gzip |
| `pnpm --filter web size`（4 项预算）                           | 全部 OK                         | 全部 OK（合计增量 `+1.10 kB` gzip <= `1.5 kB` 阈值） | 通过            |

### 单元测试（Vitest）

- `src/hooks/useTheme.test.ts`（9/9 通过）：覆盖登出态写本地、登录态同步服务端、初始采纳服务端主题、post-mount hydration、Origin Bloom `types: ["theme"]` 与多消费者同步、减动效跳过、工作台密度强制跳过、对象参数降级回调与异常回退，以及连续 5 次快切零残留。
- `src/pages/Workbench/shell/Topbar.test.tsx`（11/11 通过）。
- `src/components/shell/TopBar.test.tsx`（9/9 非 `AbortSignal` 用例通过，含新增主题按钮 `origin` 传参与焦点保留用例；另 3 个路由导航搜索用例仍为本机 Node v26 `undici` `AbortSignal` 与 `jsdom@25` 既有环境冲突，与 PR-4 无关）。

### 真实浏览器验证（`agent-browser` 会话 `pr4-live-verify`，服务 `http://localhost:3000`）

- `/overview`：点击顶部栏日夜按钮（坐标 `(1409px, 24px)`），触发 `startViewTransition({ update, types: ["theme"] })`、`--sc-theme-origin-r: 1660px`、`data-theme-transition="radial"`；深->浅与浅->深双方向均零色差拖影，焦点始终保留在日夜按钮上，`aria-label` 同步切为「当前日间，切到夜间」/「当前夜间，切到日间」，图标 `.sc-theme-icon-glyph` 命中 `data-entering="true"`，结束后无残留 `data-theme-switching` / `data-theme-transition`。
- `/datasets`：连续 5 次点击日夜按钮后 `data-theme-switching` 与 `data-theme-transition` 残留均为 `false`。
- 减动效（`prefers-reduced-motion: reduce`）：`startViewTransition` 调用次数 `0`，走单帧抑制瞬切，图标动画收敛为 `sc-theme-icon-reduce`（120ms 纯淡入），焦点保留。
- 2D 工作台（`/projects/c738b92f-f6f9-4255-a201-ebfeede63abe/annotate`，`[data-density="workbench"]`）：深->浅与浅->深往返切换期间 `startViewTransition` 调用次数恒为 `0`，单帧瞬切无闪烁，焦点停留在按钮上且已还原初始主题，控制台报错 `0`。

---

## 2026-12-07 PR-5 验收汇总（分支 `dev`，提交 `8b88c6cd0`，`More 物理细腻档`）

### 变更范围（依赖/构建/lint 5 文件 + 前端源码 14 文件 + 测试/配置 4 文件）

- 依赖、分包与约束：`apps/web/package.json`、`pnpm-lock.yaml`（`+5` 包：`@animate-ui/react@2.4.6`、`motion@14.14.0`、`framer-motion`、`motion-dom`、`motion-utils`；零 `radix-ui`/`@base-ui/react`/`react-aria-components`）、`apps/web/vite.config.ts`、`apps/web/.size-limit.json`、`apps/web/eslint.config.js`
- CSS 令牌同源与样式：`apps/web/src/styles/shadcn.css`（`css-timing.mjs` 精确 `linear()` 曲线回填）、`apps/web/src/styles/motion-controls.css`（`.sc-sidebar-shell` 与 `.sc-copy-icon-glyph`）
- 隔离懒加载 Motion 层与动态图标：`apps/web/src/components/motion/{MotionRuntimeContext.tsx,AppMotionProvider.tsx}`、`apps/web/src/components/animate-ui/icons/{icon.tsx,bell.tsx,refresh-cw.tsx,check.tsx}`、`apps/web/src/components/shell/AppShell.tsx`
- 4 组微交互组件：`apps/web/src/components/ui/{CopyButton.tsx,CopyValueButton.tsx,SelectionBar.tsx}`、`apps/web/src/components/shell/{Sidebar.tsx,TopBar.tsx,NotificationsPopover.tsx}`
- 单元测试与测试底座：`apps/web/vitest.setup.ts`（`IntersectionObserver` jsdom stub）、`apps/web/src/components/ui/{CopyValueButton.test.tsx,SelectionBar.test.tsx}`、`apps/web/src/components/shell/Sidebar.test.tsx`

### 关键架构决策

- 首次构建发现直接导入 `@animate-ui/react/icons` 会间接拉入 `motion` 全量 `domMax`（含 `Drag`、`LayoutGroup`、`projection`），使 `vendor-motion` 达到 `162.74 KiB`（超出 `160 KB` 预算）且在 `prefers-reduced-motion: reduce` 下 `CheckIcon` 会停留在 `pathLength: 0, opacity: 0` 不可见状态。
- 改为在 `AppMotionProvider.tsx` 挂载 `<LazyMotion features={domAnimation} strict>` 并新增本地轻量基础层 `components/animate-ui/icons/icon.tsx`（基于 `m` 与 `@animate-ui/react/utils/motion`），使 `vendor-motion` 降至 `99.23 KiB`（`36.66 kB` gzip，节省 `63.5 KiB`），并保证减动效下受控 `CheckIcon` 立即呈现终态。

### 静态、审计与体积测量

| 检查项                                                         | PR-4 基线                       | PR-5 实测结果                                            | 结论            |
| -------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------- | --------------- |
| `pnpm --filter web typecheck`                                  | 退出码 0                        | 退出码 0                                                 | 通过            |
| `pnpm --filter web lint`（含 `check-tw-tokens`、4 项结构检查） | 退出码 0                        | 退出码 0（0 errors，触及文件 0 warnings）                | 通过            |
| `pnpm lint:comments`                                           | 0 新增                          | 0 新增                                                   | 通过            |
| ESLint 禁止导入 `@animate-ui/react/primitives/radix-ui/dialog` | —                               | 退出码 1，报 `no-restricted-imports` 错误                | 通过            |
| `@animate-ui/cli audit`（PR-5 触及 14 文件）                   | —                               | 4/4 动效文件含减动效路径，0 项 A 类缺陷                  | 通过            |
| `prettier --check` + `git diff --check`                        | 退出码 0                        | 退出码 0                                                 | 通过            |
| `vendor-motion`（`dist/assets/vendor-motion-*.js`）            | —                               | `99.23 KiB`（`101.61 kB` / `36.66 kB` gzip <= `160 KB`） | 通过            |
| 主入口 JS（`dist/assets/index-*.js`）                          | `397.37 kB`（`128.67 kB` gzip） | `398.29 kB`（`128.95 kB` gzip）                          | `+0.28 kB` gzip |
| 主入口 CSS（`dist/assets/index-*.css`）                        | `222.63 kB`（`36.61 kB` gzip）  | `224.70 kB`（`37.30 kB` gzip）                           | `+0.69 kB` gzip |
| `pnpm --filter web size`（5 项预算）                           | 4 项全部 OK                     | 5 项全部 OK（`vendor-motion` 留余 `60.8 KB`）            | 通过            |

### 单元测试（Vitest）

- `src/components/ui/CopyValueButton.test.tsx`（8/8 通过）：含新增 `<AppMotionProvider>` 下点击复制保留焦点、常驻 `role="status"` 播报「已复制 ID」与 2000ms 自动清空复原用例。
- `src/components/ui/CopyableError.test.tsx`（5/5 通过）。
- `src/components/ui/SelectionBar.test.tsx`（8/8 通过）：含新增 `<AppMotionProvider>` 下 `count: 2 -> 0` 退场期间挂 `inert` / `data-exiting` 以及中途重选 `count: 1` 即刻解除 `inert` 恢复交互用例。
- `src/components/shell/Sidebar.test.tsx`（28/28 通过）：含新增 `<AppMotionProvider>` 下指针拖拽切换 `data-dragging="true"` 与收起后子面板挂 `inert` 用例。
- `src/components/shell/NotificationsPopover.test.tsx`（9/9 通过）。
- `src/components/shell/TopBar.test.tsx`：3 条路由导航用例仍为本机 Node v26 `undici` `AbortSignal` 与 `jsdom@25` 既有环境冲突，与 PR-5 无关。

### 冷路由网络审计与真实浏览器验证

- **生产构建冷路由零加载审计**（`agent-browser` 会话 `pr5-cold-audit`，临时 `vite preview` 端口 `4173`，验收后已关闭服务与会话）：
  - 冷访问 `/login`：仅加载 `index-BddeykvP.js` 与 `vendor-react-DiY5XEFm.js`，`motionMatches: []`（`0` 请求），控制台报错 `0`。
  - 登录后访问 `/overview`：按需懒加载 `vendor-motion-B5U3_d2L.js`，控制台报错 `0`。
  - 清空请求日志后冷导航 `/projects/c738b92f-f6f9-4255-a201-ebfeede63abe/annotate`（`data-density="workbench"`，97 个 JS 模块）：`motionMatches: []` 且 `network requests --filter vendor-motion` 为 `0` 请求，控制台报错 `0`。
- **交互实机验证**（`agent-browser` 会话 `pr5-live-verify` 与 `pr5-sidebar-reduce`，服务 `http://localhost:3000`）：
  - `/overview` `CopyValueButton`：真实点击后 `data-copied="true"`、按钮保持聚焦、`role="status"` 播报「已复制 ID」、描边画勾 `pathLength="1"` / `stroke-width="1.6"`；2 秒后自动恢复复制图标且焦点不丢、状态清空。
  - `/dashboard` `Sidebar`：收起触发 `0.28s width` 平滑过渡（`80ms` 采得 `264.828px`、子面板 `inert: true`），完全收起 `56px` 后可平滑展开回 `284px`；指针拖拽分隔条期间 `data-dragging="true"`、`transitionDuration: "0s"` 立即跟手到 `308px`，松手恢复 `0.28s`。
  - `/dashboard` `Bell` 与 `RefreshCw` 悬停：真实鼠标悬停按钮后，通知铃铛本体旋转且铃舌跟动（`translateX(-5.45px)`），刷新图标执行弹簧 `360°` 旋转；`stroke-width="1.6"` 与周边 Lucide 图标一致。
  - `/projects/.../data-manager` `SelectionBar`：勾选后弹出，取消勾选 `40ms` 时处于退场（`inert: true`、`data-exiting`、`opacity: 0.20`、`translateY(11.2px)`），`260ms` 后干净卸载；在退场 `40ms` 中途再次勾选立即打断退场并清除 `inert` 与 `data-exiting`。
  - 减动效（`prefers-reduced-motion: reduce`）：`Bell`/`RefreshCw` 悬停 `transform: none`；`CopyValueButton` 点击后 `Check` 图标立即满不透明度显示（`opacity: 1, pathLength: 1`）；`SelectionBar` 仅淡入淡出无位移（`transform: none`）且退场保持 `inert`；修复 `.sc-sidebar-shell` 减动效 CSS 选择器特异性后，侧边栏确认 `transitionProperty: "none"`、`transitionDuration: "0s"`。控制台报错均为 `0`。

---

## 2026-12-07 PR-6 验收汇总（分支 `dev`，提交 `b9efa06cd`，`Editorial · 标准物理` 方案）

### 变更范围（核心动效与组件 14 个前端源码文件 + 3 个新增单测 + 设计门禁与文档）

- 懒加载动效运行时扩展：`apps/web/src/components/motion/{MotionRuntimeContext.tsx,AppMotionProvider.tsx}`（新增 `CountingValueMotion`、`WizardStepMotion`、`WizardActionMotion`、`EmptyEntranceMotion`，严格运行于 `<LazyMotion features={domAnimation} strict>`）
- 零 Motion 桥接与组件接入：`apps/web/src/components/ui/{StatCard.tsx,WizardStepTransition.tsx,listStyles.ts}`、`apps/web/src/components/shadcn/ui/{empty.tsx,sheet.tsx}`、`apps/web/src/styles/motion-controls.css`
- 概览与仪表盘 KPI 计数启用：`apps/web/src/pages/Dashboard/{AdminDashboard.tsx,ProjectOverview.tsx,ViewerDashboard.tsx,ReviewerDashboard.tsx,AnnotatorDashboard.tsx,overview/OverviewModelCostSection.tsx}`
- 多步向导切步、自动高度与 GPU 进度条：`apps/web/src/components/projects/{CreateProjectWizard.tsx,CreateProjectWizard.module.css,steps/Step7Success.tsx}`、`apps/web/src/components/datasets/{ImportDatasetWizard.tsx,ImportDatasetWizard.module.css}`
- 新增单元测试：`apps/web/src/components/ui/{StatCard.test.tsx,WizardStepTransition.test.tsx}`、`apps/web/src/components/shadcn/ui/empty.test.tsx`
- 文档沉淀：`CHANGELOG.md`（`Unreleased` 段）与 `YOAO-Labs/YOAO-Docs` `dev/reference/design-system.md`（新增「动效系统与双层架构」章节）

### 关键实机排障与修复

- 在真实 3D 俯仰入场 `Modal` 中，`getBoundingClientRect().height` 受祖先变换投影影响测得缩略高度导致复选框底部裁切；改用未受变换影响的 `node.offsetHeight` 后实测 `lastBoxVisible: true`（`404px / 406px`）。
- 首次实测 `CreateProjectWizard` 第 1 步至第 2 步切步时，因 `autoHeight` 布尔切换导致外层容器更换节点类型、使 `<AnimatePresence>` 重建未播放退场动画；改为统一保留同一 `<m.div>` 包装层按 `autoHeight` 切换目标高度，复测确认 `step1To2Exiting: 1`、`step1To2Inert: 1`。

### 静态、审计与体积测量

| 检查项                                                         | PR-5 基线                       | PR-6 实测结果                                                                         | 结论 |
| -------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------- | ---- |
| `pnpm --filter web typecheck`                                  | 退出码 0                        | 退出码 0                                                                              | 通过 |
| `pnpm --filter web lint`（含 `check-tw-tokens`、4 项结构检查） | 退出码 0                        | 退出码 0（0 errors，触及文件 0 warnings）                                             | 通过 |
| `pnpm lint:comments`（PR-6 触及文件）                          | 0 新增                          | 0 新增（工作区既有 `Caddyfile.lan-prod` 2 处属范围外）                                | 通过 |
| `@animate-ui/cli audit`（PR-6 触及 11 文件）                   | —                               | 4/4 动效文件含减动效路径，0 项 A 类违规（消除 `ImportDatasetWizard` `width(layout)`） | 通过 |
| `git diff --check`                                             | 退出码 0                        | 退出码 0                                                                              | 通过 |
| `vendor-motion`（`dist/assets/vendor-motion-*.js`）            | `99.23 KiB`（`36.66 kB` gzip）  | `121.47 KiB`（`124.38 kB` / `43.46 kB` gzip <= `160 KB`）                             | 通过 |
| 主入口 JS（`dist/assets/index-*.js`）                          | `398.29 kB`（`128.95 kB` gzip） | `389.01 KiB`（`398.34 kB` / `126.71 kB` gzip）                                        | 通过 |
| 主入口 CSS（`dist/assets/index-*.css`）                        | `224.70 kB`（`37.30 kB` gzip）  | `220.00 KiB`（`36.54 kB` gzip）                                                       | 通过 |
| `pnpm --filter web size`（5 项预算）                           | 5 项全部 OK                     | 5 项全部 OK（`vendor-motion` 留余 `38.5 KB`）                                         | 通过 |

### 单元测试（Vitest）

- 11 个受影响与新增测试文件共 112 个用例全部通过：`StatCard.test.tsx`（3）、`WizardStepTransition.test.tsx`（2）、`empty.test.tsx`（2）、`CreateProjectWizard.test.tsx`（7）、`ImportDatasetWizard.test.tsx`（22）、`AdminDashboard.test.tsx`（14）、`AdminProjectsDashboard.test.tsx`（7）、`DashboardPage.test.tsx`（14）、`AnnotatorDashboard.test.tsx`（17）、`ReviewerDashboard.test.tsx`（15）、`ViewerDashboard.test.tsx`（9）。

### 冷路由审计、设计门禁与真实浏览器验证

- **生产构建冷路由零加载审计**（`agent-browser` 会话 `pr6-cold-audit` / `pr6-cold-wb`，临时 `vite preview` 端口 `4174`，验收后已关闭进程与会话）：
  - 冷访问 `/login`：仅加载 `index-BDN-wCz3.js` 与 `vendor-react-DiY5XEFm.js`，`motionMatches: []`（`0` 请求）。
  - 登录后访问 `/overview`：按需懒加载 `vendor-motion-1-wQQ1FW.js`。
  - 冷访问 `/projects/c1e3aad0-924d-5798-8bfa-279580f14c2b/annotate`（`density: "workbench"`，99 个 JS 模块）：`motionMatches: []`（`0` 请求），控制台报错 `0`。
- **交互实机验证**（`agent-browser` 会话 `pr6-live-verify` / `pr6-step12-check`，服务 `http://localhost:3000`）：
  - `/overview`（亮/暗双主题 + `1440×900` / `375×812`）：7 处 KPI 命中 `[data-slot="stat-counting-value"]`，`tabular-nums: true`，无障碍终值完整（`7` / `7` / `61` / `84` / `0` / `0.0%` / `$0.0000`），LCP `672ms`，`375px` 零水平溢出。
  - `CreateProjectWizard`：第 1->2 步离场 `step1To2Exiting: 1`、`step1To2Inert: 1`，焦点落位 `H3`「第 2 步：类别」；第 4 步勾选「启用 AI 预标注」容器高度 `76px -> 231px` 平滑跟随；回退第 3 步焦点准确落位「第 3 步：属性」。
  - `ImportDatasetWizard`：第 1->2 步离场 `importExiting: 1`、`importInert: 1`，焦点落位「第 2 步：基本信息」；切至「3D 点云」容器高度 `359px -> 477px` 平滑展开；回退第 1 步焦点落位「第 1 步：选择来源」。
  - 减动效（`prefers-reduced-motion: reduce`）：`/overview` 7 处 KPI 首帧直接呈现终值，控制台报错 `0`。
- **7 页设计门禁巡检**（`agent-browser` 会话 `pr6-design-gate` / `pr6-design-gate-tabs`）：
  - 实机巡检 `/overview`、`/dashboard`、`/datasets`、`/projects/:id/settings`、`/settings`（含 `system`/`notifications`）、`/model-market`（含 `runtime`/`registry`）与 `/training`：零多余嵌套卡片、零水平溢出；补齐 `CreateProjectWizard`、`ImportDatasetWizard`、`SheetContent` 与 `listStyles.viewport` 的 `overscroll-behavior: contain`，统一 `CreateProjectWizard.module.css` `.unitChip` 为 `var(--radius-md)`。

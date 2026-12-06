# PR-1 执行与验收记录

计划文档：[1796485197_animate-ui-motion-and-ui-optimization.md](../../1796485197_animate-ui-motion-and-ui-optimization.md)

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

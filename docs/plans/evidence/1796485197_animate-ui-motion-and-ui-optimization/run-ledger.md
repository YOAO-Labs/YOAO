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

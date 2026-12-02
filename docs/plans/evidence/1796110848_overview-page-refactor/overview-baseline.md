# 平台概览 `/overview` 基线与原型记录

## 测量环境

- 工作树：`ui/ui-upgrade`，当前 `HEAD` 为 `37e1104ec`（含未提交的管理页面结构统一改动）。
- 运行实例：`http://127.0.0.1:3100/overview`（`pnpm dev:worktree` 的 `dev` 环境，内置 `admin` 超级管理员账号与 12 个测试项目）。
- 浏览器会话：`agent-browser` 独立命名会话 `overview-plan-inspect-8d5799`，暗色主题，左侧主导航展开（宽 `220px`）。
- 坐标系：以 `<main>` 内容滚动区左上角为 `(0, 0)`，`y` 含 `scrollTop`。

## 现状 DOM 与布局实测（1440 × 900）

- 主滚动区高度：`clientHeight = 852px`，`scrollHeight = 1162px`。
- 标题层级：`h1` 共 1 个（`平台概览`，`24px/32px/600`，`x=28, y=20`），`h2` 共 **0 个**，`h3` 共 6 个（`14px/20px/600`），跳过了 `PageSection` 的 `h2` 层级。
- 纵向区块与容器混用：
  1. `PageHeader`：`x=28, y=20, w=1149, h=56`。
  2. `StatStrip`：`x=28, y=96, w=1149, h=80`（扁平上下细线四列）。
  3. 快捷按钮组：`x=28, y=188, w=1149, h=76`（`成员绩效` 使用了侧栏改名前的旧称；`失败预测管理` 在失败数为 0 时常驻黄色警告图标；`pb-5` 叠加下一容器 `mt-5` 形成 `40px` 空白断层）。
  4. 主辅分栏：`x=28, y=284, w=1149, h=838`，`min-[1200px]:grid-cols-[minmax(0,1fr)_300px]`。
- 页面上共渲染 **5 个带阴影与圆角边框的布局包装 `Card`**（`.surface-shadow-sm`，`border-radius: 10px`）：
  1. `项目状态分布`：`x=28, y=284, w=407, h=228`（仅展示 4 个状态计数条）。
  2. `用户角色分布`：`x=451, y=284, w=407, h=228`。
  3. `最近项目`：`x=28, y=532, w=829, h=386`（内部表格固定 `min-w-[760px]`，调用全量 `useProjects()` 后在前端截取 5 条，缺少任务进度列）。
  4. `30 天注册来源`：`x=877, y=284, w=300, h=136`（无注册时占 136px 空白卡片）。
  5. `近期审计活动`：`x=877, y=440, w=300, h=416`（8 条记录全部为 `admin 登录` 与未翻译的 `qa auth.logout`，目标类型直接显示英文 `user`，右下角最后一条时间与悬浮反馈按钮重叠）。
- 底部脱离卡片的孤立区块：`模型服务· 预测成本` 标题位于 `x=44, y=961`（残留 `px-4` 卡片内边距导致与页面左边界 `x=28` 错位 `16px`，`backendsTotal === 0` 时直接隐藏历史调用与成本统计，且未使用 `StatStrip`）。

## 窄桌面断点实测（1280 × 800）

- `min-[1200px]` 双栏仍在生效，右侧固定占去 `300px` 加 `20px` 间距，左栏仅剩约 `669px`。
- `最近项目` 表格强制 `min-w-[760px]`，导致每行最右侧的 `打开 >` 按钮被裁切在横向滚动区之外。

## 原型对比测量（1280 × 800 与 1440 × 900）

临时静态原型位于会话草稿目录（未写入仓库工作树），在独立会话 `overview-proto-8d5799` 中对比了两种无卡片布局：

- 方案 A（全宽分层加底部双栏）：1280 × 800 下项目表可用宽度 `1002px`，`overflowX = false`；1440 × 900 首屏完整容纳页头、核心指标条、`项目进展`（含状态比例条与前 4 至 5 行项目）及 `模型服务与预测成本` 指标条。
- 方案 B（常驻 `1fr + 360px` 双栏）：1280 × 800 下左栏仅宽 `618px`，右栏 `360px` 内 `近 30 天注册来源` 与 `近期业务活动` 页头控件发生折行挤压。结论采用方案 A。

## 实施后验收记录（2026-12-01）

### 产物体积对比

- 改动前基线：`index-*.js` 最大 `380.1 KB / 730.0 KB`，`AdminDashboard-BftbRwXy.js` 为 `17,589 B`（`17.59 kB`）。
- 改动后最终：`index-*.js` 最大 `380.2 KB / 730.0 KB`（`+0.1 KB`），`AdminDashboard-DoR_yaNP.js` 为 `23,153 B`（`23.15 kB`，包含首次引入的 `PageSection` 与 `Tooltip` 依赖以及按服务拆分明细表）；`vendor-konva`、`vendor-markdown`、`vendor-dockview` 均未变化，`pnpm --filter web size` 全部 `[OK]`。

### 多视口实机探针（`http://127.0.0.1:3100/overview`，会话 `overview-verify-8d5799` / `overview-final-8d5799`）

- `1440 × 900`（明暗双主题）：`h1Count = 1`（`平台概览`，`24px/32px/600`，`x=28, y=20`）；4 个 `h2` 均为 `16px/24px/600`（`项目进展` `x=28, y=202`、`模型服务与预测成本` `x=28, y=633`、`团队构成与注册` `x=28, y=776`、`近期业务活动` `x=619, y=777`）；`shadowCardCount = 0`；项目表 `clientWidth = scrollWidth = 1147`（`clipped = false`）；`pageOverflowX = false`。
- `1280 × 800`：项目表 `clientWidth = scrollWidth = 987`（`clipped = false`），`shadowCardCount = 0`，`pageOverflowX = false`。
- `1920 × 1080`：`pageX = 103`，`h1` 与左列 `h2` 均位于 `x=131`，项目表 `clientWidth = scrollWidth = 1422`（`clipped = false`），`shadowCardCount = 0`。
- `390 × 844`：`h1` 位于 `x=16, y=16`，双栏折叠为单列，`pageOverflowX = false`，宽表仅在局部容器内横向滚动。
- 交互与控制台核查：点击状态比例条「进行中 12」跳转到 `/dashboard?status=in_progress`；点击 `近 7 天` 与 `全部事件` 正常切换；`/overview`（`项目设置` 与 `打开工作台`）与 `/dashboard`（`打开工作台` 与 `更多操作`）行内图标按钮均为 `32 × 32` 纯图标并带完整 `aria-label` 与 `Tooltip`；`agent-browser errors` 为空。

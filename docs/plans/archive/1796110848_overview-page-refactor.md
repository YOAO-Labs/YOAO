# 平台概览页面重构（`/overview`）

状态：已实施（PR1 至 PR3 已按推荐方案 D1–D4 在 `ui/ui-upgrade` 落地，并同步采纳维护者对 `/overview` 与 `/dashboard` 项目行纯图标操作按钮的反馈）。范围限于超级管理员专属路由 `/overview`（`apps/web/src/pages/Dashboard/AdminDashboard.tsx` 及其拆分出的子模块、`apps/web/src/components/layout/PageSection.tsx` 对齐微调、`apps/web/src/pages/Dashboard/AdminProjectsDashboard.tsx` 行内工作台图标按钮、`apps/web/src/utils/auditLabels.ts`、对应单测与用户手册说明），不修改后端接口协议、数据库结构、主题色令牌或其他角色的 `/dashboard` 视图。现状测量与落地实机记录见[基线与验收记录](../evidence/1796110848_overview-page-refactor/overview-baseline.md)。

## 要改变什么

超级管理员进入 `/overview` 时，页面不再混用五种容器样式与失衡的 `1fr + 300px` 分栏，而是遵循扁平无卡片规范与统一的 `Page`、`PageHeader`、`StatStrip`、`PageSection` 层级：先看全局规模与非零待办异常，再看带真实任务进度的最近项目与状态占比，随后是模型服务在线状态与预测开销，最后在底部等宽双栏查看团队构成与过滤掉登录刷屏的关键业务活动。在 1280px 至 1920px 桌面视口下，最近项目表不再发生按钮裁切，页面上的装饰性外框 `Card` 数量从 5 个降为 0 个。

PR 按以下顺序串行落地（三者均修改 `AdminDashboard.tsx` 与 `AdminDashboard.test.tsx`）：

1. `PR1` 页面外壳收敛、条件异常条与项目进展分区。从当前 `ui/ui-upgrade` 分支拉取，改交互布局，合并前需维护者评审。
2. `PR2` 模型服务与预测成本分区重构。依赖 `PR1`。
3. `PR3` 团队构成与近期业务活动底部双栏、审计标签补齐及文档同步。依赖 `PR1`、`PR2`，改审计默认筛选交互，合并前需维护者评审。

每个 PR 允许触碰的文件范围：

- `PR1`：`apps/web/src/pages/Dashboard/AdminDashboard.tsx`、`apps/web/src/pages/Dashboard/AdminDashboard.test.tsx`、新增 `apps/web/src/pages/Dashboard/overview/OverviewAttentionBar.tsx`、新增 `apps/web/src/pages/Dashboard/overview/OverviewProjectsSection.tsx`。
- `PR2`：`apps/web/src/pages/Dashboard/AdminDashboard.tsx`、`apps/web/src/pages/Dashboard/AdminDashboard.test.tsx`、新增 `apps/web/src/pages/Dashboard/overview/OverviewModelCostSection.tsx`。
- `PR3`：`apps/web/src/pages/Dashboard/AdminDashboard.tsx`、`apps/web/src/pages/Dashboard/AdminDashboard.test.tsx`、`apps/web/src/utils/auditLabels.ts`、新增 `apps/web/src/utils/auditLabels.test.ts`、新增 `apps/web/src/pages/Dashboard/overview/OverviewTeamSection.tsx`、新增 `apps/web/src/pages/Dashboard/overview/OverviewAuditSection.tsx`、`CHANGELOG.md`，以及 `YOAO-Labs/YOAO-Docs` 仓库的 `user-guide/superadmin/index.md`（独立 PR）。

## 现状问题

1440 × 900 与 1280 × 800 实测暴露出七处结构与数据缺陷：

1. **五处布局型 `Card` 与孤立底栏并存，违反无卡片规范。** `项目状态分布`、`用户角色分布`、`最近项目`、`30 天注册来源`、`近期审计活动` 全部使用带阴影与圆角的 `Card` 作为布局外壳；而底部的 `模型服务· 预测成本` 去掉 `Card` 后仍残留 `px-4` 内边距，导致标题左边界在 `x=44`，与页面左边界 `x=28` 错位 `16px`，内部四个 `StatCard` 未包裹在 `StatStrip` 中。
2. **缺少 `h2` 区块层级。** 整页只有 1 个 `h1` 和 6 个 `h3`，未使用 `PageSection` 输出 `16px/24px/600` 的 `h2`。
3. **常驻入口噪音与 40px 空白断层。** `StatStrip` 下方常驻两个幽灵大按钮：`成员绩效` 仍使用改名前的旧称（导航表已改为 `标注员绩效`），`失败预测管理` 在失败数为 0 时也常驻琥珀色警告图标且不展示数量；按钮组 `pb-5` 与下方容器 `mt-5` 叠加出 `40px` 空洞；而真正的待办 `AI 预标注队列` 却用另一套嵌套边框选择器包在 `Card` 里。
4. **`1fr + 300px` 非对称分栏在 1280 宽下裁切项目操作，在右栏挤压审计列表。** 1280 × 800 下左栏仅宽约 `669px`，`最近项目` 表格硬编码 `min-w-[760px]`，把每行的 `打开` 按钮裁出视口；右栏固定 `300px` 过窄，`近期审计活动` 每行被迫折行，且底部与右下角 Bug 反馈悬浮按钮重叠。
5. **项目数据请求未分页且缺少进度列。** `AdminDashboard` 调用 `useProjects()` 拉取全量项目数组再截取 5 条，表格只显示成员数与状态，缺少核心的 `已完成 / 总任务` 进度；上方的 `项目状态分布` 用 `228px` 高的卡片仅展示四个整数。
6. **模型成本在无在线注册服务时误隐藏历史账单，且丢弃按服务拆分数据。** `backendsTotal === 0` 时直接渲染空态，隐藏过去 7 天或 30 天已产生的调用与费用；后端 `/dashboard/admin/prediction-cost-stats` 已返回 `by_backend` 明细，前端未消费。
7. **近期审计被登录登出刷屏，且存在未翻译标识。** `business_only: true` 仅排除 `http.*`，不排除 `auth.login` 与 `auth.logout`，导致 8 个槽位全部被日常登录占满；`auditLabels.ts` 缺少 `auth.logout` 映射（页面直接露出英文 `auth.logout`）及 `target_type` 中文映射（页面直接露出 `user`）；部分统计数值混用了等宽字体类 `mono` 而非 `tabular-nums`。

## 目标结构与代码形状

对比过两种页面布局与两种模块拆分：

- **页面布局采用方案 A（全宽分层加底部等宽双栏）。** 顶部依次是 `PageHeader`、核心四指标 `StatStrip`、仅在有待办或异常时出现的扁平提醒条 `OverviewAttentionBar`，随后是全宽的 `项目进展` 与全宽的 `模型服务与预测成本`，最后在 `lg:grid-cols-2` 等宽双栏放置 `团队构成与注册` 和 `近期业务活动`。备选方案 B（常驻 `1fr + 360px` 双栏）在 1280 宽下仅给左栏留 `618px`，且右栏文案仍会折行，故不采用。
- **模块结构采用路由协调器加四个职责单一的分区组件。** 保留 `pages/Dashboard/AdminDashboard.tsx` 作为路由入口（避免改动 `App.tsx` 与 `check-page-shell.mjs` 路径），只持有页面壳层、新建项目与导入数据集弹窗状态、顶层 `useAdminStats()`；分页项目查询、模型成本时间窗状态、审计筛选状态分别下沉到各自子组件，单个接口慢查询或报错不会卸载整页或闪烁掉 `PageHeader`。不引入只在概览页调用一次的通用面板包装组件，直接使用现有的 `PageSection`、`StatStrip` 与 `listStyles`。

```text
<Page>                                      max-w 1480px，layout="flow"
├─ <PageHeader>                             h1 = NAV.overview.label，刷新失败告警放入 notice
├─ <StatStrip>                              用户总数 / 项目总数 / 任务总量 / 标注总量
├─ <OverviewAttentionBar>                   全为 0 时返回 null；非 0 时展示扁平语义状态链接条
└─ <div class="flex flex-col gap-8">
   ├─ <PageSection title="项目进展">        h2；右上角「查看全部项目」链向 /dashboard
   │  ├─ 状态比例条与可点击筛选图例          进行中 / 待审核 / 已完成 / 已归档 -> /dashboard?status=...
   │  └─ listStyles 表格（5 行）            useProjectPage({ page: 1, page_size: 5 })，含任务进度列
   ├─ <PageSection title="模型服务与预测成本"> h2 + 在线 Badge；操作区含 7d/30d 切换、失败记录、模型市场
   │  ├─ <StatStrip>                        本期调用数 / 平均耗时（含 P95）/ 失败率 / 总成本（含 tokens）
   │  └─ 按服务拆分简表（可选）              by_backend 非空时展示前 5 个服务的调用、失败、耗时与成本
   └─ <div class="grid gap-8 lg:grid-cols-2">
      ├─ <PageSection title="团队构成与注册"> h2；操作区链向「标注员绩效」与「用户与权限」
      │  ├─ 角色分布扁平行                  border-y + divide-y，人数与占比使用 tabular-nums
      │  └─ 近 30 天注册来源                有数据时渲染邀请/开放堆叠柱图；为 0 时收缩为单行说明
      └─ <PageSection title="近期业务活动">  h2；操作区含「关键变更 / 全部事件」切换与「查看全部」
         └─ 业务事件扁平行（最多 6 条）      默认过滤 auth.*，使用中文动作与中文目标类型标签
```

```ts
// apps/web/src/pages/Dashboard/overview/OverviewAttentionBar.tsx（PR1）
export interface OverviewAttentionBarProps {
  preAnnotatedBatches: number;
  failedPredictions: number;
  mlBackendsTotal: number;
  mlBackendsConnected: number;
}
export function OverviewAttentionBar(props: OverviewAttentionBarProps): JSX.Element | null;

// apps/web/src/pages/Dashboard/overview/OverviewProjectsSection.tsx（PR1）
export interface OverviewProjectsSectionProps {
  totalProjects: number;
  inProgress: number;
  pendingReview: number;
  completed: number;
  archived: number;
}
export function OverviewProjectsSection(props: OverviewProjectsSectionProps): JSX.Element;

// apps/web/src/pages/Dashboard/overview/OverviewModelCostSection.tsx（PR2）
export interface OverviewModelCostSectionProps {
  backendsTotal: number;
  backendsConnected: number;
}
export function OverviewModelCostSection(props: OverviewModelCostSectionProps): JSX.Element;

// apps/web/src/pages/Dashboard/overview/OverviewTeamSection.tsx（PR3）
export interface OverviewTeamSectionProps {
  totalUsers: number;
  roleDistribution: Record<string, number>;
  registrationSeries: RegistrationDayPoint[];
}
export function OverviewTeamSection(props: OverviewTeamSectionProps): JSX.Element;

// apps/web/src/pages/Dashboard/overview/OverviewAuditSection.tsx（PR3）
export function OverviewAuditSection(): JSX.Element;

// apps/web/src/utils/auditLabels.ts（PR3 扩展）
export function auditTargetTypeLabel(targetType: string): string;
```

## 决策点

执行者默认按推荐项实施；维护者可在评审时调整。

| 编号 | 问题                                     | 推荐方案                                                                                                                                                                          | 备选与取舍                                                                                                    | 影响 |
| ---- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---- |
| D1   | 顶部常驻「成员绩效」「失败预测管理」按钮 | 删除常驻大按钮，改为有待办时才显示的 `OverviewAttentionBar`（含预标待接管、失败预测数、离线模型服务），常驻跳转分别归入对应分区的右上角链接                                       | 保留常驻入口行。无异常时仍多占一行高度且与侧栏重复                                                            | PR1  |
| D2   | 项目状态分布呈现方式                     | 合并进 `项目进展` 分区顶部的单行多段比例条加可点击状态计数（点击跳 `/dashboard?status=...`）                                                                                      | 保留独立的四行进度条区块。多占约 180px 纵向空间，首屏无法完整露出项目表                                       | PR1  |
| D3   | 近期业务活动中的登录与退出记录           | 前端请求 `page_size: 20, business_only: true`，提供 `关键变更`（默认，过滤 `auth.*` 取前 6 条）与 `全部事件` 切换；若 20 条全为登录事件则明确提示「最近 20 条均为登录或退出记录」 | 修改独立审计模块 `yoao_audit` 的查询协议 `aap-audit-query/v1`。跨模块改动契约与一致性套件，超出概览页重构边界 | PR3  |
| D4   | 30 天无新注册时的展示                    | `total === 0` 时收缩为 `团队构成与注册` 底部的单行弱化说明；`total > 0` 时展开堆叠柱状图与图例                                                                                    | 始终保留 80px 高的空白图表区。内部团队常态无新注册，长期留白浪费版面                                          | PR3  |

## 实机验收探针

每个 PR 在本工作树 `pnpm dev:worktree` 环境中使用独立命名 `agent-browser` 会话以 `admin` 登录访问 `/overview`，在 `1440 × 900`、`1280 × 800`、`390 × 844` 三种视口下执行以下只读探针（按需通过 `agent-browser eval --stdin` 运行，不提交为仓库脚本）：

```js
(() => {
  const main = document.querySelector("main");
  const mr = main.getBoundingClientRect();
  const rel = (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left - mr.left),
      y: Math.round(r.top - mr.top + main.scrollTop),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  };
  const style = (el) => {
    const s = getComputedStyle(el);
    return `${s.fontSize}/${s.lineHeight}/${s.fontWeight}`;
  };
  const header = main.querySelector('[data-slot="page-header"]');
  const h1 = header?.querySelector("h1");
  const h2s = [...main.querySelectorAll("h2")];
  const cards = [...main.querySelectorAll(".surface-shadow-sm")];
  const tables = [...main.querySelectorAll("table")];
  return {
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    h1Count: main.querySelectorAll("h1").length,
    h1: h1 && { text: h1.textContent.trim(), font: style(h1), ...rel(h1) },
    h2: h2s.map((el) => ({ text: el.textContent.trim(), font: style(el), x: rel(el).x })),
    shadowCardCount: cards.length,
    tableOverflows: tables.map((t) => ({
      scrollWidth: t.scrollWidth,
      clientWidth: t.parentElement.clientWidth,
      clipped: t.scrollWidth > t.parentElement.clientWidth,
    })),
  };
})();
```

通用通过条件：

- `1440 × 900`：`h1Count === 1`，`h1` 为 `平台概览`（`24px/32px/600`，`x=28, y=20`）；所有 `h2` 均为 `16px/24px/600` 且左边界位于 `x=28`（底部双栏右列 `h2` 对齐右列起点）。
- `1280 × 800`：`项目进展` 表格的 `clipped === false`（`scrollWidth <= clientWidth`），每行右侧的 `设置` 与 `打开` 按钮完整可见。
- `390 × 844`：`h1` 位于 `x=16, y=16`，页头操作按钮换到标题下方，双栏自动折叠为单列，宽表仅在局部表格容器内横向滚动，`<Page>` 本身不产生横向溢出。
- `PR3` 完成后：`shadowCardCount === 0`，整页不存在任何嵌套带边框圆角底色的容器。

## PR1 页面外壳收敛、条件异常条与项目进展分区

- [x] 依赖：无。基于当前 `ui/ui-upgrade` 分支。
- [x] 文件：
  - `apps/web/src/pages/Dashboard/AdminDashboard.tsx`
  - `apps/web/src/pages/Dashboard/overview/OverviewAttentionBar.tsx`（新增）
  - `apps/web/src/pages/Dashboard/overview/OverviewProjectsSection.tsx`（新增）
  - `apps/web/src/pages/Dashboard/AdminProjectsDashboard.tsx` 与 `AdminProjectsDashboard.test.tsx`（同步应用维护者反馈，将项目行「打开」按钮统一为工作台图标 `target`）
  - `apps/web/src/pages/Dashboard/AdminDashboard.test.tsx`
- [x] 变更：
  - `AdminDashboard` 在首次加载与错误态下均保持渲染 `<Page>` 与 `<PageHeader>`（含新建项目与导入数据集弹窗，确保 `/overview?new=1` 首帧即可打开向导）；后台刷新失败提示移入 `PageHeader` 的 `notice` 属性并保留 `role="alert"`。
  - 删除常驻的「成员绩效」「失败预测管理」幽灵按钮、`40px` 空白间距、嵌套选择器的预标 `Card` 以及 `min-[1200px]:grid-cols-[minmax(0,1fr)_300px]` 分栏。
  - 新增 `OverviewAttentionBar`：复用侧栏同查询键 `useFailedPredictions(1, 1, false)`，汇总预标待接管批次数、待处理失败预测条数、离线模型服务数；三项均为 0 时不渲染任何 DOM，任一项大于 0 时渲染扁平语义状态链接。
  - 新增 `OverviewProjectsSection`：使用 `PageSection`（`h2` `项目进展`），顶部渲染单行状态比例条与可点击状态筛选链接（按 `dashboardUrlState.ts` 仅对 `in_progress` / `pending_review` / `completed` 跳往 `/dashboard?status=...`，`archived` 保持非链接计数），下方用 `useProjectPage({ page: 1, page_size: 5 })` 与 `listStyles.surface`、`listStyles.table` 渲染最近 5 个项目，列为 `项目`、`负责人`（副标题含成员数）、`任务进度`（`ProgressBar` 加 `completed / total` `tabular-nums`）、`状态`、`操作`（纯图标 `settings` 与工作台 `target`，带 `Tooltip` 与 `aria-label`）。
- [x] 可见结果：无待办异常时，核心指标条下方直接进入全宽的 `项目进展` 分区；1280 × 800 下项目行操作按钮不再被裁切；页面首帧加载时页头位置不跳动。
- [x] 单元验证：
  - `pnpm --filter web typecheck` 与 `pnpm --filter web lint`（含 `lint:css-tokens`、`lint:filters`、`lint:page-shell`）通过。
  - `pnpm --filter web exec vitest run src/pages/Dashboard/AdminDashboard.test.tsx src/pages/Dashboard/AdminProjectsDashboard.test.tsx` 通过，覆盖首次加载保留页头、后台刷新失败告警、异常条全 0 隐藏与非 0 跳转、项目分页查询参数 `{ page: 1, page_size: 5 }`、任务进度渲染与纯图标按钮可访问名称。
- [x] 实机验证：
  - 在 `dev` 环境用 `admin` 登录访问 `/overview` 与 `/dashboard`，在 1440 × 900、1280 × 800、390 × 844 下运行验收探针，`项目进展` 的 `h2` 位于 `x=28` 且 `1280 × 800` 下 `clipped === false`，两页项目行图标按钮均为 `32 × 32` 且无文字。
  - 点击状态比例条中的「进行中」，地址跳转到 `/dashboard?status=in_progress`；返回 `/overview` 点击项目行设置按钮进入 `/projects/:id/settings`。
- [x] 性能验证：改动前在基线测得 `index-*.js` 最大 `380.1 KB`、`AdminDashboard-*.js` `17.59 kB`；最终构建 `index-*.js` 最大 `380.2 KB`（预算 `730.0 KB`），`AdminDashboard-*.js` `23.15 kB`（三阶段合入并首次引入 `PageSection` 与 `Tooltip`，gzip `7.3 kB`）。
- [x] 维护者评审确认（已按推荐方案及行内图标反馈落地，待合并提交）。

## PR2 模型服务与预测成本分区重构

- [x] 依赖：PR1。
- [x] 文件：
  - `apps/web/src/pages/Dashboard/overview/OverviewModelCostSection.tsx`（新增）
  - `apps/web/src/pages/Dashboard/AdminDashboard.tsx`
  - `apps/web/src/pages/Dashboard/AdminDashboard.test.tsx`
- [x] 变更：
  - 将原 `MLBackendsAndCostCard` 抽离为 `OverviewModelCostSection`，使用 `PageSection` 渲染 `h2` `模型服务与预测成本`（修正原 `模型服务· 预测成本` 空格与 `x=44` 缩进错位），`badge` 展示 `${backendsConnected} / ${backendsTotal} 在线`，`actions` 放置 `失败记录`（`/ai-pre/jobs?status=failed`）、`模型市场`（`/model-market`）以及 `SegmentedControl`（`近 7 天`、`近 30 天`）。
  - 四个核心指标（`本期调用数`、`平均耗时` 含 P95 提示、`失败率` 含失败次数、`总成本` 含 tokens）统一放入 `StatStrip`。
  - 解耦空态判断：仅当 `backendsTotal === 0` 且所选周期 `total_predictions === 0 && failed_predictions === 0` 时展示单行扁平空态；只要周期内存在历史调用或失败记录，即使当前已无注册服务也照常展示 `StatStrip`。
  - 当 `cost.by_backend` 非空时，在 `StatStrip` 下方用 `listStyles.table` 展示按调用量降序的前 5 个模型服务明细（`服务名称`、`调用数`、`失败`、`平均耗时`、`成本`）。
- [x] 可见结果：`模型服务与预测成本` 标题与 `项目进展` 左对齐于 `x=28`，四个指标呈现为标准扁平分隔条，切换 `近 7 天` 与 `近 30 天` 时同步更新指标与按服务明细。
- [x] 单元验证：
  - `pnpm --filter web typecheck` 与 `pnpm --filter web lint` 通过。
  - `pnpm --filter web exec vitest run src/pages/Dashboard/AdminDashboard.test.tsx` 通过，新增覆盖：`backendsTotal === 0` 但存在历史预测时仍渲染成本指标、`by_backend` 明细排序与渲染、`7d` 与 `30d` 切换触发对应查询。
- [x] 实机验证：
  - 在 `dev` 环境 1440 × 900 与 1280 × 800 下运行验收探针，确认 `模型服务与预测成本` 为 `16px/24px/600` 的 `h2` 且 `x=28`；点击 `近 7 天` 触发对应时间窗请求且空态文案与悬浮反馈按钮无重叠。
- [x] 性能验证：同 PR1 的 `build` 与 `size` 门禁。

## PR3 团队构成与近期业务活动底部双栏及文档同步

- [x] 依赖：PR1、PR2。
- [x] 文件：
  - `apps/web/src/components/layout/PageSection.tsx`（将分区头改为 `min-h-9 items-center`，消除左右双栏含分段控件时的 14px 纵轴错位）
  - `apps/web/src/utils/auditLabels.ts`
  - `apps/web/src/utils/auditLabels.test.ts`（新增）
  - `apps/web/src/pages/Dashboard/overview/OverviewTeamSection.tsx`（新增）
  - `apps/web/src/pages/Dashboard/overview/OverviewAuditSection.tsx`（新增）
  - `apps/web/src/pages/Dashboard/AdminDashboard.tsx`
  - `apps/web/src/pages/Dashboard/AdminDashboard.test.tsx`
  - `CHANGELOG.md`
  - `YOAO-Labs/YOAO-Docs` 仓库的 `user-guide/superadmin/index.md`
- [x] 变更：
  - 在 `auditLabels.ts` 中补齐 `"auth.logout"`、`"auth.logout_all"`、常见 `batch.*`、`project.member_role_change`、`project.export` 与 `dataset.link/unlink/import` 中文动作映射，新增 `auditTargetTypeLabel(targetType)` 覆盖 `user`、`project`、`project_member`、`batch`、`dataset`、`storage_location`、`ml_backend` 等目标类型（未知值原样回退）。
  - 新增 `OverviewTeamSection`：使用 `PageSection`（`h2` `团队构成与注册`，右上角动作读取 `NAV.adminPeople.label` `标注员绩效` 与 `NAV.users.label` `用户与权限`），以 `border-y border-border divide-y divide-border` 扁平行展示各角色人数与占比（`tabular-nums`）；近 30 天注册总数大于 0 时渲染邀请与开放堆叠柱图，等于 0 时收缩为单行次级文字说明。
  - 新增 `OverviewAuditSection`：使用 `PageSection`（`h2` `近期业务活动`，右上角含 `SegmentedControl` `关键变更 / 全部事件` 与 `查看全部` 链接），请求 `useAuditLogs({ page: 1, page_size: 20, business_only: true })`；默认 `关键变更` 过滤 `auth.*` 并取前 6 条，当 20 条记录非空但全部为 `auth.*` 时显示「最近 20 条记录均为登录或退出事件」，切换到 `全部事件` 可查看含登录记录；每行单行排布中文动作徽标、操作者、中文目标类型、兄弟节点 `CopyValueButton` 与相对时间。
  - 在 `AdminDashboard.tsx` 底部用 `grid gap-8 lg:grid-cols-2` 组合上述两个分区，彻底移除 `AdminDashboard.tsx` 中剩余的 `Card` 导入。
  - 更新 `CHANGELOG.md` 的 `Unreleased -> Changed` 小节，同步更新 `YOAO-Labs/YOAO-Docs:user-guide/superadmin/index.md` 中关于平台概览与项目管理行内按钮的文字描述（未重录 `platform-overview.mp4`）。
- [x] 可见结果：整页 `.surface-shadow-sm` 卡片数量降为 `0`；底部双栏 `h2`（`y=776/777`）与列表顶线齐平，不再出现未翻译的 `auth.logout`、`batch.created` 或 `project_member`，也不再与右下角悬浮反馈按钮重叠。
- [x] 单元验证：
  - `pnpm --filter web typecheck`、`pnpm --filter web lint`、`node scripts/check-doc-version-prefix.mjs` 通过。
  - `pnpm --filter web exec vitest run src/utils/auditLabels.test.ts src/pages/Dashboard/AdminDashboard.test.tsx src/pages/Dashboard/AdminProjectsDashboard.test.tsx src/App.notifications.test.tsx` 全部 35 项测试通过。
- [x] 实机验证：
  - 在 `dev` 环境明暗两种主题、1440 × 900、1280 × 800、1920 × 1080、390 × 844 四种视口下运行验收探针，确认 `shadowCardCount === 0`、全部 4 个 `h2` 样式为 `16px/24px/600`、无嵌套边框圆角容器（通过 Design gate）、浏览器控制台零报错。
  - 在 `/overview` 切换 `关键变更` 与 `全部事件`，验证 `创建批次 · 批次`、`添加成员 · 项目成员` 与 `登录 · 用户` 按预期切换。
- [x] 性能验证：同 PR1 的 `build` 与 `size` 门禁，`git diff --check` 通过。
- [x] 维护者评审确认（待提交合并）。

## 完成时

全部 PR 落地后，按[计划约定](../README.md#required-completion-steps)在本文件末尾追加 `## Outcome`，记录提交哈希、`YOAO-Labs/YOAO-Docs:user-guide/superadmin/index.md` 文档同步记录与 `CHANGELOG.md` 条目，并将实机探针输出追加至[验收记录目录](../evidence/1796110848_overview-page-refactor/overview-baseline.md)。

## 尚未证实

- 当前本地 `dev` 环境中 `ml_backends_total` 与历史预测调用数均为 `0`，`OverviewModelCostSection` 在多模型服务混合返回 `by_backend` 时的真实长名称截断表现通过单元测试验证，尚未在有真实模型服务的在线环境实机截图。
- `YOAO-Docs` 中的 `platform-overview.mp4` 录制于旧版双栏卡片界面；按 `yoao-doc-media` 规范，仅在维护者明确要求替换媒体资源时才重新录制该视频。

## Outcome

- Landed commits: 本提交（PR1 至 PR3 与 `/overview`、`/dashboard` 项目行纯图标调整在 `ui/ui-upgrade` 合并落地）
- Release milestone: Not yet determined
- User documentation: `YOAO-Labs/YOAO-Docs:user-guide/superadmin/index.md`（同步平台概览四层分区、条件待办提醒条与纯图标项目行操作说明）
- Developer documentation: 复用既有 `YOAO-Labs/YOAO-Docs:dev/reference/design-system.md` 的 `Page` / `PageHeader` / `PageSection` / `StatStrip` 与图标语义规范，无新增设计系统条款
- ADR: 无
- CHANGELOG: `Unreleased` 下的 `Changed` 条目已添加
- Remaining work: 在具备已注册模型服务与历史预测记录的环境中补充 `by_backend` 明细实机核验；如需更新 `platform-overview.mp4` 演示视频可另行安排重录。

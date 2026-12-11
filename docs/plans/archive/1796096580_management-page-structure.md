# 管理页面结构统一：侧栏一级页面

状态：已实施。范围是 `apps/web` 侧栏 18 个入口对应的一级页面，以及 `/dashboard` 按角色渲染的四种页面。现状数据见[基线测量](../evidence/1796096580_management-page-structure/page-structure-baseline.md)。

## 要改变什么

用户在侧栏之间切换时，标题、说明、操作按钮、页签和第一块内容停在同一位置，使用同一字号和间距。所有一级页面共用一套骨架：`Page` 容器、`PageHeader`、可选的 `PageTabs`，然后是工具栏、内容和分页。页面标题等于侧栏名称，两者读取同一份导航表。一个静态检查阻止页面绕开这套骨架。

PR 按以下顺序落地：

1. PR1 页面外壳、导航表与检查。从当前 `HEAD` 拉分支。
2. PR2 外壳内页面的页头，PR3 外壳外页面迁入 `Page`，PR5 双栏工作页。三者都只依赖 PR1，改动的文件互不重叠，可以并行。
3. PR4 页级页签。依赖 PR2，因为两者改同一批页面文件。
4. PR6 页内层级：区块标题与工具栏。依赖 PR2、PR3、PR4。
5. PR7 统计指标条。依赖 PR6。

PR4、PR5、PR7 改变交互或需要偏好判断，合并前等维护者评审。

不在范围内：Workbench、数据管理器 `DataManagerFrame`、登录注册页、非侧栏的详情页（数据集详情、训练子页、项目设置等）。PR1 的改名会机械地改到详情页的导入，但不改变它们的外观；它们以后可以直接使用 `Page` 和 `PageHeader`。不改 API、主题色和侧栏本身的样式。

## 现状

`PageContainer` 只负责容器。页头、页签和区块标题都由各页手写，没有检查阻止新页面再写一套。实测结果如下，数值都来自 1440 × 900 的超级管理员会话，另有说明的除外。

**容器。** 侧栏 18 个入口中有 10 个使用 `PageContainer`，`/dashboard` 的其他角色页面也使用它：最大宽度 1480px，居中，padding 20 28 40。审计日志和我的绩效在 CSS Module 里复制了这组值，我的绩效的顶部是 24。项目模板（16）、离线分析和系统健康（20 24，无最大宽度）、Bug 反馈（24，自带第二个滚动容器）各写一套。标注工作和质检审核用各自的双栏网格，padding 20 24；标注工作有最大宽度但没有居中。1920 宽时，项目模板、离线分析、系统健康和 Bug 反馈的标题在 x=16 或 x=24，居中页面的标题在 x=131。

**页头。** 页头下边距有 12、16、20、24 四种，标题与操作的纵向对齐有三种，窄屏堆叠断点有四种。审计日志的标题是 20px/20px，项目模板没有 `h1`，用的是 18px 的 `h2`。说明文字有 14px、13px、12px 三种字号。AI 预标的说明用正文色，其他页面用 `muted-foreground`，Bug 反馈没有说明。两个项目列表页把页头放在列表滚动视口 `listStyles.viewport` 内部，其他列表页的页头在视口之外。

**页级导航。** 同一层级有六种呈现：

- 模型市场和训练队列用 Radix 线形页签。前者没有底线，位于 y=88；后者有底线，位于 y=96。
- 存储管理用 ui-sdk 胶囊页签。
- 用户与权限用 ui-sdk 自定义页签，放在统计卡片之后的列表面板里，位于 y=213。
- AI 预标用链接下划线导航，切换视图时标题跟着变。
- 设置用竖向导航，外面包了一层 `Card`。
- 员工的项目总览把按钮式页签放在标题之上，并且吸顶。

**名称。** 7 个页面的 `h1` 与侧栏名称不同，见下文的改名表。`/dashboard` 还有角色差异：viewer 看到「项目概览」，员工看到「标注工作台」或「质检工作台」，侧栏上都叫「项目总览」。「标注工作台」同时是 `/annotate` 的标题和用户指南中画布工作台的名称。

**双栏页。** 标注工作和质检审核把标题放在右栏，x=340。窄屏下批次列表排在标题之前，标题落到 y=216 以下。

**页内层级。** 区块标题出现了 13、14、15、16、18px 五种字号。审计日志的 15px 和 13px 不是字号令牌。训练队列同一页里的 `h2` 同时有 16px 和 14px。统计指标有两种形态：平台概览用扁平条，项目列表、用户与权限、我的绩效用带悬停上浮的 `StatCard` 卡片。页内筛选单选组有 14px 500 和 12px 600 两种。

## 目标结构

```text
<main>（AppShell 的滚动区）
└─ Page                    最大宽度 1480，居中；padding 20 28 40；900px 以下为 16 16 24
   ├─ PageHeader           下边距 20；标题行底部对齐，900px 以下纵向堆叠
   │  ├─ h1                text-xl 600（24/32），文字等于侧栏名称
   │  ├─ 说明              text-sm muted（14/20），与标题间距 4，一句话
   │  ├─ meta（可选）      扁平状态徽标，不加边框和底色
   │  ├─ actions（可选）   右对齐；次要操作在前，主操作在最后，最多一个主操作
   │  └─ notice（可选）    text-xs status-caution，例如 URL 筛选恢复失败
   ├─ PageTabs（可选）     线形页签，整宽底线，下边距 20；1440 宽时位于 y=96
   └─ 当前视图
      ├─ 统计指标条（可选）
      ├─ 工具栏            左侧筛选，右侧搜索和视图操作，位于列表面板之外
      ├─ 内容              列表面板加表格，或实体卡片网格，或若干 PageSection
      └─ ListPagination    layout="fill" 时停靠在列表面板底部
```

这些数值沿用现有的 `PageContainer` 和数据集页。数据集页的页头已经符合目标，用作参照页。

### 标题层级

| 层级         | 元素                                   | 样式                                            | 用途                       |
| ------------ | -------------------------------------- | ----------------------------------------------- | -------------------------- |
| 页面标题     | `h1`，每页一个，只由 `PageHeader` 渲染 | `text-xl font-semibold`                         | 侧栏名称                   |
| 区块标题     | `h2`，由 `PageSection` 渲染            | `text-md font-semibold`                         | 概览页和控制台视图中的分区 |
| 面板标题     | `h3`                                   | `text-sm font-semibold`                         | 列表面板、图表面板内部     |
| 说明与元数据 | `p`                                    | `text-sm` 或 `text-xs`，`text-muted-foreground` | 说明、提示、计数           |

被选中对象的名称（例如批次名）不进入 `h1`。它作为 `h2` 显示在内容区。

### 页面类型

| 类型         | `layout`   | 结构                                           | 页面                                                                      |
| ------------ | ---------- | ---------------------------------------------- | ------------------------------------------------------------------------- |
| 列表页       | `fill`     | 页头、工具栏、列表面板、停靠分页               | 项目管理、项目总览、数据集、项目模板、Bug 反馈、标注员绩效                |
| 概览页       | `flow`     | 页头、统计指标条、若干 `PageSection`           | 平台概览、我的绩效、离线分析、系统健康、审计日志                          |
| 双栏工作页   | `fill`     | 页头跨两栏，下方左侧批次列表、右侧内容         | 标注工作、质检审核                                                        |
| 带页签的页面 | 随当前视图 | 页头、`PageTabs`，每个视图按列表页或概览页排布 | 模型市场、训练队列、存储管理、AI 预标注、用户与权限、设置、员工的项目总览 |

### 名称

页面 `h1` 等于侧栏名称。子视图的名称只出现在页签上，切换页签不改变标题。说明文字写用户在这一页做什么，在 1440 宽下一行放得下，不写 HTTP 方法、Celery、DuckDB、同步时刻这类实现细节；确实需要的细节放到相关区块的提示里。

| 路由                                           | 当前 `h1`                    | 目标 `h1`  | 落在 |
| ---------------------------------------------- | ---------------------------- | ---------- | ---- |
| `/dashboard`（超级管理员）                     | Dashboard                    | 项目管理   | PR2  |
| `/dashboard`（viewer）                         | 项目概览                     | 项目总览   | PR2  |
| `/dashboard`（员工）                           | 标注工作台、质检工作台       | 项目总览   | PR4  |
| `/ai-pre`、`/ai-pre/pipelines`、`/ai-pre/jobs` | AI 预标、编排库、AI 任务历史 | AI 预标注  | PR2  |
| `/admin/people`                                | 成员绩效                     | 标注员绩效 | PR2  |
| `/project-templates`                           | 项目模板库（`h2`）           | 项目模板   | PR3  |
| `/admin/analytics`                             | 离线分析（DuckDB）           | 离线分析   | PR3  |
| `/bugs`                                        | Bug 反馈管理                 | Bug 反馈   | PR3  |
| `/annotate`                                    | 标注工作台                   | 标注工作   | PR5  |

## 代码形状

考虑过两种形状。

形状 A 是组合组件，本计划采用它。`Page`、`PageHeader`、`PageTabs`、`PageSection` 各管一层，页面按固定顺序组合。页签状态仍由各页自己的 URL 状态 hook 持有，`Page` 不知道页签的存在。

形状 B 是一个配置式 `PageShell`，通过 props 接收标题、操作、页签数组和面板。它必须接管各页的页签状态和 URL 同步：用户与权限的 `Tabs` 包住整页，设置页带未保存修改守卫，双栏页还要单独开口子。状态的归属会从页面移到外壳，调用方需要知道的反而更多，所以不采用。

```ts
// apps/web/src/components/shell/navigation.ts（PR1）
export type DestinationId =
  | "overview"
  | "projectsAdmin"
  | "projects"
  | "annotate"
  | "review"
  | "aiPre"
  | "modelMarket"
  | "training"
  | "datasets"
  | "storage"
  | "projectTemplates"
  | "users"
  | "audit"
  | "adminPeople"
  | "adminAnalytics"
  | "adminHealth"
  | "bugs"
  | "myPerformance"
  | "settings";
export interface NavDestination {
  page: PageKey;
  path: string;
  icon: IconName;
  label: string;
}
export const NAV: Record<DestinationId, NavDestination>;
// Sidebar 的分组只引用 DestinationId，标签不再写在 Sidebar.tsx 中。

// apps/web/src/components/layout/Page.tsx（PR1，由 PageContainer.tsx 改名）
export type PageLayout = "flow" | "fill";
export function Page(props: ComponentProps<"div"> & { layout?: PageLayout }): JSX.Element;
export function PageHeader(props: {
  title: string;
  description: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  notice?: ReactNode;
}): JSX.Element;
// 渲染 <header data-slot="page-header">，说明带 data-slot="page-description"。

// apps/web/src/components/layout/PageTabs.tsx（PR4，基于 @ui-sdk/react/tabs）
export function PageTabsList(props: ComponentProps<typeof TabsList>): JSX.Element; // data-page-tabs="true"
export function PageTab(props: ComponentProps<typeof TabsTab> & { icon?: IconName }): JSX.Element;
export function PageNavTabs(props: {
  label: string;
  items: { to: string; label: string; icon: IconName }[];
}): JSX.Element; // 路由切换，NavLink，与 PageTab 共用同一组样式常量

// apps/web/src/components/layout/PageSection.tsx（PR6）
export function PageSection(props: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}): JSX.Element; // <section aria-labelledby> 加 h2
```

`description` 是必填项，所以每个一级页面都有说明。`layout="fill"` 等于现在的 `listStyles.page`。`Page` 保留 `className` 只是为了接住 ui-sdk `render` 合并进来的属性，页面文件不得直接给 `<Page>` 写类名。

`apps/web/scripts/check-page-shell.mjs` 仿照 `check-filter-ownership.mjs`，用 TypeScript AST 检查一份显式列出的页面文件清单，并接入 `pnpm --filter web lint`。每个文件必须满足四条：

1. 从 `@/components/layout/Page` 导入并渲染 `Page` 和 `PageHeader`。
2. 没有 JSX `h1`。
3. `PageHeader` 的 `title` 是 `NAV.<id>.label` 形式的属性访问，不是字符串字面量。
4. `<Page>` 上没有 `className`。

清单随每个 PR 增长，PR7 结束时覆盖全部侧栏页面模块，以及不得渲染 `h1` 的子视图（`AnnotatorDashboard`、`ReviewerDashboard`）。

PR1 删除 `PageContainer`，所有调用方在同一个 PR 中改用 `Page`。PR3 和 PR5 删除各自 CSS Module 中的 `.page`、`.header`、`.title`、`.subtitle`、`.description`、`.titleHint` 规则，不保留兼容层。

## 决策点

执行者按推荐方案实施。维护者可以在批准本计划时改选；对应 PR 合并前还会经过评审。

| 编号 | 问题                     | 推荐                                                           | 备选与代价                                                                                                            | 影响     |
| ---- | ------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------- |
| D1   | 内容宽度                 | 全部页面最大 1480px 居中                                       | 列表页全宽。宽屏多显示几列，但列表页与概览页左边界不一致                                                              | PR3、PR5 |
| D2   | 标注工作、质检审核的页头 | 页头置顶跨两栏，选中批次名改为右栏的 `h2` 并带「返回全部批次」 | 保留标题在右栏。高频页面不增加 76px 纵向占用，但标题位置继续与其他页面不同                                            | PR5      |
| D3   | 设置页的导航             | 横向 `PageTabs`，去掉 `Card`                                   | 保留竖向导航，只去掉 `Card`。设置项还会增多时竖向更宽松                                                               | PR4      |
| D4   | 统计指标                 | `StatCard` 改为扁平指标条，去掉边框、阴影和悬停上浮            | 保留卡片。指标不是可点击的独立实体，悬停上浮会暗示可点击，也违反「默认无卡片」规则                                    | PR7      |
| D5   | 页签的基础组件           | `@ui-sdk/react/tabs`。现有页级页签 4 处用 ui-sdk，2 处用 Radix | Radix `TabsList variant="line"`。ui-sdk 第二波计划保留了可用的 Radix `Tabs`，选 ui-sdk 会迁移模型市场和训练队列这两处 | PR4      |
| D6   | 员工的项目总览           | 页头在上，工作模式页签随后，取消吸顶，页签不再渲染成按钮       | 保留吸顶。滚动时模式切换始终可见，但页签在标题之上                                                                    | PR4      |
| D7   | 侧栏「BUG反馈」          | 改为「Bug 反馈」，与页面标题一致                               | 页面标题改为「BUG反馈」                                                                                               | PR3      |

## 实机验收探针

每个 PR 的实机验证都在本工作树的 `pnpm dev:worktree` 环境中进行，使用独立的 `agent-browser` 会话和 `admin` 账号，侧栏展开。探针用 `agent-browser eval --stdin` 执行，只读取 DOM 和计算样式。它依赖只有新组件才输出的 `data-slot`，所以未迁移的页面会读到空值，不会误判为通过。

```js
(() => {
  const main = document.querySelector("main");
  const m = main.getBoundingClientRect();
  const rel = (el) => {
    const r = el.getBoundingClientRect();
    const top = r.top - m.top + main.scrollTop;
    return {
      x: Math.round(r.left - m.left),
      y: Math.round(top),
      bottom: Math.round(top + r.height),
    };
  };
  const style = (el) => {
    const s = getComputedStyle(el);
    return `${s.fontSize}/${s.lineHeight}/${s.fontWeight}`;
  };
  const headers = main.querySelectorAll('[data-slot="page-header"]');
  const header = headers[0];
  const h1 = header?.querySelector("h1");
  const description = header?.querySelector('[data-slot="page-description"]');
  const tabs = main.querySelector('[data-page-tabs="true"]');
  const pager = main.querySelector('nav[aria-label$="分页"]');
  const active = document.querySelector('aside[aria-label="主导航"] a[aria-current="page"] span');
  return {
    headerCount: headers.length,
    h1Count: main.querySelectorAll("h1").length,
    title: h1?.textContent.trim(),
    navLabel: active?.textContent.trim(),
    h1: h1 && { ...rel(h1), font: style(h1) },
    description: description && style(description),
    gapBelowHeader: header?.nextElementSibling
      ? rel(header.nextElementSibling).y - rel(header).bottom
      : null,
    tabsY: tabs ? rel(tabs).y : null,
    pageX: rel(main.firstElementChild).x,
    pagerGapToBottom: pager
      ? Math.round(m.height - (pager.getBoundingClientRect().bottom - m.top))
      : null,
    h2: [...main.querySelectorAll("h2")].map(style),
    h3: [...main.querySelectorAll("h3")].map(style),
  };
})();
```

通过条件：

- 1440 × 900：`headerCount` 和 `h1Count` 都是 1；`title` 等于 `navLabel`；`h1` 位于 x=28、y=20，样式为 `24px/32px/600`；`description` 为 `14px/20px/400`；`gapBelowHeader` 为 20；有页签时 `tabsY` 为 96；`layout="fill"` 的列表页 `pagerGapToBottom` 为 40 或 41。列表面板带 1px 底边时是 41，`/datasets` 的基线就是 41。
- 1920 × 1080：所有已迁移页面的 `pageX` 相同，基线为 103。
- 390 × 844：`h1` 位于 x=16、y=16，操作按钮换到标题下方。
- PR6 以后：`h2` 全部为 `16px/24px/600`，`h3` 全部为 `14px/20px/600`。

`ListPagination` 渲染为 `aria-label` 以「分页」结尾的 `nav`。ui-sdk 的 `Pagination` 把 `data-slot` 改写成了 `pagination`，所以探针不用 `data-slot` 定位分页。探针脚本留在本计划中按需执行，不提交为仓库脚本或 CI 截图。

需要业务数据的场景（员工的项目总览、双栏工作页选中批次）使用 `pnpm dev:worktree -- up --mode e2e --scenario filtering` 准备的手动验收数据，账号为 `admin`、`anno`、`rev`。

## PR1 页面外壳、导航表与检查

- [ ] 依赖：无。从当前 `HEAD` 拉分支。
- [ ] 文件：
  - `apps/web/src/components/layout/PageContainer.tsx` 改名为 `Page.tsx`，并新增 `PageHeader`。
  - 新增 `apps/web/src/components/shell/navigation.ts`，修改 `Sidebar.tsx`。
  - 28 个导入 `PageContainer` 的文件只改导入名。其中 11 处根据 `listStyles.page` 设置 `className`，包括按页签条件切换的情况，改为对应的 `layout` 值。
  - `apps/web/src/pages/Datasets/DatasetsPage.tsx`。
  - 新增 `apps/web/scripts/check-page-shell.mjs`，修改 `apps/web/package.json` 的 `lint` 脚本。
  - YOAO-Docs 仓库的 `dev/reference/design-system.md`，单独提 PR。
- [ ] 变更：
  - 侧栏从 `NAV` 读取路径、图标和名称，显示不变。
  - `Page` 替换 `PageContainer`，增加 `layout` 属性。
  - 数据集页改用 `PageHeader`。它的页头已经符合目标，所以这一步应当零视觉变化，用来证明 `PageHeader` 能复现参照值。
  - 检查清单只含数据集页。
  - YOAO-Docs 设计系统新增「管理页面结构」一节，写入本计划的目标结构、标题层级和检查命令。同时修正该页字号表：管理视图的 `text-sm` 是 14px/20px，工作台密度下是 13px/18px；`text-xs` 是 12px/16px；`text-md` 是 16px/24px；`text-xl` 是 24px/32px。
- [ ] 可见结果：所有页面外观不变。
- [ ] 单元验证：
  - `pnpm --filter web typecheck` 和 `pnpm --filter web lint` 通过。
  - `pnpm --filter web exec vitest run src/components/shell/Sidebar.test.tsx src/pages/Datasets` 通过。
  - 分别做三处临时错误修改：在 `DatasetsPage.tsx` 加一个 `<h1>`；把 `title` 改成字面量；给 `<Page>` 加 `className`。每一处都应让 `check-page-shell` 失败并报出文件和行号。确认后还原。
- [ ] 实机验证：
  - 1440 × 900 下，对 18 个侧栏路由运行基线脚本，数值与[基线测量](../evidence/1796096580_management-page-structure/page-structure-baseline.md)一致。
  - `/datasets` 的验收探针在 1440、1920、390 三种视口下全部通过。
- [ ] 性能验证：改动前在 `HEAD` 上运行 `pnpm --filter web build && pnpm --filter web size`，把各产物大小记入验收记录。改动后再跑一次。超出 `.size-limit.json` 任一预算，或 `index-*.js` 比基线增大 5 KB 以上，即为失败。

## PR2 外壳内页面的页头

- [ ] 依赖：PR1。
- [ ] 文件：
  - `pages/Dashboard/AdminDashboard.tsx`、`AdminProjectsDashboard.tsx`、`DashboardPage.tsx`、`ViewerDashboard.tsx`。
  - `pages/Users/UsersPage.tsx`、`pages/ModelMarket/ModelMarketPage.tsx`、`pages/Training/TrainingPage.tsx`、`pages/Storage/StoragePage.tsx`。这些文件只改页头。
  - `pages/AIPreAnnotate/AIPreAnnotateLayout.tsx`、`pages/Admin/AdminPeoplePage.tsx`、`pages/Settings/SettingsPage.tsx`（只改页头）。
  - 上述页面的测试，其中包括断言旧标题的 `AdminProjectsDashboard.test.tsx` 和 `AdminPeoplePage.test.tsx`。
  - `check-page-shell.mjs` 的清单、`CHANGELOG.md`、YOAO-Docs 用户指南中以旧名称指代这些页面的段落。
- [ ] 变更：
  - 以上页面改用 `PageHeader`。
  - 两个项目列表页的页头移出列表滚动区。
  - 训练队列的「共享训练资源」小卡片改为 `meta` 中的扁平徽标。
  - AI 预标注的标题固定。三个视图原有的说明移到各自视图的工具栏提示中。
  - 按改名表修改四个名称。
- [ ] 可见结果：这些页面的标题、说明和操作按钮在同一位置；页头下的第一块内容位于 y=96；模型市场的页签从 y=88 移到 y=96。
- [ ] 单元验证：`typecheck`、`lint`，以及上述页面目录的 Vitest。
- [ ] 实机验证：
  - 用 `admin` 访问 `/overview`、`/dashboard`、`/ai-pre`、`/ai-pre/pipelines`、`/ai-pre/jobs`、`/model-market`、`/training`、`/storage`、`/users`、`/admin/people`、`/settings`。用 `pm` 和 `viewer` 访问 `/dashboard`。
  - 每个页面的探针在 1440 下通过；`/dashboard` 和 `/users` 另在 390 下通过。
  - 在 filtering 场景中用 1440 × 600 视口打开 `/dashboard`，把列表滚到底部，页头保持在原位。
- [ ] 性能验证：同 PR1 的门禁。

## PR3 外壳外页面迁入 `Page`

- [ ] 依赖：PR1。与 PR2 改动的文件不重叠。
- [ ] 文件：
  - `pages/ProjectTemplates/ProjectTemplatesPage.tsx` 及其 `.module.css`。
  - `pages/Bugs/BugsPage.tsx` 及其 `.module.css`。
  - `pages/Audit/AuditPage.tsx` 及其 `.module.css`。
  - `pages/Me/MyPerformancePage.tsx` 及其 `.module.css`。
  - `pages/Admin/AnalyticsPage.tsx`、`pages/Admin/SystemHealthPage.tsx`。
  - `components/shell/navigation.ts` 中 Bug 反馈的名称（D7）。
  - 断言旧标题的 `AnalyticsPage.test.tsx`、检查清单、`CHANGELOG.md`、YOAO-Docs 用户指南。
- [ ] 变更：
  - 六个页面的容器改为 `Page`。Bug 反馈和项目模板使用 `layout="fill"`，删除 Bug 反馈自带的滚动容器。
  - 页头改用 `PageHeader`，删除 CSS Module 中的页面和页头规则。
  - 按改名表修改三个名称，给 Bug 反馈补一句说明。
  - 审计日志和离线分析的说明改为用户语言。中间件、DuckDB 和同步时刻的说明移到对应区块的提示中。
- [ ] 可见结果：1920 宽时这六个页面与其他页面左边界对齐；审计日志的标题变为 24px。
- [ ] 单元验证：`typecheck`、`lint`，以及这六个页面目录的 Vitest。
- [ ] 实机验证：
  - 六个路由的探针在 1440、1920、390 三种视口下通过。
  - 在 `/bugs` 上确认 `main` 内只有列表视口一个纵向滚动容器：`Page` 根节点的 `overflow-y` 为 `visible`。
- [ ] 性能验证：同 PR1 的门禁。

## PR4 页级页签

- [ ] 依赖：PR1、PR2。
- [ ] 文件：
  - 新增 `components/layout/PageTabs.tsx`。
  - `pages/ModelMarket/ModelMarketPage.tsx`、`pages/Training/TrainingPage.tsx`。这两处按 D5 从 Radix 迁到 ui-sdk。
  - `pages/Users/UsersPage.tsx`、`components/connections/StorageLocationsConsole.tsx`。
  - `pages/AIPreAnnotate/AIPreAnnotateLayout.tsx`、`pages/Settings/SettingsPage.tsx`。
  - `pages/Dashboard/EmployeeDashboard.tsx`、`AnnotatorDashboard.tsx`、`ReviewerDashboard.tsx`。
  - 这些页面的测试、检查清单、`CHANGELOG.md`。
- [ ] 变更：
  - 所有页级视图切换改用 `PageTabsList` 加 `PageTab`，紧跟在页头之后。AI 预标注改用 `PageNavTabs`。
  - 用户与权限的页签移到统计条之前、列表面板之外。
  - 设置页按 D3 改为横向页签。
  - 员工的项目总览按 D6 调整：`PageHeader` 显示「项目总览」，操作区放「标注列表」「审核列表」；其下是「标注工作」「质检工作」「浏览项目」三个页签；子视图不再渲染 `h1`，「进入标注页面」移到视图的工具栏。
  - 保留现有的 URL 参数（`?tab=`、`?section=`）、手动激活方式、`data-testid` 和设置页的未保存修改守卫。
- [ ] 可见结果：所有带页签的页面，页签都位于 y=96，字号、图标尺寸和底线相同。
- [ ] 单元验证：`typecheck`、`lint`，以及上述页面目录的 Vitest，其中包括 `employee-tab-*` 用例和设置页未保存守卫用例。
- [ ] 实机验证：
  - `/model-market`、`/training`、`/storage`、`/users`、`/ai-pre`、`/settings` 的探针在 1440 下通过，`tabsY` 都是 96。
  - 键盘操作：按 Tab 聚焦页签列表，方向键移动焦点，Enter 激活；URL 随之更新；刷新后停在同一视图。
  - 在设置的个人资料中修改一个字段，再切换页签，未保存修改的确认框出现。
  - 在 filtering 场景中以 `anno` 登录访问 `/dashboard`，`h1` 为「项目总览」，三个页签在页头之下，滚动时页签不吸顶。
- [ ] 性能验证：同 PR1 的门禁。
- [ ] 维护者评审后合并。

## PR5 双栏工作页

- [ ] 依赖：PR1。与 PR2、PR3、PR4 改动的文件不重叠。
- [ ] 文件：`pages/Annotate/AnnotatePage.tsx` 及其 `.module.css`、`pages/Review/ReviewPage.tsx`、两者的测试、检查清单、`CHANGELOG.md`、YOAO-Docs 中提到 `/annotate` 页面标题的段落。
- [ ] 变更：
  - 按 D2，`PageHeader` 显示「标注工作」或「质检审核」，跨两栏置顶。下方是左侧批次列表、右侧内容的两栏网格。
  - 选中批次后，右栏顶部显示 `h2` 批次名、「返回全部批次」和元数据行。
  - 标注工作的容器改为 `Page`，使其居中，padding 与其他页面相同。
  - 按改名表修改 `/annotate` 的名称。
- [ ] 可见结果：两个页面的标题位于 x=28、y=20；1920 宽时居中；窄屏下标题在批次列表之前。
- [ ] 单元验证：`typecheck`、`lint`，以及 `pages/Annotate`、`pages/Review` 的 Vitest。
- [ ] 实机验证：
  - 两个路由的探针在 1440、1920、390 三种视口下通过。
  - 在 filtering 场景中，`anno` 在 `/annotate`、`rev` 在 `/review` 各选中一个批次：右栏出现批次名 `h2`，页面 `h1` 不变；点击「返回全部批次」回到列表。
  - 在 `/review` 多选两行，批量通过和退回按钮可见。
- [ ] 性能验证：同 PR1 的门禁。
- [ ] 维护者评审后合并。

## PR6 页内层级：区块标题与工具栏

- [ ] 依赖：PR2、PR3、PR4。
- [ ] 文件：
  - 新增 `components/layout/PageSection.tsx`。
  - `pages/Dashboard/AdminDashboard.tsx`、`AdminProjectsDashboard.tsx`、`DashboardPage.tsx`。
  - `pages/Storage/StoragePage.tsx` 及 `components/storage/` 中渲染 `h2`、`h3` 的面板。
  - `pages/Audit/AuditPage.tsx`、`pages/Training/TrainingPage.tsx`、`pages/Admin/SystemHealthPage.tsx`、`pages/Me/MyPerformancePage.tsx`、`pages/Settings/SettingsPage.tsx`。
  - `pages/ProjectTemplates/ProjectTemplatesPage.tsx`、`pages/Admin/AdminPeoplePage.tsx`。
- [ ] 变更：
  - 页面分区改用 `PageSection`，显示 16px 的 `h2`。面板内标题统一为 14px 的 `h3`。删除 13、15、18px 等非令牌标题字号。
  - 页内筛选单选组统一为 `SegmentedControl` 的默认尺寸，即 14px 500，放在工具栏左侧。工具栏移到列表面板之外。
- [ ] 可见结果：同一层级的区块标题在所有页面中字号相同；项目模板和标注员绩效的筛选控件与平台概览的时间范围控件外观一致。
- [ ] 单元验证：`typecheck`；`lint` 中的 `lint:css-tokens` 不新增告警；上述页面目录的 Vitest 通过。
- [ ] 实机验证：上述页面路由的探针 `h2`、`h3` 条件在 1440 下通过。
- [ ] 性能验证：同 PR1 的门禁。

## PR7 统计指标条

- [ ] 依赖：PR6。
- [ ] 文件：`components/ui/StatCard.tsx` 及其 7 个调用文件、`pages/Me/MyPerformancePage.tsx` 及其 `.module.css` 的 `kpiGrid`、检查清单（补齐全部页面）、`CHANGELOG.md`。
- [ ] 变更：按 D4，`StatCard` 改为扁平指标条中的单元格，组内用细分隔线，去掉边框、阴影和悬停上浮。我的绩效的指标网格改用同一组件。系统健康的服务状态卡片代表独立服务，保留卡片形态。
- [ ] 可见结果：平台概览、项目管理、项目总览、用户与权限、我的绩效的统计指标外观相同。
- [ ] 单元验证：`typecheck`、`lint`，以及 `StatCard` 调用页面的 Vitest。
- [ ] 实机验证：
  - 五个页面在 1440 下，指标条内没有同时带边框、圆角和底色的元素。
  - 悬停指标时，元素位置不变。
- [ ] 性能验证：同 PR1 的门禁。
- [ ] 维护者评审后合并。

## 完成时

按[计划约定](../README.md#required-completion-steps)追加 `## Outcome`，列出落地提交、YOAO-Docs 设计系统一节和用户指南的更新、`CHANGELOG.md` Unreleased 中的 `Changed` 条目。每次运行的探针结果追加到[验收记录](../evidence/1796096580_management-page-structure/page-structure-baseline.md)所在目录。

## 尚未证实

- 员工在有项目时的项目总览结构来自代码阅读，没有实测；基线环境中的 `anno` 没有项目。
- 基线只覆盖超级管理员的全部页面，以及 `pm`、`viewer`、`anno` 的 `/dashboard`。项目管理员能访问的其余页面与超级管理员共用同一组件，没有单独测量。
- 打包体积基线尚未测量，由 PR1 在改动前记录。
- 390 宽下操作按钮是否换行到标题下方，只在 PR 验收时检查，基线没有记录。
- 两个项目列表页的页头随列表视口滚动，这一条来自代码阅读，没有实测滚动。

## Outcome

- Landed commits: 工作树未提交改动（PR1–PR7 全部在同一波次落地）
- Release milestone: Not yet determined
- Developer documentation: `YOAO-Labs/YOAO-Docs:dev/reference/design-system.md`（已写入字号阶梯修正与「管理页面结构（Management Page Shell）」一节）
- User documentation: `YOAO-Labs/YOAO-Docs:user-guide/superadmin/index.md`（同步「Bug 反馈」「标注员绩效」入口名称）
- CHANGELOG: Unreleased `Changed` 条目已添加
- Remaining work: 12 个测试项目已注入本地 `dev` 环境，已实测有项目时的 `EmployeeDashboard` 三页签切换、18 个路由探针与 4 处 `StatStrip`；空批次（0 任务）在 `/annotate` 与 `/review` 侧栏不显示，带任务的批次选中交互可在后续有图片任务的环境中补充验收；两端工作树改动待各自提交。

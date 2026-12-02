# 管理页面结构基线测量

## 环境

- 代码：`ui/ui-upgrade` 工作树，`HEAD` 为 `5a33363ab`。
- 运行环境：本工作树的 `pnpm dev:worktree` 开发环境，Web `127.0.0.1:3100`，使用 `seed.py --users-only` 生成的账号。
- 浏览器：`agent-browser` 0.37.1 独立会话，侧栏展开，主题沿用各账号的默认设置。
- 账号：`admin`（超级管理员）测全部侧栏页面；`pm`、`viewer`、`anno` 只测 `/dashboard`。`anno` 没有项目成员关系，所以只看到空状态。员工有项目时的 `EmployeeDashboard` 结构来自代码，没有实测。
- 坐标以 `<main>` 内容区左上角为原点，`y` 含滚动偏移。颜色只在同一主题内可比：`admin` 会话是暗色，`pm`、`viewer`、`anno` 会话是亮色。

## 1440 × 900 测量

| 路由                         | `h1` 文本                   | `h1` 字号／行高／字重      | `h1` 位置 x, y | 页面容器 padding（上 右 下 左） | 最大宽度 | 说明文字    | 说明颜色           | 页级导航                        |
| ---------------------------- | --------------------------- | -------------------------- | -------------- | ------------------------------- | -------- | ----------- | ------------------ | ------------------------------- |
| `/overview`                  | 平台概览                    | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | 无                              |
| `/dashboard`（admin）        | Dashboard                   | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | 无                              |
| `/dashboard`（pm）           | 项目总览                    | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(102,102,102)` | 无                              |
| `/dashboard`（viewer）       | 项目概览                    | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(102,102,102)` | 无                              |
| `/dashboard`（anno，空状态） | 等待分配项目                | 18px/28px 600              | 53, 129        | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(102,102,102)` | 无                              |
| `/annotate`                  | 标注工作台                  | 24px/32px 600              | 340, 20        | 20 24 20 24                     | 1480px   | 13px/20px   | `rgb(138,143,152)` | 无                              |
| `/review`                    | 质检审核                    | 24px/32px 600              | 340, 20        | 20 24 20 24                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | 无                              |
| `/ai-pre`                    | AI 预标                     | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(180,188,200)` | 链接下划线导航                  |
| `/model-market`              | 模型市场                    | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | Radix 线形页签，y=88            |
| `/training`                  | 训练队列                    | 24px/32px 600，字距 -0.6px | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | Radix 线形页签，y=96            |
| `/datasets`                  | 数据集                      | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | 无                              |
| `/storage`                   | 存储管理                    | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | ui-sdk 胶囊页签，y=96           |
| `/project-templates`         | 无 `h1`，`h2`「项目模板库」 | `h2` 18px/20px 600         | 16, 16         | 16 16 16 16                     | 无       | 12px/20px   | `rgb(138,143,152)` | 12px 600 单选组，y=74           |
| `/users`                     | 用户与权限                  | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | ui-sdk 自定义页签，y=213        |
| `/audit`                     | 审计日志                    | 20px/20px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 13px/20px   | `rgb(138,143,152)` | 无                              |
| `/admin/people`              | 成员绩效                    | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | 12px 600 排序单选组，y=95       |
| `/admin/analytics`           | 离线分析（DuckDB）          | 24px/32px 600              | 24, 20         | 20 24 20 24                     | 无       | 12px/16px   | `rgb(138,143,152)` | 无                              |
| `/admin/health`              | 系统健康                    | 24px/32px 600              | 24, 20         | 20 24 20 24                     | 无       | 12px/16px   | `rgb(138,143,152)` | 无                              |
| `/bugs`                      | Bug 反馈管理                | 24px/32px 600              | 24, 24         | 24 24 24 24                     | 无       | 无说明文字  | 无                 | 无                              |
| `/me/performance`            | 我的绩效                    | 24px/32px 600              | 28, 24         | 24 28 40 28                     | 1480px   | 13px/20.8px | `rgb(138,143,152)` | 无                              |
| `/settings`                  | 设置                        | 24px/32px 600              | 28, 20         | 20 28 40 28                     | 1480px   | 14px/20px   | `rgb(138,143,152)` | ui-sdk 竖向导航，包在 `Card` 中 |

## 1920 × 1080 页面容器左边距

主内容区宽 1685px。使用 `PageContainer` 或复制其 CSS 的页面居中，容器 x=103。下列页面不同：

| 路由                 | 容器 x | 容器宽 | 原因                                                                       |
| -------------------- | -----: | -----: | -------------------------------------------------------------------------- |
| `/annotate`          |      0 |   1480 | `AnnotatePage.module.css` 的 `.page` 有 `max-width`，没有 `margin: 0 auto` |
| `/project-templates` |      0 |   1685 | 自有 `.page`，无最大宽度                                                   |
| `/admin/analytics`   |      0 |   1685 | 自有 `px-6 py-5` 容器                                                      |
| `/admin/health`      |      0 |   1685 | 自有 `px-6 py-5` 容器                                                      |
| `/bugs`              |      0 |   1685 | 自有 `.page`，另带 `overflow: auto`，形成第二个滚动容器                    |

1920 宽时，居中页面的 `h1` 位于 x=131；离线分析、系统健康、Bug 的 `h1` 位于 x=24，项目模板的 `h2` 位于 x=16；`/annotate` 的 `h1` 位于 x=340，`/review` 位于 x=443。

## 390 × 844 测量

`PageContainer` 在 900px 以下把 padding 改为 16 16 24 16，标题位于 16, 16。下列页面不同：

| 路由                 | `h1` 位置 x, y | 页面容器 padding | 说明                 |
| -------------------- | -------------- | ---------------- | -------------------- |
| `/annotate`          | 16, 243        | 16 16 16 16      | 批次列表堆在标题之上 |
| `/review`            | 16, 216        | 16 16 16 16      | 批次列表堆在标题之上 |
| `/audit`             | 14, 16         | 16 14 32 14      | CSS Module 自有断点  |
| `/admin/health`      | 24, 20         | 20 24 20 24      | 没有窄屏规则         |
| `/bugs`              | 24, 24         | 24 24 24 24      | 没有窄屏规则         |
| `/project-templates` | 无 `h1`        | 16 16 16 16      | 无                   |
| `/me/performance`    | 16, 16         | 16 16 28 16      | 底部 28              |

## 代码中的页头差异

测量结果与代码一致。页头由各页手写，没有共享组件：

- 页头下边距有四种：`mb-3`（模型市场）、`mb-4` 或 16px（AI 预标、设置、标注员绩效、审计、标注、质检、Bug）、`mb-5`（项目、数据集、存储、用户、训练）、`mb-6`（平台概览）。我的绩效用 `gap: 18px`。
- 标题与操作的纵向对齐有三种：`items-end`、`items-center`（平台概览、离线分析、系统健康）、`items-start`（训练、标注、质检、我的绩效）。
- 窄屏堆叠断点有四种：`max-[900px]`、`max-md`、`lg:`、`flex-wrap`。
- 标题与说明的间距写法有两种：`h1` 加 `mb-1`，或说明加 `mt-1`。审计、Bug、我的绩效、标注、项目模板用 CSS Module 另写一套。
- 两个项目列表页（`AdminProjectsDashboard`、`DashboardPage`）把页头放在列表滚动视口 `listStyles.viewport` 内部。其他列表页的页头在视口之外。这一条来自代码，没有实测滚动。
- `EmployeeDashboard` 把工作模式页签放在页头之上，`sticky` 吸顶，页签渲染成主按钮和普通按钮。之后由 `AnnotatorDashboard` 或 `ReviewerDashboard` 渲染 `h1`「标注工作台」或「质检工作台」。`/annotate` 的 `h1` 也叫「标注工作台」，YOAO-Docs 用户指南里「标注工作台」指画布工作台。

## 测量脚本

基线在每个路由上用 `agent-browser eval --stdin` 执行只读脚本，等待 `networkidle` 后再加 1.2 秒。脚本只读取 DOM 和计算样式，不改页面。采集时用的是一个还记录卡片、表格和分页的更长版本。下面的精简版只保留表中字段，已在 `/datasets`、`/audit`、`/annotate`、`/training`、`/project-templates`、`/bugs`、`/admin/analytics`、`/ai-pre` 上复现了相同数值。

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
    };
  };
  const font = (el) => {
    const s = getComputedStyle(el);
    return `${s.fontSize}/${s.lineHeight} w${s.fontWeight}${s.letterSpacing !== "normal" ? " ls" + s.letterSpacing : ""}`;
  };
  const pad = (el) => {
    const s = getComputedStyle(el);
    return [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].map(parseFloat).join(" ");
  };
  const visible = (el) => el.getBoundingClientRect().width > 0;
  const h1 = [...main.querySelectorAll("h1")].find(visible);
  const root = main.firstElementChild;
  let sub = h1?.nextElementSibling ?? h1?.parentElement?.nextElementSibling;
  const tabs = [...main.querySelectorAll('[role="tablist"], [role="radiogroup"]')].filter(visible);
  return {
    url: location.pathname,
    h1: h1 && { text: h1.textContent.trim(), font: font(h1), ...rel(h1) },
    sub: sub && visible(sub) && { font: font(sub), color: getComputedStyle(sub).color },
    root: root && { pad: pad(root), maxW: getComputedStyle(root).maxWidth, ...rel(root) },
    tabs: tabs.map((t) => ({
      role: t.getAttribute("role"),
      y: rel(t).y,
      item: font(t.querySelector('[role="tab"], [role="radio"]')),
    })),
  };
})();
```

# YOAO Web 设计系统（DESIGN.md）

本文件是 YOAO 主应用（`apps/web`，Tailwind CSS + 本地 shadcn/ui + `@ui-sdk/react`）的唯一设计系统规范真源，主题令牌定义在 `apps/web/src/styles/shadcn.css`。配套细则见[筛选状态与结果作用域](https://yoao-labs.github.io/YOAO-Docs/dev/reference/filtering)与[图标语义规范](https://yoao-labs.github.io/YOAO-Docs/dev/reference/icon-conventions)；文档站自身的 VitePress 设计规范位于 `YOAO-Labs/YOAO-Docs`（`DESIGN.md`），二者共享明暗规则但不共享样式表。

## 主题令牌（Theme Tokens）

亮色页底 `#fafafa` / 表面白 / 主墨 `#171717`；暗色页底 `#08090a` / 表面 `#0f1011` / 主墨白。暗色模式由 `<html data-theme="dark">` 驱动（`shadcn.css` 已将 Tailwind `dark:` 映射至此，**严禁在 `apps/web` 使用 `.dark` 类选择器**）。

| 用途                 | 变量令牌 / Tailwind 类名                                                                                 |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| 页面 / 卡片 / 浮层   | `--sc-background` (`bg-background`)、`--sc-card` (`bg-card`)、`--sc-popover` (`bg-popover`)              |
| 主文本 / 正文 / 次要 | `--sc-foreground` (`text-foreground`)、`text-body`、`text-secondary-foreground`、`text-muted-foreground` |
| 弱化底 / 边框        | `--sc-muted` (`bg-muted`)、`--sc-border` (`border-border`)                                               |
| 主操作 / 悬停        | `--sc-primary` (`bg-primary text-primary-foreground`)、`--sc-primary-hover` (`hover:bg-primary-hover`)   |
| 选中 / 悬停 / 链接   | `bg-selected`、`bg-accent`、`text-foreground underline`（静止即带下划线）                                |
| 键盘焦点             | `--sc-ring`（外扩 2px 的 2px 主墨轮廓，独立于选中与校验态）                                              |
| 危险 / 警告 / 成功   | `--sc-status-{danger,caution,positive}` / `text-status-* bg-status-*-soft`                               |
| AI / 一般信息        | `--sc-status-{info,info-alt}` / `text-status-* bg-status-*-soft`                                         |
| 搜索高亮             | `--sc-mark` / `bg-mark text-mark-foreground`                                                             |
| 工作台模态标识       | `--sc-stage-{image,video,threed}` / `text-stage-* bg-stage-*-soft`                                       |
| 遮罩背景模糊         | `--sc-overlay-blur` / `backdrop-blur-overlay`                                                            |

## 语义色彩（Semantic Color）

主操作黑白反转且同区仅突出一个下一步；状态色须同时配合文字/图标，不得仅靠颜色传达。曲线用 `chart-*`，画布选区用 `--sc-canvas-selection`。

| 业务语义      | 基础色相                              | 语义工具类组合                                 |
| ------------- | ------------------------------------- | ---------------------------------------------- |
| 失败 / 破坏性 | `rose`                                | `bg-status-danger-soft text-status-danger`     |
| 警告 / 需关注 | 琥珀                                  | `bg-status-caution-soft text-status-caution`   |
| 成功 / 健康   | 信号绿（亮 `#297a3a` / 暗 `#27a644`） | `bg-status-positive-soft text-status-positive` |
| AI / 模型推理 | `violet`                              | `bg-status-info-soft text-status-info`         |
| 一般信息提示  | `sky`                                 | `bg-status-info-alt-soft text-status-info-alt` |

- 状态徽标用 `*-soft` + 同名文字色（可选 `bg-current` 圆点），禁止裸色相配对（如 `text-rose-600 dark:text-rose-400`）。
- 模态色（`image`/`video`/`threed`）仅用于多模态混合视图区分工作台，不得用于任务状态。
- 居中弹窗用 `backdrop-blur-overlay`；**唯一例外是 3D/点云工作台**（仅半透明压暗，禁 `backdrop-filter` 以免阻塞合成器）。

## 字号阶梯（Type Scale）

禁止任意像素字号（如 `text-[13px]`）；新增字号须先在 `shadcn.css` 命名：

| 类名        |        字号 | 适用场景                                                                            |
| ----------- | ----------: | ----------------------------------------------------------------------------------- |
| `text-2xs`  |        10px | 极紧凑辅助徽标与元数据                                                              |
| `text-xs`   |        12px | 小号标签、表格表头、次级元数据、辅助说明                                            |
| `text-sm`   | 14px / 13px | 管理视图默认正文 `14px/20px`；工作台密度（`[data-density="workbench"]`）`13px/18px` |
| `text-md`   |        16px | 页面区块标题（`PageSection` 的 `h2`）                                               |
| `text-xl`   |        24px | 一级页面标题（`PageHeader` 的 `h1`）                                                |
| `text-stat` |        24px | 仪表盘核心统计指标数字                                                              |

工作台只使用三档：`text-xs`（12px/16px）用于快捷键、时间码、坐标、计数和字段说明；`text-sm`（13px/18px）用于正文、工具、列表、输入、操作和常驻面板标题；`text-md`（16px/24px）只用于独立视图或弹窗主标题。同级用字重区分。挂到 `body` 的菜单和提示层也遵守工作台字号；退出工作台后，管理视图恢复原字号。画布上的工具提示属于界面，标注对象上的文字则服从个人「标签字号」设置。

工作台主顶栏、画布视口显示控制栏、各面板顶栏、时间轴单行信息栏与底部状态栏统一为 `28px`（工作台密度下 `--sc-ctrl-h-sm`）。底部状态栏是纯只读单行摘要，整行继承 `text-xs`（12px/16px），包括当前工具、类别、3D 渲染后端与点数统计、同步状态和错误提示（审核图层切换已迁至视口显示控制栏）。用字重、颜色和图标区分状态，不加大字号。此规则不改变管理端工具栏（`30px`）的按钮高度与字号。

同行文字按作用选档，不按容器一律拉齐。项目、模型市场和训练列表的筛选操作用 14px/20px；训练实验的基础权重、预标注作业的进度百分比跟随表格数据列。工作台审核提示和恢复操作用 13px/18px；点云时间轴的被动读数、数据集类型及其「含 Scene」限定词、SMTP 字段的同行元信息用 12px/16px。标题旁的说明、按钮旁的快捷键和历史次数不必与正文同档。

其他页面保留 `text-2xs` 以及历史精确类 `text-3xs`、`text-micro`、`text-ui`、`text-control-xl`。

## 层级阶梯（Z-Index Scale）

禁止硬编码裸层级（如 `z-50`、`z-[999]`）：

| 类名                                                  |        数值 | 适用场景                              |
| ----------------------------------------------------- | ----------: | ------------------------------------- |
| `z-local-1` ... `z-local-6`                           |     1 ... 6 | 画布 / 3D 视口内局部叠放              |
| `z-base`                                              |          10 | 页面内局部抬升                        |
| `z-dock` / `z-dock-control`                           |     14 / 15 | 工作台 Dock 与控制条                  |
| `z-local-overlay`                                     |          20 | 局部菜单与拖拽缩放手柄                |
| `z-popover` / `z-popover-elevated`                    |     30 / 55 | 气泡卡片                              |
| `z-dropdown` / `z-modal` / `z-floating` / `z-tooltip` |          50 | 下拉、Radix 模态框、浮动面板、Tooltip |
| `z-drawer-backdrop` / `z-drawer`                      |     60 / 61 | 自定义抽屉遮罩与内容                  |
| `z-notification-backdrop` / `z-notification`          |   200 / 201 | 通知中心抽屉与角标                    |
| `z-workbench-modal`                                   |        1000 | 工作台内部阻塞式对话框                |
| `z-app-drawer-backdrop` / `z-app-drawer`              | 1099 / 1100 | 应用外壳抽屉（如快捷 Bug 反馈）       |

## 样式编码铁律（Rules）

- 禁裸色值（`#hex`/`rgb()`/`oklch()`/任意色类，仅画布与数据可视化着色及阴影 rgba 例外）。
- 禁废弃 CSS 变量 `var(--color-*)`，统一 `--sc-*`。
- 禁一次性状态色、任意像素字号、裸数字 `z-index`。
- 优先复用 `apps/web/src/components/shadcn/ui/` 原语（`@/components/ui/*` 仅作兼容薄封装）。

## 错误与日志复制控件

- `@/components/ui/CopyableError`：用于 API 报错、Worker 失败详情与运行时诊断；`message` 传完整原始字符串（`preview`/`truncate` 仅控制展示），卡片旁用 `iconOnly` 且置于链接/按钮外部。普通表单校验不用此控件。
- `@/components/ui/CopyButton`：用于日志/堆栈工具栏，文案须标明实际复制范围（如“当前已加载的日志块”），保持正文可选中可滚动。两者共用剪贴板回退并阻止冒泡；错误 Toast 自带完整复制。

## 技术标识与哈希复制控件

- `@/components/ui/CopyValueButton`：复制哈希与 UUID（ID 设 `kind="id"`，默认哈希），传完整 `value` 与语义无障碍 `label`；Tooltip 显示 `复制哈希` / `复制 ID`。
- 剪贴板回退控件挂载在当前聚焦的 `dialog`/`alertdialog` 内以保焦点陷阱；证据对比复制持久化的原始标识。
- 按钮与标签同行且为链接/按钮/复选框的兄弟节点（禁止嵌套在可交互控件或 `<option>` 内）；可能同名对象须保留可读消歧标识。

## 阻塞式决策对话框（Decision Dialogs）

确认、破坏性操作、多选与必填原因统一走 `@/components/ui/decisionDialog`（`confirmDialog`/`choiceDialog`/`inputDialog`/`alertDialog`），由 `App.tsx` 中挂载在两处 `ToastRack` 旁的 `<DecisionDialogHost />` 渲染（覆盖全屏工作台）。内容型弹窗用 `components/ui/Modal`；仅 `beforeunload` 保留原生。

- **ESLint 门禁**：`apps/web/src` 产品代码禁止调用全局/`window`/`globalThis` 的 `confirm`/`alert`/`prompt`。
- **文案与焦点**：「动词 + 对象 + 后果」三段式；危险操作用 `text-status-danger bg-status-danger-soft` 且默认聚焦「取消」，普通确认默认聚焦「确认」，`Esc` 与点遮罩取消。

## 筛选器视觉与交互规范

- 工具栏采用统一单行 `30px` 高度布局：常用筛选以不超过 2 组左对齐 `SegmentedControl` 呈现，搜索框与纯图标筛选按钮右对齐，其余筛选条件收拢进筛选面板。
- 筛选入口统一 `Icon name="slidersHorizontal"`（已移除旧 `filter` / `Funnel` 漏斗映射，并由静态守卫阻断回流；常规 `size-4`，紧凑 `size-3`），展开用 `FilterTrigger`，行内切换用 `FilterGroup`，可搜索单选/多选/异步枚举筛选统一使用容器内兼承描述与搜索的 `FilterCombobox`（冷路由与工作台边界使用 `DeferredFilterCombobox`）。
- `FilterPanel` 桌面为非模态受控 Popover（8px 间距、12px 视口安全边距），窄屏切底部 Sheet，父级保草稿态；浮层表面采用 `--sc-shadow-popover` / `.surface-shadow-popover`（亮暗双主题分层阴影环 + `border-transparent`），列表悬停显隐操作统一挂 `.sc-row-reveal-action`（`@media (hover: hover)` 门控，触屏常驻可见）。
- 复用 `FilterToggle` / `FilterSelect` / `FilterCombobox` / `FilterSection` / `ActiveFilterChip`（移除按钮须为兄弟节点）。状态与游标滚动见[筛选状态与结果作用域](https://yoao-labs.github.io/YOAO-Docs/dev/reference/filtering)。

## 业务列表与下拉选项

- **业务列表**：全站分页业务列表已全面移除传统页码条（`ListPagination`、`TrainingListPagination`、`PickerPage`、`useOffsetListPagination`、`useListPageState` 均已删除），统一复用 `components/ui/listStyles`、`VirtualListViewport` / `VirtualTableViewport` / `VirtualGridViewport`、`useVirtualInfiniteList` 与 `VirtualListFooter`，搭配后端 `apps/api/app/core/cursor.py` 纯 Keyset 游标协议实现近底预加载、骨架提示、单页失败行内重试与加载完结提示；宽表格保持局部横向滚动。异构异步下拉选择复用 `AsyncPaginatedCombobox`（仅提供 `hasMore` / `onLoadMore` 游标续载）。分页与计数见[数量与操作范围](https://yoao-labs.github.io/YOAO-Docs/dev/reference/filtering#数量与操作范围)。
- **下拉提示与选项**：原生 `select` 占位项用 `<option disabled hidden>`（主题自动弱化为 `--sc-muted-foreground`）；「全部」「不绑定」「首次划分」等有语义空值保留为正常选项，清除动作单独提供；异步加载/权限变化时保留既有精确 ID 不自动改选首项；Radix Select 用 `SelectValue` `placeholder`，不把提示建成 `SelectItem`。回归测试：`pnpm --filter web test:e2e:layout --grep 'native prompts|real empty filter|Radix placeholders'`。

## 图标语义规范（Icon Semantics）

`components/ui/Icon.tsx` 统一渲染 Lucide 图标与 `annotationIcons.ts` 标注专用图标（24px、`currentColor`，支持 `absoluteStrokeWidth` 锁定小尺寸描边）。相同动作跨页同图标、同工具组轮廓可辨；消费 `TOOL_REGISTRY` / `ALL_TOOLS` / `TOOL_UNIT_GROUPS` 单一真源，不另建映射表。AI 图标语义与插件品牌图标规范见[图标语义规范](https://yoao-labs.github.io/YOAO-Docs/dev/reference/icon-conventions)。

## 滚动区域与布局稳定性

`apps/web/src/styles/scrollbars.css`（由 `shadcn.css` 加载）为 Tailwind `overflow-auto`/`overflow-y-auto`/`overflow-scroll`/`overflow-y-scroll` 统一加 `scrollbar-gutter: stable`：

- CSS Modules 自写 `overflow(-y): auto|scroll` 须同步加 `scrollbar-gutter: stable`；宽表格/代码块用 `overflow-x-auto`。
- 独立页根节点与原生 `textarea` 预留 gutter，主壳层与全屏工作台关闭根节点预留（由内部滚动区承担）；禁止全局设置 gutter（会侵占 `overflow: hidden` 画布）。
- Radix 弹窗保留根 gutter 并关闭 `react-remove-scroll-bar` 额外右外边距；Radix ScrollArea、隐藏滚动条工具栏与 Dockview 自绘滚动条不加 gutter（Dockview 纵向溢出菜单单独覆盖）。浏览器回归：`pnpm --filter web test:e2e:layout`。

## 动效系统与双层架构（Motion System）

`apps/web` 的界面动效遵循双层架构，在统一物理手感的同时严格保护冷启动与工作台渲染性能：

1. **第一层（零新增 JS，纯 CSS 动效令牌 + `@ui-sdk/react` 原生状态）**：
   - 动效曲线、时长与形变令牌集中定义在 `apps/web/src/styles/shadcn.css`（`--sc-ease-*`、`--sc-duration-*`、`--sc-spring-*`、`--sc-scale-press: 0.97`、`--sc-scale-choice: 0.985`、`--sc-lift-card: -2px`），并通过 `motion-overlays.css`、`motion-controls.css` 与 `theme-transition.css` 按域组织。
   - 弹层、菜单、选择器、页签指示条、分段器、开关、复选框、抽屉与全站进度条直接消费 `@ui-sdk/react` 原生状态（`data-starting-style`、`data-ending-style`、`TabsIndicator`、`SegmentedControlIndicator`、`SheetPhysics`）和 GPU 合成层 `transform`/`opacity`/`filter`，不与底层组件抢夺焦点或卸载生命周期。
   - 主题切换在管理端通过 View Transition 径向扩散（`types: ['theme']`）配合单帧过渡抑制消除全页色差拖影；工作台（`[data-density="workbench"]`）与减动效模式强制降级为单帧无闪烁瞬切。
2. **第二层（隔离懒加载 `vendor-motion` chunk，`@animate-ui/react` + `motion`）**：
   - 仅在懒加载的 `AppShell` 根部挂载 `AppMotionProvider`（`<AnimateUIProvider>` + `<LazyMotion features={domAnimation} strict>` + `<ReducedMotionConfig>`），禁止在 `main.tsx`、`App.tsx` 或 `FullScreenWorkbench` 直接引入。
   - 业务组件（`CopyButton`、`CopyValueButton`、`SelectionBar`、`Sidebar`、`StatCard`、`WizardStepTransition`、`Empty` 与精选 `AnimateIcon`）通过零 Motion 依赖的 `MotionRuntimeContext` 桥接消费动态能力，并在冷路由或无 Provider 环境下自动退化为纯 CSS / 静态回退。

### 约束与门禁

- **禁用 Animate UI Path A / Path B**：`apps/web/src/components/shadcn/ui` 统一构建于 `@ui-sdk/react`，ESLint `no-restricted-imports` 禁止导入 `radix-ui`、`@radix-ui/*`、`@base-ui/react`、`react-aria-components` 以及 `@animate-ui/react/primitives/{radix-ui,base-ui,react-aria}`。在 `<LazyMotion features={domAnimation} strict>` 下仅允许使用 `m.*`、`useMotionValue` 与无全量 `motion.*` 依赖的原语。
- **冷启动零加载与体积预算**：冷访问 `/login`、`/projects/:id/annotate`、`/projects/:id/review` 时 `vendor-motion-*.js` 传输量必须为 `0 bytes`；`vendor-motion` 分包由 `apps/web/.size-limit.json` 约束在 `160 KB` 以内。
- **减动效与可访问性**：所有位移、缩放、高度滑移与循环动画必须提供 `prefers-reduced-motion: reduce` 路径（位移动画清零、加载指示保留低干扰脉动、数字计数直接显示终值、空态与切步收敛为短淡入）；离场面板必须挂载 `inert` 与 `pointer-events-none`，多步向导切换须在非首屏时将焦点语义落位至新步骤标题；可滚动弹窗与独立列表容器须设置 `overscroll-behavior: contain`。

## 样式门禁校验（Validation）

```bash
pnpm --filter web lint:css-tokens
pnpm --filter web lint:pagination
pnpm --filter web lint
```

`lint:css-tokens` 告警裸色值/非语义状态色/任意字号/裸 `z-index`，读取废弃 `--color-*` 时直接报错；`lint:pagination`（`apps/web/scripts/check-no-legacy-pagination.mjs`，随 `web lint` 执行）禁止重新引入传统页码分页组件/Hook、`data-list-pagination` 属性及 Lucide `Filter`/`Funnel` 漏斗图标。

## 管理页面结构（Management Page Shell）

侧栏一级页面共用统一骨架，禁止各页手写页面容器、裸 `<h1>` 或自定义页级页签：

```text
<main>
└─ Page                    width="form"(1040px) | "standard"(1480px) | "wide"(1800px) | "full"；居中；padding 20px 28px 40px（<=900px 为 16px 16px 24px）；layout="flow" | "fill"
   ├─ PageHeader           mb-5；title 读取 NAV.<id>.label，description 必填，可选 meta / actions / notice
   ├─ PageTabsList / PageNavTabs（可选）  线形页签，整宽底线，mb-5；位于页头正下方（y=96）
   └─ 视图主体             可选 StatStrip + StatCard、工具栏、VirtualList/Table/GridViewport + VirtualListFooter 或 PageSection
```

| 页面宽度档位 | `width` 字面量     | 最大宽度 | 适用场景                                                                                                                                 |
| ------------ | ------------------ | -------: | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 表单与设置页 | `form`             | `1040px` | 个人资料、通知偏好、项目表单设置页（`general` / `video-sampling` / `rendering` / `readiness`），配扁平分区与吸底对齐的 `SettingsSaveBar` |
| 标准业务页   | `standard`（默认） | `1480px` | 概览、管理列表、双栏配置工作区（如 `/ai-pre`）                                                                                           |
| 宽内容页     | `wide`             | `1800px` | 宽表格与多列密集面板                                                                                                                     |
| 全宽工作区   | `full`             |   无上限 | 需占满视口的专用视图                                                                                                                     |

### 共享表单、弹窗与详情抽屉约定

- **共享参数表单（`SchemaForm`、`VariantSelector`、`PreannotateConfigForm`）**：`SchemaForm` 默认 `columns={1}`（保护 300px 工作台窄栏），在宽工作区与弹窗中通过 `columns={2}` 开启双列网格；有界滑块同步渲染紧邻的精确数字输入框（失焦或回车钳制范围）；交互参数 Schema 支持 `x-ui` 展示提示以控制工作台 `InteractiveToolBar` 分区，且 `x-ui` 不影响服务池能力指纹。`VariantSelector` 在宽视图通过 `presentation="cards"` 且选项数 `<= 5` 时渲染 `@ui-sdk/react/radio` 横向单选卡片（显式展示显存、档位、推荐标识与说明），下拉态选项标签保持简洁不塞入长说明。`PreannotateConfigForm` 在 `layout="workspace"` 下将 `PresetRow` 内嵌于推理参数标题栏右侧；工作台另支持交互预设（`ToolDock` 与 `InteractiveToolBar` 严格绑定当前模型与会话代次）。
- **页面副标题收敛与无首屏抢焦**：密集管理页（如插件部署器与 SSH 远端节点页）可将辅助说明收敛为标题右侧的 `InfoHint` 帮助图标，且禁止在页面首次挂载时强制将键盘焦点落到标题上。
- **弹窗固定底栏与无嵌套卡片**：内容较长的操作、详情、配对或确认弹窗统一将主次按钮放入 `<Modal footer={...}>` 固定底栏；宽模态内部的右侧摘要 `<aside>` 用竖向分割线（`border-s`）划分而非再套带边框圆角卡片，遵守全站反嵌套卡片门禁。
- **列表项详情抽屉**：在线学习末端详情优先在列表页通过右侧贴边 `Sheet`（`sm:max-w-2xl`，URL 同步 `?drawer=`）承接并提供「独立页查看」直达独立路由，避免连续查看多条记录时反复整页跳出。

| 层级     | 组件／元素            | 字号阶梯                    | 用途                         |
| -------- | --------------------- | --------------------------- | ---------------------------- |
| 页面标题 | `PageHeader` 的 `h1`  | `text-xl font-semibold`     | 与侧栏 `NAV.<id>.label` 一致 |
| 区块标题 | `PageSection` 的 `h2` | `text-md font-semibold`     | 概览页与控制台分区           |
| 面板标题 | `h3`                  | `text-sm font-semibold`     | 列表面板、图表面板内部       |
| 辅助说明 | `p`                   | `text-sm` / `text-xs` muted | 说明文字、提示与计数         |

统计指标优先使用 `StatStrip` + `StatCard` 扁平分隔条，避免用带边框与悬停上浮的卡片包裹指标；独立服务状态卡等实体对象除外。页头、标题来源及 `Page` 的 `className` 禁用规则由 `pnpm --filter web lint:page-shell`（`apps/web/scripts/check-page-shell.mjs`）静态校验并随 `pnpm --filter web lint` 执行。

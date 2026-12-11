# 更新 shadcn，以 UI SDK 统一 Web 交互组件

状态：已执行并在本地生产构建验收。`ui-dk` 指 Vercel UI SDK；Sonner 保留为直接依赖。登录零 SDK，工作台仅常驻已批准的 SDK 单选组件及其依赖，管理端四条目标路径均未触发体积复审。见[组件清单、实传数据与验收记录](../evidence/1796347874_shadcn-ui-sdk-base/components-run-ledger.md)。

## 目标与边界

更新 shadcn CLI 和仓库持有的 shadcn 组件源码。保留 YOAO 的样式、组件入口和产品行为，把自有复合控件的键盘、焦点、选择、弹层及关闭行为交给 UI SDK。管理端、标注工作台和审核工作台均在范围内。原生 HTML 能完整表达的控件继续用 HTML；不为 `Card`、`Table`、认证表单或普通按钮引入运行时。第三方编辑器、Dockview 和画布内部不重写，但它们调用的 YOAO 菜单和对话框在范围内。

通知继续使用 Sonner。`apps/web` 保留 `sonner` 直接依赖、现有 `Toaster` 和 [Toast 通知入口](../../../apps/web/src/components/ui/Toast.tsx)。`WorkbenchDockWorkspace` 的直接调用也保持不变。不引入 UI SDK Toast；持久错误、重试和复制详情沿用现有实现。

选择在 [`components/shadcn/ui`](../../../apps/web/src/components/shadcn/ui) 内替换实现，而不是逐页改成直接导入 SDK。后一种做法会留下两套共享菜单和弹窗。已有功能专用的 SDK 控件，如异步分页选择器，保留原所有者；同一行为不再实现第二遍。[业务适配器](../../../apps/web/src/components/ui)继续拥有确认队列、通知动作、文案和业务参数，不另存一份 SDK 的 `open` 或选中状态。路由、权限、草稿和 API 写入不下沉到组件库。

[shadcn 官方 CLI](https://ui.shadcn.com/docs/cli) 的 `--base` 列出 `base`、`radix` 和 `aria`，没有 `ui-sdk`；`base` 指 Base UI，不是本次目标。不运行 `init --base base`，不在 [`components.json`](../../../apps/web/components.json) 中编造配置，不建私有 registry。保留 `new-york`、Lucide、现有 aliases 和 [shadcn.css](../../../apps/web/src/styles/shadcn.css)。

## 实施顺序与验收

### 1. 锁定更新范围，记录可比较的基线

- 根 [package.json](../../../package.json) 的 shadcn CLI 当前锁定解析结果为 `4.11.0`，本次升级候选为 [npm 发布的 `4.24.0`](https://registry.npmjs.org/shadcn/4.24.0)。单独更新根开发依赖和 lockfile。在 `apps/web` 用固定版本的 `pnpm exec shadcn info`、`pnpm exec shadcn add <name> --dry-run` 和 `--diff` 预览。给每个本地组件记录一项处理结果：合入上游修正、保留有依据的本地差异、或确认无消费者后删除。CLI 升级不算组件升级；不执行全量覆盖。
- [Web 依赖](../../../apps/web/package.json)已经固定 React 与 React DOM `19.2.9`、两个 SDK 包 `0.1.0-beta.20`。迁移默认使用这一对版本，不把 beta 升级绑进 shadcn 更新。若缺失的行为必须靠新版解决，另行评估同版 [React adapter](https://registry.npmjs.org/-/package/@ui-sdk/react/dist-tags) 和 [core](https://registry.npmjs.org/-/package/@ui-sdk/core/dist-tags)。先复测[现有 core 补丁](../../../patches/@ui-sdk__core@0.1.0-beta.20.patch)覆盖的菜单卸载、弹层监听器释放和页签输入来源，再决定移植还是删除补丁。
- 建立清单：以 `rg --files apps/web/src/components/shadcn/ui` 为起点，补上 `apps/web/src` 的 Radix 直接导入、自绘同类控件、`asChild`、`--radix-*`、状态选择器和测试。每项记调用路由、是否在冷启动静态依赖中、目标实现、对应验收页面。记录同一生产构建配置下的路由资源和首次交互请求；过去的测量不是当前基线。

### 2. 先打通表单和页签，再改全局浮层

- 以管理页表单为首批：`Checkbox`、`Switch`、`Toggle` / `ToggleGroup`、`Tabs` 分别接 SDK 对应子入口。用切换管理页页签和提交带开关的表单验收：方向键移动、手动激活、受控值、混合选中态、禁用项和提交值保持正确，切换一次不重复导航或写入。同步迁移工作台 `SettingsFieldControl` 的 Radix 直引，但须先通过下一节的冷启动条件。
- 处理 `Button`、`Badge` 的 Radix `Slot` 和调用处 `asChild`。普通按钮和链接保留原生元素，需要 SDK 触发器时用 `render` 组合。核验链接目标、ref、取消默认行为及无嵌套按钮。`Field`、`Label`、`Input`、`Textarea`、`Separator`、`Progress`、`Avatar`、`ScrollArea` 按实际用途选原生语义或 SDK 对应组件；保留表单关联、错误描述、图片失败回退及滚动视口。展示组件只审上游差异，不强加 SDK。
- 每族在同一个变更内一起迁移 props、状态样式和调用方。以锁定版本的包内组件文档、导出类型为准；例如 SDK `ToggleGroup` 的值形状不能假设与 Radix 单选模式相同。对仍有产品意义的封装保留入口，对纯 Radix 专用参数迁移调用后删除，不做双引擎开关。

### 3. 迁移菜单、选择器和弹窗

- `Select`、`Popover`、`Tooltip`、`DropdownMenu`、`ContextMenu` 迁入 SDK。右键菜单用 `menu` 的 `MenuContextTrigger`，不是文本补全的 `trigger-menu`。统一 [手写 DropdownMenu](../../../apps/web/src/components/ui/DropdownMenu.tsx) 与 [坐标 ContextMenu](../../../apps/web/src/components/ui/ContextMenu.tsx) 的行为：动作列表用菜单，内含表单的 `content` 用 Popover，不把输入框伪装成 `menuitem`。覆盖 `MarkdownLinkDialog` 直引、子菜单、视口边缘、右键点位、Shift+F10 和中文输入法；核验弹层尺寸不再依赖 `--radix-*`。
- `Dialog`、`AlertDialog`、`Sheet` 分别使用 SDK 的 `dialog`、`alert-dialog` 和符合现有交互的 `drawer`。让 [Modal](../../../apps/web/src/components/ui/Modal.tsx) 与 `DecisionDialogHost` 复用同一实现。验证 `containerRef` / `container` 全屏挂载、初始焦点、最上层 Escape、内层点击不误关外层、关闭后焦点回到原触发器，以及连续确认只结算一次。不要把 Radix Portal 或事件签名直接翻译成 SDK props。

### 冷启动条件：在改共享组件之前检查，不留到收尾

[前一轮](1796040480_ui-sdk-wave2-refactor.md)有意保留可用的 Radix 组件，并要求冷 `/login`、`/projects/:id/annotate`、`/projects/:id/review` 不加载 SDK。本计划提议改变第一项，不自动放宽第二项。[App](../../../apps/web/src/App.tsx) 静态导入 `DecisionDialogHost`，工作台也使用它。迁移确认弹窗时要检查这些入口的静态依赖，不能只检查登录页源码。

- 在涉及冷路径的批次，先隔离调用处：认证保留原生提交、自动填充和校验；未打开的对话框按首次请求挂载。已存在的路由级懒加载优先，不给每个按钮单独加 `lazy()`。
- 每批用生产 manifest、模块归属及无缓存浏览器请求分别核对直接进入、第一次打开、跨路由返回。登录 SDK 模块和传输量须为零；标注、审核和 3D 工作台只允许维护者批准的常驻单选组及其底层依赖。含 SDK 的公共 chunk 也计入。管理端目标路径新增超过 **26,932 gzip bytes** 必须重新评审，不是可重复使用的额度。
- 若常驻工作台控件在首次输入前必须同步加载 SDK，且原生语义无法等价实现，停在该组件族。提交受影响路由、实测增量和首次输入代价，由维护者选择调整预算还是保留限制。不能以丢第一次按键、延迟画布快捷键或保留未登记 Radix 分支来宣告全量完成。失败时回退整个组件族及其调用方，已独立验收的批次保留。

### 4. 删除 Radix 直接依赖，固定以后如何更新

- 清单内属于迁移范围的交互组件都已迁移，或有明确的原生语义依据。`apps/web/src`（含测试）不再直接导入 `radix-ui` 或 `@radix-ui/*`；删除 Web 清单中的 Radix 直接依赖。第三方 `@mdxeditor/editor` 的传递 Radix 依赖不作为失败条件，也不强制 override。在现有 ESLint 配置中禁止重新直接导入 Radix，不限制 Sonner。
- 每批跑受影响组件和调用页的 Vitest、`pnpm --filter web lint:css-tokens`。集成验收跑 `pnpm --filter web build`、`pnpm --filter web lint`、`pnpm --filter web size`。`size` 只检查产物文件大小，不能代替冷启动核验。
- 在隔离环境的生产构建上用真实浏览器走通管理端表单和详情弹窗、Markdown 选链、标注和审核工作台内的菜单与确认。在亮暗主题、窄视口和工作台密度下检查可见焦点、层级、对比度和滚动；验证生产 CSP、键盘与指针、离开页面无残留监听器。浏览器没验过的流程不记通过。
- 完成后更新项目 shadcn / UI SDK 技能、仓库组件选型说明和 YOAO-Docs 的开发设计系统文档：新增组件从本地入口开始；上游更新先看 diff，只合入适用部分。仅在有用户可见变化时更新使用指南和 CHANGELOG。执行结果与例外决定按[计划归档规则](../README.md)记录。

## Outcome

- shadcn CLI 从 `4.11.0` 更新到 `4.24.0`，逐项审查 30 个组件。共享菜单、表单、页签、滚动和对话框迁入 UI SDK；原生 HTML 和 Sonner 通知保留。业务源码不再直接导入 Radix，ESLint 防止重新引入。
- 工作台的首次打开边界、对话框、表单、单选和菜单已集成到当前工作树。没有发布版本或推送远端。
- 开发文档：`YOAO-Labs/YOAO-Docs:dev/reference/design-system.md`；用户文档：`YOAO-Labs/YOAO-Docs:user-guide/workbench/video-track.md`（独立文档提交 `aa72224e87`）。[CHANGELOG 的 Unreleased 段](../../../CHANGELOG.md#unreleased)记录了方向键选择范围的变化。

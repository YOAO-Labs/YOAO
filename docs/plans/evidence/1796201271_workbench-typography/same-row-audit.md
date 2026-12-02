# Web 同行字号审计

底部状态栏整行使用 **12px 字号、16px 行高**。Chromium 中，「选择」与「AI 待审」的文字框同为 16px 高。快捷键 `V` 的行高也是 16px；键帽上下各有 1px 内边距，外框高 18px。控件或键帽的外框高度不是行高。

## 同行审计：11 项均已实施

单位为「字号 / 行高（px）」。前六项的改前值来自 Chromium；后五项的改前值由源码推导。**改后 11 项均在 Chromium 的生产组件中测量**，使用应用样式和隔离样本。`normal` 是原生选择框的计算行高，不换算成像素。

| 同行位置                                                                                                                                                           | 改前                                         | 改后实测                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- | ---------------------------------------------------------------------- |
| [项目数据管理筛选](../../../../apps/web/src/components/filters/FilterBar.tsx)及[模型市场](../../../../apps/web/src/pages/ModelMarket/capability/FilterToolbar.tsx) | 项目的快捷条件 12/16，筛选和清除按钮 14/20   | 两个入口的快捷条件、筛选和清除均为 14/20                               |
| [训练实验数据行](../../../../apps/web/src/pages/Projects/TrainingRunTable.tsx)                                                                                     | 框架 14/20，基础权重 10/14                   | 框架、基础权重、训练进度均为 14/20；权重保留等宽字体                   |
| [审核认领失败](../../../../apps/web/src/pages/Review/ReviewClaimNotice.tsx)                                                                                        | 阻断提示 12/16，重试 13/18                   | 提示、重试均为 13/18                                                   |
| [标注提交状态](../../../../apps/web/src/pages/Workbench/shell/WorkbenchBanners.tsx)                                                                                | 等待审核 13/18，审核员已介入 12/16           | 当前两段状态均为 13/18；「历史重开 2 次」仍为 12/16                    |
| [训练列表筛选](../../../../apps/web/src/pages/Training/TrainingListControls.tsx)                                                                                   | 任务选择 12/normal，重置 14/20               | 搜索、状态、任务、框架、日期和重置均为 14/20                           |
| [点云坐标系选择](../../../../apps/web/src/components/datasets/AxisConventionPicker.tsx)                                                                            | 手选 13/normal，自动检测 14/20               | 均为 14/20；两个控件仍为 32px 高，方向键可切换选项                     |
| [离线队列](../../../../apps/web/src/pages/Workbench/shell/OfflineQueueDrawerContent.tsx)                                                                           | 操作标签 13/18，失败次数 12/16               | 「新建标注」「失败 ×3」均为 13/18；时间和临时 ID 仍为 12/16            |
| [点云 Scene 时间轴](../../../../apps/web/src/pages/Workbench/stages/three-d/SceneTimeline.tsx)                                                                     | 帧位置 12/16，窗口最大值 13/18               | 两个被动读数均为 12/16；帧号输入和速率选择均为 13/18                   |
| [预标注作业表](../../../../apps/web/src/pages/AIPreAnnotate/AIPreAnnotateJobsPage.module.css)                                                                      | 百分比 11px，其他数据列 14px                 | `100%`、任务总数、成本、耗时均为 14/20                                 |
| [数据集类型](../../../../apps/web/src/pages/Datasets/DatasetsPage.tsx)                                                                                             | 类型徽标 12/16，「含 Scene」14/20            | 均为 12/16；限定词保留弱化颜色，没有 Scene 时不显示                    |
| [SMTP 字段元信息](../../../../apps/web/src/pages/Settings/SystemSettingsSection.tsx)                                                                               | 来源徽标 12/16，字段说明和恢复操作约 11.2/16 | 来源、当前值、单位、范围、修改人、作用和恢复操作均为 12/16，换行不变档 |

**边界实测：**

- 在 1440px 窗口逐项读取 `getComputedStyle`。在训练列表输入关键词、选任务、展开日期和重置；在两个筛选入口启用再清除快捷条件。未触发推理、坐标自动检测或邮件发送，也未写入共享项目。
- `100%` 的文字宽 35.81px，预留列宽 37.34px。390px 窗口下进度条仍有 52px，文字不遮挡下一列。坐标系选择器与自动检测按钮在此宽度仍能并排。
- Scene 按**容器**宽度验收：720px 时两个被动读数同排；719px 和 480px 时分排但不变字号；479px 时隐藏「窗口最大」，帧位置仍可见。
- 19 个相关组件测试文件共 331 项通过。状态栏的独立布局测试另见下方。

**保留有意的差异。** [视频属性](../../../../apps/web/src/pages/Workbench/stage/VideoAttributesEditor.tsx#L43)中，「轨迹默认值」实测 13/18，「整条轨迹生效」12/16：一个是标题，一个是适用范围。[布局预设名与配额](../../../../apps/web/src/pages/Workbench/layout/WorkbenchLayoutSettings.tsx#L107)、[全局搜索与快捷键](../../../../apps/web/src/components/shell/TopBar.tsx#L147)同理。不建议把全站所有 flex 行锁成一个字号。

## 范围与复查

- 从应用仓库根目录运行 `node docs/plans/evidence/1796201271_workbench-typography/scan-inline-rows.mjs`。标准输出逐行列出 `文件:行号`、文本和字号/行高，`?` 表示不能静态确定。
- 首轮基线：在 `apps/web/src` 的 538 个非测试 TSX 文件及其直接导入的 67 个 CSS Modules 中，扫描到 1,979 处显式横向 flex 或表格行；47 个文件有 63 处候选：工作台 24、其他页面 32、共享组件 7。父子容器可能同时命中，**63 是静态候选数，不是缺陷数**。
- 脚本比较能定位到的字号和行高，不把字体粗细不同算成字号差异。它不解析完整的 CSS 层叠、跨组件默认值、网格换行、媒体查询或画布绘字。上面的人工核查补看了共享控件、表格、CSS Modules 和条件状态；不代表每个权限、断点和任务都跑过。
- 状态栏回归：`pnpm --filter web exec playwright test -c playwright.layout.config.ts e2e/layout/workbench-status-bar.spec.ts`。覆盖常态与收起提示、离线与复制错误、审核图层切换；桌面明暗主题及 390px 宽组件窗口共 9 项通过。这里验证的是组件，不是手机端支持完整工作台。

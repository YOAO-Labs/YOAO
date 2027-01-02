# Track 3a · 执行台账

[计划与准入条件](../../1798703611_track-3a-plugin-sandbox-panels.md)

**迁移合并。** 工作台插件、受管面板审批和 uv 启动回执合为一条迁移，`0008` 直接升级到 `0011`。隔离 PostgreSQL 16 验证空库、基线和 `0008` 升级；合并前后完整结构导出一致，原 `0011` 重开无变化，末段失败整笔回滚。普通运行账号可以调用面板函数，不能直接读取四张私表。临时 `0009`、`0010` 不会跳过剩余迁移，切换方式见[数据库迁移基线](../../../../apps/api/alembic/README.md)。

<a id="retirement"></a>

## 2027-01-02 · 演示仓库与验收环境回收

- **源码。** 仅保留 [Grad-CAM](https://github.com/yyq19990828/yoao-plugin-grad-cam/commit/56ba511bc69106143a858b605bf7a0d332af25c6)，面板测试 9 项通过，已核对远端 `main` 与上游子模块。Frame Lens、Text Lens 和 Label Pivot 的本地源码及 GitHub 私库已删除；临时亮度热图构建副本已移除。下文的提交号和项目入口仅供历史追溯。
- **环境。** 两个纯前端插件已卸载。亮度热图单独退役时部署器凭据失效，未计作卸载通过。核对独占资源及无在途任务后，整套 E2E 环境执行 `destroy` 成功。数据库及专用角色已移除，对象存储剩余 0 个桶；3 个容器、2 个匿名卷、验收服务、浏览器会话及插件运行目录已回收。状态为 `uninitialized`，不再提供人工复核入口。

<a id="a8"></a>

## 2027-01-01 · A8 整图归因、方法选择与沙箱复核

**当前交付。** [个人公开仓库](https://github.com/yyq19990828/yoao-plugin-grad-cam/tree/323e6ca13a95378b1b3a4ea0cd123801811287bb) `main` 已推送，GitHub 确认 `vendor/pytorch-grad-cam` 仍为上游子模块 `1be7f1c9622aae430c970921377eea569b159100`。仅适配 ResNet-50 ImageNet 图片分类。普通分类和可选的「中心裁剪」保留原预处理，分析默认改为等比缩放整图。两种输入的概率不保证一致。

- **受管更新。** P-4 经两次蓝绿切换，最终作业 `75ff58f1-0bc5-4cb4-8af9-140dcb236b02`，安装 `bc930625-e9ac-42ed-a73a-6ea8c7f57029`，修订 3；旧实例退役，迁移一个项目。切换后曾出现面板为空、分析返回 403：插件探活已通过，实例健康缓存尚未首次刷新。定时健康检查完成后恢复，未绕过授权。并发登录期间一轮接口检查返回 `409 project_busy`，错开登录后完整通过。
- **整图与裁剪。** Web 标注 T-11 和审核 T-12 使用互为镜像的 284 × 177 图片，整图输入及响应为 359 × 224，原图映射 `(0, 0, 284, 177)`。切换范围后原热图清除；中心裁剪输入为 224 × 224，范围外不着色。标注端同图同模型选 207，整图分类概率 3.99%，中心裁剪 14.75%。
- **真实计算。** 项目接口顺序执行 27 组：22 个选项（20 种方法，含 DFF 的三个分量），另测 LayerCAM 融合、增强平均与 ROAD，中心裁剪、主成分平滑与 ARCC，组合平滑、指定类别与抑制热点，以及编号 0 和 999。核对目标绑定、热图范围和数值边界。ScoreCAM、AblationCAM 用方差最大的 32 个通道近似，ARCC 使用单个阈值，不等同于上游全量配置。未穷举所有组合。
- **工作台。** 实测空闲、运行、取消、成功、断网与恢复。键盘更换方法并输入 281，结果区先显示摘要、色带与不透明度。两端在同一次请求后切换「原图 / 热图」、改色并从 55% 调至 65%，各自仍只有一次分析。改为 0% 有恢复提示。过期图片、非法目标和未授权模型分别返回 409、422 和 403。两任务标注内容和版本 1 不变，预测 0 条。
- **布局与无障碍。** 深浅主题、168 / 291 / 320 px 沙箱，打开后将浏览器缩至 320 px 的紧凑浮层，以及 Chromium 实际 200% 页面缩放。窄面板切单列，桌宠不再遮挡分析控件，关闭后恢复。冷启动小于 768 px 仍显示既有桌面端引导。axe-core 检查沙箱结果态两端各 20 项通过、零违规，最低正文或标签对比度 4.83:1，焦点环 2 px，减少动态效果时面板动画数为 0。未实测读屏硬件、Electron 整包和远端 CI。
- **本地核对。** 插件 Python 25 项、沙箱消息 8 项、Web 7 个文件 59 项、桌面 CSP 5 项通过。独立环境离线同步锁文件后生成整图和中心裁剪示例。样式令牌、相关文件 ESLint、Ruff、Prettier 通过。保留 P-4 人工复核环境。

| 制品      | SHA-256                                                            |
| --------- | ------------------------------------------------------------------ |
| 面板 ZIP  | `791a3ea0903945cce3ef96f22c986c30cd932a730fb0900956cc1e4d4009edef` |
| 面板脚本  | `9c121d6ce6db1baddca86d205b784bdb287a9336287125fb10876754165c8bde` |
| 源码树    | `0ed650d706cf925bc8b51321ce785863cb0a95cd3cce4bde456e8cff4701f941` |
| uv 锁文件 | `1bc635bebbd5b185122175731e50527a888d86247eaac5433de5c2e72126b602` |

## 2027-01-01 · A8 初版：中心裁剪下的真实模型归因

**交付。** [个人公开仓库](https://github.com/yyq19990828/yoao-plugin-grad-cam/tree/63c42bdb9c29ab1b6c55e1db49b2dd28dacc8ed1)的 `main` 已推送。GitHub 返回 `vendor/pytorch-grad-cam` 为 `160000`，指向 [上游提交](https://github.com/jacobgil/pytorch-grad-cam/commit/1be7f1c9622aae430c970921377eea569b159100)。独立环境使用公开依赖锁运行猫、狗、合成小车示例，模型测试 7 项通过。工作台联测使用 YOAO `1433dc82a8fd` 和 Plugin-SDK `3eca6d2b34` 的本地构建；未发布 SDK、签名包、权重或验收数据。

**数值对照。** Linux amd64 CPU，ResNet-50 ImageNet V2 权重 SHA-256 `11ad3fa62ca79e40addfd354a8ec4b7c75143b3038b8d2a807fbc68deab379ca`。RGB 短边缩放到 232，中心裁剪 224 × 224。用上游 `dog_cat.jfif` 对照独立的 `torch.autograd.grad`、加权、ReLU、插值及归一化。第 4 层两类、第 3 层虎斑猫和第 2 层最高分类，热图最大绝对误差 `5.96 × 10⁻⁷`。全零响应有效，断梯度明确失败；覆盖非方形裁剪、半像素舍入、权重校验、输入边界和异常清理。集成环境 Python 10 项（含上述 7 项）、面板 6 项通过。

**安装。** 在保留的隔离环境新建 P-4「Grad-CAM · 图像归因」。首次联测发现窄审核面板横向溢出，撤权并卸载初版，改为纵向控件后重新签名安装。最终 `uv_venv` 作业 `abca85e8-17f3-472a-80fb-9d6913a05ae3` 成功，安装 `61115ec0-c556-40b7-9cd9-a877fe842c9f` 探测为 active，仅 P-4 启用。下列摘要对应同一次本机构建，面板包不能脱离源码快照单独安装。

| 制品       | SHA-256                                                            |
| ---------- | ------------------------------------------------------------------ |
| 面板 ZIP   | `5185e941413b0e136894f6c0944e9935710e26bd7c93a4a82a4b499837361b0b` |
| 面板脚本   | `42efeeab6e44c746ccc825d31620a8ffc6bfb249af8f5582248e6c173e5f7edd` |
| 源码快照   | `85b85859166b5e207851377bbb6792342a302aff5609e5e6c26d081baecfa0c2` |
| 运行锁文件 | `d58ff9ec785eb58de9a254ee7f75a2f64c1501f44e3a10b33f2a500cd5f4f796` |

**Web 实测。** 在 `127.0.0.1:3101` 分别使用 `anno` 和 `qa`。保留 A5、A7 项目与 P-4 供人工复核。

- 标注 T-11 与镜像审核 T-12：第 4 层「金毛寻回犬」的分类概率分别为 14.75% 和 11.30%，热区随犬脸由左移到右。T-11 改选「虎斑猫」后热区移到右侧猫脸。热图按裁剪参数回贴，不填充模型未看到的两侧；分类概率不是像素置信度。
- 两端初次打开均无图片分析请求。生成中取消，迟到结果未上屏。重新生成后切换「原图 / 热图」、更换色带、透明度 55% → 65%，每端仍各只有一次成功请求。换类别和第 3 层分别清除旧图，再主动点击各新增一次请求。两端均可清除热图；168 px 宽的审核沙箱不再横向滚动。
- 图片版本不符返回 409，未声明层返回 422，未授权模型或项目撤权返回 403。撤权后刷新两端均无面板、分析按钮或热图；恢复授权后两端重新分析与清除成功。两任务各一条标注，内容未变、版本仍为 1，预测共 0 条。
- 本次仅验收受管 CPU 和本机 Chromium；不替代打包桌面端、物理 GPU、跨机通道、A4 性能验收或远端 CI。

<a id="a7"></a>

## 2027-01-01 · A5 与 A7 共用人工复核环境

**入口。** 保留原 `127.0.0.1:3101`、隔离数据库和对象存储。在现有账号下新建 P-3，重新签名安装并仅向该项目开放 Luma Map。没有重建筛选场景。下文回收的是先前独立的 A7 临时环境。

- **原项目。** 浏览器实测 P-2 的 `anno` 标注 T-6 保留标题选择器，`qa` 审核 T-8 保留 Text Lens 与 Label Pivot 并排布局。
- **热图。** P-3 标注 T-10 左亮、审核 T-9 右亮。两端打开面板均无分析请求，点击宿主按钮后各发一次请求并返回 200。画布上的热图方向与原图一致，原标注保持不变。项目授权前为 403；过期原图或修订为 409，未声明模型或面板为 403，非法目标为 422。
- **刷新。** 实测两个标签页收到 Vite 热更新，API 路由文件变化触发重载，两个角色均可再次分析。此本机环境另有源码监听，Inference、worker 或共享协议变更在空闲时触发整组重启。一次 Inference 变更从触发到就绪约 33 秒，worker 和 Inference 进程均替换，端口、部署、项目及任务不变。每分钟自动健康检查已连续续期，超过原 90 秒有效期仍能发现面板。已安装的签名制品通过正式更新流程替换，不随宿主热更新。

## 2027-01-01 · A7 复核修复与受管插件端到端验收

**结论：** 独立于 A8 的受管 CPU 插件已跑通 Web 标注和审核。验收插件 Luma Map 计算图片亮度，不加载分类权重，不属于四个交付 demo。使用本地构建的 `yoao-sdk`、`yoao-plugin-sdk`、`@yoao/plugin-sdk`，未发布制品。

- **真实安装与调度。** 在独立 PostgreSQL、对象存储、Redis、API、Inference 和部署执行器上签名预检、安装、启用并卸载 `yoao-plugin-luma-map`。预检展示原图接收告知，受管 `uv_venv` 安装修订为 `3`。`POST /api/v1/projects/{project_id}/plugins/{installation_id}/image-analysis/analyze` 经生产控制上下文调用插件的 `POST /plugin-image-analysis/analyze`，由作者 SDK 的 `analysis_handlers` 返回 `16 × 8` 亮度网格。安装与卸载回执均成功。
- **实际操作。** 两张 `400 × 200` 镜像图分别为左亮、右亮，中央灰块相同，原有矩形框各一个。Chromium 中分别用标注员和审核员打开面板，分析请求均为零。插件将动作命名为「查看说明」，宿主仍显示「分析当前图片（发送给模型 frame-contrast）」。回车或点击各发一次请求，均返回 200，亮区及中心块与原图对应。切换色带、设为完全不透明、缩放到 209% 时，标注框与标签仍在热图之上；显式清除后，两端画布采样区域逐像素恢复，均未追加推理请求。
- **授权和只读。** 项目未授权或撤权返回 403；过期图片摘要或安装修订返回 409；未声明模型、面板返回 403，非法目标返回 422。健康信息过期时发现列表为空，通过管理接口刷新健康状态后恢复。撤权后刷新，两端面板及热图消失。原标注内容不变，数据库仍为两条版本 1 的标注、零条预测；标注端撤销与重做保持禁用。
- **本地回归。** API 103、Inference 42、平台 SDK 67、Python 作者 SDK 59、JS 作者 SDK 24、Web 82 项通过。覆盖解析前请求上限、完整等待超时、在途授权复核、精确模型权重、JWT 撤销、GPU 准入与结算、受控远端地址、二进制与数值网格、裁剪及留边、会话和预览隔离、视频上下文与迟到响应。宿主按钮适配窄面板后重跑 50 项相关 Web 用例通过。
- **边界。** 未实测物理 GPU、跨机传输、打包桌面端和 Grad-CAM 权重。未将上述自动化结果计为这些场景的实测。A5 人工复核数据与入口保留。
- **回收。** 新建项目引用了筛选夹具账号，常规逐项清理返回 `409 fixture_user_foreign_reference`。确认 A7 专属实例无其他使用方后，按独占实例流程退役进程、数据库、对象存储、匿名卷和临时检出。保留私有失败报告 `e2e-destroy.json` 和回收回执 `retired.log`；未删除 A5 数据。

## 2027-01-01 · A7 只读图片分析与通用二维热图层

**结论：** A7 的便携协议与能力协商（`yoao-image-analysis/v1`、`image.analyze_read_only`、`overlay.heatmap_2d`、`analyze_image`、桥版本 `1.1` 兼容 `1.0`）、一次安装原图接收告知、升级权限扩大检测、只读图片分析 API 网关（`POST /api/v1/projects/{project_id}/plugins/{installation_id}/image-analysis/{method}`）、受控媒体通道与 Inference 校验转发（`plugin_image_analysis`）、工作台通用二维热图层（`PluginHeatmapOverlay` + `pluginHeatmapRender`）及沙箱会话隔离与生命周期清理已全部落地并通过本地自动化测试；宿主不包含任何 Grad-CAM 专属模型或算法分支。尚未在真实浏览器/打包桌面端配合真实推理权重插件（A8）运行实机画布验收。

- **契约与 SDK：** `packages/python-sdk` 201 passed（含 `test_plugin_image_analysis.py`、`test_openapi_contract.py`、`plugin_ui_manifest.schema.json` 与 `backend_control.schema.json` 同步、`_operation_catalog.generated.json` 一致性）；`third-party/Plugin-SDK/packages/js` 19 passed；`third-party/Plugin-SDK/packages/python` `yoao_plugin_sdk.image_analysis` 构建器验证通过。
- **Inference 与 API：** `apps/inference` 6 passed（覆盖受控执行、回环地址阻断、跨任务结果拒绝、未声明模型/目标拒绝）；`apps/api` 4 passed（覆盖一次安装原图告知、标注与审核双模式只读执行、在途撤权 403、过期修订 409、超时 504、超限 413）。
- **Web 工作台与桌面 CSP：** `apps/web` 5 个文件 41 passed（覆盖非方形 400×200 图片在拉伸、Letterbox 留边、Resize+CenterCrop 及联合裁剪+留边下的精确坐标对齐、全零响应、打开面板不自动发图、审核模式只读运行、调整显隐/色带/透明度 0 重推理、跨面板归属隔离、隐藏/换图/换任务/撤权即时清理与迟到结果丢弃、宿主按钮触发与增量上下文推送不重建 iframe）；`apps/desktop` 9 个文件 58 passed（核对 `plugin-sandbox.html`、`graphicsPolicy.ts` 与 `nginx.conf` 内联脚本/样式 SHA-256 CSP 哈希一致）。

<a id="local-commits"></a>

## 2027-01-01 · 本地提交与制品核对

本轮提交均未推送。YOAO `a66017b735dc` 是联测后的宿主代码快照，不代表保留的 A5 环境已重新部署。官方插件 `6e1eec4d3292`，文档 `9d3e284e193c`。Plugin-SDK `0e0b075051eb` 的 JS 包文件与 A5 联测压缩包逐文件一致，压缩包 SHA-256 为 `58714a70e684ed99dfd647915be6af632abc56686d25c47125905fc72e0f2966`。

| 作者仓库                  | 本地提交       | 与下文验收制品的对应关系                                                                                                                                           |
| ------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `yoao-plugin-frame-lens`  | `7653fa649dc9` | 重建 Worker 的 SHA-256 为 `5b1f2379645c041999f705e997ea17006729dda6aba73e4ceaf686abf5aa3fc1`，与两次受管部署记录的前缀一致。两次签名包和后端快照不同，未重新签包。 |
| `yoao-plugin-text-lens`   | `68a259748953` | 已核对留存安装包 `6b4a4b4c64b26667` 和重建 Worker `2d118c15c32e534c`，完整摘要与双面板验收记录一致。                                                               |
| `yoao-plugin-label-pivot` | `4422806a0075` | 已核对留存安装包 `84bb2d72ef888fe3` 和重建 Worker `a92a2d80bc83d8d8`，完整摘要与双面板验收记录一致。                                                               |

## 2027-01-01 · A6 工作台浏览器回归

- **Chrome 4 项通过。** 实际工作台完成 Mask 向更早帧修正和局部采纳、采集追踪种子时保护点集草稿、只在追踪面板可见时预览范围、切换 AI 与追踪面板及恢复布局时保留表单状态。使用项目的 Playwright 测试服务和确定性候选，未加载模型权重。
- **隔离条件。** 独立 PostgreSQL、MinIO 和 Redis。初次启动未识别 MinIO，随后遇到 Docker 挂载、浏览器路径和模型夹具地址问题；另一次在准备视频时，FFprobe 重新打开临时文件描述符报 `Stale file handle`。最终使用独立 Compose、预先初始化的本机 Redis、Chrome、夹具专用网络网关和本机临时目录，四项均未重试。
- **回收。** 已销毁 A6 测试模式与最终 E2E 模式，移除专用容器和临时检出。两个未完成初始化的隔离套件未能正常结算，核对归属、进程与数据库连接后按整套实例退役；不计为正常清理通过。原 A5 人工复核环境仍在运行，API 健康。

<a id="a6"></a>

## 2026-12-31 · A6 六个官方推理插件

**验收范围：** 读取六个插件源码的真实 ASGI `GET /setup`，均返回 200，共 26 个模型。平台规范化后，使用独立 Chromium 页面挂载工作台实际组件，操作变体、追踪和 Mask 修正；将表单取值交给平台冻结和请求构造逻辑。另以认证客户端向各插件的 `POST /predict` 提交非法配置，均在执行推理前返回 422。对照的原行为来自既有声明与测试，不是旧制品与新制品的模型质量对比。

| 插件             | 原选项与默认值                                                                                | 本次展示及有效请求                                                                                               | 实际拒绝结果                                         |
| ---------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| SAM3             | `sam3`，分数 0.5、简化 1；框选预设 1.5；文本、点框和组合追踪由宿主写死                        | 保留 `sam3-box-polygon`。两项追踪能力生成三个入口，单窗 16 帧。图像请求 `model_variant=sam3`，只读缓存容量不提交 | `model_variant=retired` → `variant_not_supported`    |
| Grounded-SAM2    | SAM `tiny/small/base_plus/large`、DINO `T/B`，默认 `tiny/T`；框、文本阈值 0.35 / 0.25，简化 1 | 图像请求选 `small/T`，阈值保留。追踪只显示 SAM 轴与点框，单窗 300 帧；轨迹延展 `sam_variant=large` 通过提交校验  | `sam_variant=retired` → `variant_not_supported`      |
| Ultralytics YOLO | `yolo11/s`，置信度 0.25、IoU 0.7、数量 300；已有控件提示                                      | 选择 `yolo26/s`，三个参数单独提交。`bytetrack`、`botsort` 仍限批量视频，不开放画布追踪                           | `conf=1.5` → 超出上限 1                              |
| LibreYOLO        | SDK 生成 `yolov9` 与 `t/s/m/c`，默认 `t`，参数同上                                            | 复用 SDK 参数标题、范围及滑块；选择 `yolov9/m`，请求保持三个原阈值与上限                                         | `conf=1.5` → 超出上限 1                              |
| RapidOCR         | 检测、识别、端到端；默认 `v5/mobile`，识别含 `universal`；框阈值 0.5、扩张 1.6、文本分数 0.5  | 端到端切到 `v6` 联动为 `tiny/universal`，保留三个参数。裁剪识别不增加检测参数，保留文字、方向、语言属性          | `v6/retired/universal` → 未知变体                    |
| ONNXTools        | 检测、属性分类与组合；部署阈值 0.5，无请求变体                                                | `vehicle-attr` 请求 `model_variants={}`、`params={}`；不增加阈值控件。与依赖枚举核对车型 13 项、颜色 11 项       | `vehicle-attr` 搭配 `task=classify` → 任务与模型不符 |

- **浏览器到 API：** 画布中先选 SAM2 Large 再切 SAM3 组合，填入 `car`，实际提交 `sam3_video_combo`、F5–F35、向后、目标 `car`，估算 2 窗，无残留 `sam_variant`。同一范围在单轨延展选择 SAM2 Large，两份表单都通过 API 校验。组合请求缺文本、混入手工种子或旧变体分别返回 422。
- **能力与兼容：** 两端 `TrackerUi` JSON Schema 一致。去掉 `tracker_ui` 后，六个插件的执行指纹和可执行追踪键均不变。验证新变体、伪造选项、跨服务组合、失效种子、窗口限制、原生 Mask 优先、外接框显式确认及预设切换取消在途请求、丢弃迟到响应。
- **自动化：** 平台能力 47 项、隔离 API 45 项、Plugin-SDK 72 项、官方插件 205 项（SAM3 36、Grounded-SAM2 27、Ultralytics 81、LibreYOLO 9、RapidOCR 39、ONNXTools 13）、Web 17 个文件 136 项通过。Web 类型、ESLint、样式令牌、平台 Python Ruff、OpenAPI 和 SDK 操作目录检查通过。
- **兼容复测：** 另用官方插件当前锁定的已发布 SDK 运行 SAM3、Grounded-SAM2 和 RapidOCR 的声明与目录测试，49 项通过。未发布 SDK、修改官方依赖锁或升级用户已安装的插件。SDK 生成的新展示提示须由后续采用新版 SDK 的制品交付。
- **边界：** 不把组件页面、请求校验和协议测试算作真实权重预测、GPU 资格或部署验收。A5 的人工复核栈保留。

## 2026-12-31 · Text Lens 与 Label Pivot 双面板验收

**通过范围：** Linux、Web、独立 PostgreSQL 和对象存储。两份纯前端签名包均经管理员 API 预检，按预检摘要确认安装，再授权给项目。使用真实标注、审核账号登录浏览器，不启动插件后端。未验证安装页面或桌面端。作者仓库和联测 SDK 均为本地未提交修改，尚无固定提交。

### 校对与统计

- **Text Lens：** 仅授权 `text` 和 `ocr_text`。用键盘单独采纳 `5O0g` 的 `O → 0`，草稿变为 `云山白茶 500g装`，没有同时插入“老”或删除“装”。验证撤销、重置、插入、删除、组合字符、单侧为空和两侧相同；切换标注后不保留上一条的草稿。
- **Label Pivot：** 仅授权类别与 `clarity`。7 条标注中清晰 3、模糊 2、缺值 2；筛选“品名”后分别为 2、1、0。点击清晰列的 2 可下钻到两条标注并定位第二条。没有可用枚举值时，2 条都计入缺值并说明原因。两个插件都不读取备注，空任务没有定位动作。
- **样本边界：** 指定本任务的两条标注只返回两条，传入其他任务的标注不返回数据或定位目标。非成员访问返回 404。核对四个任务的 16 条原始标注，类别、几何、属性和版本均未改变。

### 双面板与失效恢复

- **标题切换：** 实测 408 px 和 225 px 宽的停靠面板。通过标题菜单在 Text Lens 与 Label Pivot 间切换，标题栏从两行收为一行，内容增加 30 px；只有一个可用插件时直接显示标题。验证鼠标选择、方向键与回车、Esc 取消和焦点回到标题。选择已拆出的 Text Lens 只激活现有分组，保留未保存的 `500g` 校对草稿，新增插件请求 0。
- **独立操作：** 标注、审核分别执行单处校对、筛选“品名”、搜索“白茶”、下钻清晰单元格、选中第二条，5 项本地操作新增插件请求 0。定位一次发出 3 次摘要请求（动作复核和两个面板各刷新一次），两边均变为 1/1；清除选择后再读取 2 次，恢复 7/7。未调用 OCR 或推理服务。
- **停靠与尺寸：** 共享、拆出、拖动分隔条、左右并排、重新载入均可用。原先面板拉高后沙箱仍是 180 px；修复后实拖分隔条，Text Lens 内容高度从 119 px 变为 551 px。左右并排时窗口高度减少 300 px，两个沙箱分别从 854、869 px 变为 554、569 px，恢复窗口后同比还原。验证了明暗主题、键盘操作和 201 px 宽的窄视图。
- **启动与重开：** 拖动停靠触发文档重载时，旧通道和定位动作失效。双面板同时启动曾偶发超时，点击重试可恢复；记录到开发模式的挂载清理在连接后、初始化前关闭通道。改为在收到文档加载事件后的更新中连接。修复后用新浏览器上下文分别登录两个角色，交替从两个面板定位、清除选择，每个角色连续 5 轮通过。关闭重开不保留校对草稿或统计下钻选择。
- **撤权与卸载：** 用独立项目和同包副本逐一撤权、重新授权和卸载。失效面板的脚本、摘要与旧定位动作复核均返回 403，面板退出，不影响仍授权的另一个插件。重新授权后可读取 7 条；卸载后不再发现。人工审核项目的两个安装保持启用。

### 制品与人工审核

| 插件        | 安装包 SHA-256                                                     | Worker SHA-256                                                     |
| ----------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Text Lens   | `6b4a4b4c64b266674c07ea8444bdccfe92487588ab0b95f0f04ae731711d1579` | `2d118c15c32e534c3bf1386f563a5af0489f4a2eaa76e3c3552606af7d912f63` |
| Label Pivot | `84bb2d72ef888fe3567106681600faabb23337341dbd28ee11222c58c82fad46` | `a92a2d80bc83d8d8aa0abf58c18d986cb60dd3674bb8c4e288d34ba8dbf08847` |

Text Lens 作者测试 8 项、Label Pivot 作者测试 2 项、工作台与菜单相关测试 66 项通过。最初直接上传的试验任务在审核认领时返回 `409 review_contributors_unknown`，未绕过校验。人工审核改用关联数据集的“茶品标签 · Text Lens 与 Label Pivot”项目，保留标注、待审核、空任务和缺属性样本。标注账号展示标题切换，审核账号展示并排布局。按要求保留隔离服务与样本，未提交或推送。

## 2026-12-31 · Frame Lens 受管沙箱端到端验收

**通过范围：** Linux amd64、CPU、在线部署器、独立 PostgreSQL 和对象存储。管理员经部署 API 预检并确认签名包；Chromium 使用真实标注、审核账号，Electron 开发壳通过 CDP 连接同一隔离服务，核对 `target=desktop`。未验收安装页面、打包个人版启动或 GPU。作者仓库和联测 SDK 均为本地未提交修改，不把 A0 的提交号当作本次制品版本。

### 工作台与数据边界

- **录入与对照：** 重新上传带帧号的 640×360 视频，24 fps、144 帧。另建空标注任务。录入 5 条轨迹、16 个关键帧，再通过受管 `inspect` 获取与 A0 相同的五条摘要（0、48、56、56、72）。标注和审核返回相同视图；空任务无跳转动作。第 56 帧归并为一组，保留 T03 bus、T04 car。筛选 `car` 时该组仅余 T04。搜索 64 无匹配，提示不能据此判断漏标；用原生帧号输入框定位 64，画布仍显示 T02、T04 的关键帧。
- **操作与请求：** 选取一次清空网络记录后的连续操作：按类别筛选、键盘选组、标为待看、只看待看、清空搜索，共 5 项，新增插件请求 0。跨帧跳转一次观察到 2 次 `inspect`：宿主复核旧动作、刷新目标上下文。可跳回 0，跨分块跳到 72。跳到 56 时当前帧、实绘帧、播放器读数均为 56，画面编号和原生时间轴游标一致。刷新、关闭重开和换帧后均无旧选择、待看项或旧跳转按钮。
- **双端与权限：** Web 在 210 px 宽的面板验证明暗主题、键盘和人工提交转审核。Electron 在 180 px 宽的面板复核 56、跳转和撤权；开发壳未捆绑 `yoao-host`，直接打开隔离工作台，不计入整包启动验收。非项目成员发现和调用均返回 404；未启用时调用返回 403；错误面板返回 403，过期修订返回 409，第 143 帧可读，第 144 帧返回 422。撤权后脚本和 RPC 均返回 403，点击未刷新的旧动作不跳帧，面板退出。重新授权后可重新发现和使用。
- **回读：** 卸载后回读的标注与录入基线逐项相同，5 条版本仍全为 1。整轮审计记录 38 次成功的 `plugin_ui.rpc_invoke`、17 次 `plugin_ui.script_load` 和 1 次 `ml_plugin_installation.update_cutover`，含 API 探针，不作为单次操作计数。

### 安装、失败恢复与切流

1. 作者 SDK 原先拒绝只在 `runtime_targets` 声明入口的 uv 源码包；修正校验后可构建。第一轮预检通过，但 PostgreSQL 拒绝启动回执中的源码摘要，激活返回 409，预留自动撤销。迁移 `0011` 后原包激活。另在空库验证含摘要及旧回执的启动、路由、停机与退役，拒绝非法摘要及额外字段。
2. 错配已签面板与候选源码返回 422，原实例仍活跃。初次真实换版时，固定样本使用对象存储地址，后端未授权该来源，新旧试跑均失败，平台停止流量并记录 `rollback_failed_halted`。退役该实例，将本次推理可访问的存储源限定到协议、主机和端口，纳入签名快照后重新安装，未放宽平台网络权限。
3. 以下仅为临时联测版本，摘要列为 SHA-256 前 16 位。两个包共用 Worker `5b1f2379645c0419`，后端快照及锁文件不同。

| 操作     | 版本  | 面板包             | 源码树             | uv.lock            | 部署作业                               |
| -------- | ----- | ------------------ | ------------------ | ------------------ | -------------------------------------- |
| 安装     | 0.1.0 | `52651d817e8568bf` | `ae3ce088edb8a8c6` | `c7841be355658cec` | `092813a9-8bb8-4e97-a9e9-6711272ae55f` |
| 蓝绿切流 | 0.1.1 | `184dfe46cb13f20d` | `01f1dc231a65b011` | `6074fb1eca56c859` | `d996cc73-80b8-4dc2-a64d-50ec8710b51c` |

候选探活、固定样本真实推理和 `inspect` 合成试跑均通过，原项目授权自动迁移。切流前后安装修订恰好都是 3，但安装身份不同；旧动作返回 409，播放器保持在 0，新面板可重新选中并跳到 56。旧脚本返回 403。调用管理端卸载接口后，作业 `aec225d6-838e-4846-8b4b-eda2264a25bf` 成功，旧动作再次被拒；刷新后无面板，部署器不再持有实例，三个候选端口均无监听。

**回收：** 工作台和部署器已关闭。`dev:worktree destroy` 因新增项目引用夹具账号返回 `fixture_user_foreign_reference`，未绕过保护删除账号。核对工作区、数据库、容器标签及进程出生信息后，仅回收本轮独占资源。最终 `e2e` 为 `uninitialized`，无运行服务。保留脱敏截图和私有回执，不保留签名私钥。

## 2026-12-31 · A1–A4 安装、交互与恢复验收

**本地通过，未替代完整阶段验收。** 使用隔离项目、合成标注和临时签名密钥。两端仅在验收环境开启沙箱。

- **插件市场与数据库：** Chromium 上传从作者 SDK 构建的 Summary Lens，经一次确认安装并授权项目。第二个签名插件从 `1.0.0` 更新至 `1.0.1` 后回滚。两次安装、四次项目授权变更、两次启停、一次更新、一次回滚和两次卸载均能从独立 PostgreSQL 会话回读审计。卸载后无安装记录，工作台不再显示插件入口。
- **工作台：** 本地筛选 `car` 未增加摘要请求，点击宿主动作后当前标注切换为对应的 `car`。拆出后刷新仍在独立分组，合回后只有一个共享入口。双插件切换后刷新，保留选中标签。另一个插件在握手成功后处理「重置筛选」时阻塞，宿主终止该会话，点击「重试加载沙箱」可恢复交互。
- **Chromium 与 Electron：** Electron 开发壳（Linux、Xvfb）恢复了浏览器中保存的独立面板。撤销项目授权后，在独立面板刷新，脚本请求返回 403，面板关闭。重新授权、停用并启用后，Web 与桌面端均以修订 3 成功加载脚本和摘要。未验证打包发行版。
- **受管推理：** 容器和 uv 签名包通过 API 与 PostgreSQL 集成验证；市场拒绝缺少后端制品的包，阻止把另一插件或另一部署方式的有效签名包用于当前部署。未连接在线部署器，未实测受管推理服务的启动和切流。
- **视频：** 摘要接口的帧界限和任务分段检查通过。筛选样例的视频播放清单返回 503，不计为播放器验收。

**回收：** 两个插件均已卸载，浏览器与 Electron 已关闭，隔离的 `test` 和 `e2e` 环境均已销毁，临时 PostgreSQL 与 MinIO 已停止。

## 2026-12-31 · A1–A4 平台实现、契约/单测、迁移 0009 与真实 Chromium 沙箱验证

**结论：** A1（纯前端工作台扩展点、单次风险确认、Ed25519 分离签名验签与升级/防降级/回滚）、A2（Author JS SDK + Python 平台契约、发现与授权摘要网关、脚本下发与宿主动作解析）、A3（固定引导页 `/plugin-sandbox.html`、不透明来源 iframe + `blob:` Worker + `MessageChannel`、Nginx/Electron 严格默认拒绝 CSP 与预加载防护）、A4a（多标签与「更多」溢出、重名/双安装消歧、多会话隔离与提案来源隔离）和 A4b（按需拆出分屏/悬浮/合回、Dockview 布局快照 `schemaVersion: 10` 前后端同步与跨项目挂起恢复）核心代码已落地，本地单测、OpenAPI/SDK 契约同步、生产构建、PostgreSQL 16 迁移 `0009` 与真实 Chromium 沙箱隔离均通过；**尚未完成**打包 Electron 实机验收、完整全栈多角色（个人版/团队版）部署器 E2E 及 P95 帧率/挂载延迟基准，相关按端运行开关保持默认关闭（`PLUGIN_SANDBOX_WEB_ENABLED=false`、`PLUGIN_SANDBOX_DESKTOP_ENABLED=false`）。

### 已完成的验证（区分本地与真实浏览器）

1. **契约与 SDK（本地）：**
   - `packages/python-sdk`: `.venv/bin/python -m pytest tests/test_openapi_contract.py tests/contracts/plugin/ tests/contracts/inference/test_plugin.py -q` → **75 passed**（含 `plugin_ui_manifest.schema.json` 与 `PluginUiManifestV1` 强一致、`api-coverage.toml` 全量分类、`_operation_catalog.generated.json` 确定性校验、Ed25519 签验与推理解耦约束）。
   - `third-party/Plugin-SDK/packages/js`: `node --test test/sdk.test.mjs test/sandbox-bridge.test.mjs` → **16 passed**（含 `yoao-workbench/v1`、`createSandboxPanel`、桥版本协商与 Ed25519 签验）。
   - `pnpm openapi:export && pnpm codegen && pnpm openapi:check` → **通过**（`apps/api/openapi.snapshot.json` 与路由及 `@yoao/api-types` 一致）。
2. **后端权限、迁移与生命周期（本地 + 临时 PostgreSQL 16 容器，验证后即时销毁）：**
   - 临时 `postgres:16-alpine` 执行 `alembic upgrade head`：`0001 -> ... -> 0008 -> 0009` 完整升级成功，生成 `yoao_settings_v1.{workbench_plugin_installations, workbench_plugin_assets, project_workbench_plugins}` 3 张表与 11 个 SQL 函数。
   - `apps/api/.venv/bin/python -m pytest scripts/tests/test_grant_sql.py apps/api/tests/test_security_headers.py -q` → **35 passed**。
   - `(cd apps/api && .venv/bin/python -m pytest tests/test_workbench_workspace_preferences.py tests/test_workbench_plugin_lifecycle.py tests/test_plugin_ui_rpc_and_upgrades.py -q)` → **12 passed**（含单次确认/未核实第三方 vs 冒用/撤钥/缺签/换包硬阻断、升级差异/防降级/复验回滚、布局 v10 拆分/悬浮/3D 禁止/parking 禁止/v9→v10 无损迁移/v10→v9 409 防降级/v11 未来版本保留）。
3. **真实 Chromium A3 沙箱隔离（`agent-browser` + 本地 HTTP 服务下发与 `infra/docker/nginx.conf` 一致的精确 CSP / COEP / CORP 头 + 独立受控接收端）：**
   - `receiverHitCount: 0`（受控接收端收到 **0 次**请求）；Worker 内依次尝试 `fetch()`、`XMLHttpRequest`、`WebSocket`、`yoao-asset://` 全部被拦截（`f=0 x=0 w=0 a=0`），且 Worker 自身 `location.origin === "null"`。
   - `opaqueOriginIsolated: true`（宿主页面无法读取 `iframe.contentWindow.document`，确认无 `allow-same-origin`）。
   - `validInteractiveOk: true`（完成 `host:connect` → `sandbox:connected` → `host:init` SHA-256 校验 → `sandbox:ready` → `host:context` → `sandbox:rendered`，并输出不透明 `act_001` / `act_002` 宿主动作）。
   - `digestMismatchRejected: true`（`script_sha256_mismatch`）、`watchdogLoopTerminated: true`（死循环 Worker 由 `worker_handshake_timeout` 终止而不阻塞宿主）、`floodBlockedOk: true`（高频消息由 `worker_message_flood` 终止）。
4. **桌面端隔离策略与 Web 前端（本地 + 生产构建）：**
   - `pnpm --dir apps/desktop test` → **9 files / 58 passed**（含 `graphicsPolicy.test.ts` 核对 `plugin-sandbox.html`、`graphicsPolicy.ts` 与 `nginx.conf` 的精确 SHA-256 哈希一致，以及主进程 `will-frame-navigate` / 子帧 IPC 拦截 / 预加载顶帧守卫）。
   - `pnpm --filter web exec vitest run src/pages/Workbench/layout/ src/pages/Workbench/shell/PluginInspectorHostPanel.test.tsx src/pages/Workbench/shell/SandboxPluginPanelHost.test.tsx src/pages/Workbench/state/useWorkbenchPluginBridge.test.tsx src/pages/PluginMarket/WorkbenchPluginInstallModal.test.tsx` → **10 files / 60 passed**。
   - `pnpm --filter web lint:css-tokens`（0 error / 0 warning）、`pnpm lint:comments`（0 new explanatory comment）、修改文件 ESLint & Ruff check 全通过，`pnpm --filter web build` 产出 `apps/web/dist/plugin-sandbox.html` 且无报错。

### 尚未覆盖的验收项（不计入已验收）

- 打包 Electron 桌面端实机（非单测）对 `/plugin-sandbox.html`、`yoao-asset://`、主进程导航/IPC 隔离及 COOP/COEP 的实机验证。
- 完整全栈（含独立部署器、Inference、个人版/团队版双账号）端到端测试（审批、切流、撤权、回读版本、同名双安装及带后端 `webview` 实机脚本联调）。
- U5/U6a 同口径性能基线测量（只读 RPC 附加 P95 ≤ 15 ms、200 节点首次挂载 ≤ 50 ms、画布平移/缩放 P95 帧间隔退化 ≤ 1.5 ms）。
- A5–A8（三个交互 demo、六个官方推理插件 UI 收敛、只读图片分析与二维热图层、Grad-CAM demo）及 `YOAO-Docs` 跨仓文档与架构 ADR。

## 2026-12-31 · A0.2 Frame Lens 受管接入

**结论：** Web 工作台能从只读表格定位到真实视频帧，不能从每条轨迹的单个摘要还原全部关键帧。独立时间轴也受同样的输入限制。此次验证使用真实安装、隔离项目、合成素材和测试账号；没有实际复核员签收，没有让工作台运行插件 JavaScript。

### 安装与复现

- YOAO `b6016d2`，Frame Lens 原私库提交 `384f034388850132bb784d4c9c502b4bbc99f912`，插件 `yoao-plugin-frame-lens`，`uv_venv/linux/amd64/cpu`，无权重。源码树 SHA-256 `9a0ed4918be520ef8b8f13c79e20ead6257974a1f6346cfa10ca75bc7b816680`，`uv.lock` SHA-256 `c944f3d27b9fdd3cf349d4def72c93fa52838c8df1d47d99ddb0a733090a02fa`。
- 使用带 worker 和独立 Inference 的 `dev:worktree` 隔离环境。按仓库 README 将固定提交用 `git archive` 导出到白名单目录。以测试管理员身份通过[部署器](../../../../scripts/ops/plugin-deployer-runner.py)的独立本地作业队列执行 `inspect_inference_source`，核对摘要后按第三方来源授权同一快照，执行 `deploy_inference_uv`。安装修订 3，`active`，探测 `healthy` 和 `matches_manifest` 均为真。不是直连注册、写库造安装或市场页面验收。
- 新建 `video-track` 项目，经上传、完成和关联数据集接口创建任务。视频为 640×360、24 fps、144 帧的合成 MP4，每帧印有从 0 开始的帧号。将批次分配给标注员并激活，持任务锁创建下表的 `video_track_bbox` 标注。项目启用该安装的单成员服务池后，打开工作台顶栏“插件面板”。检查 `frame-lens` 只声明 `inspect`，没有提案方法。提交任务后用另一个已分配的审核员账号复测，不通过或退回任务。

| 轨迹 | 标签   | 写入的关键帧  | `inspect` 返回的帧 |
| ---- | ------ | ------------- | ------------------ |
| T01  | car    | 0、24、56、96 | 0                  |
| T02  | person | 48、64、72    | 48                 |
| T03  | bus    | 56、72、104   | 56                 |
| T04  | car    | 56、64、88    | 56                 |
| T05  | person | 72、96、128   | 72                 |

### 实际结果

- **跳帧。** 在 234 px 宽的面板内，标注模式从 0 点击到 56、按 Enter 到 72、点击回 0；审核模式从 0 到 48、56、0。帧号输入框、画布请求帧和已绘制帧一致，截图上的视频帧号与目标相符。两组各观察到打开时 1 次、三次跳转后各 1 次 `inspect`，均为 HTTP 200。两个身份均查到成功的 `plugin_ui.rpc_invoke` 审计。两端各自只操作插件时，标注完整回读含版本前后一致，未观察到标注写请求。
- **选择。** 未选中时返回 5 行。只传 T03、T04 的标注 ID 时，保留两个第 56 帧动作。另在原生轨迹工具点选 T01 后面板只剩该行，按 Esc 恢复 5 行。该画布操作期间另有一次标注 PATCH，T01 版本由 1 变 2，几何和业务字段未变；不能把整场会话称为零写入。以此后快照再次只用插件从 T04 跳到 56、从 T01 回到 0，完整回读仍相同。
- **授权。** 未启用时发现为空、调用返回 403；项目外账号发现和调用均为 404。过期修订返回 409，未声明的面板返回 403，跨项目任务返回 404。请求当前帧 143 成功，144 返回 422。审核期间撤销项目授权后，已打开面板点击刷新返回 403，重新发现为空，重载后顶栏入口消失。
- **区间筛查。** 将同一 `inspect` 响应的 `view` 按插件 `build.mjs` 的转义方式嵌入独立页，不传任务信封、媒体或账号。宽度同为 234 px。拖选 48–72、放大、用 Enter 选 56，剩 4 行且 T03、T04 同时高亮；缩至 64–64 显示没有摘要，重置恢复 5 行。操作期间无网络请求，独立页只高亮目标，不控制播放器。

**失败步骤与下一步：** 要求找出 48–72（含端点）的全部关键帧，源标注有 9 条记录，表格和交互页都只拿到 4 条。尤其 T02 和 T04 在 64 都有关键帧，但[网关](../../../../apps/api/app/services/plugin_rpc_proxy.py)只为每条轨迹提取首个可用帧号。这个缺口不证明需要沙箱。先由维护者和复核员确认是筛轨迹起点还是筛全部关键帧，再决定评估本地区间节点还是单独评审摘要授权。

**环境与清理：** 内置筛选样例的视频分块返回 500（`fixture_video_request_target_unproven`），上述结果全部来自另行上传的编号视频。插件经部署器退役，回读 `retired/stopped`。筛选夹具账号仍被新项目引用，逐对象清理返回 409（`fixture_user_foreign_reference`）。保留私有失败记录、归属和清理回执后，按独占实例核对标签，停止所属进程并移除临时 PostgreSQL、MinIO、Redis、RustFS、卷及网络，所属标签无残留；未将整实例回收计为夹具清理通过。

## 2026-12-31 · A0.1 样例与现有渲染器对照

**通过范围：** 两个独立面板原型、合成输入、声明式契约和真实工作台组件。主仓基线 `b6016d2`，Node.js 22，两个个人私有仓库均从各自 npm 锁安装 `@yoao/plugin-sdk`。没有改动生产渲染器或执行插件脚本的权限。

| 样例仓库                 | 固定提交                                   | `npm test` | 构建输出 `dist/view.json` 的 SHA-256                               |
| ------------------------ | ------------------------------------------ | ---------- | ------------------------------------------------------------------ |
| `yoao-plugin-frame-lens` | `76627d43b9a8326ccd1afb2a48c27170abf4471c` | 3 通过     | `aace89d0c5e0a4e9837ae07e8c899af11144f1cf979d1ba94c0dedb00400adeb` |
| `yoao-plugin-text-lens`  | `ec560a86cf43ba0f1d3e28b23f5c3768a82a44db` | 6 通过     | `ae27259ae032f4c6b3d077956781d26c7d200149111dc10018bf0e9a1d9a0785` |

### 契约

两仓均执行 `npm ci --ignore-scripts --no-audit --no-fund`、`npm test` 和 `npm run build`。用平台 [UI 契约](../../../../packages/python-sdk/contracts/plugin/ui/__init__.py) 的 `check_plugin_ui_compatibility` 和 `PluginUiManifestV1` 校验 `ui.json`，按面板允许的方法和输入约束用 `parse_plugin_ui_view_bytes` 解析构建输出。在内存中仅把 `renderer` 改为 `webview`，当前平台对两者均报告不兼容。

另用 `build_synthetic_ui_trial_envelope` 生成初始试运行输入，直接调用各自 `inspect`；再对标注和审核上下文分别传入空列表与 200 条合成摘要。两端 SDK 均接受输出。试运行和空列表没有业务行；200 条时视频保留 200 行，文本按样例限制保留 64 行。这是方法级验证，没有经过 Inference 或安装作业。

### 交互

`agent-browser` 操作本地 `dist/index.html`，另在隔离页面中用主仓 `validatePluginUiView` 和 [DeclarativePluginView](../../../../apps/web/src/pages/Workbench/shell/DeclarativePluginView.tsx) 加载上述同一份 JSON。对照页只记录组件发出的动作，不接入真实任务。

- **Frame Lens**：合成输入 20 条，排除 1 条无帧号记录。区间 48–72（含端点）筛出 6 条，放大后选中第 56 帧，轨道与对应行一起高亮。原组件展示 19 行，点击第 0、56 帧分别得到 `seek_frame` 的 `frame_index: 0`、`56`，没有本地联动选区。
- **Text Lens**：原组件展示 4 行，首行定位产生 `focus_annotation`，目标为 `A-01`。交互页仅替换 `O` 为 `0` 得到 `云山白茶 500g装`，再插入“老”、删除“装”得到 `云山老白茶 500g`。重置后采用数从 3 回到 0。逐处选择无须提交整段文本。
- 两个原型只读取本地文件，组件对照页只读取回环地址的页面和静态资源，未观察到业务请求或浏览器脚本错误。

**结论和限制：** 两个原型证明了与当前表格的交互差异，尚未排除通用区间筛选或双文本差异节点。未验证真实受管安装、标注员需求、播放器跳帧、OCR 推理、写回、签名、Web 或 Electron 沙箱。A0.2、A0.3 仍待评审，不能用本次样例替代。

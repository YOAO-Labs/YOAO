# YOAO-P 个人桌面版实施计划

> Status: **三端开发机已完成 `YOAO-Labs/Plugin-SDK` 预发布版 `v0.1.0-rc.20261227`（对齐 `mps` 契约并移除 Windows `fcntl` 阻断）发布与三端实装验收、`YOAO-Plugins` 本地 12 文件跨仓同步与真实 `rapidocr` 155/155 单测验证、D3b-2 生产按需调度接入与同机满载对照（Linux x86_64 与经温热进程池优化的 Windows x64 均通过 110% 门禁，Windows `jobs.recovery` p95 降至 ~1.0 s〔较 5 s 过期线留出 `4.31–4.87×` / `3.84–3.97 s` 余量〕；macOS arm64 空闲降 742.75 MiB 但重载 p95 为 1.227×，按门禁保留 D3b-1 常驻默认）、D1a-3 Windows AppContainer 格式适配器沙箱闭环及干净普通用户账户（`yoao_std_test`，非管理员、Medium IL `8192`、`TokenElevation=0`）非 GUI 核心验收（非交互批处理会话覆盖 D1a-1、D1a-3、独立 PG16、`yoao-host` 监督 RustFS、`yoao-host grants` 与便携包解压/卸载保护，未覆盖交互式 Electron GUI 与 API/Celery 全栈）、Windows RTX 4090 本机真实 PyTorch `2.9.1+cu128` 合成 `Linear(1,1)` 训练收敛与单卡推理/训练交接（0 物理重叠、崩溃跳过升级、外部进程零误杀）、D1d/D1e 三端实机原图直读与免 ZIP 冻结复用、D2b 个人版界面清理与团队版不退化实机验证、三端冷缓存真实 `apps/web/dist` 工作台 2,000 万点八叉树与 200MP 切片 `yoao-asset://` 直读验收（本地测试控制面 + `403` 媒体代理陷阱 + 预注入许可夹具下 API 媒体转发严格 `0 B`、0 报错、非空白实拍；后续审计加固已移除 `--desktop-asset-fixture` 并将 `--smoke-asset-fixture` 收敛至未打包 `--smoke-check`）、可见窗口 5 秒 150 帧视频解码与真实 2 次 GPU 崩溃自重启保守回退（macOS 与 Windows 4 路 H.264/HEVC、Linux 1080p/4K H.264 均 0 掉帧，Linux RTX 4060 Xorg `:0` 硬件 WebGPU 已启用；Linux 缺 `nvidia-vaapi-driver` 故 `powerEfficient=false` 且 HEVC 为 `media_err_4`），以及 Windows -> Linux RTX 4060 跨机 D4b 闭环（含本地临时 OCI 镜像嵌入真实 `rapidocr/manifest.json` 的 `inspect_remote_plugin_image` 标签提取与合成 `cp` 命令的空目录 `run_remote_prepare_assets` 容器实测）。剩余外部发布阻断：`Plugin-SDK` 正式版转正与 `YOAO-Plugins` 外部仓提交推送、三端代码签名/公证/可重定位发行依赖（`@rpath` / LGPL FFmpeg / CC0 ICC / Linux Valkey 替代 Redis 与 `appimagetool`），以及物理休眠/物理拔盘验证。**
>
> - [平台无关证据](evidence/1797590641_yoao-personal-desktop/platform-agnostic.md) · [D3a 三端制品矩阵](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md)。三端源码与 Rust/Python/Web/Electron 补丁已对齐；全仓 `cargo clippy --locked --offline -- -D warnings` 三端 0 警告；已发布 `yoao-plugin-sdk`（`v0.1.0-rc.20261227`，SHA-256 `f39e659d...`）三端实装全绿；修复 D4a-2 前端启动竞态、Worker 授权同步与 3D LOD 原件回退预取（提交 `1aac9cee8`）、Windows 普通用户 AppContainer 只读运行时目录与私有桌面回退（提交 `f815bb067`、`a777f3f80`），并完成审计安全加固（提交 `5d48da611`：移除 `--desktop-asset-fixture` 并限定 `--smoke-asset-fixture` 仅在未打包 `--smoke-check` 生效、`pointCloudOriginals.ts` 接入 `isVerifiedDesktopAssetUrl` 校验、`desktopAssetBootstrap.ts` 补齐迟到能力/切主体的 Worker 重同步、`windows_appcontainer.rs` 改用有序原始 ACE 遍历与 `WSF_VISIBLE == 0` 非交互站失败关闭门禁）。
> - [macOS arm64（本机）](evidence/1797590641_yoao-personal-desktop/macos-arm64.md)：已完成 D1a/D1b/D1c/D1d/D1e/D2a/D2b/D2c/D3a/D3b-1/D4a/D4b/D4c 本地闭环与 Electron 35 界面实机验收（含冷缓存真实工作台 2,000 万点八叉树与 200MP 切片 `yoao-asset://` 直读、`apiMediaProxyBytes=0 B`，可见窗口 5 秒 4 路 1080p/4K H.264/HEVC 全部 `150/150` 帧 0 掉帧，真实 2 次 GPU 崩溃自动持久化重启至 SwiftShader）；D3b-2 30 轮满载实测保留 D3b-1 常驻默认。发行依赖重定位与 Developer ID 签名公证待补。
> - [Linux x86_64（`dell`）](evidence/1797590641_yoao-personal-desktop/linux-x86_64.md)：已完成全栈 D3b-2 5 组对照通过（空闲 `-1,238.31 MiB`、`0.992×`/`1.017×`）、物理 Xorg `:0` RTX 4060 `getGraphicsProfile` 竞态与 `--enable-unsafe-webgpu` 修复（`gpu_compositing`/`video_decode`/`webgl2`/`webgpu` 全为 `enabled`、`vulkan: enabled_on`、WebGL2 `OpenGL 4.5.0`、WebGPU `nvidia / lovelace`，冷缓存真实工作台 2,000 万点八叉树与 200MP 切片 `yoao-asset://` 直读 `apiMediaProxyBytes=0 B`，可见窗口 5 秒 1080p/4K H.264 均 `150/150` 帧 0 掉帧；Ubuntu 22.04 缺 `nvidia-vaapi-driver` 故 `powerEfficient=false`，HEVC 为 `media_err_4`，`ffmpeg -hwaccel cuda` 4 路通过；真实 2 次 GPU 崩溃自重启至 SwiftShader），以及作为远端 RTX 4060 宿主通过 macOS 与 Windows 双端 D4b 联调（含真实 OCI 标签提取与空目录 `run_remote_prepare_assets`）。
> - [Windows x64（`win`）](evidence/1797590641_yoao-personal-desktop/windows-x64.md)：已补齐已发布 `yoao-plugin-sdk` 实装通过（46 passed / 4 skipped，零 `fcntl` 报错）、D1a-3 AppContainer 格式适配器沙箱与干净非管理员标准本地用户 `yoao_std_test`（`TokenElevation=0`、Medium IL `8192`、不含 `Administrators`）非 GUI 核心验收（D1a-1 中文私有 ACL、D1a-3 AppContainer `probe_ok=true` / `sec_blocked=true` / `net_err=10013`、D3a 独立 PG16 + `yoao-host` 监督 RustFS 1.1.0 + `yoao-host grants`、D4c 便携包 `%LOCALAPPDATA%` 解压与卸载保护全部通过；未覆盖交互式 Electron GUI 与 API/Celery 全栈）、D1b/D1c 本机 RTX 4090 真实 PyTorch `2.9.1+cu128` 合成 `Linear(1,1)` 训练收敛与单卡推理/训练交接（`drain 1,007.44 ms` / 0 物理重叠 / `restore 2,932.52 ms` / 崩溃跳过升级 / 外部冲突零误杀）、D3b-2 温热进程池 + 25 ms 轮询 3 组全栈对照通过（空闲 `-679.53 MiB`、`gpu.control` p95 `1.002×`、`jobs.recovery` p95 `1.057×`，0 错 0 过期）、D1d/D1e 实机免 ZIP、交互式会话 RTX 4090 D4a-2/D4a-3 冷缓存真实工作台 2,000 万点八叉树与 200MP 切片 `yoao-asset://` 直读（本地测试控制面 + `403` 陷阱 + 夹具许可，`apiMediaProxyBytes=0 B`）、可见窗口 5 秒全 4 路 1080p/4K H.264/HEVC `150/150` 帧 0 掉帧（`powerEfficient=true`）与真实 2 次 GPU 崩溃自重启保守回退，及 Windows -> `dell` D4b 跨机闭环（含本地临时 OCI 镜像嵌入真实 `rapidocr/manifest.json` 的 `inspect_remote_plugin_image` + 合成 `cp` 命令 `run_remote_prepare_assets` 空目录容器实测）。剩余仅外部发行签名/可重定位依赖与物理拔盘/物理休眠边界。
> - 上游：[W3 交接台账](evidence/1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#w3-个人版本机交接补齐linux-x86_64零-docker-断网复验) · [U4a Web 侧验收](evidence/1797818587_webgpu-unified-rendering-and-desktop-readiness/unify-run-ledger.md)。

用户双击打开应用，选择本机文件夹就能标注、保存、完成和导出。已有本地数据和模型时，断网也能工作。需要 AI 时，用户可以在本机安装模型，或把推理和训练交给实验室的 Linux GPU 主机。整个流程不要求注册账号、分配成员、安装 Docker 或维护服务配置。

## 先交付什么

1. **D0 补齐本机交接。** 汇合[宿主前置](archive/1797580472_plugin-installation-and-updates.md#交接与变更约束)中适用的本机 P0、D0a 指定目录与端口、D0b 按设备选择插件与权重，以及 W3。锁定同一候选提交与制品摘要，在隔离 `YOAO_EDITION=personal` 工作区从项目 A 安装官方插件并在工作台试跑，再建 B 批量派发，刷新回读两边结果。核对 LabelMe 导入导出、官方试训领取至回执、断外网冷重启后复用。发现训练器不等于跑完试训，服务重启不等于断网验证。用户不需要 Docker、SSH、终端、管理员设置或手工绑定。
2. **先排除无法发行的组合。** D0 通过后并行做 D1a 原生进程与隔离、D2a 宿主本地会话、D3a 运行库验证。第一批证据优先取 Windows 普通用户环境下的队列、进程树和隔离结果，同时验证 macOS 签名子进程与 Linux 对照。不等 Electron 才查原生依赖。
3. **先跑通，再减进程，最后接壳。** D1d 先用宿主授予和撤销目录；D3b 先跑完整分组，再对照按需启停。D4a 在同一套宿主上接选择器、U4b 直读与硬解。远端 D0c、D0d 和 W4 只约束 D4b。共卡、冻结复用和远端计算均通过后才验收安装包。

箭头表示合入前置；带子编号的阶段按编号拆成可独立验证的 PR，父项须满足全部验收条件。优化实验可按明确的拒收条件保留对照方案，安全与数据一致性没有降级通道。

```mermaid
flowchart TD
    D0{本机 P0、D0a、D0b 与 W3} --> D1a[ D1a 跨平台进程 ]
    D0 --> D2a[ D2a 本地会话 ]
    D0 --> D3a[ D3a 三端运行库验证 ]
    D1a --> D1b[ D1b 本机设备与模型 ]
    D1b --> D1c[ D1c 单卡交接 ]
    D1a --> D1d[ D1d 目录授权与直读 ]
    D2a --> D2b[ D2b 个人标注与训练选择 ]
    D2a --> D2c[ D2c 兼容项目自动启用 ]
    D1d --> D1e[ D1e 同机冻结数据复用 ]
    D1b --> D1e
    D2b --> D1e
    D1a --> D3b[ D3b 无 Docker 启动 ]
    D2a --> D3b
    D3a --> D3b
    D3b --> Shell[ D4a-1 复用宿主接入 Electron ]
    D1d --> Shell
    D2b --> Shell
    D2c --> Shell
    Shell --> Assets[ D4a-2 U4b 资源直读 ]
    U4a[ U4a Web 传输契约 ] --> Assets
    Assets --> D4a[ D4a-3 U4b 图形与整体验收 ]
    D4a --> D4b[ D4b 远端计算与休眠恢复 ]
    Remote[D0c、D0d 与 W4] --> D4b
    D1b --> D4b
    D4b --> D4c[ D4c 安装与更新 ]
    D1c --> D4c
    D1e --> D4c
```

## 产品边界

- [配置](../../apps/api/app/config.py)已有 `YOAO_EDITION=team|personal`，前端从[当前账号](../../apps/api/app/api/v1/auth.py)的 `edition` 取值。拟新增的 `YOAO_RUNTIME=desktop` 只决定谁管理基础设施，不授予个人身份。个人工作流也能在 Host 下验证。团队 Host 和 Compose 不因升级、回环地址或 Electron 改变认证、审核与网络策略。
- 个人版使用独立数据目录和数据库。首次初始化建立稳定的本地用户，沿用 `users.id` 和业务外键。不得把现有团队库自动切为个人库，或将团队管理员凭据带入桌面。切换配置不能把用户已有数据当成空库重新初始化。
- 复用 `apps/web` 和现有业务 API。Electron 管窗口、选择器、通知与更新，宿主管本机服务树，API 决定谁能读写，Runner 管插件，训练执行器管尝试和恢复。界面只展示各自确认的状态。不得分叉第二套前端、调度器、用户表或插件市场。
- 本机就是当前电脑。远端模型只拿本次所需数据，用户能看见目标机器、将发送的内容以及断开后的影响。管理连接、数据转发和训练租约是三件不同的事。关闭窗口、退出应用、取消任务必须分别处理。

## 三端共用什么

以本地 `dev`（`5dc984eb5`）的实际调用边界规划，不按代码行数分配重写比例。

- **Python + PostgreSQL 16 保持唯一业务实现。** 沿用 [ADR-0211](../adr/archive/0211-core-cross-language-modules-and-monolith-simplification.md) 的事务边界、Alembic、受限角色和独立执行服务。不引入 SQLite 方言，不把 SQL 或业务归约拆成新的本地 HTTP 服务。[审计实验](../../experiments/audit-summary/EXPERIMENT_COST.md)中 1 万行合成数据的 Python 进程内归约为 2.975 ms，复用客户端的 Go HTTP 完整调用为 46.933 ms；这只说明该输入的跨进程成本，不能据此推算文件吞吐或语言优劣。
- **Rust 只负责需要操作系统保证的能力。** 拟在 `native/` 用一个 Cargo workspace 管理进程、锁与受控目录原语。首批交付 `yoao-host` 可执行文件和 PyO3/maturin 私有 wheel。前者监督桌面进程并提供受限读流，后者让 Python 调用同一套原语，不把文件正文经 JSON 传回 Python。共享实现不等于共享权限，不能把数据库连接、根密钥、任意执行和任意读文件合成一个通用接口。
- **保留现有部署边界。** [本机 Runner](../../scripts/ops/plugin-deployer-runner.py) 和 [SSH 部署器](../../scripts/ops/plugin_ssh_deployer.py) 只迁移桌面调用到的系统操作，不改写部署、配对或恢复协议。[站点 Agent](../../apps/storage-agent/README.md) 是独立出站 HTTPS 客户端，不是桌面读图服务。无 Python 的 NAS 单文件发行另案评估，必须覆盖配对、命令约束、耐久结果、分块与 ACK 恢复，不作为个人版前置。
- **Electron 复用同一套工作台。** 不另建 Tauri/Wails 壳，不重写双域渲染器。桌面增量集中在会话、菜单与写入规则、资源地址签发、Worker 授权同步、原生协议和平台图形配置。Web 传输抽象已有测试不代表这些接入已完成。

## 验收约定

每项分别记录改动、测试、实机和对照。每个 PR 用独立工作树、一次性数据目录和已核实的临时数据库。先测父提交在同机、同电源策略、同输入和相同冷热缓存下的结果。新能力用等价宿主流程作对照，不能把启动失败当作零耗时。下列数字为拒收条件，不是测量结果。交互变化由维护者审阅后合入。

用新命名的 `agent-browser` 会话操作真实网页或 Electron 窗口。原生对话框、安装器、休眠和 GPU 在目标系统检查。保存脱敏请求、进程树、文件或对象版本、任务与设备证据。验收证据按平台分卷维护在 `evidence/1797590641_yoao-personal-desktop/` 下（`platform-agnostic.md`、`macos-arm64.md`、`linux-x86_64.md`、`windows-x64.md`）并从状态段链接。失败和修复后结果分开记录。

| 验收环境                  | 必须证明                                                 | 不能替代的证据                           |
| ------------------------- | -------------------------------------------------------- | ---------------------------------------- |
| Windows x64               | 普通用户安装、中文路径、原生进程回收、CPU 与 NVIDIA CUDA | WSL 或容器不能代替 Windows 原生          |
| macOS Apple Silicon       | 签名应用、目录授权、CPU 与已验证的 MPS 插件              | CPU 回退不能记作 MPS                     |
| Linux x64                 | 无 Docker、无用户级 systemd 依赖、CPU 与 NVIDIA CUDA     | 开发源码环境不能代替发行包               |
| 三端各连接 Linux GPU 主机 | 双向 LAN、仅可出站 SSH、回程不可达、断线恢复             | 远端安装成功不能代替推理、训练和产物回读 |

## D1 本机文件与计算

### D1a 跨平台进程与文件操作

依赖 D0。按基线 `5dc984eb5` 扫描，现有运行时跨平台阻塞远不止启动脚本：除 [CLI](../../scripts/ops/yoao-host.py) 与 [yoao_host.py](../../scripts/ops/yoao_host.py)（缺 `/proc` 时回退裸 `os.kill(pid, 0)`）和 [凭据工具](../../scripts/ops/yoao_credentials.py) 外，运行时共有 19 处 `fcntl`（含 SDK 制品缓存与回执、训练契约资产、`plugin_update_service.py`、`plugin_offline_bundle.py`、`inference_data_channel.py`、`training_node_provisioner.py`、`training_remote_channel.py`、`storage_migration_copy.py`、`fixture_native_runtime.py`、`migration_flights.py`）、11 处 `setsid/killpg`、20 处 `getuid/pwd/grp/resource` 与 17 处 `/proc/*` 读取。特别地，[格式 stdio](../../apps/api/app/services/mask_formats/stdio_runner.py) 顶层导入 `resource` 且当前仅实现 Linux `unshare`/`bwrap` 或 Docker 隔离，而 W1a 禁止无隔离裸跑，Windows/macOS 无 Docker 下的官方格式插件隔离必须在 D1a-3 明确方案。只替换启动脚本，Windows 仍无法走通 API、SDK、格式插件和训练执行器。

- [x] **D1a-1 文件锁、私有目录和工具定位。** 三端从[已安装的 wheel](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#私有文件与安装后复验)验证互斥锁及非阻塞冲突、子进程继承锁、原子替换、刷盘和私有目录权限。覆盖中文空格路径、日志被占用和中断写入。[运行配置](../../scripts/ops/yoao_runtime_config.py)不再假定普通用户可建符号链接或工具都在 `bin/`。按角色构建最小环境，Windows 保留必需的 `SYSTEMROOT`、`USERPROFILE`、`TEMP`，不把管理员组等同于 Unix root。
- [ ] **D1a-2 原生监督器。** 复用 `RuntimeConfig`、`build_host_service_plan` 和[运行清单](../../apps/api/app/assembly/runtime_manifest.py)。由随包 Python 一次性生成受约束的启动计划，Rust 校验受管服务、程序位置和参数，按角色交付凭据，持有单实例锁、进程句柄和持久回执。先用真实单服务验证 `check/up/status/logs/down`。桌面只由一个监督器管理，不能再启动 Python `HostSupervisor` 套管；团队 Host/systemd 保持原入口。
  - Windows 挂起创建，加入设置 `KILL_ON_JOB_CLOSE` 的 Job Object 后再运行；限制句柄继承和脱离，验证嵌套 Job 失败与最后一个句柄关闭。macOS 核对创建时间、可执行文件和进程组，验证父进程退出监视与清理。Linux 保留启动时钟、启动代次和进程组，可用时用 `pidfd` 固定目标。单个父进程死亡信号不能证明孙进程退出。
  - 重启核对机器启动身份、服务槽、启动代次和进程创建身份。对齐 [插件启动回执](../../packages/python-sdk/src/yoao_inference_contract/plugin.py) 和 GPU 退出证明；不把应用重启伪装成机器重启，不用 PID 存活代替归属。不能核实时保留锁定状态，禁止重放启动或释放训练租约。
- [ ] **D1a-3 迁移调用方并验证隔离。** 覆盖 `plugin_deploy_operations.py`、`backend_operations.py`、插件更新与缓存、[uv 插件](../../packages/python-sdk/src/yoao/_plugin_uv.py)、[格式 stdio](../../apps/api/app/services/mask_formats/stdio_runner.py) 和 `training_executor/{worker,preview_worker,files,plugin_runner}.py`。从安装环境导入 API、各 Worker、Runner、推理与训练入口，排除可达路径的 `fcntl`、`resource`、`geteuid`、`killpg`、`pass_fds` 和 `/proc` 假设。不以全仓 Linux 运维脚本零命中为目标。
  - 进程回收与权限隔离分开验。Linux 保留现有要求的 `bwrap`；Windows 验证受限令牌、ACL 与必要的 AppContainer，macOS 验证签名隔离助手和受限文件授权。用真实子进程证明拿不到未授权角色密钥、用户 SSH/Docker 凭据和越权目录，按插件信任级别验证网络限制。Job Object、进程组或过滤环境变量都不能单独充当沙箱。缺少必要隔离时拒绝该执行方式，必需路径不通过则阻断该平台。
  - [x] 三端复验[私有队列、回执与远端路径](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#私有队列与远端路径)。离线创建插件环境、复用和失败回滚通过；不代表 Windows 已允许执行插件。
  - [x] [Windows 内置角色隔离与 AppContainer 格式适配器沙箱](evidence/1797590641_yoao-personal-desktop/windows-x64.md#内置角色隔离)：内置角色与 AppContainer（低完整性 `4096`、`TokenElevation=0`、管理员组 `DENY_ONLY`、挂起入 Job、只读/私密文件阻断、外网 `WSAEACCES 10013`、回环 TCP/UDP 与宿主入向 WFP 阻断）及已发布 `yoao-plugin-sdk`（`v0.1.0-rc.20261227`）三端实装均通过；干净普通用户账户复验待补。
- [ ] 测试 `test_yoao_host.py`、`test_plugin_uv.py`、`test_host_supervisor_guards.py` 和 `test_assignment_state.py`。三端用普通用户启动 API、Runner、推理及训练监督器，不依赖系统服务。覆盖并发启动、PID 复用、子进程提前退出、强杀上级和崩溃重启。分别在重启前后核对实际进程树、锁及回执；多出 1 个同槽监督器、残留 1 个应退出的子进程、误杀 1 个无关进程或身份不明却放行即失败。

### D1b 按真实设备安装和运行模型

- [ ] 依赖 D1a。沿 [推理契约](../../packages/python-sdk/src/yoao_inference_contract/plugin.py)、`plugin_installation_observation.py`、训练契约、执行器设备探测、D0b 目录和插件市场统一显示已配置设备、可用设备与实际运行设备。当前 `training_executor/worker.py` 仅支持 `TRAINING_DEVICE_KIND in {"", "gpu", "cpu"}` 并探测 `nvidia-smi`，`training_runs.py` 要求 `GPU-*` UUID，尚无 MPS 运行时探测。CPU、CUDA、MPS 分开判定；MPS 不伪造 CUDA UUID、显存或签名证明。同步核对 `YOAO-Plugins` 训练器锁文件与 `.github/actions/stage-inference-wheels/manifest.json` 的 SDK wheel 一致性。
- [ ] 按插件、任务、系统、架构和计算设备验证依赖锁、PyTorch wheel、权重与算子。安装前说明不支持的组合和可选设备。运行失败保留原选择。切换到 CPU 需用户同意，不能修改已冻结作业的设备身份。
- [ ] 测试设备声明与实际不符、无驱动、缺 wheel、算子不支持、显存不足、错误架构和无外网重启。验证能力变化同步影响项目列表及实际派发。
- [ ] 实机分别完成 CPU、CUDA、MPS 的固定样本推理及支持的真实小型训练。核对插件进程、设备活动、结果、权重回读和退出。逐组合公布通过、拒绝或未验证，不按框架名称推定能力。
- [ ] 对照 D0b 制品记录。重复下载同一权重正文 1 次、发生 1 次未告知的降级或把未验证组合显示为可用即失败。

### D1c 单卡训练优先，结束后恢复推理

- [x] 三端复验 [GPU 准入、状态切换与终态重放](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#计算与团队版边界)。未以数据库测试替代物理显存和训练交接验收。

- [ ] 依赖 D1b。修改 [GPU 准入](../../apps/inference/src/yoao_inference/gpu/dispatch.py)、`gpu/manager.py`、`services/training_runs.py` 和执行器启动路径。用现有物理设备身份、GPU 账本、训练租约与启动记录互斥，不另建调度服务。只管理身份可证的实例，外部直连或用户自行启动的进程冲突时提示处理。
- [ ] 训练请求先阻止同卡新推理，保存原实例和修订，排空批量、交互、跟踪及本地执行。核对卸载或进程退出与实际资源回收后才允许独占训练。结束、取消和崩溃都先证明训练已退出，再恢复仍应启用的原实例并试跑。期间被用户停用或升级的实例不得按旧状态复活。
- [ ] 测试训练与冷加载竞态、租约过期、旧代回执、重复恢复、卸载失败和恢复途中断电。无法证明退出时保留占用并提示核实，另一张卡不受阻。MPS 另测统一内存压力，不套用 CUDA 显存阈值。
- [ ] 实机在单卡主机上用受管 uv 推理，提交训练，再分别完成、取消和中断恢复。用进程、设备与路由记录核对交接，恢复后在原项目重新推理。另测受管容器和双卡互不影响。
- [ ] 对照独占运行记录。同卡物理执行重叠 1 次、错误恢复 1 个实例或因交接导致 1 次内存耗尽即失败。记录训练等待和恢复耗时。

### D1d 文件夹授权后直接读取原图

依赖 D1a。当前 [RootSpec](../../packages/filesystem-read/src/yoao_filesystem_read/roots.py) 和 API 的 `storage_filesystem_roots` 都按 POSIX 绝对路径校验。[filesystem_storage.py](../../apps/api/app/services/filesystem_storage.py) 从静态设置解析根，[扫描 Worker 心跳](../../apps/api/app/workers/heartbeat.py)也据此声明可读根。只换 `openat2` 或只做目录选择器都无法让已运行的 Worker 安全读到新目录。

- [ ] **D1d-1 受控根。** 在 `yoao-filesystem-read` 现有接口下接入共享 Rust 实现。Linux 保留 `openat2` 的越根、符号链接与根内跨挂载限制；macOS 从固定目录句柄逐段 `openat` + `O_NOFOLLOW` 并核验挂载边界；Windows 从固定父句柄逐段打开，拒绝重解析点、设备路径和备用数据流，核对卷与 File ID。只对最终路径用 `CreateFileW` 检查重解析点不足以保护中间目录。无法安全打开时返回明确错误，不回退到字符串拼接或普通 `open()`。
  - 比对现有 Linux 实现与三端 wheel 的 `capture_anchor`、`scan_directory`、`browse_directory`、`probe_directory`、`content_file`。保留目录预算、读前读后复核和[完整验证暂存](../../packages/filesystem-read/src/yoao_filesystem_read/stage.py)的关闭责任。设备或文件身份用于识别替换，不代替内容摘要。现有直接依赖方是 [API](../../apps/api/pyproject.toml) 和 [Agent](../../apps/storage-agent/pyproject.toml)，不强加给独立媒体服务或通用 SDK。
- [ ] **D1d-2 动态授权。** 宿主保管根路径、系统授权与锚点，API 沿[存储位置](../../apps/api/app/services/storage_location.py)管理业务访问。用不透明 `root_handle` 和单调修订关联二者，持久化可重新核验的绑定，不持久化裸 fd。授权、重新定位、撤销同步到 API、扫描 Worker 与读取方；心跳用于选路，实际打开及交付前仍复核当前修订。重启重新取得系统授权并比较锚点，卷离线或根被替换时暂停同步，不自动认领同名目录。
  - 沿用扫描观察、接受修订、[原件授权与复核](../../apps/api/app/services/original_binary.py)及物理读取准入。撤销先拒绝旧修订，取消在途与迟到写回，再等实际读操作和句柄关闭。清理未完成不得释放准入或继续使用旧缓存。验证授权与撤销都不要求手改环境变量或重启服务。
- [ ] **D1d-3 媒体输入。** 统一 [media_process.py](../../apps/api/app/services/media_process.py)、[content_snapshot.py](../../apps/api/app/services/content_snapshot.py)（含 `/proc/self/fd` 临时文件回退在 macOS/Windows 上的核验）、[ordinary_thumbnails.py](../../apps/api/app/services/ordinary_thumbnails.py)、[workers/image_pyramid.py](../../apps/api/app/workers/image_pyramid.py) 和 [workers/media.py](../../apps/api/app/workers/media.py)（当前同样硬编码 `pyvips.Image.new_from_file("/proc/self/fd/...")`）的已验证输入。优先借用可定位读取的只读句柄；工具必须按路径打开时用限额、私有、可回收的单件暂存。覆盖 `/proc/self/fd`、`pread`、子进程继承及 `.exe` 工具识别，保留解码协议限制、取消后回收与异常清理，不把用户目录直接交给解码器。
- [ ] 测试 `test_stage.py`、`test_filesystem_storage.py`、`test_dataset_scan_lease_recovery.py`、`test_dataset_sync_schedule.py`、`test_original_binary.py` 和 Agent 读取用例。覆盖中文长路径、中间目录并发替换、符号链接、junction、盘符变化、原地改写、拔盘、重启和读取中撤权。
- [ ] 实机先经宿主授权，创建引用数据集、打开原图、生成缩略图和金字塔、播放视频并保存标注，再撤销和重新授权。对照文件系统及网络，整库上传或复制原图 1 次、静默替换已接受内容、旧授权新增 1 次读取或把缺失目录当空数据集同步即失败。单件校验暂存与持久副本分别计量。

### D1e 同机训练复用冻结数据

- [x] [选样冻结与三端免 ZIP 只读复用](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#选样冻结)专项：三端实机完成 `yoao-host grants` + `stage_content` + `verified_media_input`（`pyvips`/`ffprobe`，零 S3 原图拷贝），以及 `build_local_frozen_view` 二次复用、改删原图不变、执行器连续两次加载（含中断恢复）且全程 `zip_builds=0 / zip_downloads=0 / zip_extracts=0`。

- [ ] 依赖 D1b、D1d、D2b。沿 [冻结构建](../../apps/api/app/workers/training_dataset.py)、`services/training_datasets.py`、`training_storage_io.py` 和执行器 `files.py` 增加同机只读视图。保留 `TrainingDatasetVersion`、选样、分区、逐文件摘要、原始成员关系和发布前复核。不能把可变原图的硬链接当成冻结副本。
- [ ] 先复用已验证的不可变内容，其次用写时复制快照，否则按内容去重复制必要字节。只读视图不可用时可走已验证的归档路径。篡改、撤权、越根必须拒绝。跨机仍走 D0d。并发训练和恢复完成前不回收被引用的内容。
- [ ] 测试 `test_training_datasets.py`、`test_training_dataset_references.py` 及执行器输入校验。冻结后改写、删除原图，验证旧版本字节不变。比较本地进程、容器和远端归档实际加载的成员与分区。
- [ ] 实机从同一版本训练两次，第二次中断后恢复。记录构建、分配磁盘字节、对象存储请求和加载结果。单独验证不支持写时复制的磁盘。
- [ ] 对照当前 ZIP 路径。命中只读视图时完整数据集 ZIP 生成、下载、解压均须为 0 次。相同内容再次冻结多出 1 份完整副本或分区差异超过 0 即失败。

## D2 个人工作流

### D2a 自动进入工作区，保留真实认证

- [x] 按[共享快捷键计划](1797769957_yoao-personal-hotkeys.md) K2a，用同一本地账号验证默认字符模式、切换物理键位、离线重启后回读、恢复字符模式。三端通过[会话与快捷键 API 复验](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#会话与快捷键)，切换前后核对改绑和停用项。复用 `workbench.shortcuts.matchMode`，不另存桌面偏好。

- [x] 依赖 D0。由宿主初始化唯一持久的本地 `super_admin`。通过仅本次启动可用的私有凭据换取短期会话。沿 `config.py`、`deps.py`、`api/v1/auth.py`、`api/v1/ws.py`、`authStore.ts`、[RequireAuth](../../apps/web/src/components/routing/RequireAuth.tsx) 和 `api/originals.ts` 复用身份、续期和失效逻辑。宿主阶段先用受限启动入口验证，D4a 接入桌面主进程。
- [x] API、WebSocket 和媒体入口只接受已授权的本地会话，验证来源和 Host。不因请求来自回环就授予超管权限。启动凭据不进 URL、日志或渲染进程持久存储。插件、Runner、训练执行器继续用各自凭据。新建个人库使用平台默认出站策略，不切换安全档位，不改变团队环境。
- [x] 测试 `test_auth_refresh.py`、`test_auth_and_audit_integrity.py`、`RequireAuth.test.tsx`。覆盖重复初始化、错误数据库、过期或重放凭据、其他网页访问回环、跨进程访问和团队版正常登录。
- [x] 实机冷启动、刷新、续期、重启后进入同一项目，检查原图、标注写入和实时通知。另用无授权浏览器直访本机端口，验证 HTTP 和 WebSocket 均被拒绝。
- [x] 对照用户表和登录流程。手输密码超过 0 次、重启新增 1 个用户或匿名请求获准 1 次即失败。

### D2b 自动保存、一键完成和个人确认

- [x] 三端真实 API [标注与导出](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#标注与导出)与个人版界面收口：抢锁、旧请求拒绝、保存重试、重开完成、COCO 下载、负样本显式确认与冻结后重启回读通过；个人版前端残留团队文案清理后经 Electron 35 + `agent-browser` 实机截图核验零嵌套卡片、零报错，且团队版登录/审核/成员/审计无退化。

- [ ] 依赖 D2a。用[应用装配](../../apps/api/app/assembly/builders.py)已有的路由和 Beat `when` 条件关闭用户管理、组、邀请、审核、绩效和审计查询入口，移除仅服务这些入口的调度。保留用户自身资料、事务审计、必要维护和恢复任务。混合路由按操作鉴权，不整模块删除 ORM、迁移或共用任务。同步 `App.tsx`、导航、头像菜单、`CreateProjectWizard.tsx` 和 `ReviewPage.tsx` 的访问规则，直接访问也不能绕过。
- [ ] 工作台只向用户显示待标注和已完成。沿 `useTaskLock.ts`、`useWorkbenchTaskFlow.ts`、`annotation_create.py`、[任务生命周期](../../apps/api/app/application/task_lifecycle.py) 维护内部锁、修订、保存确认和计数。完成前等写入成功，失败保留草稿和重试。重新打开回到可编辑状态。禁止伪造审核人或 `reviewed_at`。
- [ ] `TrainingCreatePage.tsx` 用 [manager_confirmed](../../apps/api/app/schemas/training_dataset.py) 显式提交用户选定的已完成任务，负样本单独确认，冻结前复核资格。团队版仍执行原审核及贡献者不可自审规则。
- [ ] 测试 `test_task_lock.py`、`test_batch_review_evidence_guard.py` 和训练选择用例。覆盖双窗口、旧请求迟到、离开未保存任务、重新打开、重复完成和未确认负样本。
- [ ] 实机不经成员页建项目，标注后切换、重开、完成、导出，再选样冻结。制造一次保存失败，确认界面不假报完成。团队版对照提交、审核和驳回。
- [ ] 对照页面步骤与持久记录。个人路径要求 1 次分配或审核、丢失 1 次已确认写入、产生 1 条虚假审核记录即失败。

### D2c 兼容模型对新旧项目默认可用

- [ ] 依赖 D2a。核心规则及模型回流移除守卫（`trained_models.py` 复用 `active_removal_installation_ids`）已随 W3 P0-04 与 D0 闭环落地（[项目可用性规则](../../apps/api/app/services/inference_project_availability.py)、[模型服务](../../apps/api/app/services/ml_backend.py)、`0001_baseline.py` 中 `*_for_edition` SQL 函数、`inference_topology_data.py`、[推理路由](../../apps/inference/src/yoao_inference/routing.py) 及 Web 面板）。本阶段在 D2a 桌面个人会话下复验一致性、兼容范围漂移与团队隔离。个人版默认启用已获准且匹配任务、输入和模型能力的服务。明确禁用优先。团队版保持显式授权。不得靠遍历现有项目批量写绑定实现。
- [ ] 项目列表、试跑、批量派发、后台执行和模型回流使用相同规则。安装成功不等于已发布训练模型。断连、退役、兼容范围变化或撤权后不接新任务，旧任务不得改投另一个模型。
- [ ] 测试 `test_inference_address_connect.py`、`test_admin_preannotate.py`、`test_trained_models.py`。覆盖先建项目与先装插件两种顺序、明确禁用、升级后不兼容和两个团队项目互不越权。
- [ ] 实机分别直连和本机安装推理服务。在老项目和新项目直接试跑、批量预标注，禁用后刷新再试。团队版未授权项目不可用。
- [ ] 对照绑定写入和派发请求。每新增一个项目要求手动绑定 1 次、安装时全量重写已有项目或不兼容模型收到 1 个请求即失败。

## D3 无 Docker 的本体交付

### D3a 在三端验证可分发的基础设施

依赖 D0，不等 Electron。[开发引导](../../scripts/dev-bootstrap.py)已有无 Docker 启动、本机回环对象存储端点配置和分角色授权流程，但依赖源码、开发工具、默认凭据和已有端口探测，不能直接替代打包运行时。[Compose](../../docker-compose.yml)、CI（`CI / S3`）与开发引导已默认使用 PostgreSQL 16、Redis 7 与 RustFS 1.1.0（并完成 `MINIO_* -> S3_*` 重命名），但这不代表三端已有可再分发的原生二进制、许可审阅与 Windows/macOS 语义通过。

- [ ] 先按 Windows x64、macOS arm64、Linux x64 各交一份制品清单，列来源、版本、架构、摘要或签名、动态库、许可与再分发条件、离线启动和恢复结果。区分通过、拒绝和未验证。先验证最可能阻断交付的 Windows 原生队列与 Celery 执行池（当前 `celery_app.py` 存在仅限 prefork 的 `worker_max_memory_per_child=512_000`），再做完整读写对照。RustFS 1.1.0 已为 Linux 默认 S3 实现并优先验证三端原生发行，Valkey 与 Redis 是队列候选，不能把任一候选写成三端已随包交付。
- [x] 三端原生 PostgreSQL 16 验证 `initdb`、`pgcrypto`、`btree_gist`、受限角色、迁移、新旧数据、备份恢复与异常关机。见[独立集群恢复](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#postgresql-独立集群恢复)。Windows 操作系统普通用户安装另验。
- [ ] RustFS 1.1.0 须在 Windows/macOS/Linux 原生形态下复核精确 `VersionId`、条件写、预签名、Range、分片上传、生命周期、覆盖后旧版本读取与清理。Windows 已验[版本、分片和重启](evidence/1797590641_yoao-personal-desktop/windows-x64.md#d3arustfs-原生读写与恢复)，尚未观察按天执行的清理。
- [x] 用真实 [Celery 应用](../../apps/api/app/workers/celery_app.py)和可丢弃 PostgreSQL 在三端执行[长任务探针](../../apps/api/tests/native_task_pool.py)。验证单任务强制取消、硬超时、强杀任务进程、并发任务不受影响和 Worker 重启后的数据库终态。Windows 另验任务树退出与内存上限。
- [x] 验证[消费者断连后立即发布](../../apps/api/tests/native_queue_delivery.py)、在途消息重投和 ACK 后重启。Windows 另验强杀整个 Worker 后的新旧任务恢复、取件响应丢失和迟到确认。通过的是[原子取件](../../apps/api/app/workers/windows_queue.py)，不是 Garnet 原生 `BRPOP`。
- [x] 三端验证[软超时](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#任务软超时)：任务能捕获异常并清理，未处理的异常落为失败，继续运行时硬期限不延长。Windows 另验真实存储探测、不可中断的原生等待和进程树回收。
- [x] 联合验证业务队列与执行池的调度和恢复。三端执行[真实建任务作业](../../apps/api/tests/native_job_recovery.py)，分别在分块提交后和终态已提交但未 ACK 时强杀整个 Worker；重投后核对原任务 ID、项目计数、完成时间、通知和投递记录。见[崩溃恢复](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#业务作业崩溃恢复)。未使用线程池或同步替代。
- [ ] 按 API、推理、训练和媒体的实际依赖锁验证可分发 Python、uv、PyO3 wheel、FFmpeg/ffprobe、libvips、ICC、pycocotools 和 DuckDB。D3a 可独立验证工具链，D3b 汇合 D1a 的真实制品。锁定 Rust 工具链与依赖，离线非 editable 安装后检查入口和动态库加载；共享包变更同验 Linux API 与 Agent 镜像、现有 Linux arm64 读取支持。目标机不要求 WSL、编译器、Python 或包管理器。
  - [x] [离线环境与候选依赖](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#离线环境与候选依赖)：三端按锁文件从预备缓存安装非 editable 依赖，导入 API、Worker、推理和训练入口，执行 Runner 帮助命令。API 应用文件单独放入临时环境，未验无开发工具的整包。
- [ ] 测试可丢弃数据库迁移、`apps/storage-gateway/tests/test_storage.py`、`test_worker_signals.py` 与媒体解码。实机三端在离线干净用户环境中启动候选二进制，用真实客户端读写、杀进程、恢复并复核版本和数据。任何存储语义或分发许可未通过，阻断对应平台，不能关闭校验换取启动。
- [ ] 对照现有服务记录各组件包体积、冷启动、空闲内存和恢复时间。缺失 1 个必需组件、静默访问外网 1 次或恢复丢失 1 份已确认数据即失败。选型以三端结果为准。

### D3b 一条命令启动并回收完整运行时

- [x] 三端[监督器联合启停](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#监督器联合启停)专项：在独立工作区按依赖启动已初始化的 PostgreSQL、RustFS 和队列。逆序关闭，确认数据库干净关机，重启后核对数据库记录、历史对象版本和队列数据。
- [x] 三端[常驻分组投递](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#常驻分组投递)专项：宿主同时拉起 14 个服务，核对 8 组 Worker、12 个队列的回值、唯一 Beat 的恢复任务与 Runner 心跳，再逆序停机。使用预建数据库角色，不计为从空目录安装。

- [x] 三端[按需唤醒与满载对照](evidence/1797590641_yoao-personal-desktop/d3a-runtime-matrix.md#按需唤醒)专项：已接入生产发布端自动唤醒、FastAPI 队列深度对账、每服务独立沙箱槽位与 Celery `OnDemandIdleDrainStep` 空闲排空退出，并在三端全栈实测 `--compact` vs `--compact --on-demand`。Linux x86_64（`-1,238.31 MiB`、`0.992×`/`1.017×`）与 Windows x64（温热进程池 + 25 ms 轮询优化后 `-679.53 MiB`、`gpu.control` p95 `967.45 -> 969.85 ms` `1.002×`、`jobs.recovery` p95 `971.58 -> 1,027.42 ms` `1.057×`）均通过 110% 门禁；macOS arm64（`-742.75 MiB`，重载 p95 `1.227×`）按拒收条件诚实保留 D3b-1 常驻默认。

依赖 D1a、D2a、D3a。默认计划创建 API、Beat 和 8 组常驻 Worker；`--compact` 只调并发，Runner 与独立服务另按配置加入。清单条目数既不是进程树大小，也不是空闲内存基线。

- [ ] **D3b-1 完整分组对照。** `yoao-host up` 先锁定独立工作区，核对制品、数据归属、密钥与端口，再按依赖启动 PostgreSQL、对象存储和队列。以真实协议检查就绪，按现有顺序完成角色授权、迁移、[存储检查](../../apps/api/app/services/storage.py)和个人初始化，再启动 API、必需独立服务、Worker、唯一 Beat 与 Runner。只绑定回环，统一提供 SPA、`/api`、`/ws` 与媒体代理，保留预签名请求的签名主机和路径。不能直接运行开发引导、复用开发默认密码或接管已占端口的服务。
  - 由 `runtime_manifest.py`、[队列路由](../../apps/api/app/modules/jobs/queue_routes.json)和最终生效的 Beat 计划导出订阅及权限。验实际注册任务、订阅、受限数据库角色、凭据文件可见性和反向拒绝；Rust 与 Electron 不维护第二张服务权限表。失败按逆序排空并仅回收本次拥有的资源，保留数据和脱敏诊断。
  - 测试 `test_dev_bootstrap.py`、`test_yoao_host.py`、队列覆盖和作业恢复。三端从无源码的全新目录启动、导入样本、保存标注、生成金字塔、导出、退出再重启。覆盖端口竞争、重复启动、磁盘满、初始化中断、迁移失败和 Worker 崩溃，核对任务、用户、数据和凭据。
- [ ] **D3b-2 按需启停对照。** 第一批只试 `export` 和 `image-pyramid` 两个专用组，不合并角色或跨组借权。通用扫描、维护、`gpu.control`、`jobs.recovery` 保持可用；[恢复调度](../../apps/api/app/assembly/modules/jobs.py)每 5 秒一次且 5 秒过期，不能等重任务唤醒。训练执行器不是 Celery Worker，另按槽位、尝试日志和租约启停，必须先完成恢复核对。
  - 由有权的 Python 发布方通知宿主，启动时和运行中按实际待处理任务对账，覆盖丢通知及重投。宿主对同一服务槽只启动一个实例，不领取业务消息。消费者确认订阅就绪后接单，空闲时停止接单，排空执行中、预取和未确认任务后才退出。排空中来新任务必须继续处理或重新唤醒。覆盖并发首发、空闲退出竞态、冻结构建和中途崩溃，不重复发布成果。
  - 同机同输入对照常驻 `--compact`，分报进程树、稳定空闲内存、峰值、冷启动、首个导出与首张瓦片耗时、重载下控制和恢复排队 p95。漏订阅、重复 Beat、作业丢失、越权或恢复过期任一即失败。未降低空闲内存或两类排队 p95 任一超过对照的 110%，保留 D3b-1，不交付按需策略。

## D4 桌面应用与分发

### D4a 双击启动，原生选目录后直接标注

依赖 D3b、D1d、D2b、D2c。D4a-1 提供集成环境并承接[共享快捷键计划](1797769957_yoao-personal-hotkeys.md)（K2a 物理键位与 K5/K6 原生菜单/输入法/焦点协调），D4a-2 和 D4a-3 承接[统一渲染计划的 U4b](1797818587_webgpu-unified-rendering-and-desktop-readiness.md)，不以窗口能打开代替整体验收。

- [ ] **D4a-1 桌面壳与会话。** 新增 `apps/desktop`，复用 `apps/web` 构建产物和 D3b 监督器。Electron 主进程持窗口单实例锁、完成 D2a 私有握手，按依赖显示启动进度。失败指向具体组件，可重试或打开脱敏诊断。第二次启动聚焦原窗口。渲染进程开启沙箱和上下文隔离，禁用 Node；preload 只暴露校验来源、窗口和参数的有限操作。选择器把原生授权交给 D1d，页面只拿不透明标识，支持取消、重新定位与撤销。
  - 测试 IPC 拒绝、外部导航、单实例、启动中止、未保存拦截、通知定位与托盘恢复。用非美式布局验证字符和物理键位，原生菜单、输入法和 Web 命令各消费一次，切焦不补触发。完整退出先停新任务、保存并排空本机执行，再逆序停服务。不能证明安全退出时保留可恢复记录并告知用户。
- [ ] **D4a-2 受控资源直读。** 复用 [U4a 传输层](../../apps/web/src/api/assetTransport.ts) 和[测试](../../apps/web/src/api/assetTransport.test.ts)。主进程在桌面专用会话注册 `yoao-asset://`，逐请求校验来源与授权。握手后，Web 入口用 preload 提供的声明调用 `registerDesktopAssetCapability`，在资源地址生成处选用受控 URL。未声明能力时保持现有 Web 路径。
  - **授权与传输分离。** API 按当前账号、任务或链接、内容身份、根或派生版本核准短期读取；主进程将资源标识交给 `yoao-host` 的低权限只读子进程，经私有通道有界流式返回，支持背压和取消。不向页面交付磁盘路径、对象存储凭据或任意代理能力，不转发 Web Cookie、Bearer 或启动凭据。U4a 的 `rootHandleRevision` 是会话内的失效依据，不能替代逐资源核验 `root_handle` 与修订；同一窗口切换两个修订号相同的根也不得串读。
  - **原件与条件请求。** 对齐 [originals.ts](../../apps/web/src/api/originals.ts) 的 `content_id`、`sha256`、归属、长度与 `X-Original-*`。`200` 验证完整内容，`304` 仅命中当前授权的已验证缓存。可变文件不能凭 `stat`、相同路径或局部字节声明完整性；区间只读已验证不可变版本或有可信分块摘要的内容。
  - **点云。** [LOD 清单和节点](../../apps/api/app/services/point_cloud_lod.py)来自私有发布目录，不是原图根。复用[任务授权](../../apps/api/app/api/v1/tasks/point_cloud_lod.py)及轴约定，清单 `200` 绑定任务、`source_content_id`、`source_sha256` 和受控分块地址。只允许精确一个已发布节点的 Range，核对 `nodes.bin` 长度和节点摘要，`206` 返回准确 `Content-Range`，错位或跨节点返回 `416`。
  - **图像。** [金字塔概览与瓦片](../../apps/api/app/api/v1/tasks/image_pyramid.py)来自受管对象，不按原图路径推导。沿用原件权限、输出归属、代次、坐标和对象校验，由受限读流消费指定对象的短期读权；不能把整个桶或可绕过撤权的地址交给页面。另验 [TIFF Worker](../../apps/web/src/pages/Workbench/stage/clientTileFallback.worker.ts) 的区间读取，不套用点云节点规则。
  - **撤权。** 读前、传输中和交付前核对会话、资源和修订。主线程和 Worker 不共享模块变量，显式同步授权代次与失效，不能靠页面注册一次就假定 Worker 已授权。撤权后新请求 `403`、已发头的流中止；取消迟到写回，作废内存、OPFS、已解码帧和驻留纹理。测试同摘要不同授权、换根、跨窗口、重启、过期、重定向和流中撤权，不能自动改走 Web URL 绕过拒绝。
  - **直读验收。** 三端真实工作台冷缓存分别打开 2,000 万点八叉树和 200MP 切片。对照授权记录、协议请求、原生读取字节、实际绘制与 API 出站字节，必须有有效读取且 Python API 转发媒体正文为 **0 B**。另报控制面、暂存和进程间复制成本；缓存全命中、空白画面或仅换 URL 不算通过，也不宣称端到端零拷贝。
- [ ] **D4a-3 图形与整体验收。** 仅对本地窗口按需放行协议 CSP、CORS 可读头和 COOP/COEP，实测 `crossOriginIsolated`；无共享内存时保留消息传输。团队 Web、Turnstile 和外部预签名 URL 不改。分别验证 Windows D3D12/Media Foundation、macOS Metal/VideoToolbox、Linux Vulkan/ANGLE 与实际可用的硬解组合。只启用已验证参数，连续 GPU 崩溃后持久化保守配置并重启，验证不会黑屏循环。
  - 按 U4b 用 1080p、4K 的 H.264 与 HEVC 逐段记录真实解码器、硬件证据、掉帧、呈现延迟和增强处理 p95。能力声明或合成 VP8 不能代替实测。软件回退单列，验证设备丢失、切任务和恢复后仍能正确编辑保存。
  - 实机从桌面图标启动，取消一次选择，再选目录建项目、标注、完成、导出、托盘恢复、完整退出并重新打开。核对标注与目录授权。对照 D3b，要求打开终端、登录、填存储地址或手工启动后台服务任一超过 0 次，或正常退出残留 1 个本机受管进程即失败。

### D4b 笔记本使用远端 GPU，休眠后能继续工作

- [ ] 依赖 D4a、D1b、D0c、D0d 和 [W4 远端节点配对与回程](1797924354_plugin-simplification-and-marketplace-unification.md#w4-远端节点只配对一次)。`apps/desktop`、插件市场和训练页显示目标机、传输进度、任务状态和恢复操作。正常重连复用配对，指纹变化先停用并重新确认。断开管理 SSH 不等于撤销数据授权。解绑立即撤权，离线时显示远端待清理。不能向远端开放本机管理接口。
- [ ] 对照 W4 台账补齐跨机训练产物回传、物理断网和休眠恢复。对声明 `prepare-assets-command` 的镜像，先在部署器所属计划验证 SSH 空目录首次部署能在预检前准备资产，不能用已预热节点的通过结果替代。该缺口不阻塞本机 D0。
- [ ] 休眠、网络切换或退出前说明远端任务能否继续。仍有独立可达回程和有效租约时按原协议运行。仅依靠桌面通道时不能保证离线继续。保留远端日志、检查点与待传结果。唤醒先核实原尝试和租约，再补传或引导恢复，不自动重复开训。
- [ ] 测试断线、旧响应、凭据过期、同一任务多次唤醒和取消竞态。远端不可达不阻塞本地标注，退出桌面也不误杀用户自行管理的远端服务。
- [ ] 实机三端各连接 Linux GPU 主机。用本地原图运行交互分割和批量检测，再冻结、远端训练、取回权重并在原项目试用。分别测试双向 LAN、只出站 SSH、回程受阻、短时休眠和超过租期的断线。
- [ ] 对照 D0 的传输与任务日志。重复传输已命中缓存的完整数据集、同一尝试重复执行、旧尝试覆盖新结果或脱机阻塞本地保存，任一发生即失败。

### D4c 安装、升级、恢复和卸载

- [ ] 依赖 D4b、D1c、D1e。由 `apps/desktop` 打包 Windows 安装程序、macOS `.dmg` 和 Linux `.AppImage`。核对签名、macOS 公证、更新源和依赖许可。应用程序与用户数据分离，分别使用系统应用数据目录。插件、模型、运行库和应用的更新互不替换对方的状态。
- [ ] 更新前检查剩余空间、未保存内容、在途作业和数据兼容性。先备份并验证可恢复，再切换程序和迁移。失败时恢复匹配的程序与数据，不让旧程序直接打开不兼容的新库。卸载默认保留数据，另行确认才删除应用拥有的数据，永不删除授权的原图目录。
- [ ] 测试损坏安装包、错误签名、更新中断、迁移失败、恢复空间不足以及覆盖安装。分发凭据不得进入源码、安装包或日志。未取得签名、公证或目标机证据不得标为已发布。
- [ ] 实机用普通用户在三端干净系统安装，跑完下方交付场景。升级后检查原项目与冻结版本，再演练一次失败恢复、卸载和重装。
- [ ] 对照升级前后的原图摘要、标注数、模型及冻结版本。丢失 1 个已确认对象、重新下载 1 份未变化的完整权重、残留 1 个应退出的进程或修改任一用户原图即失败。

## 整体验收与发布边界

- [ ] **离线标注。** 全新安装断外网，选文件夹、标注、完成、导出、重启。没有账号、团队配置、云服务或模型下载前置。
- [ ] **单机学习。** 安装已验证的本机模型，预标注后修订，确认并冻结样本。训练时推理让位，取消或结束后恢复。正式权重可回读、试用，试训产物不混入。
- [ ] **远端计算。** 在无独显笔记本上完成远端安装、推理、训练和重连。核对平台只传授权内容，未在目标机安装通用部署 Agent。
- [ ] **团队版不退化。** 同一代码下验证登录、成员隔离、审核、显式模型授权、已有 Host 和 Compose 启动。个人数据目录与团队环境互不接管。
- [ ] 按影响同步环境模板、`DEV.md`、`README.md`、OpenAPI、SDK、ADR、`CHANGELOG.md` 与 YOAO-Docs。按[计划约定](README.md)记录 `Outcome`、平台支持矩阵、未通过项和恢复方式。版本、发布日期及正式发布由维护者另行决定。

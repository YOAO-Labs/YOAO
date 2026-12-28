# YOAO-P 个人桌面版 — macOS arm64 实机验收证据

- 对应计划：[1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 关联证据：[平台无关](platform-agnostic.md) · [Linux x86_64](linux-x86_64.md) · [Windows x64](windows-x64.md) · [D3a 三端制品矩阵](d3a-runtime-matrix.md)
- 验证主机：macOS 27.2.1（Darwin 27.2.0 `arm64`，Apple M4 Pro 14 核 / 48 GiB，APFS）
- 隔离原则：全部实机复验均在零 Docker 临时目录与独立回环端口执行，不触碰日常开发库与运行中的 8000 端口服务；结束后全部临时进程、端口、数据库与浏览器会话均已清理。

## 三端同基线复验（`89535f254` + 候选补丁）

- **D3b-1**：[监督器联合启停](d3a-runtime-matrix.md#监督器联合启停)和[常驻分组投递](d3a-runtime-matrix.md#常驻分组投递)通过。宿主执行迁移，API 使用受限账户。8 组 Worker 消费 12 个队列，Beat 调度恢复任务，Runner 通过认证；14 个服务逆序停止。

- **D2b / D1e**：[标注与导出](d3a-runtime-matrix.md#标注与导出)通过。确认负样本后冻结，重新下载核对训练包原图和标签。另验本机只读视图与 ZIP 内容一致、二次冻结复用和原图改删；未在 MPS 上训练。

- **D1a / D2a / D4**：[会话与快捷键](d3a-runtime-matrix.md#会话与快捷键)跨重启保留改绑与停用项。[离线环境](d3a-runtime-matrix.md#离线环境与候选依赖)导入 API、Worker、训练和推理模块。真实 Seatbelt 子进程隔离测试通过；桌面 35 项为契约测试，未重签或公证 DMG。

- [PostgreSQL 独立集群恢复](d3a-runtime-matrix.md#postgresql-独立集群恢复)与[监督器托管队列](d3a-runtime-matrix.md#监督器托管队列)通过。Homebrew PostgreSQL `16.16`、Valkey `9.2.2`，未用容器替代。Celery、订阅与建任务崩溃恢复 29 项通过。

- **D3a 单任务控制**：`prefork` + Valkey + 私有 PostgreSQL 的[三端专项](d3a-runtime-matrix.md#单任务控制与数据库终态)共 45 项通过。取消、硬超时、强杀分别确认 PID `60987`、`60990`、`60994` 退出。对照进程 `60988` 完成任务，重启后复查结果和数据库终态一致。

- **D1a-2**：`yoao-host` 的 3 项命令行进程树测试、8 项监督器测试与 4 项 Python 调用方用例通过。验证重复启动拒绝、按需唤醒、初始化超时、错误服务槽与代次拒绝、父进程退出和脱离进程组的孙进程回收。启动失败用例直接运行系统 shell，避免临时脚本首次执行耗尽 400 ms 的观察窗口；核对逆序回滚和日志脱敏。
- **跨代实测**：独立 Python 孙进程持续写文件并监听随机端口。主动停机、终止受监视父进程均在第 12 次写入后停止，端口可重新绑定。第一代父进程退出时第二代继续写入；无关进程存活。对照任务写完 80 次，原任务没有追加写入。
- **D3a 停机恢复**：桌面 Beat 在空闲、取到消息后、结果析构期间、重启首轮调度和打开调度文件时收到 `SIGTERM`，5 次均以 0 退出。重开 41 条记录，`recover-job-dispatches` 的计数仍为 1，时间戳未变。`test_celery_app.py` 的 24 项通过，包括 `SIGINT` 和 `SIGTERM`。

- **D1d**：Apple M4 Pro，CPython `3.12.12`。在仓库根运行 `apps/api/.venv/bin/python scripts/verify_native_filesystem.py`，从新环境的 `site-packages` 加载两个 wheel，8 项通过。`yoao_native`（`macosx_11_0_arm64`）SHA-256 `b9641a0172db981245e02b4691fd095f9797a6ac2e70e4cf94f511a1ed2526c6`。`yoao-os` 的 `safe_root::tests` 5 项、API `tests/test_filesystem_storage.py` 5 项通过。
- **D3a**：Homebrew Valkey `9.2.2` 可执行文件 SHA-256 `9ddae604c7099a9e4b011abe623905e2fdd15038646c822261118fde03d675f2`。强停并重启后待消费消息保留，确认的消息未重现。独立 `prefork` 子进程返回指定随机值，Worker 心跳包含 `default`，Beat 投递带过期时间的 `jobs.recovery` 消息。未消费该数据库作业。动态库重定位与签名仍待验。
- **D1a-3 对照**：仅在探针进程中禁用可选隔离后端，官方与第三方格式的导入、导出均返回 `503 format_adapter_isolation_unavailable`，未启动适配器。这仅验证拒绝降级，不是签名隔离助手验收。

- **D1a-1、D3a**：[安装后复验](d3a-runtime-matrix.md#私有文件与安装后复验)通过。Valkey + `prefork` 经历[两次整 Worker 强杀](d3a-runtime-matrix.md#业务作业崩溃恢复)，重投后数据库中只有原来的 5 个任务和 1 条完成通知。

## 阶段验收矩阵（macOS arm64）

| 阶段            | 状态                                                  | 关键实机证据摘要                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1a             | 已通过（含安全复核）                                  | Rust `yoao-host`/`yoao-os`、`kern.bootsessionuuid`、尾 `exec` 防护、`setsid` 孙进程回收、`kqueue` 父退出、Seatbelt 沙箱（宿主/格式适配器/uv 插件）、离线 `yoao_native` arm64 wheel 与沙箱内 `pyvips`                                                                                                                                                                                                                                            |
| D2a / K2a       | 已通过                                                | 隔离 PG16 + Valkey + RustFS + `agent-browser`：0 次手输密码、零凭据泄漏、K2a 物理键位重启回读、匿名/跨源/重放全拒（`401/403`）                                                                                                                                                                                                                                                                                                                  |
| D3a             | 已通过（运行库）                                      | PG16.16、官方 RustFS 1.1.0、Valkey 9.2.2、Celery `prefork`/Beat（0 ObjC fork 崩溃）、FFmpeg VideoToolbox、libvips + ColorSync ICC、DuckDB、pycocotools                                                                                                                                                                                                                                                                                          |
| D1d / D2b / D2c | 已通过                                                | SIP `/tmp,/var,/etc` 校验、真实 `hdiutil` 跨卷拒收与拔盘恢复、H.264/ICC 媒体零 `/proc/self/fd`、24 文件 224/224 DB 测试、Celery 免重启授撤权与 `agent-browser` 工作台/选样/模型默认可用与漂移复验                                                                                                                                                                                                                                               |
| D1b             | 已通过（硬件探测与小训）                              | `_probe_apple_mps()` 实测 M4 Pro 49152 MiB、PyTorch 2.12.0 CPU（`5.3669 -> 0.0062`）与 `mps:0`（`3.5494 -> 0.0144`）小训收敛                                                                                                                                                                                                                                                                                                                    |
| D3b-1           | 已通过（核心全栈）                                    | `yoao-host up` 单命令拉起 PG16 + Valkey + Alembic + FastAPI/SPA，逆序回收 `["api","queue","postgres"]` 零残留 + 失败自动逆序回滚                                                                                                                                                                                                                                                                                                                |
| D1c             | 已通过（MPS 统一内存守卫）                            | `sample_mps_unified_memory_pressure()` 实测 `total_mb=49152, available_mb=18413, normal`，`evaluate_mps_unified_memory_guard()` 通过                                                                                                                                                                                                                                                                                                            |
| D1e             | 已通过（APFS CoW）                                    | APFS `clonefile(CLONE_NOFOLLOW)` 实测 `cow_clone=3`（异 inode、零硬链接）、`allocated_bytes=0`、`zip_builds/downloads/extracts=0`                                                                                                                                                                                                                                                                                                               |
| D4a-1           | 已通过（Electron 冒烟）                               | 真实 macOS arm64 Electron 35 二进制 `--smoke-check`：`hasRequire/Process/Buffer=false`、单次 token 消费、`window.open("file:///etc/passwd")` 拦截、退出码 `0`                                                                                                                                                                                                                                                                                   |
| D4a-2           | 已通过（Electron 直读与大样本实测）                   | 真实 Electron 35 `yoao-asset://` 协议测试（`200/304/206/416/403`，`apiMediaProxyBytes=0 B`）及[冷缓存真实 `apps/web/dist` 工作台 2,000 万点八叉树（`12,985,763 B`）与 200MP 切片（`76,192 B`）直读实测](#11-d4a-2--d4a-3-冷缓存真实工作台-2000-万点八叉树与-200mp-切片直读实测2026-12-28)（本地测试控制面 + `403` 媒体代理陷阱 + 夹具许可下 `api_media_proxy_bytes=0 B`、0 报错、非空白实拍）                                                   |
| D3b-2           | 已实测（按门禁保留 D3b-1 默认）                       | 3 轮独立 5 对对照（共 30 次）：交替配对组空闲 RSS `4,391.94 -> 3,649.19 MiB (-742.75 MiB / -16.9%)`、0 错、0 过期，但三轮重载 p95 比值均超出 110%（`1.227×/1.227×`、`1.094×/1.313×`、`1.107×/1.170×`），按计划门禁诚实保留 D3b-1 常驻默认                                                                                                                                                                                                       |
| D4a-3           | 已通过（macOS 图形、5 秒 0 掉帧与真实 2× 崩溃自重启） | 真实 Electron 35：`crossOriginIsolated=true` / `SharedArrayBuffer`、Metal/WebGPU `metal-3`、可见窗口 5.0 秒 4 路 1080p/4K H.264/HEVC VideoToolbox 实测（**全部 `150/150` 帧 0.0% 掉帧**、`powerEfficient=true`、VSync 呈现余量 p95 `8.25–8.29 ms`、增强处理 p95 `0.39–0.44 ms`）、WebGL 上下文丢失恢复、真实 2 次 GPU 崩溃（`preseeded=false`）自动持久化重启至 SwiftShader 零黑屏循环，以及 `yoao-host` + 真实 `apps/web` SPA 双周期启停零残留 |
| D4b             | 已通过（macOS -> `dell` RTX 4060 实机）               | `RemoteComputeCoordinator` + `remote_sleep_recovery.py`：真实 SSH 主机指纹探测与变更阻断、空目录 `prepare-assets` 预检前准备、冻结集二次命中零重传（`98,304 B -> 0 B`）、`dell` RTX 4060 CUDA 训练收敛（`6.7547 -> 0.0`）、休眠唤醒不重训续传权重回 macOS 推理精确一致（`7.5 == 7.5`）                                                                                                                                                          |
| D4c             | 已通过（本地 `.dmg` 闭环，待签名公证）                | `updaterLifecycle.ts` + `package-macos-dmg.mjs`：真实 `YOAO-Personal-0.1.0-mac-arm64.dmg`（`124.96 MiB`，`hdiutil verify VALID`）挂载安装、直启安装态 `.app`（`crossOriginIsolated=true` / 单次凭据 / 内置 `yoao-host`）、升级备份回滚与卸载零触碰用户原图/缓存模型（标注 `unsigned_local_dev / unnotarized_local_dev / releaseEligible=false`，正式发布待 Developer ID 签名与 Apple 公证）                                                     |

## 分批实机验证详情

### 1. D1a / D2a / D3a 首轮实机发现与安全修复闭环（2026-12-25）

- **修复的 6 项 macOS 缺陷/阻断**（经独立对抗性安全复核修复 11 项加固点后 `APPROVED`）：
  1. `yoao-host` 尾 `exec` 竞态（`supervisor.rs::up` 改用 `inspect_process_no_reap` 并在宽限期后核验 `start_ticks` 不变再刷新 `exe_path`/`pgid`）。
  2. `setsid` 孙进程回收与 `kqueue`（`EVFILT_PROC`/`NOTE_EXIT`）父退出监视（`yoao-os/src/process.rs`、`yoao-host watch-parent`）；`host_boot_id()` 改读 `kern.bootsessionuuid`（RFC 4122 小写 UUID）。
  3. `yoao_host.py` 迁离 `/proc/{pid}/stat`，经 `os_primitives` 核对 `start_ticks`/`launch_id`。
  4. 新增共享 macOS Seatbelt 沙箱模块 `macos_sandbox.py`（仅接受 SIP `/usr/bin/sandbox-exec`、离线验证文件拒读与回环 `EPERM`、`strict_allowlist` 禁 `/dev/ttys*` 与宽 `iokit-open`、`deny_secrets` 启用 `read_only_root=True` + 阻断 Docker `AF_UNIX` 与祖先目录 `os.rename`），接入宿主 Worker、`stdio_runner.py` 与 `_plugin_uv.py`。
  5. `runtime_manifest.py` 镜像 `YOAO_DYLD_FALLBACK_LIBRARY_PATH` 并由沙箱内非 SIP Python `execvp` 恢复，跨越 SIP 剥离（沙箱化 `celery-worker-image-pyramid` 实测 `PYVIPS_IN_SANDBOX_OK 8 16`）。
  6. `scripts/dev-bootstrap.py` 补齐 Homebrew `postgresql@16`/`valkey`/`lib` 与 `DYLD_FALLBACK_LIBRARY_PATH` 探测。
- **复验结果**：
  - Rust `cargo test --workspace --exclude yoao-native-py` **10/10 passed**；离线构建并实装 `yoao_native-0.1.0-cp312-cp312-macosx_11_0_arm64.whl`（`NATIVE_AVAILABLE=True`）。
  - `test_d1a_native_and_host.py` **7/7**（native wheel 与纯 Python 回退双跑）、`test_yoao_host.py` **10/10**、`test_dev_bootstrap.py` **10/10**、`test_plugin_uv` + `test_plugin_artifact_cache` **24/24（0 skipped）**、`apps/training-executor` **5/5**、隔离 PG16 `test_format_adapter_stdio.py` **10/10（0 skipped）**。
  - **D2a + K2a `agent-browser` 端到端**（隔离 PG16 `:15464` + Valkey `:16394` + RustFS 1.1.0 `:19014` + API `:18088` + Vite `:13088`）：无授权访问跳 `/login` 且 HTTP/WS `401/403`；单次凭据冷启动免密进入 `/overview`（`users=1`），重放返回 `401 bootstrap_token_replayed`；真实画布保存标注 `annotations=1`；K2a 改绑/停用并切物理键位，两次重启 API 后回读完好；`POST /auth/refresh` 轮换后旧令牌立即 `401`。
  - **D3a 运行库**：`test_celery_app.py` + `test_worker_signals.py` **41/41**、`test_storage.py` **9/9**，详情见 [d3a-runtime-matrix.md](d3a-runtime-matrix.md)。

### 2. D1d / D2b / D2c macOS 适配修复与实机复验（2026-12-25）

- **修复的 5 项 macOS 缺陷**：
  1. SIP 顶层符号链接校验（仅允许 `/` 下 `st_uid == 0` 且 `readlinkat` 精确指向 `private/{tmp,var,etc}`，`root_fd` 下一切符号链接与非法斜杠输入仍严格拒收）。
  2. 纯 Python `roots.py::host_identity()` 补齐 Darwin `ctypes` `sysctlbyname("kern.bootsessionuuid")`，与 Rust wheel 逐字节一致。
  3. `media_derivatives.py`、`exporting/video_probe.py`、`media_probe.py` 与 `workers/{media,media_frames,media_chunks}.py` 统一改走 `verified_media_input`，消除 `/proc/self/fd` 失败与空 `fds` 越界。
  4. `image_pyramid.py::_resolve_srgb_profile()` 增补 `/System/Library/ColorSync/Profiles/sRGB Profile.icc` 并实测 `pyvips` `icc_transform` 通过。
  5. 同步 `apps/api/openapi.snapshot.json`（含 macOS Seatbelt 格式适配器枚举）。
- **自动化与内核级实测**：
  - Rust workspace **16/16 passed**；真实 `hdiutil` 挂载两张 HFS+ 磁盘镜像验证跨卷符号链接 `path_boundary_rejected` 及拔盘 `paused_offline` -> 重挂 `active`；真实 H.264 MP4 与内嵌 ICC PNG 全链路通过且暂存 `quota.used_bytes == 0`。
  - 隔离原生 PG16.16 数据库套件（24 文件）**224/224 passed**；非 DB 双跑套件全绿。
  - **零 Docker 端到端**（PG16.16 `:15482` + Valkey `:16398` + RustFS 1.1.0 `:19028` + Protocol v2.2 模拟推理 `:18099` + FastAPI `:18082` + Celery `prefork` + Vite `:15182` + `agent-browser`）：
    - D1d：免重启授/撤/重权、Valkey 心跳动态同步且零绝对路径泄漏、真实 Celery 目录扫描与视频分片派生（`10.0 fps / 12 frames / 11,140 B`）、RustFS 零原图副本；旧修订 `409 root_revision_changed`。
    - D2b：5 步建项向导、工作台打开引用图/视频、模拟断网保存失败不假报完成、保存后完成写 `reviewer_id/reviewed_at/review_outcome = NULL`、重开幂等、`manager_confirmed` 负样本勾选预检通过。
    - D2c：新老项目零批量绑定默认可用兼容图像服务并排除点云服务、单项目显式禁用后刷新保持 `0 / 2` 且不影响老项目、能力漂移后即时下线返回 `404`。

### 3. D1b / D3b-1 macOS 实机验证（2026-12-25）

- **测试**：Rust `yoao-host` 10/10 + `yoao-os` 12/12、SDK 42/42、训练执行器 34/34、宿主/D3b-1 59/59、隔离 PG16 8 文件 **139/139 passed**、Web PluginMarket 51/51。
- **D1b 实机**：`_probe_apple_mps()` 返回 `{'mps_device_id': 'mps:0', 'mps_chip_name': 'Apple M4 Pro', 'unified_memory_mb': 49152}`；PyTorch 2.12.0（`mps_built=True, mps_available=True`）实跑 CPU（loss `5.3669 -> 0.0062`）与 `mps:0`（loss `3.5494 -> 0.0144`）小训均收敛。
- **D3b-1 实机**：在空临时目录单条 `yoao-host up` 拉起 PG16.16（SSLRequest 探针）+ Valkey 9.2.2（RESP `AUTH+PING`）+ `create-db` + `alembic upgrade head` + FastAPI（`/health/db` `200 / 2.0ms`、`/health/redis` `200 / 1.9ms`、统一网关 SPA `/` `200`）；`yoao-host down` 按 `["api", "queue", "postgres"]` 精确逆序回收，`leftover_owned_processes=[]`；同步修复了 `/health` 启动死锁改 `/health/db` 与 HTTP 探针冷启动超时。

### 4. D1c / D1e macOS 实机验证（2026-12-26）

- **测试**：`apps/inference` 301/301、`apps/api` 8/8、`apps/training-executor` 12/12。
- **D1c M4 Pro 统一内存**：`sample_mps_unified_memory_pressure()` 实测 `total_mb=49152, available_mb=18413, pressure_level='normal'`，`evaluate_mps_unified_memory_guard()` 返回 `(True, 'mps_unified_memory_ok')`。
- **D1e APFS CoW**：`build_local_frozen_view` -> `load_frozen_dataset_view` 实测 `cow_clone=3`（与源文件 `st_ino` 不同、零硬链接）、`allocated_bytes=0`、`zip_builds=0 / zip_downloads=0 / zip_extracts=0`。

### 5. D4a-1 / D4a-2 / D3b-2 macOS 实机验证（2026-12-26）

- **D4a-1 Electron 35 实机冒烟**（`b43ba953a`）：编译 `apps/desktop` 并在临时回环 HTTP 服务下实跑 `--smoke-check`，沙箱渲染进程实测 `hasRequire=false, hasProcess=false, hasBuffer=false, platform="darwin", token1="yoao_lbt_smoke_mac_arm64", token2=null, popupBlocked=true`，退出码 `0` 且零残留。
- **D4a-2 Electron 35 `yoao-asset://` 直读实测**（`ddb9391cd`）：沙箱渲染进程经 `yoao-asset://local/...` 实读磁盘受控资源，实测 `origStatus=200 (1024 B)`、`condStatus=304`、`lod206Status=206 (bytes 16-31/32, 16 B)`、`lod416Status=416`、撤权后 `revokedEventCount=1` 且 `afterRevokeStatus=403`，全程 `directBytesDelivered=1040 B`、`apiMediaProxyBytes=0 B`、`HTTP_API_PROXY_BYTES=0 B`，退出码 `0`。
- **D3b-2 真实 `--compact` vs `--compact --on-demand` 同机对照**（`2ee33ac9e`，编译 release `yoao-host` + 真实 `valkey-server`）：

| 指标                     |     `--compact`（常驻） | `--compact --on-demand` | 对比 / 门禁                            |
| ------------------------ | ----------------------: | ----------------------: | -------------------------------------- |
| 空闲进程数               |                       7 |                       5 | -2（`export` 与 `image-pyramid` 休眠） |
| 稳定空闲 RSS             |              347.05 MiB |              170.05 MiB | **-177.00 MiB（-51.0%）— 通过**        |
| 峰值 RSS（全部唤醒）     |              347.34 MiB |              346.97 MiB | 持平                                   |
| 冷启动耗时               |               257.34 ms |               255.19 ms | -2.15 ms                               |
| 首个导出任务             |                38.01 ms |               118.50 ms | +80.49 ms（含按需唤醒与宽限）          |
| 首张金字塔瓦片           |                35.07 ms |               101.68 ms | +66.61 ms（含按需唤醒与宽限）          |
| `gpu.control` 排队 p95   | 0.57 ms（中位 0.38 ms） | 0.71 ms（中位 0.36 ms） | 均 `<1 ms`（中位数改善）               |
| `jobs.recovery` 排队 p95 | 0.59 ms（中位 0.32 ms） | 0.63 ms（中位 0.25 ms） | **106.8% <= 110% — 通过（零过期）**    |

### 6. D4a-3 macOS 图形、COOP/COEP、VideoToolbox 硬解与全栈桌面验收（2026-12-26）

- **本地窗口安全头与 GPU 崩溃保守回退**（`apps/desktop/src/main/graphicsPolicy.ts`、`assetProtocol.ts`、`index.ts`、`preload/index.ts`、`shared/ipc.ts`）：
  - `webRequest.onHeadersReceived` 仅对授权本地回环 origin 注入 `Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`、`Cross-Origin-Resource-Policy: same-origin`、`Access-Control-Expose-Headers` 与含 `yoao-asset:` 的本地 CSP，外部预签名 URL、Turnstile 与团队 Web 保持零改动；`yoao-asset://` 响应同步附带 `Cross-Origin-Resource-Policy: cross-origin`。
  - `GpuProfileStore` 按平台启用已验证参数（macOS：`--use-angle=metal`、`--enable-features=Metal,VideoToolboxVideoDecoder`）；连续 2 次非正常 GPU 进程退出自动原子持久化切换至 `conservative`（`--disable-gpu-compositing`、`--disable-accelerated-video-decode`、`--use-angle=swiftshader`）并重启，已处保守模式时不再循环重启。
  - `@yoao/desktop` 全部单元测试（3 文件 **29/29 passed**，含 `graphicsPolicy.test.ts` 4 项）与 `typecheck`/`build` 通过。
- **真实 macOS arm64 Electron 35 图形与 1080p/4K H.264 & HEVC VideoToolbox 实测**：
  - 硬件模式：`crossOriginIsolated=true`、`SharedArrayBuffer=true`；`gpuFeatureStatus` 中 `video_decode=enabled`、`gpu_compositing=enabled`、`webgl2=enabled`、`webgpu=enabled`、`skia_graphite=enabled_on`；WebGL2 实测 `ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro, Unspecified Version)`；WebGPU 实测 `vendor="apple", architecture="metal-3"`；`WEBGL_lose_context` 模拟设备丢失与恢复 `contextLossRecovered=true`。
  - 4 条真实 `ffmpeg` VideoToolbox 编码流均通过 `ffmpeg -hwaccel videotoolbox` 硬件解码核验，并在真实 Electron 35 `<video>` + `requestVideoFrameCallback` + 2D 增强绘制下逐段实测（`MediaCapabilities` 全部返回 `supported=true, smooth=true, powerEfficient=true`）：

| 视频流       | 分辨率    |            解码帧 / 掉帧 | 呈现延迟 p95 | 增强处理 p95 | 硬件解码证据                                                                       |
| ------------ | --------- | -----------------------: | -----------: | -----------: | ---------------------------------------------------------------------------------- |
| `1080p_h264` | 1920×1080 | 36 / 7（冷启动首流预热） |      8.27 ms |      0.47 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel videotoolbox OK` |
| `4k_h264`    | 3840×2160 |               28 / **0** |      8.29 ms |      0.44 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel videotoolbox OK` |
| `1080p_hevc` | 1920×1080 |               28 / **0** |      8.25 ms |      0.49 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel videotoolbox OK` |
| `4k_hevc`    | 3840×2160 |               28 / **0** |      8.30 ms |      0.35 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel videotoolbox OK` |

- 保守回退实测（预置 2 次 GPU 崩溃持久化状态后启动真实 Electron 35）：`mode="conservative"`、`gpu_compositing="disabled_software"`、`video_decode="disabled_software"`、`glRenderer="ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device...), SwiftShader driver)"`、`contextLossRecovered=true`、`crossOriginIsolated=true`，无黑屏循环并以退出码 `0` 干净退出。
- **真实零 Docker 全栈桌面端到端验收**（`yoao-host up` PG16.16 `:15491` + Valkey 9.2.2 `:16401` + Alembic `0004` + `bootstrap_personal_local.py` + FastAPI `:18091` 统一回环网关托管最新构建 `apps/web/dist` + 真实 Electron 35 隔离 `--user-data-dir`）：
  - 首次启动：Electron 35 自动消费一次性引导凭据（`tokenConsumed=true`，0 次手输密码、0 次终端操作），直入 `/overview`（`crossOriginIsolated=true`、`hasSharedArrayBuffer=true`、`用户总数 1`）；经 `yoao-host grants grant` 免重启授权 `d4a3_photos` 并即时在 `/storage-locations/roots` 可见，创建项目 `Mac D4a3 Desktop Project`。
  - 完整退出与重启复核：`yoao-host down` 按 `["api", "queue", "postgres"]` 逆序退出，`leftovers=0`；再次 `yoao-host up` + 启动 Electron 35 直接恢复会话回读 `Mac D4a3 Desktop Project`（`public.users=1`、`public.projects=1`、`yoao-host grants reverify` `d4a3_photos` 为 `active`）；二次 `yoao-host down` 零残留端口与进程。

### 7. D4b macOS 客户端连远端 Linux GPU 主机与休眠恢复（2026-12-26）

- **桌面端与后端协调器**（`apps/desktop/src/main/remoteCompute.ts`、`apps/desktop/src/main/remoteCompute.test.ts`、`apps/api/app/services/remote_sleep_recovery.py`、`apps/api/tests/test_remote_sleep_recovery.py`）：
  - 实现配对复用、主机指纹变化即刻停用并要求二次确认、管理 SSH 断开不撤销数据授权、解绑立即撤权且离线标记 `unpaired_pending_cleanup`（远端待清理）、零本机管理接口对外暴露（`localManagementExposed=false`）。
  - 休眠/切网/退出前明确提示离线连续性（`bidirectional_lan` + 有效租约可继续；`outbound_ssh_only` / `return_blocked` / 租约过期保留远端日志、检查点与待传产物，绝不误杀用户自管远端服务、绝不阻塞本地标注）。
  - 唤醒对账按任务串行去重（防多次唤醒竞态）、拒绝旧代响应覆盖新结果、凭据过期引导重签发、待传产物直接断点续传且绝不自动重开训练、尊重取消竞态。
  - 验证：`@yoao/desktop` **32/32 passed**、`apps/api/tests/test_remote_sleep_recovery.py` **2/2 passed**。
- **真实 macOS -> `dell`（`NVIDIA GeForce RTX 4060 Laptop GPU`）跨机实机验收**：
  - 真实 `probe_ssh_host_fingerprint(100.67.96.60:22)` 命中 `ssh-ed25519` 指纹 `SHA256:qqfdOdDh1D9X5E1cFreaK4GMhvvzmL+7G/wUkAP3Mi0`。
  - 在 `dell` 全新空目录经 SSH 于预检前执行 `prepare-assets` 准备资产并通过校验（`sha256=93548a1bb7de...`）。
  - 冻结数据集首次传输 `98,304 B`，二次同摘要命中远端缓存 **`0 B` 重传**；在 `dell` RTX 4060 实跑 CUDA 训练收敛（`init_loss=6.7547 -> final_loss=0.0`，`sha256=901b73f23a39...`）；休眠唤醒对账返回 `resume_artifact_transfer`（`auto_restart_training=False, dataset_retransfer_bytes=0`），经 SSH 拉回权重至 macOS 校验 SHA-256 一致且本地推理精确命中（`pred=7.5 == expected=7.5`），结束后双端临时目录零残留。

### 8. D4c macOS `.dmg` 打包、事务升级回滚与卸载验收（2026-12-26）

- **升级、回滚与安全卸载引擎**（`apps/desktop/src/main/updaterLifecycle.ts`、`apps/desktop/src/main/updaterLifecycle.test.ts`、`apps/desktop/scripts/package-macos-dmg.mjs`）：
  - 严格分离应用程序目录（`appDir`）与用户数据目录（`userDataDir/{app-state,plugins,models,runtime,backups}`），确保应用、插件、模型与运行库互不覆盖状态；安装包校验拒绝损坏 SHA-256、非法签名、未签名/未公证制品宣称 `releaseEligible` 及分发凭据泄漏。
  - 更新前校验磁盘空间、未保存更改、在途作业与数据 schema 兼容性；先创建带清单 SHA-256 的备份并核验可恢复空间，迁移失败自动同时回滚程序版本与数据状态，且 `assertAppCanOpenDataSchema` 禁止旧程序打开不兼容新库。
  - 卸载默认仅删除 `appDir` 并保留全部用户数据与模型缓存；即便显式确认删除应用数据，也硬校验与 `authorizedOriginalRoots` 不相交，永不删除或修改授权原图目录。
  - 单元测试：`@yoao/desktop` 5 文件 **35/35 passed**（含 `updaterLifecycle.test.ts` 3 项）。
- **真实 macOS arm64 `.dmg` 构建、挂载安装、直启与卸载实测**：
  - `node apps/desktop/scripts/package-macos-dmg.mjs` 生成真实压缩镜像 `YOAO-Personal-0.1.0-mac-arm64.dmg`（**124.96 MiB**，`hdiutil verify` **VALID**，内嵌 Electron 35 + `apps/desktop/dist` + `apps/web/dist` + `yoao-host` + 许可清单，零分发凭据）。
  - `hdiutil attach -readonly` 挂载并拷贝 `YOAO Personal.app` 至独立安装目录，直接启动安装态 `YOAO Personal.app/Contents/MacOS/Electron` 实测返回 `crossOriginIsolated=true, hasRequire=false, platform="darwin", token1="yoao_lbt_dmg_installed_mac", token2=null`，内嵌 `Contents/Resources/bin/yoao-host --help` 正常执行。
  - 卸载 `YOAO Personal.app` 后核验用户原图与缓存模型权重 SHA-256 100% 未变更，清理全部临时目录与挂载点；诚实标注 `signing="unsigned_local_dev", notarization="unnotarized_local_dev", releaseEligible=false`。

### 9. 生产全栈 D3b-2 30 轮对照与 D2b 个人版界面实机收口（2026-12-27）

- **Rust 与跨端基线**：`cargo clippy --locked --offline --manifest-path native/Cargo.toml --workspace --exclude yoao-native-py --all-targets -- -D warnings` **0 warnings**；`cargo test --locked --offline ... -- --test-threads=1` **27/27 passed**；`test_format_adapter_stdio.py` **9/9 passed**；`test_slot_state_isolation.py` + `test_local_dataset_view.py` + `test_device_detection.py` **14/14 passed**；D1d + D1e 实机复验通过（`proc_self_fd_used=false`、`pyvips [256, 128]`、`ffprobe ok`、二次冻结 `allocated_bytes=0`、`zip_builds/downloads/extracts=0`）。
- **D3b-2 生产全栈 3 轮×5 对对照（共 30 次）**（真实 PG16 + RustFS 1.1.0 + Valkey 9.2.2 + `storage-gateway` + API + 8 组 Worker + Beat + Runner + 4096×4096 PNG + COCO ZIP + 768 B WebP 瓦片）：
  - 主交替配对轮（`bench_d3b2_mac_interleaved.json`，5 对/10 次）：空闲进程 `32 -> 28`，稳定空闲 RSS `4,391.94 -> 3,649.19 MiB`（`-742.75 MiB / -16.9%`），0 错误、0 过期、5/5 空闲排空与对账重唤醒（`4.18 s`）；重载排队 p95：`gpu.control` `39.79 -> 48.84 ms`（`1.227×`），`jobs.recovery` `38.02 -> 46.66 ms`（`1.227×`）。
  - 其余两轮独立 5 对对照：`bench_d3b2_mac.json`（每队列 50 探针，`-734.79 MiB`，`gpu.control 1.094×` / `jobs.recovery 1.313×`）与 `bench_d3b2_mac_idle6.json`（每队列 20 探针，`-717.62 MiB`，`1.107×` / `1.170×`），三轮均触发 110% 拒收门禁。按 D3b-2 条款，macOS 诚实保留 D3b-1 常驻 `--compact` 为默认策略，不切换默认按需。
- **D2b 个人版界面清理与团队版不退化实机验证**：
  - 清理 14 个前端文件在个人版下残留的团队文案（`成员`、`暂无成员`、`待审核`、`审计追溯`、`项目负责人`、`查看批次分派`、`成员关系`、`质检反馈`），团队版行为与文案 100% 保持不变。
  - `pnpm --filter web typecheck`、`lint`（含 `lint:css-tokens` 全部样式/设计守卫）、`build`、全量 Vitest（520 文件 **3,905/3,905 passed**，受影响 37 文件 **211/211 passed**）全绿。
  - 在真实 Electron 35 + `agent-browser` 分别驱动个人版与团队版，逐张肉眼核验 4 张实机截图（项目列表与项目设置）：个人版 0 团队文案残留、0 嵌套卡片、0 控制台/页面报错；团队版登录、成员、审核与审计入口完整保留。

### 10. 已发布 `yoao-plugin-sdk` 实装复验与 D4a-3 v2 可见窗口 5 秒 0 掉帧及真实 2 次 GPU 崩溃实测（2026-12-27）

- **已发布 `yoao-plugin-sdk` 实装复验**：安装上游 `v0.1.0-rc.20261227`（SHA-256 `f39e659de7aa...`）后执行 `test_managed_model_store.py` + `test_plugin_receipt.py` + `test_plugin_offline_recovery.py` + `test_plugin_uv.py` + `test_plugin_artifact_cache.py` 合计 **43/43 passed**，`test_fetch_python_artifacts.py` **7/7 passed**（`@yoao/desktop` **35/35 passed**）。
- **D4a-3 可见窗口 5.0 秒（150 帧）独立 `<video>` + 2D 滤镜 VideoToolbox 硬解复验**（合成 `testsrc2` MP4，非完整 `apps/web` 工作台播放器；`--smoke-show-window`、Metal `Apple M4 Pro`、WebGPU `apple / metal-3`、`video_decode=enabled`、`gpu_compositing=enabled`）：

| 视频流       | 分辨率    | 回调帧 / 总帧 / 掉帧 |   掉帧率 | VSync 呈现余量 p95 | 增强处理 p95 | 硬件解码证据                                                                       |
| ------------ | --------- | -------------------: | -------: | -----------------: | -----------: | ---------------------------------------------------------------------------------- |
| `1080p_h264` | 1920×1080 |    150 / 150 / **0** | **0.0%** |            8.28 ms |      0.39 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel videotoolbox OK` |
| `4k_h264`    | 3840×2160 |    150 / 150 / **0** | **0.0%** |            8.27 ms |      0.44 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel videotoolbox OK` |
| `1080p_hevc` | 1920×1080 |    150 / 150 / **0** | **0.0%** |            8.25 ms |      0.41 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel videotoolbox OK` |
| `4k_hevc`    | 3840×2160 |    150 / 150 / **0** | **0.0%** |            8.29 ms |      0.41 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel videotoolbox OK` |

- **真实 2 次 GPU 崩溃自动持久化与自重启**（`preseeded=false`，桩宿主进程）：连续强杀 Chromium GPU 子进程 PID `8674` 与 `8700` -> `GpuProfileStore` 落盘 `consecutiveCrashes: 1 (hardware)` -> `mode: "conservative" (consecutiveCrashes: 2, lastCrashReason: "killed")` -> 自动重启至 `SwiftShader driver`（`0.83 s`，`videoDecode=disabled_software`、`gpuCompositing=disabled_software`、`crossOriginIsolated=true`、`no_crash_loop=true`）。

### 11. D4a-2 / D4a-3 冷缓存真实工作台 2,000 万点八叉树与 200MP 切片直读实测（2026-12-28）

- 修复前端/桌面 4 项直读接线缺陷（提交 `1aac9cee8`：`main.tsx` 挂载前等待 `bootstrapDesktopAssetTransport()`、`clientTileFallback.ts` 接入 `syncWorkerAssetAuthorization(worker)`、`pointCloudOriginals.ts` 放行受控 `yoao-asset://` LOD 路径、`workbenchBootstrap.ts` 与 `WorkbenchOpening.tsx` 在存在 `point_cloud_lod_url` 时停止经 Python HTTP 预取完整原始 `.pcd`，并在 `apps/desktop/src/main/index.ts` 临时接入夹具参数；后续提交 `5d48da611` 已移除 `--desktop-asset-fixture` 并加固 `pointCloudOriginals.ts` 与 Worker 迟到同步）后，在 Apple M4 Pro（`metal-videotoolbox` 硬件模式、独立冷缓存 `--user-data-dir`、本地测试控制面服务 + `403` 媒体代理陷阱 + 夹具许可）驱动真实 `apps/web/dist` 工作台实测：
  - **2,000 万点八叉树**（`167` 节点、`180,000,000 B`）：冷启渲染 `2,346.36 ms`，真实 3D 主视口 + 三视图精修（`canvases=4`）显示 `1,440,000 点(已抽稀自 20,000,000)`，`yoao-asset://` 直读 **`12,985,763 B`（13 次请求，0 拒绝）**，**Python API 转发媒体正文 `0 B`**，截图核验非空白（`center_unique_color_buckets=116`，`center_non_dominant_pct=38.46%`）。
  - **200MP 图像金字塔**（`20,000 × 10,000`、7 级 512px WebP 瓦片）：冷启加载与缩放 `2,942.11 ms`（`canvases=3`），`POST /image-pyramid/asset-urls` 签发 `15` 条瓦片 URL，`yoao-asset://` 增量直读 **`76,192 B`（7 次请求）**，**Python API 转发媒体正文 `0 B`**，截图核验拼接清晰非空白（`center_unique_color_buckets=831`，`center_non_dominant_pct=86.11%`）。
  - 全程控制面 JSON `14,808 B`（52 次请求），`api_media_proxy_bytes=0`、`api_media_proxy_paths=[]`、`console_errors=[]`、`page_errors=[]`。
- **同轮 `YOAO-Plugins` 跨仓本地同步与真实 `rapidocr` 端到端验证**：本地 `third-party/YOAO-Plugins` 12 文件同步锁定 `v0.1.0-rc.20261227`（manifest SHA-256 `9b977a5b528a...`），通过 `validate-catalog.py`（13 插件）、`pytest scripts/test_*.py`（14 passed / 1 skipped）、5 插件 `uv lock --check --offline`（`sam3` 子模块未初始化跳过）；从更新后冻结锁文件于一次性虚拟环境实装真实 `rapidocr` 插件并验证全部单元测试 **155/155 passed（3.53 s）**（未向外部远端推送）。

### 12. Run 52257060017 CI `.dmg` 实机 K5/K6 验收与打包自发现修复（2026-12-28）

- **CI 产物完整性**：复制 Run `52257060017` 的 `yoao-desktop-0.26.2-macos-arm64.dmg`（328 MB）至本机并核验 `shasum -a 256 -c SHA256SUMS` 通过（`233c1dd5c8257093718fc175a39c1e0358d8e9cf361aeb0256c46c706dba7db7`）与 `hdiutil verify VALID`。
- **实机发现并修复的打包自发现缺陷**：首次直接启动挂载拷贝出的 `YOAO Personal.app/Contents/MacOS/Electron` 时，因 Electron 可执行文件沿用默认名 `Electron` 导致 `app.isPackaged === false`，主进程未能回退到 `process.resourcesPath`，引发 `yoao:grants:list` 报 `spawn yoao-host ENOENT`。已在 `5e3880415` 新增 `resolveDesktopResourcesDir`（检查 `process.resourcesPath` 下的 `release-metadata.json` / `bin/yoao-host`）并补齐 `runtimeBundle.test.ts` 单测（`@yoao/desktop` 7 文件 **44/44 passed**）。
- **K5 / K6 实机验收结果**（macOS 27.2.1 / Apple M4 Pro、`ABC` + `com.apple.inputmethod.SCIM.ITABC` 拼音输入法、零 Docker 原生 Homebrew PG16 + Valkey 9.2.2 + 随包 `rustfs` + 个人版 FastAPI + 真实 `YOAO Personal.app` + `agent-browser` CDP）：
  - **随包桥接与授权**：随包 `yoao-host --state-dir ... grants grant` 授权中文目录（`k6-mac-originals`）；窗口桥接回读 `platform="darwin"`、`version="0.26.2"`、`runtimeIncluded=true`、`crossOriginIsolated=true`、`prepareUninstall()` 确认默认保留用户数据与授权原图。
  - **K5（macOS 系统键冲突表）**：
    - `Ctrl+←/→`：核实系统 `com.apple.symbolichotkeys` ID 79 & 81（调度中心切换空间）均处于 `enabled=1` 占用态；实测 `⌘←`（`Meta+ArrowLeft`）在不与系统空间切换冲突的前提下正常完成上下题切换（`MAC-001 -> MAC-002`）。
    - `⌘M` 与 `Ctrl+M`：保留 macOS 窗口菜单 `⌘M` 最小化；实测画布聚焦时 `Ctrl+M` 送达渲染端 `window` 监听且窗口保持 `visibilityState="visible"` 不触发最小化。
    - `⌘Z / ⌘C / ⌘V`：画布聚焦（`activeTag="BODY"`）时 `Meta+z/c/v` 均送达 `window` 监听未被菜单截吞；速查表 `<input>` 内 `Meta+a` + `Backspace` 正常清空（注：CDP `Meta+c` 不经 Cocoa `NSPasteboard` 响应链，系统级剪贴板粘贴留待交互式点击或人工复核）。
    - IME 与焦点保护：组合输入态（`compositionstart` + `keyCode=229`）按 `Esc` 不关闭速查表；按住 `Space` 失焦再迟到 `keyup` 不卡平移（`bodyCursor="auto"`）；普通图片态按 `E` 保持 `in_progress`；全程零控制台/页面报错。
  - **K6（非美式布局、卸载与重装恢复）**：通过界面切换 `physical` 模式并将 `image.tool.box` 改绑为 `Shift+G`，俄语西里尔 `П`（`KeyG+Shift`）激活框工具、`м`（`KeyV`）激活选择工具、画布 IME `keyCode=229` 被忽略；删除 `YOAO Personal.app` 后原图 SHA-256 与 `folder-grants.json` 100% 完好；向 `app-state/data-schema.json` 写入 `schemaVersion=99` 时非零退出 fail-closed 拒启；恢复 `schemaVersion=4` 并从 `.dmg` 重装重启后完整回读标注 ID、原图 SHA-256、`matchMode="physical"` 与 `Shift+G` 改键且俄语物理键位触发正常。全部临时进程、挂载点与 `/tmp/yoao-mac-k5k6` 测后已彻底清理。

## macOS 发布前提（非开发阻断）

- **正式分发签名与合规**：macOS 安全作用域书签持久化、`@rpath` 可重定位、LGPL+VideoToolbox FFmpeg、CC0 sRGB ICC、Developer ID 签名与 Apple 公证（取得证书与公证凭据前不标为已发布）。

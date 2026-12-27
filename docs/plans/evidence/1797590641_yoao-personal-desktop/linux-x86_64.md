# YOAO-P 个人桌面版 — Linux x86_64 实机验收证据

- 对应计划：[1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 关联证据：[平台无关](platform-agnostic.md) · [macOS arm64](macos-arm64.md) · [Windows x64](windows-x64.md) · [D3a 三端制品矩阵](d3a-runtime-matrix.md)
- 验证主机：Linux x86_64（本机 / `dell` Ubuntu 22.04，NVIDIA GeForce RTX 4060 Laptop GPU `GPU-58863733-f399-e302-3980-de3a0ead6df1` / 8188 MiB / Driver 580.196.07 / CUDA 12.8，ext4 非 CoW 分区）
- 隔离原则：全部实机复验均在零 Docker 独立临时目录与隔离端口执行，不触碰常驻 5432/6379/9000/8000 服务；结束后全部临时进程、端口与目录均已清理。

## 三端同基线复验（`89535f254` + 候选补丁）

- **D3b-1**：[监督器联合启停](d3a-runtime-matrix.md#监督器联合启停)和[常驻分组投递](d3a-runtime-matrix.md#常驻分组投递)通过。`dell` 使用 `bwrap` 运行迁移，受限应用账户可兑换本次启动凭据。8 组 Worker 消费 12 个队列，Beat 调度恢复任务，Runner 通过认证；14 个服务逆序停止。

- **D2b / D1e**：[标注与导出](d3a-runtime-matrix.md#标注与导出)通过。确认负样本后冻结，重新下载核对训练包原图和标签。另验本机只读视图与 ZIP 内容一致、二次冻结复用和原图改删；未在本轮执行跨机训练。

- **D1a / D2a / D4**：[会话与快捷键](d3a-runtime-matrix.md#会话与快捷键)跨重启保留改绑与停用项。[离线环境](d3a-runtime-matrix.md#离线环境与候选依赖)导入 API、Worker、训练和推理模块。真实 `bwrap` 子进程与同用户挂载隔离测试通过；桌面 35 项为契约测试，不代替 AppImage 安装和跨机 GPU 训练。

- [PostgreSQL 独立集群恢复](d3a-runtime-matrix.md#postgresql-独立集群恢复)与[监督器托管队列](d3a-runtime-matrix.md#监督器托管队列)通过。使用 PGDG `16.16` 私有目录和 Valkey `9.2.2`，未使用系统服务。Celery、订阅与建任务崩溃恢复 29 项通过。

- **D3a 单任务控制**：`dell` 原生 `prefork` + Valkey + 私有 PostgreSQL 的[三端专项](d3a-runtime-matrix.md#单任务控制与数据库终态)共 45 项通过。取消、硬超时、强杀分别确认 PID `2137057`、`2137061`、`2137130` 退出。对照进程 `2136974` 完成任务，重启后复查结果和数据库终态一致。未使用常驻团队队列。

- **D1a-2**：`dell` 原生执行 `yoao-host`，3 项命令行进程树测试、8 项监督器测试与 4 项 Python 调用方用例通过。验证启动、按需唤醒、超时回滚、拒绝错误服务槽与代次，以及回收独立会话中的孙进程。主动停机和受监视父进程退出分别在第 12、13 次写入后停止，端口可重新绑定。旧监视器未中断第二代写入，无关进程存活；对照任务完成 80 次写入，原任务未再写入。

- **D1d**：SSH 直连 `dell`，CPython `3.12.13`。补齐缺失的 pytest 离线缓存后运行 `apps/api/.venv/bin/python scripts/verify_native_filesystem.py`，新虚拟环境从 `site-packages` 加载两个 wheel，7 项通过，跳过 1 项 macOS 专项。`yoao_native`（`manylinux_2_34_x86_64`）SHA-256 `652ac4a9169f7a52e7a129cc2aee65e0c78e5cb35c6aab050840cce1534c112d`。`yoao-os` 的 `safe_root::tests` 4 项、API `tests/test_filesystem_storage.py` 5 项通过。
- **D3a**：Valkey `9.2.2` 的 AOF 恢复、重投和 ACK 通过。真实 `annotation_worker` 在 `default` 写入心跳，独立 `prefork` 子进程返回指定随机值，队列和未确认计数归零；独立 Beat 发出带过期时间的 `app.workers.jobs_dispatch.recover_job_dispatches`，只核对路由和消息，未执行数据库作业。
- **D3a 停机恢复**：旧版 Beat 在取到消息后立即收到 `SIGTERM` 时以 1 退出。在 `AsyncResult.__del__` 内复现：处理信号时先关闭调度文件，析构函数内的 `SystemExit` 被忽略，下一轮调度报 `invalid operation on closed shelf`。桌面版改为请求退出，由当前轮次结束后统一关闭文件。
- **修复后实测**：空闲、取到消息后、结果析构期间、重启首轮调度和打开调度文件时分别发送 `SIGTERM`，5 次均以 0 退出。析构中的任务 ID 与 `jobs.recovery` 消息一致。重启后 41 条调度记录可读，`recover-job-dispatches` 运行次数仍为 1，最后运行时间未变。`test_celery_app.py` 的 24 项通过，包含 `SIGINT` 和 `SIGTERM`。未改动常驻团队服务。
- **D1a-3 对照**：隔离探针中关闭 `bwrap` 和远端 Runner，并令 `PATH` 指向空目录。官方与第三方的导入、导出均返回 `503 format_adapter_isolation_unavailable`，未启动适配器。

- **D1a-1、D3a**：`dell` 的 [wheel 复验](d3a-runtime-matrix.md#私有文件与安装后复验)和 [Valkey + prefork 业务恢复](d3a-runtime-matrix.md#业务作业崩溃恢复)通过。两次强杀后只产生 1 条完成通知和 1 条投递记录。

## 阶段验收矩阵（Linux x86_64）

| 阶段                  | 状态                                                                                 | 关键实机证据摘要                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D0                    | 已通过                                                                               | 宿主/引导 45 passed、SDK 22/22、隔离 PG16 140/140、D0b 官方目录与跨版本缓存共享、W3 零 Docker 断网复验                                                                                                                                                                                                                                                                                                                                                                                                            |
| D1a                   | 已通过                                                                               | `yoao-os`/`yoao-host` 8/8、`yoao_native` `manylinux_2_34_x86_64` wheel 实装、`bwrap` 5 角色隔离、`pidfd`                                                                                                                                                                                                                                                                                                                                                                                                          |
| D2a / K2a             | 已通过                                                                               | 隔离 PG16 + Redis + RustFS + `agent-browser`：0 次手输密码、K2a 物理键位重启回读、匿名/跨源/重放全拒（`401/403`）                                                                                                                                                                                                                                                                                                                                                                                                 |
| D3a                   | 已通过（运行库）                                                                     | PG16.16、RustFS 1.1.0（`test_storage.py` 9/9）、Redis 8.12.2 + Celery `prefork`/Beat（41/41）、FFmpeg/libvips/ICC/DuckDB（注：打包需改用 Valkey 替代 Redis）                                                                                                                                                                                                                                                                                                                                                      |
| D1d / D2b / D2c       | 已通过                                                                               | `openat2` 受控根、18 文件隔离 PG16 **189/189**、非 DB 105/105、`yoao-host grants` 免重启授撤权与 `agent-browser` 端到端                                                                                                                                                                                                                                                                                                                                                                                           |
| D1b                   | 已通过（RTX 4060 CUDA 12.8）                                                         | `_probe_nvidia_gpu` 精确命中 RTX 4060、离线 PyTorch `2.10.0+cu128` CPU（`5.3669 -> 0.0062`）与 `cuda`（`2.6456 -> 0.0360`）小训收敛                                                                                                                                                                                                                                                                                                                                                                               |
| D3b-1                 | 已通过（核心全栈）                                                                   | `yoao-host up` 单命令拉起 PG16 + RustFS 1.1.0 + Redis + Alembic + FastAPI/SPA，逆序回收 `["api","queue","object-storage","postgres"]` 零残留                                                                                                                                                                                                                                                                                                                                                                      |
| D1c                   | 已通过（RTX 4060 单卡实机）                                                          | 真实 CUDA 抢占排空 **355.2 ms** / 0 重叠 / 恢复 **832.7 ms**、`SIGKILL` 崩溃跳过升级实例、外部 CUDA 进程冲突零误杀                                                                                                                                                                                                                                                                                                                                                                                                |
| D1e                   | 已通过（ext4 非 CoW 回退）                                                           | 首次 `dedup_copy=3 (331,776 B)`、二次命中 `reused_immutable=3 (0 B)`、删改原图后 `zip_downloads=0`、持 pin 防 GC                                                                                                                                                                                                                                                                                                                                                                                                  |
| D3b-2                 | 已通过（全栈 5 组对照达标）                                                          | 真实全栈 PG16 + RustFS + Valkey + `storage-gateway` + API + 8 组 Worker + Beat + Runner（5 组交替配对）：空闲进程 `53 -> 45`、稳定空闲 RSS `7,056.16 -> 5,817.85 MiB (-1,238.31 MiB / -17.5%)`、`gpu.control` p95 `0.992×`、`jobs.recovery` p95 `1.017×`、0 错、0 过期、5/5 空闲排空与对账重唤醒                                                                                                                                                                                                                  |
| D4a-1 / D4a-2 / D4a-3 | 已通过（WebGL2/WebGPU 硬件启用 + 0 掉帧 + 真实 2× 崩溃自重启；Ubuntu 缺 VAAPI 驱动） | 修复 `getGraphicsProfile` GPU 初始化竞态与 `--enable-unsafe-webgpu` 后，物理 Xorg `:0` RTX 4060 实测 `gpu_compositing`/`video_decode`/`webgl2`/`webgpu` 全为 `enabled`、`vulkan: enabled_on`、WebGL2 `OpenGL 4.5.0`（`contextLossRecovered=true`）、WebGPU `nvidia / lovelace`；可见窗口 5 秒 1080p/4K H.264 均 `150/150` 帧 0% 掉帧（因 Ubuntu 22.04 未装 `nvidia-vaapi-driver`，`powerEfficient=false`，HEVC 为 `media_err_4`，`ffmpeg -hwaccel cuda` 4 路通过），且真实 2 次 GPU 崩溃自重启至 SwiftShader 通过 |
| D4b / D4c             | 已通过（双端宿主实机 + AppDir 包闭环）                                               | 作为远端 RTX 4060 宿主先后通过 macOS -> `dell` 与 Windows -> `dell` D4b 全链路验收；`package-linux-appimage.mjs` 生成 `116.06 MiB` `AppDir.tar.gz` 并直启 `AppRun` 与内嵌 `yoao-host`、卸载零触碰原图/模型（未安装 `appimagetool` 且未签名，`releaseEligible=false`）                                                                                                                                                                                                                                             |

## 分批实机验证详情

### 1. D0 闭环复验（2026-12-25）

- 统一候选提交 `8daa0f3c8`（同步 `origin/dev` `8f71cbfd6`）：`scripts/tests/{test_yoao_host,test_yoao_init,test_dev_bootstrap}.py` **45 passed + 25 subtests**；`packages/python-sdk/tests/{test_plugin_uv,test_plugin_artifact_cache}.py` **22/22**；隔离原生 PG16（`:15451`）7 文件 **140/140 passed**。
- D0b 核对 13 个官方插件目录解析（`rapidocr`/`yolo` 精准命中 Linux `amd64/cpu` 与 `amd64/cuda` 制品，拒绝不支持目标）与空缓存冷下载 + 离线跨版本共享复用。
- W3 零 Docker 断网复验见 [plugin-opt-run-ledger.md](../1797924354_plugin-simplification-and-marketplace-unification/plugin-opt-run-ledger.md#w3-个人版本机交接补齐linux-x86_64零-docker-断网复验)。

### 2. D1a / D2a / D3a 首轮实机复验（2026-12-25）

- **D1a**：`cargo test --workspace --exclude yoao-native-py` **8/8**；`yoao_native-0.1.0-cp312-cp312-manylinux_2_34_x86_64.whl` 隔离 venv 实装 `NATIVE_AVAILABLE=True`；`test_yoao_host` + `test_d1a_native_and_host` **18 passed, 1 skipped, 20 subtests**（隔离 venv `test_d1a_native_and_host` 7/7）；`test_plugin_uv` **13/13**；`apps/training-executor` **5/5**。
- **D2a + K2a `agent-browser` 端到端**（隔离 PG16 `:15462` + Redis `:16392` + RustFS 1.1.0 `:19012` + FastAPI `:18062` + Vite `:15162`）：单次凭据冷启动免密进入 `/overview`（`users=1`，0 次手输密码）；真实画布保存标注 `annotation_rows=1`、4 条 WebSocket `[accepted]`；K2a 停用项 + 物理键位切换后刷新与重启 FastAPI 均完整回读，切回字符模式保留停用项；无授权浏览器被跳 `/login` 且 HTTP/WS `401/403`，跨源/非法 Host 返回 `403`，重放凭据返回 `401 bootstrap_token_replayed`。隔离 PG16 DB 套件 **43/43 passed**。
- **D3a**：PostgreSQL 16.16（`initdb`/`pgcrypto`/`btree_gist`/6 角色/`pg_dump`+`pg_restore`/`SIGKILL` 恢复 0 丢失）、RustFS 1.1.0（精确 `VersionId`/条件写/预签名/Range/分片/生命周期/`SIGKILL` 恢复、`test_storage.py` **9/9**）、Redis 8.12.2 AOF + Celery `prefork`/Beat（**41/41**）、FFmpeg/libvips+ICC/pycocotools/DuckDB 离线运行通过。详见 [d3a-runtime-matrix.md](d3a-runtime-matrix.md)。

### 3. D1d / D2b / D2c 集成与实机浏览器复验（2026-12-25）

- **自动化**：Rust workspace **13/13**；OpenAPI 一致、SDK 契约 **15/15**；非 DB Python（`filesystem-read` 6 + `inference/test_routing` 39 + `storage-agent/test_pairing` 40 + `api` 20）**105/105**；Web 静态/构建/受影响单测 **35/35**；隔离 PG16 18 文件 **189/189 passed**。
- **隔离实机浏览器**（PG16 `:15475` + Redis `:16395` + RustFS 1.1.0 `:19025` + FastAPI `:18075` + Vite `:15175` + `yoao-host` + `agent-browser`）：D1d 免重启授/撤/重权（旧 `root_revision=1` 返回 `409`，零原图拷贝入 S3）；D2b 5 步建项、个人一键完成零伪造审核、重开幂等与 `manager_confirmed` 负样本勾选预检；D2c 零批量绑定、新老项目默认可用、单项目禁用刷新保持 `0 / 1` 且老项目不受影响。

### 4. D1b / D3b-1 `dell` RTX 4060 实机复验（2026-12-25，基线 `23eca3307`）

- **测试**：Rust workspace **21/21**（`yoao-host` 10 + `yoao-os` 11，1 ignored）、`clippy` 0 警告、release 编译通过；SDK **42/42**；训练执行器全量 8 文件 **42/42**；API 非 DB **9/9**；宿主与 D3b-1（含 `bwrap`）**61 passed, 1 skipped, 25 subtests**；隔离 PG16（`:15485`）8 文件 **139/139 passed**。
- **D1b 实机**：`_probe_nvidia_gpu("GPU-58863733-...")` 精确命中 RTX 4060 / `580.196.07`，错误 UUID 拒收，Linux 下 `_probe_apple_mps()` fail-closed；离线 PyTorch `2.10.0+cu128` 实跑 CPU（`5.3669 -> 0.0062`）与 `cuda`（`2.6456 -> 0.0360`）小训均收敛。
- **D3b-1 实机**：空临时目录 `/tmp/yoao-linux-d3b1-live` 单条 `yoao-host up` 拉起 PG16 + RustFS 1.1.0 + Redis + Alembic + FastAPI（`/health/db` `200 / 2.1ms`、`/health/redis` `200 / 1.1ms`、统一网关 SPA `/` `200`）；`yoao-host down` 按 `["api", "queue", "object-storage", "postgres"]` 逆序回收，`leftover_owned_processes=[]`。

### 5. D1c / D1e `dell` RTX 4060 实机复验（2026-12-26）

- **测试**：`apps/inference` **301/301**、`apps/training-executor` 全量 **49/49**、隔离 PG16（`:15487`）5 文件 **64/64 passed**。
- **D1c RTX 4060 单卡交接实机演练**（`JsonFileHandoffStateStore` + 实时 `nvidia-smi` + 离线 PyTorch `2.10.0+cu128`）：
  - 正常完成：受管推理占用 RTX 4060（234 MiB）-> 抢占排空与显存回收 **355.2 ms**（`nvidia-smi` 计算进程归零）-> 训练期间新推理被 `gpu_training_preempted`（`retry_after=2s`）拦截 -> 真实 CUDA 训练独占运行（**0 次物理重叠**）-> 证实退出后自动条件恢复 **832.7 ms**，新推理重新占用 RTX 4060。
  - 崩溃恢复：训练进程 `SIGKILL` + 期间实例升级 `rev-2`，恢复证实退出并跳过升级实例（`restored=(), skipped={'backend-1': 'upgraded'}`），零旧状态复活。
  - 外部冲突：启动未受管外部 CUDA 进程（64 MiB）后发起抢占，返回 `status='external_conflict'` 且外部进程存活（`external_pid_alive=True`，零误杀）。
- **D1e ext4 非 CoW 回退与复用实机演练**：首次冻结回退 `dedup_copy=3`（`allocated_bytes=331776, zip_builds=0`）；二次相同内容命中 `reused_immutable=3`（`allocated_bytes=0, zip_builds=0`）；改写并删除用户原图后执行器以 `mode='local_readonly_view'` 加载（`zip_downloads=0, zip_extracts=0, verified_members=3`，SHA-256 逐字节一致）；持 pin 期间 `collect_garbage()` 保留全部 3 个 blob（`deleted_blobs=(), freed_bytes=0`）。

### 6. D3b-2 / D4a-1 / D4a-2 / D4a-3 / D4c `dell` Linux x86_64 专项收口（2026-12-26，基线 `5fdb0dade`）

- **Rust 与 Python 自动化**：`cargo clippy -p yoao-host --no-deps --all-targets -- -D warnings` 0 警告；`cargo test --workspace --exclude yoao-native-py -- --test-threads=1` **23/23 passed**（`yoao-host` 12 + `yoao-os` 11，1 ignored）；`cargo build --release -p yoao-host` 通过；`@yoao/desktop` Electron 35 Linux x64 安装并全量通过 `typecheck`、`build` 与 Vitest（5 文件 **35/35 passed**）；Python `test_ondemand_worker_lifecycle` + `test_desktop_asset_grants` + `test_remote_sleep_recovery` + `test_d3b2_ondemand_workers` 全绿。
- **D3b-2 Linux x86_64 真实 `--compact` vs `--compact --on-demand` 对照**（编译 release `yoao-host` + 真实 `redis-server`）：

| 指标                     |     `--compact`（常驻） | `--compact --on-demand` | 对比 / 门禁                            |
| ------------------------ | ----------------------: | ----------------------: | -------------------------------------- |
| 空闲进程数               |                       7 |                       5 | -2（`export` 与 `image-pyramid` 休眠） |
| 稳定空闲 RSS             |              324.76 MiB |              156.71 MiB | **-168.05 MiB（-51.7%）— 通过**        |
| 峰值 RSS（全部唤醒）     |              324.84 MiB |              324.82 MiB | 持平                                   |
| 冷启动耗时               |               207.51 ms |               208.88 ms | +1.37 ms                               |
| 首个导出任务             |                27.13 ms |               112.06 ms | +84.93 ms（含按需唤醒）                |
| 首张金字塔瓦片           |                25.32 ms |               109.40 ms | +84.08 ms（含按需唤醒）                |
| `gpu.control` 排队 p95   | 0.26 ms（中位 0.25 ms） | 0.45 ms（中位 0.20 ms） | 均 `<1 ms`（中位数改善）               |
| `jobs.recovery` 排队 p95 | 0.30 ms（中位 0.24 ms） | 0.25 ms（中位 0.19 ms） | **优于常驻 — 通过（零过期）**          |

- **D4a-1 / D4a-2 / D4a-3 / D4c Linux 真实 Electron 35 + AppDir 打包实机验收**（`xvfb-run` 沙箱运行，零 `--no-sandbox`）：
  - `node apps/desktop/scripts/package-linux-appimage.mjs` 生成 `YOAO-Personal-0.1.0-linux-x64.AppDir.tar.gz`（**116.06 MiB**，`sha256=c27085463e2e...`，因 `dell` 未安装 `appimagetool` 按实输出 `format="appdir_tar_gz"`、`signing="unsigned_local_dev"`、`releaseEligible=false`）。
  - 解压安装 `YOAO-Personal.AppDir` 后核验内嵌 `resources/bin/yoao-host --help` 正常，直接执行 `xvfb-run -a YOAO-Personal.AppDir/AppRun --smoke-check` 实测返回：
    - D4a-1：`hasRequire=false, hasProcess=false, hasBuffer=false, platform="linux", token1="yoao_lbt_linux_appdir_01", token2=null, popupBlocked=true`；
    - D4a-2：`origStatus=200 (1024 B), condStatus=304, lod206Status=206 (16 B), lod416Status=416, revokedEvents=1, afterRevokeStatus=403, directBytesDelivered=1040 B, apiMediaProxyBytes=0 B`；
    - D4a-3：`crossOriginIsolated=true, hasSharedArrayBuffer=true, graphicsMode="hardware", graphicsBackend="vulkan-vaapi"`；
    - D4c：删除安装目录 `YOAO-Personal.AppDir` 后，用户原图与缓存模型 SHA-256 100% 未变更，零残留临时目录。

### 7. D3b-2 生产全栈 5 组对照、D4a-3 物理 Xorg `:0` RTX 4060 修复与双端 D4b 宿主收口（2026-12-27）

- **Rust 与跨端测试基线**：`cargo clippy --locked --offline --manifest-path native/Cargo.toml --workspace --exclude yoao-native-py --all-targets -- -D warnings` **0 warnings**；`cargo test --locked --offline ... -- --test-threads=1` **26/26 passed**；`test_format_adapter_stdio.py` **8/8 passed**；`test_slot_state_isolation.py` + `test_local_dataset_view.py` + `test_device_detection.py` **14/14 passed**；`@yoao/desktop` **35/35 passed**；D1d + D1e 实机全链路通过（`proc_self_fd_used=true`、`pyvips [256, 128]`、`ffprobe ok`、二次复用 `allocated_bytes=0`、`zip_builds/downloads/extracts=0`）。
- **D3b-2 生产全栈 5 组交替配对对照**（真实 PG16 + RustFS 1.1.0 + Valkey 9.2.2 + `storage-gateway` Native Pyramids + API + 8 组 Worker + Beat + Runner + 4096×4096 PNG 上传 + 真实 COCO ZIP + 768 B WebP 瓦片 + 生产 `after_task_publish` 自动唤醒 + FastAPI `OnDemandQueueReconciler` + Celery `OnDemandIdleDrainStep`）：
  - 空闲进程：`53 -> 45`；稳定空闲 RSS：`7,056.16 -> 5,817.85 MiB`（**`-1,238.31 MiB / -17.5%`**）。
  - 重载排队 p95：`gpu.control` `62.25 -> 61.74 ms`（**`0.992× <= 1.10×`**），`jobs.recovery` `6.91 -> 7.03 ms`（**`1.017× <= 1.10×`**），0 错误、0 过期、5/5 空闲排空与对账重唤醒（约 `5.0 s`）、10/10 干净逆序退出。
- **D4a-3 物理 Xorg `:0` RTX 4060 修复与实测**：
  - 发现并修复实机缺陷：原 `apps/desktop/src/main/graphicsPolicy.ts` 对 Linux 传入 `--use-angle=vulkan --enable-features=Vulkan,VaapiVideoDecoder`，在 Ubuntu 22.04 + NVIDIA 580.196.07 上导致 WebGL2 不可用（`supported: false`）。修复为 `--use-angle=gl --enable-features=Vulkan,VaapiVideoDecodeLinuxGL` 并同步 `graphicsPolicy.test.ts`。
  - 物理 Xorg `:0`（`DISPLAY=:0 XAUTHORITY=/run/user/1000/gdm/Xauthority`）实测恢复硬件 WebGL2 `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4060 Laptop GPU/PCIe/SSE2, OpenGL 4.5.0)` 与 `contextLossRecovered=true`、`crossOriginIsolated=true`；`ffmpeg -hwaccel cuda` 4 路（1080p/4K H.264 & HEVC）全部通过。但需如实标注：Electron `gpuFeatureStatus` 中 `video_decode`、`gpu_compositing`、`2d_canvas`、`rasterization` 仍报 `disabled_software`、`webgpu.supported=false`，Electron 内 `1080p_h264`（36/0 掉帧，`callbackFrames=2`，p95 `5.75 ms`）与 `4k_h264`（36/20 掉帧〔55.6%〕，`callbackFrames=1`，p95 `5.55 ms`）的 `powerEfficient` 均为 `false`（即 Electron 侧仍为软解，尚未证实硬件视频解码），HEVC 按实记录 `media_err_4`；通过预写 `graphics-profile.json`（`mode="conservative", consecutiveCrashes=2`）验证保守回退至 SwiftShader（`contextLossRecovered=true`，退出码 0，未实注 2 次真实崩溃）。
- **D4b 双端宿主闭环**：继 macOS -> `dell` 后，再完成 Windows x64（`DESKTOP-6FD20R2`）-> `dell` RTX 4060 跨机探针联调，离线 `torch 2.10.0+cu128` 合成 `Linear(1,1)` 实训收敛（`7.164199 -> 0.0`）并回传权重验证 SHA-256 一致。

### 8. 已发布 `yoao-plugin-sdk` 实装复验与 D4a-3 v2 WebGPU / 可见窗口 0 掉帧 / 真实 2 次 GPU 崩溃实测（2026-12-27）

- **已发布 `yoao-plugin-sdk` 实装复验**：安装上游 `v0.1.0-rc.20261227`（SHA-256 `f39e659de7aa...`）后执行 `test_managed_model_store.py` + `test_plugin_receipt.py` + `test_plugin_offline_recovery.py` + `test_plugin_uv.py` + `test_plugin_artifact_cache.py` 合计 **43/43 passed**，`test_fetch_python_artifacts.py` **7/7 passed**。
- **D4a-3 Linux GPU 初始化竞态与 WebGPU 修复**：
  - 根因：原 `apps/desktop/src/main/index.ts` 在 GPU 进程初始化完成前同步读取 `app.getGPUFeatureStatus()`，误报 `disabled_software`；原 `graphicsPolicy.ts` Linux 参数未包含 `--enable-unsafe-webgpu`。修复为读取状态前带 2 秒超时 `await app.getGPUInfo("basic")` 并在 Linux 硬件参数加入 `--enable-unsafe-webgpu`（当前实测覆盖 NVIDIA RTX 4060 / 驱动 `580.196.07` 并受 2× GPU 崩溃保守回退保护，无需 `--ignore-gpu-blocklist`），同时新增 `--smoke-show-window` 避免隐藏窗口 1 Hz 限帧；`@yoao/desktop` `typecheck` + `build` + Vitest **35/35 passed**。
  - **物理 Xorg `:0` RTX 4060 实测**：`crossOriginIsolated=true`、`SharedArrayBuffer=true`；`gpuFeatureStatus` 实测 `gpu_compositing: "enabled"`、`video_decode: "enabled"`、`2d_canvas: "enabled"`、`rasterization: "enabled"`、`webgl2: "enabled"`、`webgpu: "enabled"`、`vulkan: "enabled_on"`；WebGL2 命中 `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4060 Laptop GPU/PCIe/SSE2, OpenGL 4.5.0)`（`contextLossRecovered=true`）；**WebGPU 命中 `{ vendor: "nvidia", architecture: "lovelace" }`**。
  - **可见窗口 5.0 秒（150 帧）独立 `<video>` + 2D 滤镜探针实测**（合成 `testsrc2` MP4，非完整 `apps/web` 工作台播放器；VSync 呈现余量即 `expectedDisplayTime - presentationTime`）：
    - `1080p_h264`：`150 / 150` 帧、**0 掉帧（0.0%）**、VSync 呈现余量 p95 `5.82 ms`、增强处理 p95 `0.41 ms`、`ffmpeg -hwaccel cuda OK`；
    - `4k_h264`：`150 / 150` 帧、**0 掉帧（0.0%）**、VSync 呈现余量 p95 `5.81 ms`、增强处理 p95 `0.46 ms`、`ffmpeg -hwaccel cuda OK`；
    - 平台限制如实标注：因 Ubuntu 22.04 未安装 `nvidia-vaapi-driver`，浏览器 `mediaCapabilities.powerEfficient` 仍为 `false`；stock Linux Electron 下 `1080p_hevc` / `4k_hevc` 报 `media_err_4`（`ffmpeg -hwaccel cuda` 4 路全通）。
  - **真实 2 次 GPU 崩溃自重启**（`preseeded=false`，桩宿主进程）：连续强杀真实 GPU 子进程 PID `997704` 与 `997850` -> `GpuProfileStore` 落盘 `consecutiveCrashes: 1 (hardware)` -> `mode: "conservative" (consecutiveCrashes: 2, lastCrashReason: "killed")` -> 自动重启至 `SwiftShader driver`（`0.86 s`，`videoDecode=disabled_software`、`gpuCompositing=disabled_software`、`no_crash_loop=true`）。
- **D4b 真实 `run_remote_prepare_assets` 宿主复验**：作为远端宿主配合 Windows 客户端通过生产 `plugin_ssh_deployer.run_remote_prepare_assets` 空目录一次性 `--cap-drop ALL --security-opt no-new-privileges:true` 容器实测（`1,087.04 ms` 写入 `prepared.marker`，shell 拦截与远端状态清理全通过）。

## Linux 发布前提（非开发阻断）

- **D3a 发行许可替换**：Linux 发行包以 Valkey 替代 Redis（避免 RSALv2/SSPLv1）并锁定 LGPL FFmpeg 构建。
- **正式 `.AppImage`、签名与 VAAPI 驱动说明**：在配备 `appimagetool` 与 GPG 签名的发行环境产出正式 `.AppImage`；WebGL2 与 WebGPU（`nvidia / lovelace`）均已硬件启用，若需浏览器侧 `powerEfficient=true` VAAPI 硬解需目标系统安装 `nvidia-vaapi-driver`（HEVC 仍受 stock Electron 编解码许可限制）。

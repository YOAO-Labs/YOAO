# YOAO-P 个人桌面版 — Linux x86_64 实机验收证据

- 对应计划：[1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 关联证据：[平台无关](platform-agnostic.md) · [macOS arm64](macos-arm64.md) · [Windows x64](windows-x64.md) · [D3a 三端制品矩阵](d3a-runtime-matrix.md)
- 验证主机：Linux x86_64（本机 / `dell` Ubuntu 22.04，NVIDIA GeForce RTX 4060 Laptop GPU `GPU-58863733-f399-e302-3980-de3a0ead6df1` / 8188 MiB / Driver 580.196.07 / CUDA 12.8，ext4 非 CoW 分区）
- 隔离原则：全部实机复验均在零 Docker 独立临时目录与隔离端口执行，不触碰常驻 5432/6379/9000/8000 服务；结束后全部临时进程、端口与目录均已清理。

## 阶段验收矩阵（Linux x86_64）

| 阶段                  | 状态                         | 关键实机证据摘要                                                                                                                                             |
| --------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D0                    | 已通过                       | 宿主/引导 45 passed、SDK 22/22、隔离 PG16 140/140、D0b 官方目录与跨版本缓存共享、W3 零 Docker 断网复验                                                       |
| D1a                   | 已通过                       | `yoao-os`/`yoao-host` 8/8、`yoao_native` `manylinux_2_34_x86_64` wheel 实装、`bwrap` 5 角色隔离、`pidfd`                                                     |
| D2a / K2a             | 已通过                       | 隔离 PG16 + Redis + RustFS + `agent-browser`：0 次手输密码、K2a 物理键位重启回读、匿名/跨源/重放全拒（`401/403`）                                            |
| D3a                   | 已通过（运行库）             | PG16.16、RustFS 1.1.0（`test_storage.py` 9/9）、Redis 8.12.2 + Celery `prefork`/Beat（41/41）、FFmpeg/libvips/ICC/DuckDB（注：打包需改用 Valkey 替代 Redis） |
| D1d / D2b / D2c       | 已通过                       | `openat2` 受控根、18 文件隔离 PG16 **189/189**、非 DB 105/105、`yoao-host grants` 免重启授撤权与 `agent-browser` 端到端                                      |
| D1b                   | 已通过（RTX 4060 CUDA 12.8） | `_probe_nvidia_gpu` 精确命中 RTX 4060、离线 PyTorch `2.10.0+cu128` CPU（`5.3669 -> 0.0062`）与 `cuda`（`2.6456 -> 0.0360`）小训收敛                          |
| D3b-1                 | 已通过（核心全栈）           | `yoao-host up` 单命令拉起 PG16 + RustFS 1.1.0 + Redis + Alembic + FastAPI/SPA，逆序回收 `["api","queue","object-storage","postgres"]` 零残留                 |
| D1c                   | 已通过（RTX 4060 单卡实机）  | 真实 CUDA 抢占排空 **355.2 ms** / 0 重叠 / 恢复 **832.7 ms**、`SIGKILL` 崩溃跳过升级实例、外部 CUDA 进程冲突零误杀                                           |
| D1e                   | 已通过（ext4 非 CoW 回退）   | 首次 `dedup_copy=3 (331,776 B)`、二次命中 `reused_immutable=3 (0 B)`、删改原图后 `zip_downloads=0`、持 pin 防 GC                                             |
| D3b-2                 | 待 Linux 实机对照            | 已在 macOS 验证，待在 `dell` 补跑 Linux `--compact` vs `--on-demand` 对照                                                                                    |
| D4a-1 / D4a-2 / D4a-3 | 待 Linux Electron 实机       | 待在 `dell` 验证 Linux Electron 壳、`yoao-asset://`、Vulkan/ANGLE 硬解与整体验收                                                                             |
| D4b / D4c             | 待实施                       | 远端 GPU 宿主侧联调与 Linux `.AppImage` 打包、升级、恢复与卸载                                                                                               |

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

## Linux 剩余未闭环项

- D3a 发行许可替换：Linux 补测 Valkey 替代 Redis（避免 RSALv2/SSPLv1）与 LGPL FFmpeg 构建。
- D3b-2：在 `dell` 复跑 Linux `--compact` vs `--on-demand` 对照。
- D4a-1 / D4a-2 / D4a-3：Linux Electron 实机、`yoao-asset://`、Vulkan/ANGLE 硬解与整体验收。
- D4b / D4c：远端 GPU 宿主联调与 `.AppImage` 打包、升级恢复与卸载。

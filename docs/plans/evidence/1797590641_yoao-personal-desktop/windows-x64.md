# YOAO-P 个人桌面版 — Windows x64 实机验收证据

- 对应计划：[1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 关联证据：[平台无关](platform-agnostic.md) · [macOS arm64](macos-arm64.md) · [Linux x86_64](linux-x86_64.md) · [D3a 三端制品矩阵](d3a-runtime-matrix.md)
- 实测主机：`win`（Windows 11 AMD64 `10.0.26300.0`，31.8 GiB RAM，501.5 GiB 可用磁盘，**NVIDIA GeForce RTX 4090 24 GiB**，驱动 `621.40`，GPU UUID `GPU-4e05138e-498e-02f0-c5bf-f1eff5131dca`；本地验证目录 `C:\Users\yyq0828\code\YOAO`）
- 实测工具链：Git `2.56.1`、Node `v26.15.1`、`pnpm 10.28.1`、`uv 0.14.0`、Python `3.12.16`、Rust `1.101.0` MSVC、VS 2022 BuildTools `17.14.47`、Electron `35.7.5`（Windows x64）、便携 PostgreSQL `16.16`、RustFS `1.1.0` MSVC、FFmpeg `9.1`、`libvips 8.19.0`（`pyvips 8.19`）、`duckdb 1.5.2`
- 约束：所有实测均在原生 Windows 11 环境执行，未使用 WSL 或 Docker 容器替代。

## 阶段验收矩阵（Windows x64）

| 阶段                        | 状态                              | Windows 11 x64 + RTX 4090 实机结果与剩余阻断说明                                                                                                                                                                                                                                  |
| --------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1a（进程、文件锁与原生库） | **核心通过；D1a-3 隔离待补**      | Rust `yoao-host` 0 clippy 告警、workspace 14/14 通过、`yoao-host.exe` release 构建成功；已修复 `master_key.py` `os.fchmod` 缺失与 `safe_root.rs`/`process.rs` Windows 编译测试；**受限令牌/ACL/AppContainer 沙箱待实测**                                                          |
| D2a / K2a                   | **单测通过；全栈依赖 D3a**        | `@yoao/desktop` 35/35 与 Python 核心测试 33/33 在 Windows 11 通过；浏览器端到端待 D3a 原生队列闭环                                                                                                                                                                                |
| D3a（原生基础设施）         | **存储/库通过；队列/Celery 阻断** | PG `16.16`（`initdb` + `pgcrypto`/`btree_gist` + Alembic `0001 -> 0004` + 崩溃恢复零丢失）与 RustFS `1.1.0`（版本/旧版本 Range/`taskkill /F /T` 恢复）均通过；`pyvips 8.19` + `duckdb 1.5.2` + `ffmpeg 9.1` 通过；**原生 Redis/Valkey 发行版与 Celery 非 `prefork` 池仍为阻断项** |
| D1d（受控根与目录授权）     | **原语通过；wheel 待编译**        | `safe_root.rs` Windows `NtCreateFile` 逐段打开与拒收向量单测通过；`yoao-filesystem-read` 缺 Windows `yoao_native` wheel 时严格抛 `safe_open_unsupported`（证实 fail-closed 不回退 `open()`）；需补充 Windows `yoao_native` wheel 与拔盘/盘符变化实测                              |
| D2b / D2c / D1b / D1c / D1e | **核心探测与单测通过**            | `_probe_nvidia_gpu` 实机识别 `('NVIDIA GeForce RTX 4090', '621.40')`；核心 Python 单测 33/33 通过；同机全栈 CUDA 训练/推理交接依赖 D3a 原生队列与执行池闭环                                                                                                                       |
| D3b-1 / D3b-2               | **依赖 D3a 阻断解除**             | `test_ondemand_worker_lifecycle.py` 在 Windows 11 通过；整栈按需启停压测待 D3a Windows 原生队列与执行池方案闭环                                                                                                                                                                   |
| D4a-1 / D4a-2 / D4a-3       | **实机通过（RTX 4090）**          | 真实 Windows 11 交互式会话直启打包后 Electron `35.7.5`：沙箱隔离、`yoao-asset://local`（`200/304/206/416/403`，API 媒体转发 `0 B`）、`crossOriginIsolated=true`、`SharedArrayBuffer=true`、WebGL2 D3D11 RTX 4090 与 WebGPU `nvidia / lovelace` 硬件适配器全通过                   |
| D4b（远端计算）             | **单测通过；跨机实测待补**        | `test_remote_sleep_recovery.py` 与 `remoteCompute.test.ts` 在 Windows 11 通过；Windows -> Linux GPU 主机实机联调待补                                                                                                                                                              |
| D4c（打包、安装与卸载保护） | **本地便携包实机通过（未签名）**  | `package-windows-portable.mjs` 生成 `YOAO-Personal-0.1.0-win-x64.zip`（`115.95 MiB`），解压直启 `electron.exe` 与随包 `yoao-host.exe` 通过，卸载删除程序与配置后中文路径原图与模型 100% 保留；标注 `unsigned_local_dev / releaseEligible=false`                                   |

## 实机发现的问题与修复记录

### 失败与修复（独立记录）

1. **Windows 11 Smart App Control 拦截未签名 Cargo build script（环境前置）**
   - 现象：在全新 Windows 11 上 `cargo test` 编译过程被系统 Smart App Control 以 `os error 4551` 拦截未签名的本地构建脚本。
   - 处理：未绕过系统安全策略；由机主在系统设置中关闭 Smart App Control 后复跑，Rust 编译与测试全部通过（同时也印证正式发布包必须完成 Authenticode 签名）。
2. **`packages/python-sdk/src/yoao_inference_contract/master_key.py` 调用 `os.fchmod` 在 Windows 报 `AttributeError`**
   - 现象：Windows Python 无 `os.fchmod`，导入/初始化主密钥路径失败。
   - 修复（提交 `cb0ca488b`）：改为 `if hasattr(os, "fchmod"): os.fchmod(fd, 0o600)`，Windows 复验通过。
3. **`native/crates/yoao-os` 与 `yoao-host` 在 Windows MSVC 下的测试与 Clippy 适配**
   - 现象：`safe_root.rs` 测试试图在持有打开文件句柄时重命名父目录，Windows NTFS 内核按设计拒绝该重命名；另有 4 处仅在 `#[cfg(unix)]` 下使用的导入/变量触发 Windows clippy `-D warnings` 与 `cargo test` 编译报错。
   - 修复（提交 `cb0ca488b` 及后续提交）：在 `safe_root.rs` 为 `#[cfg(windows)]` 显式断言内核拒绝带句柄重命名且 `verify_and_close()` 成功；补齐 `fs.rs`、`lock.rs`、`process.rs`、`supervisor.rs` 的条件编译守卫。Windows 实测 `cargo clippy -p yoao-host --no-deps --all-targets -- -D warnings` **0 warnings**，`cargo test --workspace --exclude yoao-native-py -- --test-threads=1` **14/14 passed**（`yoao-host` 6/6 + `yoao-os` 8/8，1 ignored），`cargo build --release -p yoao-host` 产出 `yoao-host.exe`。
4. **Windows GUI 子系统 `electron.exe` CLI 参数与 stdout 分离**
   - 现象：Windows `electron.exe` 为 GUI 子系统程序，脱离控制台时 stdout 不可靠，且将两段式路径参数（如 `--smoke-asset-fixture C:\...`）误判为入口应用路径而以 `-1`（`4294967295`）退出。
   - 修复：在 `apps/desktop/src/main/index.ts` 为 `parseArgValue()` 同时支持 `--flag=value` 与 `--flag value`，新增 `--smoke-output-file=<path>` 与顶层 `.catch()` 错误落盘；修复后 Windows 11 实机直启通过。

## Windows 11 x64 实机验证明细

### 1. Rust 原生工具链、Python 核心测试与 RTX 4090 设备探测

- `cargo clippy -p yoao-host --no-deps --all-targets -- -D warnings`：**0 warnings**。
- `cargo test --workspace --exclude yoao-native-py -- --test-threads=1`：**14 passed, 0 failed, 1 ignored**。
- `cargo build --release -p yoao-host`：成功产出 `native/target/release/yoao-host.exe`。
- `pnpm --filter @yoao/desktop typecheck && build && test`：**5 files / 35 tests passed**。
- `apps/api/.venv` 核心单测（`test_desktop_asset_grants.py`、`test_ondemand_worker_lifecycle.py`、`test_remote_sleep_recovery.py`、`test_celery_app.py`）：**33 passed, 0 failed**。
- `packages/filesystem-read/tests/test_stage.py`（未装 `yoao_native` Windows wheel 时）：严格抛出 `safe_open_unsupported`，证实 D1d-1 fail-closed 契约（绝不回退普通 `open()`）。
- `_probe_nvidia_gpu("GPU-4e05138e-498e-02f0-c5bf-f1eff5131dca")`：实机返回 `('NVIDIA GeForce RTX 4090', '621.40')`。

### 2. D3a 原生 PostgreSQL 16.16、RustFS 1.1.0 与原生媒体依赖

- **PostgreSQL 16.16（便携版）**：在 `icacls` 授权 `Users:(OI)(CI)F` 的临时目录完成 `initdb.exe`、`pg_ctl.exe start`、`CREATE EXTENSION pgcrypto` / `btree_gist`、`alembic upgrade head`（`0001 -> 0004`）、写入校验行后立即 `pg_ctl stop -m immediate` 模拟异常崩溃并重启恢复，校验行 **0 丢失**。
- **RustFS 1.1.0（MSVC 原生）**：创建带版本控制的存储桶，写入同键两版对象并核对 `VersionId` 不同（`v1 != v2`），对旧版本 `v1` 执行字节 Range 读取核对字节一致；以 `taskkill /F /T` 强杀后重启 RustFS，旧/新两版对象均可完整回读。
- **原生媒体/分析库**：`pyvips 8.19`（加载 `libvips 8.19.0` DLL 成功）、`duckdb 1.5.2`、`ffmpeg 9.1` 均在原生 Windows 11 可调用。

### 3. D4a-1 / D4a-2 / D4a-3 与 D4c 便携包实机验收（Windows 11 交互式会话 + RTX 4090）

- **D4c 打包制品**：`node apps/desktop/scripts/package-windows-portable.mjs` 生成 `YOAO-Personal-0.1.0-win-x64.zip`（大小 **`115.95 MiB`**，SHA-256 `25177459c8f5a03754ff53c4d1bd46cc833a1f976fbb2cf1fbd13adfda16491e`，元数据显式标注 `signing: "unsigned_local_dev"`、`releaseEligible: false`）。
- **解压与直启**：用 `tar.exe -xf` 解压至独立目录，核对随包 `resources/bin/yoao-host.exe --help` 正常；在当前登录用户交互式桌面会话启动解压后的 `electron.exe`：
  - **D4a-1 沙箱**：`hasRequire=false`、`hasProcess=false`、`hasDesktopBridge=true`、`hasBootstrapBridge=true`。
  - **D4a-2 `yoao-asset://local`**：原图直读 `200`（`41 B`）、条件缓存 `If-None-Match` 返回 `304`、点云 LOD 精确节点 `Range: bytes=0-255` 返回 `206`（`256 B`）、非精确范围返回 `416`、调用 `revokeFolder("root_win_d4a2")` 后立即返回 `403`；遥测 `directBytesDelivered=297`、`apiMediaProxyBytes=0`、`requestsServed=3`、`requestsRejected=2`。
  - **D4a-3 隔离与 RTX 4090 硬件图形**：`crossOriginIsolated=true`、`hasSharedArrayBuffer=true`、`gpuProfileMode="hardware"`；WebGL2 返回 `Google Inc. (NVIDIA)` / `ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 (0x00002684) Direct3D11 vs_5_0 ps_5_0, D3D11)`；WebGPU `navigator.gpu.requestAdapter()` 返回 `{ vendor: "nvidia", architecture: "lovelace" }`。
- **D4c 卸载保护**：删除解压后的应用目录与独立 `user-data-dir` 配置目录后，核对用户中文路径原图目录（`user-originals-中文目录/sample-原图.bin`，SHA-256 一致）与模型目录（`user-models/weights.pt`）均 **100% 保留**（`originalsPreserved=true`、`modelsPreserved=true`）。

## 已知 Windows 平台阻断项与剩余待补项（发布前必须解决）

1. **原生队列发行版缺失（D3a 阻断）**：Redis 7.4+/8.x 与 Valkey 均缺少官方原生 Windows 可再分发发行版，且计划禁止以 WSL 或容器替代。需评估并实测合格的原生队列替代方案后，方可解锁 Windows 端 D3b-1/D3b-2 全栈联调。
2. **Celery Windows 执行池（D3a 阻断）**：`apps/api/app/workers/celery_app.py` 已守卫 `worker_max_memory_per_child=512_000`，但计划明确禁止将 `--pool=threads` 或同步执行当作 `prefork` 等价替代；Windows 原生需验证支持硬超时强杀、物理退出与内存回收的执行模型，未通过前继续阻断 Windows 完整后台任务栈发布。
3. **进程与文件隔离（D1a-3 待实测）**：Job Object、进程组与过滤环境变量不能单独充当沙箱；需在原生 Windows 普通用户环境下实测受限令牌、ACL 与必要的 AppContainer 对官方格式适配器与插件的隔离有效性。
4. **Windows `yoao_native` wheel、D4b 跨机联调与 Authenticode 签名**：需用 `maturin` 编译 Windows `yoao_native` wheel 完成 D1d 中文长路径/junction/盘符变化/拔盘端到端复验，补测 Windows -> Linux GPU 主机 D4b，并在正式发布前完成 Authenticode 代码签名（通过 Smart App Control 校验）。

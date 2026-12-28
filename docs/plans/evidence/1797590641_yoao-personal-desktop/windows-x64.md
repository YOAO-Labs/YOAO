# YOAO-P 个人桌面版 — Windows x64 实机验收证据

- 对应计划：[1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 关联证据：[平台无关](platform-agnostic.md) · [macOS arm64](macos-arm64.md) · [Linux x86_64](linux-x86_64.md) · [D3a 三端制品矩阵](d3a-runtime-matrix.md)
- 实测主机：`win`（Windows 11 AMD64 `10.0.26300.0`，31.8 GiB RAM，501.5 GiB 可用磁盘，**NVIDIA GeForce RTX 4090 24 GiB**，驱动 `621.40`，GPU UUID `GPU-4e05138e-498e-02f0-c5bf-f1eff5131dca`；本地验证目录 `C:\Users\yyq0828\code\YOAO`）
- 实测工具链：Git `2.56.1`、Node `v26.15.1`、`pnpm 10.28.1`、`uv 0.14.0`、Python `3.12.16`、Rust `1.101.0` MSVC、VS 2022 BuildTools `17.14.47`、Electron `35.7.5`（Windows x64）、便携 PostgreSQL `16.16`、RustFS `1.1.0` MSVC、FFmpeg `9.1`、`libvips 8.19.0`（`pyvips 8.19`）、`duckdb 1.5.2`
- 约束：所有实测均在原生 Windows 11 环境执行，未使用 WSL 或 Docker 容器替代。

## 阶段验收矩阵（Windows x64）

| 阶段                        | 状态                                                           | Windows 11 x64 + RTX 4090 实机结果与剩余阻断说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1a（进程、文件锁与原生库） | **内置角色、沙箱、普通用户与已发布 SDK 通过**                  | [内置角色隔离](#内置角色隔离)、[Windows AppContainer 格式适配器沙箱](#d1a-3windows-appcontainer-格式适配器沙箱实机闭环)（22/22 Rust + 9/9 stdio）、[干净非管理员标准用户复验](#后续收口复验2026-12-28-v3)（`yoao_std_test`，Medium IL `8192`、`TokenElevation=0`，修复 `grant_rt` 与 `PrivateDesktop` 后 AppContainer `probe_ok=true`、`sec_blocked=true`、`net_err=10013` 全通）与已发布 `yoao-plugin-sdk`（`v0.1.0-rc.20261227`，46 passed / 4 skipped + `test_fetch_python_artifacts.py` 7/7）全通过。                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D2a / K2a                   | **真实 API 与偏好重启通过**                                    | 预迁移库上三次启动，同一用户、重放拒绝、快捷键改绑与停用均通过。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D3a（原生基础设施）         | **原生服务联合启停、普通用户与作业恢复通过**                   | 受限角色与备份还原、RustFS 版本读写、队列断连重投、软硬超时、两次 Worker 强杀后的建任务去重，以及干净标准本地用户 `yoao_std_test` 下 PG16 `initdb`/起停/`pgcrypto`、RustFS 1.1.0 `yoao-host up/down` 与 `yoao-host grants` 均通过。离线可重定位分发待验。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D1d（受控根与目录授权）     | **原生 wheel 与实机直读通过**                                  | NTFS 嵌套读取、替换拒绝、中文长路径、junction、`subst` 盘符变化，以及 `yoao-host grants` 授/迁/撤 + `stage_content` -> `verified_media_input`（零 `/proc/self/fd`、`pyvips` + `ffprobe`、零 S3 原图拷贝）全通过。未实拔物理磁盘。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D2b / D2c / D1b / D1c / D1e | **全链路实机通过（含 RTX 4090 PyTorch CUDA 小训交接）**        | 双锁标注、COCO 导出、[D1e 免 ZIP 冻结复用](#d1cd1dd1e-实机闭环rtx-4090-物理显存交接与免-zip-冻结)通过；[本机 RTX 4090 PyTorch `2.9.1+cu128` 实测](#后续收口复验2026-12-28-v3)通过 CPU（`15.96 -> 5e-08`）与 CUDA（`15.96 -> 5e-08`）训练收敛及 `.pt` 重载，并完成真实 PyTorch 子进程 D1c 单卡抢占排空（`1,007.44 ms`）、独占训练（0 物理重叠）、恢复推理（`2,932.52 ms`，`7.5 == 7.5`）、崩溃跳过 `rev-2` 与外部 PyTorch 进程冲突零误杀。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D3b-1 / D3b-2               | **全栈门禁通过（温热池优化后）**                               | 受管迁移、API、8 组 Worker、Beat、Runner 与 `storage-gateway` 联合启停；[温热进程池 + 25 ms 轮询重测](#后续收口复验2026-12-27-v2)3 组对照空闲降 **`-679.53 MiB`（`-15.4%`）**，`gpu.control` p95 `967.45 -> 969.85 ms`（`1.002×`，按需 p50 `25.09 ms`）、`jobs.recovery` p95 `971.58 -> 1,027.42 ms`（`1.057×`，按需 p50 `36.14 ms`，较 5 s 过期线留出 `4.87×` 中位 / `4.31×` 单轮最差余量，0 错 0 过期），且全量 `native_task_pool.py` / `native_queue_delivery.py` 隔离套件通过。                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D4a-1 / D4a-2 / D4a-3       | **大样本直读、0 掉帧与真实崩溃自重启通过**                     | 真实 Windows 11 交互式会话直启 Electron `35.7.5`：沙箱隔离、`yoao-asset://local`（`200/304/206/416/403`）、[冷缓存真实 `apps/web/dist` 工作台 2,000 万点八叉树（`12,985,763 B`）与 200MP 切片（`76,192 B`）直读](#后续收口复验2026-12-28-v3)（本地测试控制面 + `403` 媒体代理陷阱 + 夹具许可下 API 媒体转发严格 `0 B`、0 报错、非空白实拍；后续审计 `5d48da611` 已移除 `--desktop-asset-fixture`）、`crossOriginIsolated=true`、`SharedArrayBuffer=true`、D3D11 RTX 4090 WebGL2、WebGPU `nvidia / lovelace`、可见窗口 5 秒全 4 路 1080p/4K H.264 & HEVC **`150/150` 帧 0% 掉帧**（`powerEfficient=true`、`ffmpeg -hwaccel d3d11va` 4/4 通过）及真实 2 次 GPU 进程强杀自重启至 SwiftShader 通过。                                                                                                                                                                                                                               |
| D4b（远端计算）             | **跨机闭环通过（含真实 OCI 标签提取与资产准备）**              | [Windows -> Linux RTX 4060 跨机实测](#d4b-windows-x64---linux-rtx-4060-跨机实机验收)与[真实 `inspect_remote_plugin_image` + `run_remote_prepare_assets`](#后续收口复验2026-12-28-v3)通过：Paramiko 指纹探测与篡改拦截、本地临时 OCI 镜像（嵌入真实 `rapidocr/manifest.json`）标签提取与合成 `cp` 空目录一次性安全容器准备资产（`1,440.64 ms`，shell 拒绝与状态清理）、`98,304 B -> 0 B` 缓存复用、`dell` RTX 4060 CUDA 训练收敛、纯函数唤醒对账与 SFTP 权重回传 SHA-256 校验（非物理休眠与真实 GHCR 权重拉取）。                                                                                                                                                                                                                                                                                                                                                                                                               |
| D4c（打包、安装与卸载保护） | **Run `52315560963` 未经修改 CI 制品全链路实机通过（未签名）** | [Run `52267548792` 验收与检出缺陷](#run-52267548792-windows-ci-制品实机验收与检出缺陷2026-12-28)完成打包版 K5/K6 全项并暴露整包自启/卸载问题；提交 `81795167f` 与 `a018e2d3c` 修复全部根因并在 [Run `52315560963` 复验](#run-52315560963-缺陷修复与零外部服务整包复验2026-12-28)中对未经修改制品三阶段全绿：离线精简 `PATH` 通过 `initdb`（`PG_VERSION=16`）与 `python -IB` + `YOAO_LIBVIPS_DIR`（`app.main`/`celery_app`/`yoao_native`/`pyvips 8.19.0`）；标准用户 `yoao_std_fix`（Medium IL `8192`）免 UAC NSIS 安装（`40.7 s`）、自动写入 `S-1-9-1498366287-1` ACL、默认 `userData` 对齐 `%LOCALAPPDATA%\YOAO Personal` 且 `Uninstall.exe /S`（`8.8 s`）零挂起卸载并完整保留用户数据与中文原图；Session 2 零外部服务冷启动（`58.1 s`）与热重启（`31.2 s`）均拉起全部 **14/14 受管服务（`alive_owned`）**、自动无密登录、建项与重启回读及真实 Win32 `Ctrl+Q` 零残留退出。仅余外部 Authenticode 签名证书与物理休眠/拔盘边界。 |

## 三端同基线复验（`89535f254` + 候选补丁）

通过 SSH 直连 Windows，使用现有开发账户。SSH 令牌为高完整性 `12288`；以下结果不能代替无管理员权限的干净账户验收。Worker 初次导入缺 `TrackEval`，用 Git 同步到仓库锁定的 `8335d7a84` 后，真实应用可加载默认任务模块。

### D1a-1：私有目录和刷盘

- 在当前 SSH 账户上，新文件的默认所有者是管理员组而不是用户 SID。旧扩展接受了给 `BUILTIN\Users` 读权限的对照目录；`fsync_path` 对新写入文件返回 Win32 5，另以 `r+b` 打开后执行 `os.fsync` 成功。
- [原生文件原语](../../../../native/crates/yoao-os/src/fs/windows.rs)用句柄检查实际所有者和 DACL，拒绝重解析点、非本用户所有者和额外授权。私有目录和原子写文件显式设置当前用户为所有者。Windows 刷盘用可写句柄。
- 从[安装后的 wheel](d3a-runtime-matrix.md#私有文件与安装后复验)验证目录和文件所有者等于当前用户，DACL 受保护。`icacls` 给私有文件或目录新增用户组只读授权后均被拒绝，文件占用前后替换和刷盘通过。
- 初验：会话 0 的 SSH 令牌没有关联的 UAC 筛选令牌（Win32 1312）。临时受限进程在挂起时为中完整性 `8192`、未提升、管理员组仅拒绝；恢复后 Python 和系统 `cmd` 均在执行探针前以 `0xC0000142` 退出。改用下述独立窗口站和桌面后，真实子进程可以启动。

### 内置角色隔离

- [Windows 角色启动器](../../../../native/crates/yoao-os/src/windows_role.rs)使用受限令牌、角色 SID、独立窗口站和桌面，在运行前验证完整性、提升状态、角色与 Job 归属。仅授权本角色工作目录、输入和必需句柄。实际使用的原生 wheel 为 `267972` 字节，SHA-256 `583e1787a73167de18e519c03cc737d5a268e1107b987a0049bcc21c4a904559`。
- `cargo test --offline -p yoao-os --test windows_role` 检查真实子孙进程。另在安装环境中用合成 SSH、Docker、主密钥及兄弟角色凭据做拒绝对照，验证通知密钥、GPU 签名和任务管道可用。替换为兄弟角色凭据时拒绝；强杀启动器后 5 份临时输入全部消失。未读用户真实私钥。
- [常驻分组投递](d3a-runtime-matrix.md#常驻分组投递)使用含中文与空格的程序、数据路径。直接使用 asyncpg 的恢复任务与 SQLAlchemy 路径均成功。Runner 只报告 HTTP 通道，不声明 Docker、uv 或构建根。API 直接记录审计，数据库查到实际心跳；验收未关闭审计或放宽任务超时。
- 该结果限内置服务。未验证普通账户安装、陌生插件的网络限制，也不以 Job 归属替代插件隔离。

### D1a-2：受管服务与进程树

- **原始失败**：`up`、`wake` 返回后服务树已退出。反过来，系统拒绝加入 Job 时，旧宿主报错但服务仍写出两个标记，800 ms 后还有 1 个活动进程。
- **原生复验**：在 MSVC 环境按锁文件离线构建，`yoao-host.exe` 的 release SHA-256 为 `342b50e7fc9b462c963aafa2c7c3ec73f5dfdfbfcdbcbcb5164cef2d215aedd6`。4 项命令行生命周期测试、2 项适用的监督器测试通过。宿主输出管道及时关闭，服务日志仍可读；按需重复唤醒复用原进程，错误槽或代次不能停服。初始化超时释放端口；强杀服务根进程后，孙进程的内核句柄收到退出信号，原端口可重新绑定。
- **嵌套拒绝**：本机实测可加入 100 层，第 101 层拒绝，错误码 50。对照程序能写出即时和延迟标记。修复后宿主返回 1，外层 Job 记录到宿主和服务共 2 个进程，退出时和 800 ms 后活动数均为 0；无标记、无成功回执。层数仅为本机触发失败的方法。
- **跨代实测**：独立 Python 孙进程持续写文件并监听随机端口。主动停机和终止受监视父进程分别在第 11、12 次写入后停止，端口释放。旧监视器未停止新一代任务，无关进程存活。对照任务完成 80 次写入，原任务没有追加写入。该结果只证明受管服务树退出，不证明 Celery 线程池能取消单个任务或正确提交数据库终态。
- `test_celery_app.py` 的 22 项通过，2 项 POSIX 信号专项跳过。未更换 Windows 执行池或启用同步执行。

### D1d：先复现，再验证修复

- **失败**：旧版 `yoao_native` 以 [`FileIndex`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_both_dir_info) 当作文件 ID。NTFS 枚举返回 `[卷号, 0]`，带该身份重开未变化的子目录即报 `directory_identity_changed`。新用例在旧实现下失败，其余 6 项通过、1 项跳过。
- **修复**：改用 `FileIdBothDirectoryInfo` 的 `FileId` 与重开时的句柄身份比较，不跳过任何身份检查。API 测试使用实际扫描清单作预期：Windows 的 Python `stat()` 与原生句柄卷号和模式位表示不同，不能互换。保留大小、身份、时间戳和模式检查，以及同名等长文件和目录替换的拒绝用例。
- **复验**：`apps\api\.venv\Scripts\python.exe scripts\verify_native_filesystem.py`，CPython `3.12.16` 从独立环境的 `site-packages` 加载。原生 `cp312-win_amd64` wheel SHA-256 `774ca70baeda89dbdc0a410bdd695d348a462c0b7751a0ebcf1f75a53101a218`；读取包 SHA-256 `12c11b267d9a27e10c163dd7ce87d5dce7225bbabee3fcb5c653897d289e460d`。`dumpbin /DEPENDENTS` 包含 `python312.dll`、`VCRUNTIME140.dll` 和系统 DLL。共享读取测试 7 项通过，跳过 1 项 macOS 专项；Rust `safe_root::tests` 3 项、API `test_filesystem_storage.py` 5 项通过。`LongPathsEnabled=0`，含中文长路径和 junction。
- **盘符变化**：`subst` 把空闲盘符指向临时目录，撤销后授权暂停为 `paused_offline`，扫描返回 `root_unavailable` 而非空清单；同盘符换成另一份同名目录返回 `root_identity_changed`。把原目录映射到另一个盘符后，旧授权仍离线；显式重定位使修订号从 1 增至 2，旧请求返回 `root_revision_changed`，新请求读回原字节。已撤销测试映射。
- **独立检查**：`cargo clippy -p yoao-os --all-targets --no-deps -- -D warnings` 未通过。`env.rs` 与 `safe_root.rs` 未改动的既有代码触发 7 条警告（布尔分支、分块、向上取整、嵌套判断、排序及测试克隆）。下文历史 `yoao-host` 检查不是此检查。

### D3a / D3b-1：数据库与队列

- [监督器联合启停](d3a-runtime-matrix.md#监督器联合启停)：提升权限账户创建的 `infra` 默认归管理员组，导致 PostgreSQL 降权后的 `initdb` 无权创建目录。监督器改为在工作区锁内创建用户私有目录，未额外授权管理员组或其他用户。直接启动 `postgres.exe` 时服务端拒绝管理员令牌；改由配套的 `pg_ctl.exe` 启动受限进程。控制进程验证自身与实际 postmaster 同属本次 Job，正常退出使用快速关机并检查磁盘状态。

- [PostgreSQL 独立集群恢复](d3a-runtime-matrix.md#postgresql-独立集群恢复)通过。两次核验均使用真实受限登录，不以 Windows 账户权限代表数据库权限。
- [监督器托管队列](d3a-runtime-matrix.md#监督器托管队列)使用 `GarnetServer.exe`，取件和重投 4 项通过。Celery、订阅与建任务崩溃恢复合计 27 项通过，跳过 2 项 POSIX 信号测试。改为按任务加载模块后，另用新集群运行信号、双窗口、原生任务控制与两次强杀重投，23 项通过。

- 强杀托管 PostgreSQL 控制进程后，实际 postmaster 随同一 Job 退出。重新执行宿主启动，原有已提交的行仍可读取。正常退出后检查数据库状态及回环端口，工作区已清理。
- [会话与快捷键](d3a-runtime-matrix.md#会话与快捷键)使用单独完成迁移与授权的库。当时包含迁移的完整计划被 `host_isolation` 拒绝。接入内置角色隔离后，已用受管迁移和常驻分组复验，未以同一用户裸启动代替隔离。

### D3a：原生队列和任务执行分开判定

- **环境**：临时私有 .NET `10.0.16` + Garnet `2.2.15`，仅监听 `127.0.0.1`，随机密码，拒绝匿名 GET。使用 `--aof --aof-commit-freq 0 --aof-commit-wait --recover --fail-on-recovery-error --lua --lua-transaction-mode`。制品与依赖见[三端矩阵](d3a-runtime-matrix.md)。
- **通过项**：`redis-py 7.4.0` 互斥锁、结果 TTL 和发布，Kombu `5.6.2` 重投标记与 ACK 清理通过。强停服务后仅恢复未消费的持久消息，已确认消息未重现。真实 `annotation_worker` 心跳、随机值回读和 Beat 投递带过期时间的 `jobs.recovery` 通过。没有执行该数据库作业。
- **消费者退出**：回调中异常退出，`visibility_timeout=1`。单次 `drain_events(timeout=6)` 超时；改用 250 ms 轮询，短于 1 秒的 `BRPOP` 超时，观察到自动重投。这不是修复，也不证明 Worker 一定恢复。
- **拒绝线程池**：`--pool=threads --concurrency=1` 执行只写起止标记的 4 秒探针。启动后 `revoke(terminate=True)` 报 `TaskPool does not implement kill_job`。客户端先看到 `REVOKED`，随后落盘完成标记，重新查询后端为 `SUCCESS`。另一个 `time_limit=1` 的任务同样写出完成标记并返回 `SUCCESS`。未证明进程级内存上限。
- **原始失败对照**：Kombu 默认 Redis 传输下强杀 Worker 树，原任务为 `STARTED`，`unacked` 与索引均为 1。立即发布的新消息在重启后仍为 `PENDING`，首次等候 32 秒超时。新 Worker 就绪后再发的任务正常返回，前一条仍未交付。
- **独立于 Celery 的复现**：只用 `redis-py`，每组独立键。确认消费者 PID，发起 `BRPOP key 1`，约 150 ms 后终止该进程并等它退出，立即由另一连接 `LPUSH` 唯一值。返回 1，但 `LLEN` 为 0，1.2 秒后 `RPOP` 未取回该值。对照：存活消费者能收到；正常等待超时后发布、或强杀后等 1.3 秒再发布，均可取回。两轮观察一致。不能靠延迟发布或改成同步执行绕过。

### D3a：断连窗口与原子取件

- **范围**：`win` 直连，使用上面的 Garnet、私有 .NET 和 AOF 参数。仅 `win32`、`personal`、`desktop` 且使用 `redis://` 时，由 [Celery 应用](../../../../apps/api/app/workers/celery_app.py)选择[桌面传输](../../../../apps/api/app/workers/windows_queue.py)，后者 SHA-256 为 `79418d101687b3e3957966fa49310cc6c146166c0050af5af06e98b667305e78`。要求 Garnet 启用 `--lua --lua-transaction-mode`，不能混用仍发出 `BRPOP` 的旧消费者。
- **取件**：发布方仍写原队列。消费者按优先级、轮转顺序非阻塞取件，空闲轮询间隔 100 ms。对需要确认的消息，服务端在同一事务脚本内先登记未确认内容和可见性时间，再从队列移除。每次领取分配新标识，超时重试不能覆盖已登记的消息。传输保留原始 JSON，避开实测会改变空值、空数组和大整数的 Lua `cjson` 重编码。
- **整进程强退**：独立进程池中一项延迟确认任务正在写入。强杀 Worker `14028` 并等待退出，立即向原队列提交 `celery.accumulate`。旧任务未确认数为 1，新消息待取数为 1，任务子进程 `24076` 退出且端口释放。新 Worker `4008` 启动后，两项结果均为 `SUCCESS`，返回值与各自输入匹配，队列和未确认计数归零。该探针把可见性超时设为 30 秒，不代表默认恢复时间。
- **断开响应**：独立 TCP 转发器在服务端取件完成、客户端收到内容之前截断响应。直接断开和超时重试两组均从未确认记录恢复原消息；重试组第二条消息仍可独立领取。确认后无残留。
- **竞争与迟到确认**：3 个消费者竞争 24 条不同消息，初次领取无重复或遗漏。12 条超时重投后，原消费者的迟到确认未移除新记录。另以两个恢复者竞争 6 条记录，收到 6 个不同 ID。消息体和嵌套头保留，确认后待取队列和未确认索引均为空。
- **回归**：按[三端方法](d3a-runtime-matrix.md#消费者断连与队列恢复)运行 `tests/native_queue_delivery.py`、`tests/test_celery_app.py` 和 `tests/native_task_pool.py`，28 项通过，2 项 POSIX 信号用例跳过。覆盖两个任务通道与控制消息同时积压时均能推进。该结论是需要确认的消息可重投，不保证业务只执行一次。

### D3a：独立进程池专项

- [三端专项](d3a-runtime-matrix.md#单任务控制与数据库终态)在 `win` 通过 43 项，跳过 2 项 POSIX Beat 信号用例。临时 Garnet 仅用作在线传输。该轮使用非超级用户数据库所有者，但 Windows 登录令牌仍为高完整性。
- 仅在个人桌面显式使用 `CELERY_CUSTOM_WORKER_POOL=app.workers.windows_pool:TaskPool`、`--pool=custom --concurrency=2 --max-memory-per-child=1048576`。每个任务使用独立 `spawn` 进程，加入 Job Object 后才能加载任务并接收输入。此处限额是整棵任务树的提交内存上限，不是 `prefork` 的任务后 RSS 回收阈值。
- 初测完整任务注册超过默认 4 秒。改为独立的 30 秒启动窗口，硬超时从投递任务输入开始计。OpenBLAS 默认线程预留内存又在初始化时触发上限，候选子进程在未指定线程数时设为 1。保留 1 GiB 上限，初始化成功后再申请 1 GiB 得到 `MemoryError`。
- 对每组任务和子进程在操作前打开进程句柄。取消 `24268 / 6364`、硬超时 `13912 / 10520`、强杀任务进程 `23524 / 22204` 后，两只句柄均确认退出。对照任务 `10092` 正常完成。重启后新任务成功，原作业终态未变。此轮为接入软超时前的基线。

### D3a：软超时

- **范围**：沿用上述显式 `custom` 启动方式和[三端复验方法](d3a-runtime-matrix.md#任务软超时)。[独立进程池](../../../../apps/api/app/workers/windows_pool.py)仅在执行任务体时启用一次性计时器。子进程用本进程的 `SIGINT` 唤醒 Python 主线程，抛出 `SoftTimeLimitExceeded`，不向控制台进程组发信号。父进程独立执行原定硬期限。
- **真实数据库等待**：在独立测试库的事务中锁住 `public.users`，向指定 Worker 提交 `app.workers.storage_probe.probe_location`，不覆盖任务声明的 4 秒软期限和 5 秒硬期限。`pg_locks` 观察到等待中的 `AccessShareLock`。任务返回 `FAILURE / SoftTimeLimitExceeded`，释放阻塞锁前已无等锁读者。解锁后，同一 Worker 再次执行探测，对不存在的测试账号正常返回 `access_revoked`。
- **清理与回收**：软超时向上传播时，任务进程 `22680` 和子进程 `17864` 退出。捕获后继续休眠的 `12916 / 23328` 在 4 秒硬期限退出。阻塞于 Windows `Sleep` 的 `11512 / 13656` 无法及时执行 Python 处理器，在 3 秒硬期限退出。逐组检查进程句柄、监听端口和后续写入。并发对照 `10784` 正常完成，未确认计数归零。
- **边界**：软硬期限同为 2 秒，或硬期限 1 秒、软期限 3 秒时，均以 `TimeLimitExceeded` 结束。另用独立 Celery 任务跟踪器验证非计时器触发的 `SIGINT` 不会被误判，慢速 `after_return` 不受打断。60 次临近截止时间的执行覆盖正常返回和捕获异常返回，未见重复软超时通知。

### D1a-3：系统能力与实际入口

- 零 capability 临时 AppContainer，低完整性 `4096`，包 SID 匹配。显式授权后能读输入，不能写输入或读邻接文件；未继承父进程测试标记。子进程仍为提升令牌，管理员组仍启用。IPv4 回环未接通，返回 `10060` 超时而不是预期的 `10013` 拒绝；宿主前后对照均接通。不能据此宣布网络隔离通过。已删除临时 profile 和测试目录。
- 真实格式适配器在没有可用后端时，官方与第三方导入、导出均返回 `503 format_adapter_isolation_unavailable`，审计未见子进程启动。当前没有可选的 Windows AppContainer 后端。Job 只负责进程生命周期，不提供插件权限隔离。

### D1a-3：部署、训练和推理入口

- [私有队列与远端路径](d3a-runtime-matrix.md#私有队列与远端路径)：推理和训练通道第一次创建队列时即应用私有 ACL。可读取用户自己的状态文件，额外授权后拒绝继续。远端 Linux 使用正斜杠；本机 uv 环境执行 `Scripts\python.exe`，损坏的升级锁不覆盖旧环境。
- [离线环境与候选依赖](d3a-runtime-matrix.md#离线环境与候选依赖)：已发布 Plugin-SDK 顶层导入 `fcntl` 阻止读取运行时证据。独立候选包使用原生文件锁与写穿重命名；NTFS 上共享权重可读、不能原位改写，删除一个版本的链接不影响另一个版本。受管模型 8 项通过，不代表外部仓库已发布。

### D3a：RustFS 原生读写与恢复

- `rustfs.exe` 1.1.0，`x86_64-pc-windows-msvc`，699393536 字节，SHA-256 `87cd4f56c01c9ba8352f68f24dc1569e193666ab11edb98fc46c09654d8d9bc7`。PE 含 VC++ 和 UCRT 依赖，无内嵌 Authenticode 签名。来源压缩包、依赖分发和许可声明未放行。
- 两个独立临时卷，禁用控制台，核实仅监听分配的回环端口。用 `boto3` 和真实 `SourceStorage` 验证精确版本、覆盖后旧版本、预签名、签名字段被改时拒绝、Range `206/416`、条件写冲突 `412`、分片完成和中止。六类保存目标探测均通过。`apps/storage-gateway/tests/test_storage.py` 的 9 项测试另计。
- 强杀进程后重启同卷，新旧版本与分片完成对象的字节、版本和生命周期配置正常。到期规则只影响指定前缀，版本桶出现删除标记且历史版本可读；孤立删除标记被清除。非当前版本到期与未完成分片自动回收只验配置，未等满一天。删除测试版本、桶和临时卷，确认进程和端口回收。

### D3a：媒体和分析库

Gyan `9.1-full_build` 的 `ffmpeg` / `ffprobe` SHA-256 分别为 `d412d9e0370b8555f4a706442108761c11d9c874ab2881f35b27e653fd1c607e`、`c7732950f4a99f15e42e076a5490d5e0a2874c0648ee4ab95336cd378c03f86f`。含 GPL 组件。中文空格路径下编码并探测 5 帧 H.264，解码抽帧后用 `libvips` 转换 ICC 并无损写 WebP，核对尺寸与像素。`pycocotools` 的 RLE 回读、面积 64、IoU 1 和 DuckDB 持久化只读重开均通过。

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

1. **外部发布前置**：三端正式包需完成 Authenticode 签名、LGPL FFmpeg / CC0 ICC 与可重定位依赖打包；上游 `YOAO-Labs/Plugin-SDK` 已发布 Windows 兼容预发布版 `v0.1.0-rc.20261227`（已关闭 `fcntl` 阻断），正式发版前按需提升为正式 tag 并推送 `YOAO-Plugins` 同步 PR。
2. **物理硬件边界**：物理 USB 拔盘（已用 `subst` 模拟盘符变更）与物理合盖休眠（已用纯函数唤醒对账模拟）尚未在物理硬件上单独录制；干净普通用户验收在临时授予并回收 `SeBatchLogonRight` 的受限批处理任务会话中完成，未另行交互式登录普通用户桌面运行 Electron GUI。

## 后续三端同步收口实机记录（D1a-3 / D3b-2 / D1c / D1d / D1e / D4a-3 / D4b）

### D1a-3：Windows AppContainer 格式适配器沙箱实机闭环

- **实现**：新增 `native/crates/yoao-os/src/windows_appcontainer.rs` 与集成测试 `native/crates/yoao-os/tests/windows_appcontainer.rs`，经 `yoao-native-py` 暴露至 `apps/api/app/services/mask_formats/_win_appcontainer_launcher.py` 与 `stdio_runner.py`，同步 `openapi.snapshot.json`（`official_windows_appcontainer` / `third_party_windows_appcontainer`）、`apps/web/src/api/generated/types.gen.ts` 与 `FormatAdapterInstallModal.tsx`。
- **根因修复**：
  - `CreateProcessAsUserW` + `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` 在未提供含 `LOCALAPPDATA`/`USERPROFILE` 且按大小写不敏感排序的 Unicode 环境变量块时返回 `ERROR_ENVVAR_NOT_FOUND (203)`；修复为注入指向沙箱私有可写目录的排序环境块，零宿主路径泄漏。
  - 修复 `stdio_runner.py` 清理含只读权限文件目录时的 `_rmtree_force` 与 `apps/api/tests/conftest.py` 沙箱测试签名。
- **实机验证**：
  - `cargo clippy --locked --offline --manifest-path native/Cargo.toml --workspace --exclude yoao-native-py --all-targets -- -D warnings`：**0 warnings**。
  - `cargo test --locked --offline --manifest-path native/Cargo.toml --workspace --exclude yoao-native-py -- --test-threads=1`：**22/22 passed**（含 `tests/windows_appcontainer.rs` 2/2 实证：恢复线程前 `IsProcessInJob=true`、`TokenIsAppContainer=1`、`TokenElevation=0`、低完整性 `S-1-16-4096`、`Administrators` 为 `DENY_ONLY`、独立低完整性 WindowStation/Desktop、只读/私密文件 `PermissionError`、外网 TCP 立即 `WSAEACCES 10013`、回环 TCP/UDP 与宿主入向 AppContainer TCP 均被 Windows WFP 拦截且 0 命中、超时 Job 强杀）。
  - 离线编译安装新 `yoao_native` wheel 后，`pytest -q tests/test_format_adapter_stdio.py -k "not test_api_official_labelme"`：**9/9 passed**；SDK OpenAPI/Web 契约测试 **16/16 passed**。

### D3b-2：全栈实机对照（`--compact` vs `--compact --on-demand`）

- **实机暴露并修复的 4 项 Windows 生产缺陷**：
  1. `apps/media/src/yoao_media_images_runtime/worker.py`（`_read_regular_file`）：`stream.read(limit + 1)` 在 `limit=8 GiB` 时于 Windows 1 GiB Job Object 内预分配 8 GiB 触发 `MemoryError`；改为 1 MiB 分块读取并新增三端回归单测 `test_read_regular_file_handles_multi_gigabyte_limit_without_huge_prealloc`。
  2. `apps/api/app/workers/image_pyramid.py` 与 `apps/api/app/services/assets_images.py`：补齐 Windows 系统 `sRGB Color Space Profile.icm` 路径并将 `image_executor()` 接入 `_resolve_srgb_profile()`。
  3. `apps/storage-gateway/src/yoao_storage_gateway_runtime/config.py`：改用 `os_primitives.read_private_bytes()` 兼容 Windows `FILE_FLAG_DELETE_ON_CLOSE` 角色凭据。
  4. `scripts/ops/yoao_host.py` 与 `apps/media/src/yoao_media_images_runtime/{worker,original_storage,ordinary_original}.py`：启用 Windows 桌面 `storage-gateway`，使用匿名管道替代 Windows 受限角色下 `WinError 5` 的 asyncio 命名管道并修复临时目录 DACL 继承。
- **3 组交替配对全栈实测**（真实 PG16 + RustFS 1.1.0 + Garnet + `storage-gateway` Native Pyramids + API + 8 组 Worker + Beat + Runner + 4096×4096 PNG 上传 + 真实 COCO ZIP + 768 B WebP 瓦片 + 总计 600 次重载探测〔每模式 300 次，每队列每轮 50 次〕+ 空闲排空 + 对账重唤醒）：

| 指标                                    | `--compact`（常驻） |                                                                        `--compact --on-demand` | 对比 / 门禁                                                       |
| --------------------------------------- | ------------------: | ---------------------------------------------------------------------------------------------: | ----------------------------------------------------------------- |
| 冷启动耗时                              |              56.6 s |                                                                                         54.4 s | -2.2 s                                                            |
| 稳定空闲进程数                          |                  39 |                                                                                             33 | -6（`export`、`image-pyramid` 休眠）                              |
| 稳定空闲 RSS                            |        4,439.95 MiB |                                                                                   3,727.32 MiB | **-712.63 MiB（-16.1%）— 通过**                                   |
| 峰值 RSS                                |        4,721.42 MiB |                                                                                   4,602.42 MiB | -119.00 MiB                                                       |
| `gpu.control` 重载 p95                  |         4,541.75 ms |                                                                                    3,910.38 ms | **`0.861× <= 1.10×`（通过比值；绝对值偏高）**                     |
| `jobs.recovery` 重载 p95                |         2,904.24 ms |                                                                                    2,971.61 ms | **`1.023× <= 1.10×`（0 过期；单次最高 3,067 ms，贴近 5 s 上限）** |
| 探测错误 / 空闲排空 / 重唤醒 / 逆序退出 |  0 错 / — / — / 3/3 | 0 错 / 3/3（排空后 4,067 MiB）/ 3/3（对账重唤醒 17.81 s，首导出 23.91 s，首瓦片 26.44 s）/ 3/3 | **比值与稳定性通过；生产启用前需压低 Windows 绝对延迟**           |

### D1c / D1d / D1e 实机闭环（RTX 4090 物理显存交接与免 ZIP 冻结）

- **修复的 4 项 Windows 训练执行器缺陷**：`apps/training-executor/training_executor/files.py`（`sync_directory` 去除 `os.O_DIRECTORY`）、`apps/training-executor/training_executor/worker.py`（`control_url` 在 Windows 改用 `os_primitives.read_private_bytes` 强制校验所有者与私有 DACL）、`apps/training-executor/training_executor/process_identity.py`（守护 `os.getpgid`/`SIGKILL`）、`apps/api/app/services/training_dataset_local_view.py` 与 `apps/training-executor/training_executor/local_dataset_view.py`（`_sync_dir` 改用 `yoao_native.fsync_path`）。`test_slot_state_isolation.py`、`test_local_dataset_view.py`、`test_device_detection.py` **14/14 passed**；`test_gpu_training_handoff.py`（API + Inference）**10/10 passed**。
- **D1d + D1e 实机验证**：`yoao-host.exe grants` 授中文目录（`rev=1`）-> `yoao_filesystem_read.stage_content` -> `verified_media_input`（`proc_self_fd_used=false`、`pyvips [256, 128]`、`ffprobe ok`、S3 原图拷贝 `0 B`）-> `relocate`（`rev=2`）-> `revoke`；`build_local_frozen_view` 首次 `dedup_copy=3 (471 B)`、二次 `reused_immutable=3 (0 B)`，改写与删除原图后执行器连续 2 次加载（含中断恢复）全程 `zip_builds=0 / zip_downloads=0 / zip_extracts=0`。
- **D1c 物理 RTX 4090 单卡交接探针实测**（裸 `nvcuda.dll` `cuMemAlloc` 进程 + `taskkill` + `nvidia-smi` + `GPUTrainingHandoffCoordinator` + `JsonFileHandoffStateStore`；验证物理显存独占、排空与状态机，不代替真实 PyTorch 权重冷恢复耗时）：
  - 正常交接：基线显存 `1,179 MiB` -> 受管推理探针（`PID 23072`）占显存至 `1,771 MiB` -> 抢占排空 **`326.45 ms`**（`nvidia-smi` 进程归零，显存回落 `1,179 MiB`）-> 训练期间新推理被 `gpu_training_preempted` 拦截 -> 独占 CUDA 训练探针（`PID 23568`，显存 `2,027 MiB`，**0 次物理重叠**）-> 证实退出后 **`1,355.14 ms`** 恢复受管推理探针（`PID 8732`，显存 `1,771 MiB`）。
  - 崩溃跳过升级：强杀训练进程且期间实例升级 `rev-2`，恢复证实退出后 `restored=[] / skipped={"backend-1": "upgraded"}`。
  - 外部冲突零误杀：未受管外部 CUDA 进程（`PID 15728`）在卡时返回 `external_conflict`，外部进程存活（`miskills=0`）。

### D4a-3 交互式会话 RTX 4090 视频硬解与保守回退实测

在 Windows 11 交互式桌面会话直启 Electron `35.7.5`（`@yoao/desktop` 5 文件 **35/35 passed**）：

- **硬件模式**（`d3d11-mediafoundation`，`crossOriginIsolated=true`、`SharedArrayBuffer=true`、`video_decode=enabled`、`webgl2=enabled`、`webgpu=enabled`）：WebGL2 命中 `ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 (0x00002684) Direct3D11 vs_5_0 ps_5_0, D3D11)` 且 `contextLossRecovered=true`；WebGPU 命中 `nvidia / lovelace`；4 路 36 帧/1.2 s 短片全部通过 `ffmpeg -hwaccel d3d11va` 与浏览器硬件解码（`powerEfficient=true, ok=true`；注：因短片 `callbackFrames` 为 1–2，下方 p95 为极小样本且 4K/HEVC 冷启掉帧偏高，后续需长片复测）：
  - `1080p_h264`：36/0 掉帧（`callbackFrames=2`），呈现延迟 p95 `6.81 ms`，增强 p95 `0.44 ms`
  - `4k_h264`：36/23 掉帧（63.9%，`callbackFrames=1`），呈现延迟 p95 `6.64 ms`，增强 p95 `0.11 ms`
  - `1080p_hevc`：36/17 掉帧（47.2%，`callbackFrames=1`），呈现延迟 p95 `6.27 ms`，增强 p95 `0.53 ms`
  - `4k_hevc`：36/11 掉帧（30.6%，`callbackFrames=1`），呈现延迟 p95 `6.43 ms`，增强 p95 `0.10 ms`
- **保守回退验证**：通过预写 `graphics-profile.json`（`mode="conservative", consecutiveCrashes=2`；未实注 2 次真实 GPU 崩溃事件）启动 Electron，验证保守开关（`--disable-gpu-compositing --disable-accelerated-video-decode --use-angle=swiftshader`）生效：`video_decode=disabled_software`、`SwiftShader driver`、`contextLossRecovered=true`、软解 H.264 正常（`1080p_h264` 0 掉帧，`4k_h264` 33/36 掉帧）、HEVC 诚实返回 `media_err_4`，无黑屏循环。

### D4b：Windows x64 -> Linux RTX 4060 跨机实机验收

通过生产 `paramiko` 模块（`remote_compute_nodes.py` + `plugin_ssh_deployer.py` + `remote_sleep_recovery.py`）从 `DESKTOP-6FD20R2` 直连 `dell`（`100.67.96.60`，`GPU-58863733-f399-e302-3980-de3a0ead6df1` RTX 4060）：

- 真实 `probe_ssh_host_fingerprint` 返回 `ssh-ed25519` `SHA256:qqfdOdDh1D9X5E1cFreaK4GMhvvzmL+7G/wUkAP3Mi0`，`_StrictFingerprintPolicy` 拦截伪造指纹（`mismatch_blocked=true`）；`probe_remote_platform` 与 `probe_remote_training_gpus` 实测命中 `linux/x86_64` 与 RTX 4060 UUID。
- 跨机合成探针验证：空目录写入资产清单探针；`98,304 B` 冻结数据占位块首次 SFTP 传输、二次命中远端缓存 **`0 B`**；`dell` RTX 4060 离线 `torch 2.10.0+cu128` 运行合成 `Linear(1,1)`（`y=3x+1.5`）收敛（`init_loss 7.164199 -> final_loss 0.0`）；纯函数 `reconcile_wake_attempt` 对账返回 `resume_artifact_transfer`（`auto_restart_training=false, dataset_retransfer_bytes=0, stale_action=ignored_stale_attempt, offline_blocks_local_annotation=false`）；SFTP 拉回 `231 B` 权重 JSON 至 Windows 核对 SHA-256 一致且代入计算 `w*2+b = 7.5 == 7.5`（非物理笔记本休眠与完整训练器镜像），临时密钥与目录全部清理。

## 后续收口复验（2026-12-27 v2）

### 1. 已发布 `yoao-plugin-sdk` 锁定包实装与 Windows 路径修复

- 上游 `YOAO-Labs/Plugin-SDK` 发布 `v0.1.0-rc.20261227`（对齐平台 `mps` 契约且无顶层 `fcntl` 导入；`manifest.json` SHA-256 `9b977a5b528a03489336bd5d41da0f572315b62030da06c32886a4daa91c3d51`，`yoao_plugin_sdk-0.1.0-py3-none-any.whl` SHA-256 `f39e659de7aa3ba3d29f0f97228e701cf3ed27a4909532eec41c7310e37d14bc`）。同步更新 `scripts/ci/fetch-python-artifacts.py`、`packages/requirements-plugin-runtime.txt` 与 `packages/python-sdk/uv.lock`（四份 Python 项目 `uv lock --check --offline` 全通过），并修复 `fetch-python-artifacts.py` 在 Windows 下将 `C:\...` 盘符误判为 URL scheme `"c"` 的缺陷。
- 在 `win` 离线重装精确 SHA-256 对应 wheel（`uv pip install --offline --no-index --no-deps --no-cache --reinstall`）后实测：`Plugin-SDK` 仓 `test_managed_model_store.py` 全部 8 项（含 NTFS 共享只读权重）+ 本仓 `test_plugin_receipt.py` / `test_plugin_offline_recovery.py` / `test_plugin_uv.py` / `test_plugin_artifact_cache.py` 38 passed / 4 POSIX skipped，合计 **46 passed, 4 skipped（0 failed，零 `fcntl` 错误）**，`test_fetch_python_artifacts.py` **7/7 passed**。

### 2. D3b-2 温热 Job 进程池与 25 ms 轮询优化重测（v2）

- **根因与修复**：上轮 v1 绝对尾延迟 `2.90–4.54 s` 来自 `windows_pool.py` 每任务冷启 `python.exe` + 重导 Celery（约 2.5–3.5 s）与 `windows_queue.py` 100 ms 轮询。在 `windows_job.py` 新增 `active_process_count()`，`windows_pool.py` 改为**仅在严格干净完成且未触发软超时信号时**（`outcome[0] == 0`、`not soft_triggered`、`job.active_process_count() == 1` 无残留孙进程、`tasks_run < 64`、20 s 空闲自动过期）复用 Job Object 隔离子进程，任意取消/软硬超时（含已捕获软超时）/失败/强杀/残留子进程立即 `job.stop()` 销毁整棵 Job 树；`windows_queue.py` 轮询间隔降至 `25 ms`（注：空闲活动消费组 Garnet Lua `EVAL` 轮询频次相应提高 4×，单组最高约 40 次/秒）。
- **隔离不变量复验**：在可丢弃 PG16 + Garnet `2.2.15` 上完整执行 `tests/native_queue_delivery.py`、`tests/test_celery_app.py`、`tests/test_worker_signals.py` 与 `tests/native_task_pool.py`，取消、软硬超时、吞异常、阻塞原生调用、1 GiB Job 内存上限、强杀与重启全部通过（退出码 0）。
- **v2 3 组全栈交替配对实测**（同配置：PG16 + RustFS 1.1.0 + Garnet `2.2.15` + `storage-gateway` + API + 8 组 Worker + Beat + Runner + 4096×4096 PNG + COCO ZIP + 768 B WebP 瓦片 + 共 600 次重载探测）：

| 指标                           | `--compact`（常驻中位数） | `--compact --on-demand`（按需中位数） | 对比 / 门禁（对比 v1 基线）                                                                                                                                       |
| ------------------------------ | ------------------------: | ------------------------------------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 冷启动耗时                     |                   59.97 s |                               52.65 s | -7.32 s                                                                                                                                                           |
| 稳定空闲进程数                 |                        39 |                                    33 | -6（`export`、`image-pyramid` 休眠）                                                                                                                              |
| 稳定空闲 RSS                   |              4,421.28 MiB |                          3,741.75 MiB | **-679.53 MiB（-15.4%）— 通过**                                                                                                                                   |
| 峰值 RSS                       |              5,469.48 MiB |                          4,868.10 MiB | -601.38 MiB（注：较冷启 v1 增加 `+748.06 / +265.68 MiB`，系温槽驻留开销）                                                                                         |
| `gpu.control` 重载 p50 / p95   |  27.91 ms / **967.45 ms** |              25.09 ms / **969.85 ms** | **`1.002× <= 1.10×`（同模式较 v1 `4,541.75 / 3,910.38 ms` 加速 `4.69× / 4.03×`）**                                                                                |
| `jobs.recovery` 重载 p50 / p95 |  35.14 ms / **971.58 ms** |            36.14 ms / **1,027.42 ms** | **`1.057× <= 1.10×`（同模式较 v1 `2,904.24 / 2,971.61 ms` 加速 `2.99× / 2.89×`；中位距 5 s 线 `4.87×` / 单轮最高 `1,160.19 ms` 仍具 `4.31×` 余量）**              |
| 首导出 / 首瓦片 / 对账重唤醒   |     10.24 s / 11.47 s / — |           21.81 s / 22.94 s / 16.27 s | 0 错 / 0 过期 / 3/3 空闲排空（排空后 `4,331.0 MiB`：含 v1 已有约 `340 MiB` 负载后基线增量与 v2 温槽 `+263.98 MiB` 增量，未额外静置 >20 s 复测回落）/ 3/3 逆序退出 |

### 3. D4a-3 可见窗口 5 秒 0 掉帧与真实 2 次 GPU 崩溃自重启实测（v2）

- **根因与修复**：证实上轮短片 30.6–63.9% 掉帧系 `--smoke-check` 创建隐藏窗口触发 Chromium 1 Hz VSync 限帧，且 `getGraphicsProfile` 在 GPU 进程就绪前同步读取 `app.getGPUFeatureStatus()`。在 `apps/desktop/src/main/index.ts` 新增 `--smoke-show-window` 并在读取状态前带 2 秒超时 `await app.getGPUInfo("basic")`（`@yoao/desktop` 5 文件 **35/35 passed**）。
- **交互式会话 RTX 4090 可见窗口 5.0 秒（150 帧）独立 `<video>` + 2D 滤镜探针实测**（合成 `testsrc2` MP4，非完整 `apps/web` 工作台播放器；`d3d11-mediafoundation`、`crossOriginIsolated=true`、`SharedArrayBuffer=true`、WebGL2 `Direct3D11` `contextLossRecovered=true`、WebGPU `nvidia / lovelace`、`video_decode=enabled`、`gpu_compositing=enabled`）：

| 视频流       | 分辨率    | 回调帧 / 总帧 / 掉帧 |   掉帧率 | VSync 呈现余量 p95 | 增强处理 p95 | 硬件解码证据                                                                  |
| ------------ | --------- | -------------------: | -------: | -----------------: | -----------: | ----------------------------------------------------------------------------- |
| `1080p_h264` | 1920×1080 |    150 / 150 / **0** | **0.0%** |            6.87 ms |      1.05 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel d3d11va OK` |
| `4k_h264`    | 3840×2160 |    150 / 150 / **0** | **0.0%** |            6.87 ms |      0.97 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel d3d11va OK` |
| `1080p_hevc` | 1920×1080 |    150 / 150 / **0** | **0.0%** |            6.87 ms |      1.20 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel d3d11va OK` |
| `4k_hevc`    | 3840×2160 |    150 / 150 / **0** | **0.0%** |            6.88 ms |      1.30 ms | `video_decode=enabled` + `powerEfficient=true` + `ffmpeg -hwaccel d3d11va OK` |

- **真实 2 次 GPU 崩溃自动持久化与自重启**（`preseeded=false`，不预写 `graphics-profile.json`；本探针使用桩宿主进程，且第 2 次崩溃按设计立即 `app.relaunch(); app.exit(0)` 快速故障转移，未走 `yoao-host` 完整停机流程）：连续强杀 Chromium GPU 子进程 PID `8720` 与 `14584` -> `GpuProfileStore` 实测依次落盘 `consecutiveCrashes: 1 (hardware)` -> `mode: "conservative" (consecutiveCrashes: 2, lastCrashReason: "killed")` -> 主进程自动 `app.relaunch()` 后以 `SwiftShader driver`（`videoDecode=disabled_software`、`gpuCompositing=disabled_software`、`crossOriginIsolated=true`）稳定渲染且 `no_crash_loop=true`。

### 4. D4b：真实生产 `plugin_ssh_deployer.run_remote_prepare_assets` 空目录跨机实测

- 从 `DESKTOP-6FD20R2` 通过生产 `connect_pinned_ssh` + 严格主机指纹直连 `dell`（`100.67.96.60`），确认 `$HOME/.local/share/yoao/plugins/instances/<inst_id>` 初始不存在（`empty_before=true`）：
  - **拒绝 shell 命令**：传入 `["sh", "-c", "..."]` 被 `run_remote_prepare_assets` 抛出 `SshDeployError` 拦截（`shell_command_rejected=true`）。
  - **一次性安全容器准备资产**（直接传入 `prepare_assets_command`，未覆盖 OCI label 提取与真实模型权重下载）：以固定摘要镜像 `alpine@sha256:5b10f432...`（`image_id=sha256:3cb067ea...`）与非 shell 命令 `["cp", "/etc/alpine-release", "/var/lib/yoao-plugin/prepared.marker"]` 执行真实 `run_remote_prepare_assets`（`--rm --cap-drop ALL --security-opt no-new-privileges:true --user <uid>:<gid>`），耗时 **`1,087.04 ms`**，SFTP 核验写入 `prepared.marker`（`3.23.4`，`7 B`，SHA-256 `add833ba...`）、临时 `.prepare-assets-*` 自动回收（`temp_work_dir_cleaned=true`），随后调用 `remove_remote_instance_state` 清空远端实例目录（`remote_state_cleaned=true`），外层包装脚本 `trap` 同步清除临时 SSH 密钥。

## 后续收口复验（2026-12-28 v3）

### 1. 本机 RTX 4090 真实 PyTorch `2.9.1+cu128` 训练收敛（D1b）与真实 PyTorch 单卡交接（D1c）

- 在临时隔离 venv（结束后彻底删除）安装官方 CUDA 12.8 轮包 `torch==2.9.1+cu128`，在原生 Windows 11 + `NVIDIA GeForce RTX 4090`（`GPU-4e05138e-498e-02f0-c5bf-f1eff5131dca`，驱动 `621.40`）上运行真实 PyTorch 子进程验收（以 `nvidia-smi -q -x` 精确过滤 WDDM 纯计算进程 `type=C`，排除 `dwm.exe`/`explorer.exe` 等 `C+G` 桌面图形进程；合成 `Linear(1,1)` 载荷，非完整插件镜像）：
  - **D1b CPU 训练**：独立子进程 `180` 步 Adam 收敛，loss `15.957588 -> 5e-08`（`143.7 ms`），保存 `.pt`（`1,909 B`，SHA-256 `5e8ceb3e...`）后重载预测 `x=2.0 -> 7.50045`。
  - **D1b RTX 4090 CUDA 训练**：独立子进程 `180` 步 Adam 收敛，loss `15.957588 -> 5e-08`（`283.02 ms`），保存 `.pt`（`1,917 B`，SHA-256 `37e5a7f6...`）后重载预测 `x=2.0 -> 7.50045`。
  - **D1c 真实 PyTorch 单卡抢占、独占训练与条件恢复**（`GPUTrainingHandoffCoordinator` + `JsonFileHandoffStateStore`）：
    - 正常交接：基线显存 `1,192 MiB` -> 受管 PyTorch CUDA 推理子进程（`PID 20324`，显存 `2,108 MiB`，推理 `x=2.0 -> 7.5`）-> 抢占排空 **`1,007.44 ms`** 后显存回落 `1,192 MiB`，训练期间新推理被 `gpu_training_preempted` 拦截 -> 真实 PyTorch CUDA 训练子进程（`PID 3188`，显存 `2,138 MiB`，loss `20.675169 -> 1e-08`，**`physical_overlap_count=0`**）退出回落 `1,192 MiB` -> **`2,932.52 ms`** 自动恢复受管推理子进程（`PID 6256`，显存 `2,108 MiB`，推理 `x=2.0 -> 7.5`）。
    - 崩溃跳过升级：强杀训练子进程且期间实例升级 `rev-2`，恢复证实退出后 `crash_upgrade_skipped={"backend-torch-rtx4090": "upgraded"}`。
    - 外部冲突零误杀：未受管外部 PyTorch CUDA 子进程在卡时返回 `external_conflict`，外部进程存活且可继续推理 `7.5`（`miskills=0`）。

### 2. 干净非管理员标准本地用户（`yoao_std_test`）非 GUI 核心验收与 AppContainer 生产修复及审计加固

- **实机暴露并修复的 2 项真实 Windows 标准用户缺陷与后续审计加固**（在非管理员标准本地用户下首次实测即暴露）：
  1. `native/crates/yoao-os/src/windows_appcontainer.rs`（提交 `f815bb067` + 审计加固 `5d48da611`）：原 `AclGrants::grant` 对 `runtime_dirs` 无条件调用 `SetNamedSecurityInfoW`（要求 `WRITE_DAC`），导致标准用户无法对只读共享/系统安装目录（如 `C:\Program Files\...`）启动 AppContainer（`grant_rt: os error 5`）。初版修复放行已含 `ALL APPLICATION PACKAGES`（`S-1-15-2-1`）授权的只读目录；提交 `5d48da611` 进一步改用 `GetAclInformation`/`GetAce` 按 DACL 顺序遍历原始 ACE，同时核验目录自身非 `INHERIT_ONLY_ACE` 授权与 `(OI)(CI)` 继承授权（兼容 Windows `C:\Program Files` 拆分的 `(RX)` + `(OI)(CI)(IO)(GR,GE)`，拒绝仅 `(OI)(CI)(IO)` 或任何条件/回调 ACE 与匹配 `DENY` ACE），并在 `windows_appcontainer::tests` 中通过真实 `C:\Program Files` 与 `icacls` 回归单测。
  2. `native/crates/yoao-os/src/windows_appcontainer.rs`（提交 `a777f3f80` + 审计加固 `5d48da611`）：原 `PrivateDesktop::new` 无条件调用 `CreateWindowStationW`，标准非管理员用户在 Windows 内核中无权创建 WindowStation（`private_desktop: os error 5`）。提交 `a777f3f80` 先引入三级回退并在 `yoao_std_test` 批处理会话验证通过；提交 `5d48da611` 补齐严格 `GetUserObjectInformationW(UOI_FLAGS)` 门禁，仅在 `(dwFlags & WSF_VISIBLE) == 0`（已确认非交互 WindowStation）且前两级均返回 `PermissionDenied` 时允许第三级 `lpDesktop=NULL`，交互式桌面（`WinSta0`）禁止回退并保持失败关闭；同时在 `AppContainerOutcome.desktop_isolation` 与 `probe_windows_appcontainer` 返回值（`ok:desktop_isolation=<tier>`）暴露实际生效的隔离级别。
- **验证**：三端 `cargo clippy --locked --offline -- -D warnings` 0 警告，`win` 顺序执行 `cargo test --locked --offline --manifest-path native/Cargo.toml -p yoao-os -- --test-threads=1` 全部通过（10 项单元含 `dacl_check_accepts_split_program_files_and_rejects_inherit_only_or_deny` + 2 项 `windows_appcontainer` + 1 项 `windows_role`）。
- **干净标准用户实测**（提交 `a777f3f80` 基线；创建仅隶属 `BUILTIN\Users` 的临时本地账户 `desktop-6fd20r2\yoao_std_test`，临时授予并在 `finally` 撤销 `SeBatchLogonRight` 后以 `/RL LIMITED` 启动非交互批处理任务，结束后彻底删除账户、用户目录与计划任务；未覆盖交互式 Electron GUI、API/Celery/Garnet/storage-gateway 与数据库全量迁移；`runtime_dirs` 模拟 `Program Files` 默认仅授予 `Users` 与 `ALL APPLICATION PACKAGES` `RX`）：
  - **令牌核验**：`has_administrators_sid=false`、`has_medium_integrity_8192=true`、`has_high_integrity_12288=false`、`token_elevation=0`、`is_clean_standard_user=true`。
  - **D1a-1 私有文件系统**：中文空格路径（`中文 私有目录\master.key`）原子写 + `fsync` + 私有读回通过，`icacls` 为 `OWNER RIGHTS:(F)`，额外授予 `BUILTIN\Users:(R)` 后被严格拒收（`wide_acl_rejected=true`）。
  - **D1a-3 AppContainer 沙箱**：`probe_windows_appcontainer` 返回 `(True, "ok")`，真实子进程执行 `run_windows_appcontainer` 返回 `exit_code=0`、`read_ok="hello-standard-user-appcontainer"`、越权读宿主私密文件 `sec_blocked=true`、外网 TCP 连接 `1.1.1.1:80` 返回 **`WSAEACCES (10013)`**。
  - **D3a 原生基础设施与 D1d 授权**：标准用户下 PostgreSQL 16 `initdb` -> `pg_ctl start` -> `CREATE EXTENSION pgcrypto` / `SELECT`（`yoao_std_pg:16`）-> `pg_ctl stop` 全部通过；`yoao-host.exe` 监督 RustFS 1.1.0 `up`（`/health 200`）-> `down` 端口释放通过；`yoao-host grants` 授中文目录（`rev=1`）-> 重定位（`rev=2`）-> 撤销（`revoked`）全通。
  - **D4c 便携包安装与卸载保护**：便携 zip 在标准用户 `%LOCALAPPDATA%` 免 UAC 解压，随包 `yoao-host.exe --help` 退出码 `0`，删除程序目录后中文原图与模型权重 SHA-256 100% 保留。

### 3. D4a-2 / D4a-3 交互式会话冷缓存真实工作台 2,000 万点八叉树与 200MP 切片直读实测

- **实机暴露并修复的 4 项前端/桌面直读接线缺陷与后续审计加固**（提交 `1aac9cee8` + 审计加固 `5d48da611`）：
  1. `apps/web/src/main.tsx`：原生产入口从未调用 `bootstrapDesktopAssetTransport()`，改为在 React 挂载前（带 1.5 s 兜底超时）显式等待桌面资产能力握手完成；提交 `5d48da611` 补齐 HMR 销毁清理。
  2. `apps/web/src/pages/Workbench/stage/clientTileFallback.ts` 与 `apps/web/src/api/desktopAssetBootstrap.ts`：创建 TIFF 回退 Worker 时显式接入 `syncWorkerAssetAuthorization(worker)`；提交 `5d48da611` 补齐异常路径 Worker 终止，以及桌面能力迟到就绪或主体切换后自动向常驻 Worker 重发 `yoao:asset-auth-sync`（`assetTransport.ts` 无条件广播 `desktop_capability_updated`）。
  3. `apps/web/src/api/pointCloudOriginals.ts`：放行桌面受控 `yoao-asset://<host>/tasks/<taskId>/point-cloud/lod` 路径；提交 `5d48da611` 改为严格经 `isVerifiedDesktopAssetUrl` 核验桌面能力、主机名与路径规范化，并强制校验 `source_content_id`/`source_sha256`/`permit` 查询参数且仅接受 `/tasks/<taskId>/point-cloud/lod`。
  4. `apps/web/src/utils/workbenchBootstrap.ts` 与 `apps/web/src/components/routing/WorkbenchOpening.tsx`：修复存在 `manifest.point_cloud_lod_url` 时仍经 Python HTTP `/api/v1/files/tasks/{id}/original` 并发预取完整原始 `.pcd` 的缺陷，新增 `workbenchBootstrap.test.ts` 回归用例；另提交 `1aac9cee8` 曾临时在 `apps/desktop/src/main/index.ts` 新增 `--desktop-asset-fixture` 用于无 `--smoke-check` 大样本工作台测试，提交 `5d48da611` 已彻底移除 `--desktop-asset-fixture` 并将 `--smoke-asset-fixture` 与对应撤权短接严格限定在 `!app.isPackaged && smokeCheck`（Web 相关单测 55/55、Desktop 35/35 全通过）。
- **Windows 11 交互式会话 RTX 4090（`d3d11-mediafoundation`）冷缓存真实 `apps/web/dist` 工作台实测**（注：执行于 `1aac9cee8` 基线；控制面 JSON 由本地测试服务提供、磁盘句柄由测试夹具注入 `DesktopAssetProtocolController`，独立 `--user-data-dir`，对 `/point-cloud/lod`、`/content`、`/original`、`/s3/` 全设 `403` 陷阱）：
  - **2,000 万点八叉树**（`167` 节点、`180,000,000 B` 打包 `aap-pcnode-packed-v1`）：冷启渲染 `2,832.23 ms`，真实 3D 工作台与三视图精修（`canvases=4`）显示 `1,440,000 点(已抽稀自 20,000,000)`，`yoao-asset://` 直读 **`12,985,763 B`（13 次请求，0 拒绝）**，**Python API 转发媒体正文 `0 B`**，实拍截图肉眼核验非空白（`center_unique_color_buckets=154`，`center_non_dominant_pct=38.95%`）。
  - **200MP 图像金字塔**（`20,000 × 10,000`、7 级 512px WebP 瓦片）：冷启加载与缩放 `3,611.82 ms`（`canvases=3`），`POST /image-pyramid/asset-urls` 签发 `15` 条瓦片 URL，`yoao-asset://` 增量直读 **`76,192 B`（7 次请求）**，**Python API 转发媒体正文 `0 B`**，实拍截图肉眼核验拼接清晰非空白（`center_unique_color_buckets=1,077`，`center_non_dominant_pct=85.18%`）。
  - 全程控制面 JSON 仅 `14,743 B`（48 次请求），`api_media_proxy_bytes=0`、`api_media_proxy_paths=[]`、`console_errors=[]`、`page_errors=[]`。

### 4. D4b：真实 OCI 清单标签提取（`inspect_remote_plugin_image`）+ `run_remote_prepare_assets` 跨机实测

- 在 `dell` 构建嵌入真实 `third-party/YOAO-Plugins/plugins/inference/rapidocr/manifest.json`（`LABEL io.yoao.plugin.manifest`）与 `LABEL io.yoao.plugin.prepare-assets-command='["cp","/etc/alpine-release","/var/lib/yoao-plugin/prepared.marker"]'` 的临时测试镜像（测后立即删除），从 `DESKTOP-6FD20R2` 经生产 `plugin_ssh_deployer.inspect_remote_plugin_image` + `run_remote_prepare_assets` 跨机执行：
  - 成功从 OCI 标签解析 `plugin_id="rapidocr"`、`version="0.1.0"`、`execution_mode="container"`、`prepare_assets_command=["cp","/etc/alpine-release","/var/lib/yoao-plugin/prepared.marker"]`（`architecture="amd64"`, `os="linux"`）。
  - 核实空目录启动（`empty_before=true`）、拒绝 shell 包装命令（`shell_command_rejected=true`）、一次性安全容器 `1,440.64 ms` 写入 `prepared.marker`（`3.23.4`，`7 B`，SHA-256 `add833ba...`）、自动回收 `.prepare-assets-*` 与远端实例目录并剥离临时 SSH 密钥（注：使用合成 `cp` 命令而非真实 GHCR 模型权重下载）。

## Run 52267548792 Windows CI 制品实机验收与检出缺陷（2026-12-28）

### 1. 制品完整性、Authenticode 与精简 `PATH` 随包工具链离线实测

- 下载 Actions Run `52267548792`（提交 `9d36c048f`）的 `desktop-package-windows-amd64` 制品至 `win`（Windows 11 `10.0.26300.0`，RTX 4090，中文微软拼音 IME `0804:{81D4E9C9-1D3B-41BC-9E6C-4B40BF79E35E}`），复核 `SHA256SUMS` 完全一致：
  - `yoao-desktop-0.26.2-windows-amd64-portable.zip`（`736,441,423 B`，SHA-256 `477ff7aa87a8d15c735f19b90d797c6fb03e073fd18b83bd09c7ae838e9d5e4d`）
  - `yoao-desktop-0.26.2-windows-amd64-setup.exe`（`722,259,423 B`，SHA-256 `48e9de01c590647dd44338945a5e9f0679001176b083b59264d0c24843594410`）
- `Get-AuthenticodeSignature` 对 `setup.exe`、`electron.exe`、`resources/bin/yoao-host.exe` 均返回 `NotSigned`，与 `release-metadata.json`（`signing="unsigned_local_dev"`、`releaseEligible=false`、`complianceBlockers=["unsigned_authenticode_certificate_missing"]`）一致。
- 精简 `PATH=C:\Windows\System32;C:\Windows` 离线探针通过项：
  - `yoao-host.exe --help`（`rc=0`）、`uv.exe 0.14.0`（`rc=0`）、`postgres/initdb/pg_ctl/psql 16.16 --version`（`rc=0`）、`rustfs.exe 1.1.0` 实启 `/health 200`、`GarnetServer.exe 2.2.15` + 随包 `.NET 10` 实启 `--auth Password --aof --lua --lua-transaction-mode`（`ping=true`、`lua=42`、匿名连接拒绝 `unauth_rejected=true`）。
  - 随包 LGPL `ffmpeg`/`ffprobe`（确认不含 `--enable-gpl`）：中文空格路径 `libopenh264` 编码 5 帧 320×240 H.264、探测流信息与抽帧全部 `rc=0`。
  - 随包独立 Python `3.12.16`（`sys.prefix` 严格位于 `resources\runtime\python`）：`duckdb 1.5.2` 持久化只读重开、`pycocotools 2.0.11` RLE（`area=64.0, iou=1.0`）、`uvicorn`/`alembic`/`paramiko` 全部通过；将 `resources\runtime\media\lib`（38 个 DLL，含官方 `libvips-42.dll`）加入 `PATH` 后，`pyvips 8.19.0` 经随包 `sRGB-CC0.icc` 执行色彩转换并输出无损 WebP（`64×48`, `2,844 B`）回读 `rc=0`。

### 2. 干净非管理员标准本地用户（`yoao_std_verify`）真实 NSIS `setup.exe` 实测

- 创建仅隶属 `BUILTIN\Users` 的临时标准本地用户 `desktop-6fd20r2\yoao_std_verify`（`HAS_ADMINS=False`、`HAS_MEDIUM_IL_8192=True`、`HAS_HIGH_IL_12288=False`），在受限批处理任务中执行真实 `yoao-desktop-0.26.2-windows-amd64-setup.exe /S`：
  - **免 UAC 安装通过**：`NSIS_INSTALL_RC=0`（耗时 `35,746 ms`），完整落盘 `%LOCALAPPDATA%\Programs\YOAO Personal`（含 `electron.exe`、`resources\bin\yoao-host.exe`、`Uninstall.exe`、桌面与开始菜单快捷方式及 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\YOAOPersonal` 注册表项）。
  - **安装态运行库与目录授权通过**：`yoao-host.exe --help`（`rc=0`）、`uv.exe 0.14.0`（`rc=0`）、`yoao-host grants grant/list/relocate/revoke` 中文路径（`rev 1 -> 2 -> 3`，`rc=0`）、`pyvips 8.19` + 随包 `sRGB-CC0.icc`（`rc=0`）。
  - **静默卸载缺陷实证**：执行 `Uninstall.exe /S _?=<installDir>` 删除桌面快捷方式与 `HKCU` 卸载注册表项后，进程在卸载弹窗处挂起（见下方缺陷 6）；强停后核实用户数据哨兵、`folder-grants.json` 与中文原图 SHA-256 均保留。测后彻底删除临时用户、配置文件与计划任务。

### 3. 交互式 Session 2（Medium IL `8192`）打包版 Electron 35 完整 K5 & K6 实机验收

- **环境**：Windows 11 交互式桌面会话 Session 2（`desktop-6fd20r2\yyq0828`，`hasMediumIL8192=true`、`hasHighIL12288=false`，RTX 4090，微软拼音 IME）；运行 Run `52267548792` 真实打包版 `electron.exe`（非 `--smoke-check` 生产模式）+ 随包 `yoao-host.exe`（`--plan` 监督个人版 FastAPI 托管随包 `resources\web-dist` 与 `/s3` 统一回环代理）+ 随包 `rustfs.exe 1.1.0` + 随包 `GarnetServer.exe 2.2.15` / `.NET 10`（因下方整包缺陷 1–4，PostgreSQL 16 使用本机便携版、FastAPI 进程使用隔离 `.venv`）；测后所有进程、端口与临时目录均确认清零。
- **桥接、隔离与硬件图形**：`bootstrapTokenConsumedOnce=true`（0 次手输密码）、`platform="win32"`、`crossOriginIsolated=true`、`hasSharedArrayBuffer=true`、`hasRequire=false`、`hasProcess=false`、`getReleaseInfo().version="0.26.2"` / `runtimeIncluded=true`、`prepareUninstall()` 默认保留数据与 1 个中文授权目录（`k6_win_originals`）、`getGraphicsProfile()` 返回 `d3d11-mediafoundation`（`gpu_compositing`/`video_decode`/`webgl2`/`webgpu` 全 `enabled`）、`openRedactedDiagnostics()` 返回 `phase="ready"`。
- **K5（Windows 系统键冲突表与托盘/退出保护）**：
  - 个人版速查表显示 `"AI 辅助"`、无 `"提交质检"`；未标注（`pending`）与已保存标注（`in_progress`）状态下按 `E` 均不触发完成且 `reviewer_id/reviewed_at` 为空。
  - 搜索输入框内通过真实 Win32 `SendInput` 发送 `Ctrl+A` / `Ctrl+C` / `Backspace` / `Ctrl+V`，验证真实 Windows 剪贴板（`CF_UNICODETEXT="win-edit-clipboard"`）、清空（`""`）与粘贴回填（`"win-edit-clipboard"`）全部通过。
  - 画布聚焦（`activeTag="BODY"`）时 `Ctrl+Z/C/V` 均送达 `window` 监听（`observed=["z","c","v"]`），未被 Windows 原生编辑菜单截吞；`Ctrl+→` / `Ctrl+←` 在两个真实任务间来回切题正常。
  - IME 组合态（`keyCode=229, isComposing=true`）按 `Esc` 保持速查表开启；按住 `Space` 后失焦再迟到 `keyup` 无卡平移（`bodyCursor="auto"`）。
  - **托盘、单实例与未保存退出守卫**：窗口可见状态下发送真实 Win32 `Alt+F4` -> 窗口隐藏至托盘（`visibleBeforeAltF4=true -> visibleAfterAltF4=false`）且进程保持存活；启动第二实例立即退出（`rc=0`）并自动恢复聚焦原窗口（`visibleAfterSecondInstance=true`）；注册未保存守卫后发送真实 Win32 `Ctrl+Q` -> 弹出 Win32 原生 `#32770` 确认框（`"存在未保存的标注更改"`），发送 `Escape` 取消后弹窗关闭且主进程继续存活；清除脏状态后再发真实 `Ctrl+Q` -> 触发 `yoao-host.exe down` 逆序停服，`electron.exe` 以 `0` 退出且端口 `18088` 立即释放，零控制台/页面报错。
- **K6（非美式布局、IME、卸载、降级拒启与重装回读）**：
  - 界面切至 `physical` 模式并将 `image.tool.box` 改绑为 `Shift+G`；俄语西里尔 `м`（`KeyV`）切至选择工具、`П`（`KeyG+Shift`）切至矩形框工具，画布 IME `keyCode=229` 被忽略。
  - 删除整个首次解压应用目录后，`folder-grants.json` 与中文原图 `sample-原图.png` SHA-256（`cdee0267f04b...`）100% 保留。
  - 重新解压应用并向 `userdata\app-state\data-schema.json` 写入 `schemaVersion=99`，启动即 fail-closed 以退出码 `1` 拒绝打开（`Incompatible data schema 99 for app supporting up to 4`）。
  - 恢复 `schemaVersion=4` 并重新启动重装态应用：复用同一本地用户（`COUNT(users)=1`）、完整回读已保存标注 ID（`c3767144-...`）、中文原图授权与 SHA-256、`matchMode="physical"`、`Shift+G` 改键与俄语 `П`/`KeyG+Shift` 触发，零虚假审核记录、零报错，末次 `Ctrl+Q` 以 `0` 退出且零残留端口。

### 4. Run 52267548792 Windows CI 制品实机检出的整包缺陷（已于后续提交修复）

1. **`GarnetServer.exe` 探测路径不匹配导致整包无法自动引导**：`assemble-runtime.mjs` 将 Garnet 解压至 `resources\runtime\infra\queue\net10.0\GarnetServer.exe`（且 `manifest.json` 如此记录），但 `apps/desktop/src/main/runtimeBundle.ts` 仅检查 `infra\queue\GarnetServer.exe`，导致 `queueBinary=null` 与 `isCompleteManagedRuntime=false`，双击无参启动不会自动初始化随包运行库。
2. **随包 PostgreSQL 16 缺少 `system_functions.sql`**：`apps/desktop/scripts/assemble-runtime.mjs` 复制 `share` 的白名单漏列 PostgreSQL 14+ 必需文件 `system_functions.sql`（及 `fix-CVE-2024-4317.sql`、`timezone`），实测随包 `initdb.exe` 直接报错退出（该白名单为三端共用，Linux/macOS 同受影响）。
3. **随包 `apps/api` 缺少 `TrackEval` 子模块**：`.github/workflows/desktop-package.yml` 检出代码未拉取子模块，`resources\runtime\app\app\vendor\TrackEval` 为空目录，随包 Python 执行 `import app.main` 立即报 `ModuleNotFoundError: No module named 'app.vendor.TrackEval.trackeval_metrics'`。
4. **随包 Python 缺少 `yoao_native` 原生扩展**：`assemble-runtime.mjs` 未在 CI 构建并装入 `yoao_native` wheel（`yoao_site_storage` 已随包安装，但缺 `yoao_native` 导致 `yoao_site_storage.NATIVE_SAFE_ROOT_AVAILABLE=False` 及 Windows 角色隔离与私有目录原语不可用）。
5. **Windows `YOAO_LIBVIPS_DIR` 未被运行时消费**：`runtimeBundle.ts` 向 `desktop.env` 写入 `YOAO_LIBVIPS_DIR`，但 `apps/api`、`apps/media` 与 `scripts/ops` 均未读取该变量或将 `media\lib` 加入 DLL 搜索路径；精简 `PATH` 下 `import pyvips` 报 `error 0x7e`（加入 `PATH` 后正常）。
6. **NSIS 卸载脚本与默认 `userData` 路径问题**：`apps/desktop/packaging/yoao-personal.nsi` 卸载段 `MessageBox` 缺少 `/SD IDNO`，导致 `Uninstall.exe /S` 静默卸载在非交互会话挂起；此外 `resources\app\package.json` 沿用 `"name": "@yoao/desktop"`，Electron 默认 `userData` 落盘 `%APPDATA%\@yoao\desktop`，与 `yoao-personal.nsi` 提示并清理的 `%LOCALAPPDATA%\YOAO Personal` 不一致。

## Run 52315560963 缺陷修复与零外部服务整包复验（2026-12-28）

### 1. 根因修复汇总（提交 `81795167f`、`a018e2d3c`）

除修复 Run `52267548792` 检出的上述 6 项缺陷外，预演零参启动链路与真机复测一并根治了 5 项深层 Windows 打包/普通用户运行期缺陷：

- **构筑与运行期补齐**（`assemble-runtime.mjs`、`desktop-package.yml`）：CI `checkout` 开启 `submodules: true` 并在构筑期校验 `TrackEval/trackeval_metrics/__init__.py`；补全 PostgreSQL `share` 文件并加入构筑期真实 `initdb` 冒烟门禁；通过 `uv tool run maturin build --locked --release` 自动构建并装入 `yoao_native` wheel；补充拷贝 `yoao_windows_role.py` 并写入相对路径 `Lib/site-packages/yoao_runtime_app.pth`，使 `python -IB` 与 `multiprocessing` 子进程无需 `PYTHONPATH` 即可导入 `app.*`；构筑期探针升级为无 `PYTHONPATH`、Windows 精简 `PATH` + 仅设 `YOAO_LIBVIPS_DIR` 下真实校验 `app.main`、`app.workers.celery_app`、`yoao_native`、`NATIVE_SAFE_ROOT_AVAILABLE` 与 `pyvips`。
- **Windows `libvips` 与受控角色工具路径**（`runtime_manifest.py`、`media_process.py`、`image_pyramid.py`、`media.py`、`yoao_media_images_runtime/{worker,processing}.py`、`yoao_windows_role.py`）：在 `build_manifest_service_env` 与 `yoao_windows_role.py` 受控透传 `YOAO_LIBVIPS_DIR` 及程序目录内 `ffmpeg`/`ffprobe`，并在 `pyvips` 导入前调用 `prepare_windows_libvips_dll_path()` 保活 `os.add_dll_directory` 句柄。
- **桌面引导、私有 ACL 与重启幂等**（`runtimeBundle.ts`、`index.ts`、`hostBridge.ts`、`yoao-personal.nsi`）：优先读取 `manifest.json` 约束内 `queue.relativePath`（回退 `net10.0\GarnetServer.exe`）；`pg_ctl start` 改用 `stdio: "ignore"` 避免 Windows 管道继承卡死；Windows 默认 `userData` 对齐 `%LOCALAPPDATA%\YOAO Personal` 并规范化短路径；`ensureBundledRuntimeConfig` 合并保留 `yoao-init.py` 写入的 `desktop.env` 凭据键；每次启动通过 `yoao_native.ensure_private_dir` 收紧 `data`/`cache`/`tmp`/`host`/`infra` 属主私有 DACL；通过 `.NET FileSystemAccessRule`（因 `icacls` 不支持未映射资源管理器 SID）在 NSIS 安装期与便携版首次启动时向 `resources\runtime` 写入 `S-1-9-1498366287-1:(OI)(CI)(RX)`；NSIS 卸载 `MessageBox` 补 `/SD IDNO`。
- **普通桌面用户 Medium IL 角色隔离修复**（`native/crates/yoao-os/src/windows_role.rs`）：实测普通非提权桌面会话（Medium IL `8192`）调用 `CreateWindowStationW` 必然返回 `ERROR_ACCESS_DENIED (5)`；改为仅在 `PermissionDenied` 时在当前 Window Station（`WinSta0`）上创建角色专属私有桌面 `YOAO-<uuid>` 并在该共享站回退路径的受限令牌附加 `S-1-5-12`（`RESTRICTED`，不授予任何 NTFS 用户文件权限），同时保留高权限/服务会话独立 Window Station 隔离路径。

### 2. 三端 CI 构筑与未经修改 Windows 制品三阶段实机复验

- **CI Run `52315560963`（提交 `a018e2d3c`）**：`linux-amd64`（4m34s）、`macos-arm64`（9m20s）、`windows-amd64`（9m08s）三端全绿，三端 `runtime/manifest.json` 均为 `compliance.ok=true, blockers=[]`，且均通过构筑期 `initdb`、`maturin` 与 `ASSEMBLED_PYTHON_AND_LIBVIPS_OK`。
- **阶段一：离线精简 `PATH` 校验（未经修改 `portable.zip`）**：
  - `yoao-desktop-0.26.2-windows-amd64-portable.zip`（`736,183,213 B`，SHA-256 `063166d1dfd3b3efc7c703195bcf5409268626409da1be303bd7234b877f2513`）与 `setup.exe`（`721,682,032 B`，SHA-256 `07febc08e4b7aa2f7eb5ee4a2b73ccb60a2ebc4afdb03b17b4a862b8e0ff8a86`）`SHA256SUMS` 校验一致；`release-metadata.json` `complianceBlockers` 仅余 `unsigned_authenticode_certificate_missing`；`runtime/manifest.json` `compliance.ok=true, blockers=[]`。
  - 精简 `PATH=C:\Windows\System32;C:\Windows` 下：随包 `initdb.exe` 成功初始化 PG16 集群（`PG_VERSION=16`、`timezone=Asia/Shanghai`）；随包 `python.exe -IB`（无 `PYTHONPATH`、仅设 `YOAO_LIBVIPS_DIR`）成功导入 `app.main`、`app.workers.celery_app`、`yoao_native`、`yoao_site_storage`（`NATIVE_SAFE_ROOT_AVAILABLE=True`）、`duckdb 1.5.2`、`pycocotools`，并通过 `pyvips 8.19.0` + 随包 `sRGB-CC0.icc` 输出无损 WebP（`2,840 B`）。
- **阶段二：干净非管理员标准用户（`yoao_std_fix`）NSIS 静默安装、ACL、默认目录与静默卸载**：
  - `WHOAMI=desktop-6fd20r2\yoao_std_fix`（`HAS_ADMINS=False, HAS_MEDIUM_IL=True`）：`setup.exe /S` 免 UAC 安装成功（`rc=0`, `40.7 s`）；`icacls` 实证 `$INSTDIR\resources\runtime` 与继承后的 `python\python.exe` 均已具备 `S-1-9-1498366287-1:(I)(RX)`；不传 `--user-data-dir` 启动 `electron.exe --smoke-check` 命中 `%LOCALAPPDATA%\YOAO Personal\app-state\data-schema.json`（`schemaVersion=99` 拒启 `rc=1`、`%APPDATA%\@yoao` 未创建）；真实执行 `Uninstall.exe /S _?=<instDir>` 以 `rc=0` 在 **`8.8 s`** 内完成（零挂起），`electron.exe`、桌面与开始菜单快捷方式及 `HKCU` 卸载注册表全部清除，`%LOCALAPPDATA%\YOAO Personal` 哨兵文件与中文原图 SHA-256（`35ea56574cda...`）100% 保留。
- **阶段三：未经修改便携版零外部服务冷启动与热重启（Interactive Session 2 Medium IL `8192`）**：
  - 未做任何手工 ACL 预配置、不传 `--plan`/`--config`/`--app-url`/`--bootstrap-token-file`、零外部 PostgreSQL/RustFS/Garnet/API/仓库，仅传含空格隔离数据目录 `--user-data-dir="C:\Users\yyq0828\AppData\Local\YOAO Personal Verify"` 启动 `electron.exe`：
  - **冷启动（`58.1 s`）**：自动补齐 `resources\runtime` 的 `S-1-9-1498366287-1` 权限与数据目录私有 DACL，完成 `yoao-init`、PG16 `initdb`/建库、Alembic 角色隔离迁移、RustFS 桶初始化与个人用户引导；由启动页平滑跳转 `http://127.0.0.1:18000/overview`（`crossOriginIsolated=true`, `hasSharedArrayBuffer=true`），零密码自动登录 `local@yoao.personal`（`super_admin`）；`yoao-host status` 证实 **14/14 全部受管服务为 `alive_owned`**（`postgres`、`object-storage`、`queue`、`api`、`celery-beat`、8 组 Windows 角色隔离 `celery-worker*`、`plugin-deployer`）；经 API 创建中文项目 `自包含验收项目_测试`（ID `3b7dffa6-a83c-4f41-bc20-03c6a330f2d5`）；`desktop.env` 含 `NOTIFICATION_PUBLICATION_TOKEN_FILE` 与 `YOAO_LIBVIPS_DIR`；真实 Win32 `Ctrl+Q` 干净退出（`exitCode=0`、`aliveAfterExit=0`、`18000/15432/19000/16379` 全部释放）。
  - **热重启（`31.2 s`）**：复用同一数据目录自动跳过 `initdb` 并保留 `desktop.env` 凭据键，再次拉起 **14/14 `alive_owned`**，自动登录同一用户并成功回读已持久化项目 `自包含验收项目_测试`，真实 Win32 `Ctrl+Q` 干净退出（`exitCode=0`、存活进程 `0`、4 端口全释放）。
  - 测后已彻底清理所有临时目录、临时用户与计划任务（`WIN_CLEANUP_VERIFIED pub=True work=True ud=True stdUser=True ports=0 procs=0`）。

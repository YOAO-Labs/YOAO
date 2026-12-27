# YOAO-P 个人桌面版 — Windows x64 实机验收证据

- 对应计划：[1797590641_yoao-personal-desktop.md](../../1797590641_yoao-personal-desktop.md)
- 关联证据：[平台无关](platform-agnostic.md) · [macOS arm64](macos-arm64.md) · [Linux x86_64](linux-x86_64.md) · [D3a 三端制品矩阵](d3a-runtime-matrix.md)
- 实测主机：`win`（Windows 11 AMD64 `10.0.26300.0`，31.8 GiB RAM，501.5 GiB 可用磁盘，**NVIDIA GeForce RTX 4090 24 GiB**，驱动 `621.40`，GPU UUID `GPU-4e05138e-498e-02f0-c5bf-f1eff5131dca`；本地验证目录 `C:\Users\yyq0828\code\YOAO`）
- 实测工具链：Git `2.56.1`、Node `v26.15.1`、`pnpm 10.28.1`、`uv 0.14.0`、Python `3.12.16`、Rust `1.101.0` MSVC、VS 2022 BuildTools `17.14.47`、Electron `35.7.5`（Windows x64）、便携 PostgreSQL `16.16`、RustFS `1.1.0` MSVC、FFmpeg `9.1`、`libvips 8.19.0`（`pyvips 8.19`）、`duckdb 1.5.2`
- 约束：所有实测均在原生 Windows 11 环境执行，未使用 WSL 或 Docker 容器替代。

## 阶段验收矩阵（Windows x64）

| 阶段                        | 状态                               | Windows 11 x64 + RTX 4090 实机结果与剩余阻断说明                                                                                                                                                                                                                |
| --------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1a（进程、文件锁与原生库） | **内置角色通过，插件阻断**         | [内置角色隔离](#内置角色隔离)通过。AppContainer 对照未证实完整网络隔离，未接入格式适配器。                                                                                                                                                                      |
| D2a / K2a                   | **真实 API 与偏好重启通过**        | 预迁移库上三次启动，同一用户、重放拒绝、快捷键改绑与停用均通过。后续受管迁移和保存后重启另验；未覆盖 Electron 到工作台的全链路。                                                                                                                                |
| D3a（原生基础设施）         | **原生服务联合启停与作业恢复通过** | 受限角色与备份还原、RustFS 版本读写、队列断连重投、软硬超时和两次 Worker 强杀后的建任务去重通过。普通用户与离线分发待验。                                                                                                                                       |
| D1d（受控根与目录授权）     | **原生 wheel 通过**                | NTFS 嵌套读取、替换拒绝、中文长路径、junction 与 `subst` 盘符变化通过。未实拔物理磁盘。                                                                                                                                                                         |
| D2b / D2c / D1b / D1c / D1e | **部分通过**                       | 双锁标注、COCO 导出和[选样冻结](d3a-runtime-matrix.md#选样冻结)通过。识别 RTX 4090、驱动 `621.40`，通过准入与状态转换测试，未完成同卡 CUDA 训练与推理交接。                                                                                                     |
| D3b-1 / D3b-2               | **常驻分组专项通过**               | 受管迁移、API、8 组 Worker、Beat 和受限 Runner 已与基础设施联启。[按需唤醒](d3a-runtime-matrix.md#按需唤醒)限显式调用，尚未满足交付条件。                                                                                                                       |
| D4a-1 / D4a-2 / D4a-3       | **实机通过（RTX 4090）**           | 真实 Windows 11 交互式会话直启打包后 Electron `35.7.5`：沙箱隔离、`yoao-asset://local`（`200/304/206/416/403`，API 媒体转发 `0 B`）、`crossOriginIsolated=true`、`SharedArrayBuffer=true`、WebGL2 D3D11 RTX 4090 与 WebGPU `nvidia / lovelace` 硬件适配器全通过 |
| D4b（远端计算）             | **单测通过；跨机实测待补**         | `test_remote_sleep_recovery.py` 与 `remoteCompute.test.ts` 在 Windows 11 通过；Windows -> Linux GPU 主机实机联调待补                                                                                                                                            |
| D4c（打包、安装与卸载保护） | **本地便携包实机通过（未签名）**   | `package-windows-portable.mjs` 生成 `YOAO-Personal-0.1.0-win-x64.zip`（`115.95 MiB`），解压直启 `electron.exe` 与随包 `yoao-host.exe` 通过，卸载删除程序与配置后中文路径原图与模型 100% 保留；标注 `unsigned_local_dev / releaseEligible=false`                 |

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

1. **D3a 队列与执行池**：默认阻塞取件和线程池仍不合格。Garnet 与独立进程池已通过[业务作业崩溃恢复](d3a-runtime-matrix.md#业务作业崩溃恢复)。仍需核对打包时的启动参数和许可。
2. **D1a 进程与文件隔离**：用普通用户复验 Job 生命周期、受限令牌和 ACL。补齐第三方插件网络隔离、真实格式插件导入导出和正式 Plugin-SDK 制品。
3. **D1d、D4b、D4c**：补测物理拔盘、Windows 到 Linux GPU 主机的跨机交接、干净环境安装与 Authenticode 签名。

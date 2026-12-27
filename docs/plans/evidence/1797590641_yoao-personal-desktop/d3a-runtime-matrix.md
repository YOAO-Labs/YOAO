# D3a 三端可分发基础设施制品矩阵与实测证据

- **三端基线**：`dev` 的 `89535f254e85fb3bf8be08225fcf331a40c86cc7` 加工作区补丁。原生读取专项补丁 SHA-256 为 `d73da5727b169f6203acd143ff1ae606fae3f48bff1bc77bb2a055522a01da2c`。早期对照：Linux `f9147d228`，macOS `a208e22fc` / `2a4243983`。
- **目标机**：[macOS arm64](macos-arm64.md) 本机、[Linux x86_64](linux-x86_64.md) `dell`、[Windows x64](windows-x64.md) `win`。两台远端走 SSH 原生执行，不用 Docker 或 WSL。单任务控制与消息交付分开验收。开发机通过不代表可随包分发或在干净普通用户环境可用。

## 1. 平台状态总览与关键阻塞

| 组件                 | Linux x64                | Windows x64                | macOS arm64              | 验收边界                                                                                                                                                |
| -------------------- | ------------------------ | -------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL 16        | 通过                     | 原生与标准用户通过         | 通过                     | 三端均已验六个受限登录角色、带数据升级、WAL 恢复与新集群还原；Windows 已另通过非管理员标准本地用户 `yoao_std_test` 独立 `initdb`/启停/`pgcrypto` 复验。 |
| RustFS 1.1.0         | 通过                     | 原生读写与恢复通过         | 通过                     | [Windows 实测](windows-x64.md#d3arustfs-原生读写与恢复)未等待按天触发的历史版本删除和未完成分片回收。                                                   |
| 队列                 | Valkey 9.2.2 通过        | Garnet 2.2.15 原子取件通过 | Valkey 9.2.2 通过        | Windows 仅通过启用 Lua 事务的桌面传输。默认阻塞取件仍拒绝。                                                                                             |
| Celery 5.6.3         | `prefork`、Beat 停机通过 | 独立进程池专项通过         | `prefork`、Beat 停机通过 | 三端软硬超时、取消和两次整 Worker 崩溃后的建任务作业恢复通过。                                                                                          |
| CPython 3.12 / PyO3  | 通过                     | 通过                       | 通过                     | 两个内部 wheel 离线安装后运行真实读取；不含整包依赖验证。                                                                                               |
| FFmpeg / ffprobe     | H.264 通过               | H.264 通过                 | H.264、VideoToolbox 通过 | 三端实测构建均含 GPL 组件，不直接采用为发行包。                                                                                                         |
| libvips + ICC        | 通过                     | 通过                       | 通过                     | 验证色彩转换和 WebP 输出；仍须锁定可分发 ICC 和动态库。                                                                                                 |
| pycocotools / DuckDB | 通过                     | 通过                       | 通过                     | 已验 RLE 与持久化回读。                                                                                                                                 |

### 同基线复验方法

1. 在仓库根用 API 虚拟环境的 Python 运行 [`scripts/verify_native_filesystem.py`](../../../../scripts/verify_native_filesystem.py)。预先缓存 `maturin`、锁定的 Cargo 依赖、Python 构建依赖和当前 pytest 版本；Windows 本轮通过本地 wheel 目录与 `cargo vendor` 供给。脚本用新环境离线安装 `yoao_native` 和 `yoao_filesystem_read`，输出 SHA-256，隔离源码路径后运行共享读取测试。另运行 `cargo test --locked --offline --manifest-path native/Cargo.toml -p yoao-os safe_root::tests` 和 API 目录下的 `python -m pytest -q tests/test_filesystem_storage.py`。
2. 队列使用独立临时目录、随机回环端口和临时密码。macOS/Linux 使用 Valkey `appendonly yes`、`appendfsync always`，由 `annotation_worker` 发布持久化消息，等待 `WAITAOF` 后强停。重启后消息字节一致，Kombu `requeue` 标记重投，ACK 后队列、`unacked` 和 `unacked_index` 均为空；再次持久化并强停重启后消息未重现。
3. 用 `app.workers.celery_app` 分别启动 `-Q default --concurrency=1` Worker 和独立 Beat，检查 `celery.accumulate` 回值、心跳与 `jobs.recovery` 的任务名、路由及过期时间。Windows 使用独立的 Garnet 实例，另测取消、超时与强杀重启。各端均未让 Worker 消费本轮调度出的数据库作业。
4. 单独验证 macOS 和 Linux 的 `YOAO_RUNTIME=desktop`：使用临时 Valkey、独立调度文件与真实 Beat。收到 `jobs.recovery` 后立即发送 `SIGTERM`；另在结果析构中按任务 ID 定位并发送同一信号。验证正常退出、重开调度文件后运行次数和时间戳不变。此项只验证 Beat 持久化，不复用 AOF 测试的结论。
5. 三端运行 `cargo test --locked --offline --manifest-path native/Cargo.toml -p yoao-host --test lifecycle` 和 `cargo test --locked --offline --manifest-path native/Cargo.toml -p yoao-host --bin yoao-host supervisor::tests`。前者用真实命令启动进程树并检查端口，`service_tree` 是子进程入口，不单独作为用例计数。另用 release 二进制验证旧监视器在下一代启动后退出时不会误停新服务。

### PostgreSQL 独立集群恢复

三端分别使用 PostgreSQL `16.16` 的两个临时 `initdb` 数据目录，SCRAM 认证，随机回环端口，无 Unix 套接字。先核对 `SHOW data_directory`、数据库名 `yoao_tasks_test` 和 `fsync`、`synchronous_commit`、`full_page_writes` 均开启，再进行下列操作。没有连接开发数据库。

1. 用非超级用户数据库所有者启用 `pgcrypto`、`btree_gist`，执行 `alembic upgrade 0001`，插入一个可按 ID 查回的本地账户，再 `upgrade head` 到 `0004`。按[宿主授权顺序](../../../../scripts/dev-bootstrap.py)应用 `pg-lan-production-grants.sql`、`pg-jobs-grants.sql` 的 recovery 配置和 `pg-assets-grants.sql` 的 media、image 配置。写入带独立随机标记的系统设置。
2. `pg_ctl stop -m immediate` 后重启。三端日志均记录自动恢复与 `redo starts`。核对新旧两条数据、迁移版本和扩展。用迁移账户 `pg_dump -Fc -C`，关闭源集群；在独立空集群中预建相同角色，确认目标库不存在，再以该临时集群管理员 `pg_restore --exit-on-error --create -d postgres`。不省略 ACL，不重新套用授权脚本。
3. 两次恢复后均实际登录六个 `NOINHERIT` 非管理角色。应用读取账户视图、清理角色查待删除对象、派发角色查派发状态均成功。应用删除账户、其余五个角色读取密码列、六个角色在 `public` 建表共 12 次均返回 `42501`。最初误把应用读取账户表当作越权；[现有授权](../../../../infra/docker/pg-ordinary-runtime-grants.sql)允许应用查询、插入和更新，不允许删除。已按此边界复测，未放宽授权。
4. 三端均停止并删除两套私有数据目录和备份。以上不等同于物理断电、普通用户安装或桌面应用自动恢复。

| 主机 | 备份字节数 | 该次临时备份 SHA-256                                               |
| ---- | ---------: | ------------------------------------------------------------------ |
| Mac  |   14126410 | `5eb24e97041bfe06ccd7e04fe04d603977f48a065193ffdf0bd144d2ea71b795` |
| dell |   14126438 | `117e314d8cb1c85b4b1e5fa37badbef9e7c21816c328b3f49d84f301dae1ff9d` |
| win  |   14126389 | `fc5335f4a2a29ea5439fe22d80eba7c643b56ef1bb85a90aae05ee7665698aab` |

### 监督器托管队列

- 通过 `build_native_launch_plan` 只选基础设施队列，不含初始化或应用服务。三端由真实 `yoao-host` 在临时工作区执行 `check/up`，验证未经认证的请求失败、含 `@` 与 `:` 的密码可用，密码未出现在命令行、日志和回执。导出的启动计划仍含口令，应只经私有通道交付。
- macOS、Linux 使用 Valkey；Windows 使用私有 .NET 加 Garnet，并启用 Lua 事务。写入并确认 AOF 后按回执定位并强杀队列，重启后读回数据，复验未确认消息和已确认消息，再执行 `down`，确认端口释放并清除工作区。
- 订阅导出与运行中的 Beat 共用内置计划，包含每十分钟检查插件更新的 `default` 队列及 `jobs.recovery`。无法构建调度表时不再导出空表冒充通过。此项未启动全套服务，不能判定 D3b-1 通过。

### 监督器联合启停

- 三端分别创建临时工作区、私有凭据和回环端口。先用 `yoao-host --plan` 启动对象存储与队列，再在已标记归属的目录中单独运行 `initdb`，加入 PostgreSQL 16.16。启动次序为 PostgreSQL、RustFS、队列，按回执 `stopped_order` 逆序停止。停止后 `postmaster.pid` 消失、`pg_controldata` 报 `shut down`。重启后查询已提交的行，按两个 `VersionId` 读回覆盖前后的内容，并读回队列值。退出后端口全部释放。
- 缺少卷目录时 RustFS 的 `/health` 已能返回 200，而 `HeadBucket` 返回 503。修复后由监督器在锁内创建工作目录，再调用 `yoao-host.py check-storage` 初始化 10 个桶。反例覆盖错误签名、外部端点、空密钥、默认密码及错配的 TLS 配置。三端均使用 RustFS 1.1.0，关闭管理控制台。
- Mac 使用[上游 arm64 压缩包](https://github.com/rustfs/rustfs/releases/download/1.1.0/rustfs-macos-aarch64-v1.1.0.zip)，压缩包 SHA-256 `952482d9a68feab924efd9e42ca6c7eecca3235c53f424a1b97a12c63662efb4`。`dell` 现有 x86_64 二进制 SHA-256 `22306d0f838c6eba208fc9f9b959d456fa0ae9f1a2cda1186bf1ffac744fe8dd`。`win` 的 [MSVC 二进制及 S3 专项](windows-x64.md#d3arustfs-原生读写与恢复)另列。摘要对应的对象不同，不能相互替代。
- 应用层另用空库和正式 SQL 脚本准备受限应用角色，启动实际 API 与上述三个服务。Mac、Linux 使用宿主迁移入口，随后由监督器执行凭据初始化、迁移、存储检查与个人账户初始化。运行环境为 `production`，来源与 Host 绑定到本次回环端口。匿名访问拒绝，跨来源兑换拒绝。保留未兑换凭据重启，旧凭据失效；新凭据只可兑换一次，用返回的访问令牌访问 `/api/v1/auth/me`，两轮重启均为同一 `super_admin`，用户表只有一行。未在日志或回执中发现测试凭据。三端 `test_personal_local_session.py` 与 `test_worker_signals.py` 各 28 项通过。
- 本项使用源码、API 虚拟环境和单独准备的数据库及授权，不含从空目录自动建库、整组 Worker、插件隔离、桌面窗口或无源码分发。Windows 当时因缺少隔离后端拒绝迁移。后续[常驻分组投递](#常驻分组投递)已在真实受限进程中执行迁移。

### 常驻分组投递

三端各用新的个人工作区、临时数据库与随机回环端口。单独执行 `initdb`、创建角色并应用授权，再以 `compact` 常驻模式交给 `yoao-host` 管理。Mac 使用 Seatbelt，Linux 使用 `bwrap`，Windows 使用[内置角色隔离](windows-x64.md#内置角色隔离)。未用 Docker。Windows 使用隔离安装的 Python 与下文[候选依赖](#离线环境与候选依赖)，不代表已锁定依赖可用。

1. `up` 启动 PostgreSQL、RustFS、队列、API、8 组 Worker、一个 Beat 和一个插件 Runner。逐个读取 `celery:hb-meta:*`，8 个实例名和各自的队列集合与[运行清单](../../../../apps/api/app/assembly/runtime_manifest.py)一致。
2. 向 12 个不同队列各投递一次 `celery.accumulate`，每次参数不同。按任务 ID 读取结果，逐个核对 `SUCCESS` 和参数原值，不把 `STARTED` 当作完成。另在 Beat 日志确认发出 `recover-job-dispatches`，在 `jobs.recovery` 专属 Worker 确认恢复任务成功。
3. 核对本次工作区的 `local` 心跳。三端均为 HTTP、无 Docker；Mac 和 `dell` 声明 `uv_venv` 和受控包目录，Windows 不声明执行方式或构建根。Windows 的 `audit_logs` 中有 Runner 心跳 POST 成功记录。`status` 报 14 个存活槽位，`down` 逆序停止，最终存活数为 0，四个监听端口均释放。
4. Windows 初验中 Runner 轮询触发 POSIX 文件调用，审计写入挤占队列，按任务启动的子进程无法读写管道。修复后保留每个任务的独立进程树和终态钩子，审计默认由 API 落库。离线包另验队列互斥、并发认领、大小上限、分块读写和摘要；拒绝通过链接读写，目标内容未被截断。

本项未验证自动建库授权、独立推理与训练服务、无源码发行安装或重载下的尾部延迟。Windows 并行运行额外数据库测试时曾有一次 `default` 队列探针超出等待窗口；常驻组单独运行通过，不能据此排除重载积压。

### 标注与导出

- 三端真实 HTTP：兑换一次性凭据，不经成员页建检测项目和数据集。经本机代理预签名上传两张 `384×240` PNG，关联项目、生成任务。两次取锁模拟两个窗口，旧令牌心跳、写入、提交均返回 `409`，旧窗口释放不影响现持有人。重复保存同一幂等键只返回一个标注 ID，重复完成不增加计数，迟到写入被拒绝；重开再完成，数据库无审核人、审核时间或审核结论。
- 导出需要单独的 `EXPORT_EXECUTION_DATABASE_URL`。缺失时本次试验中 Celery 抛出配置错误，业务作业停在 `pending`，不能用 Worker 存活判定可导出。试验为专属 LOGIN 授予 `yoao_export_v1` 的四个执行函数，核实它不能读任务表或更新作业表，且只有导出组收到该凭据。未验证安装器自动配置。
- POST `/api/v1/projects/{id}/export?targets=coco`，轮询作业至 `completed`，下载并检查 ZIP 校验和、实际字节数及根目录 `annotations.json`。类别为 `car`，图像与类别 ID 对应，像素框为 `[38.4,24,76.8,48]`。重启后同一用户读回已完成任务、标注 ID 和归一化几何。检查进程日志与回执，未发现本次启动密钥、数据库口令、对象存储密钥或 JWT。两个访问日志均不再记录预签名查询串。
- 两个窗口由两个锁令牌代表，不是 Electron 交互实测。图片来自上传流程，不代替本地目录授权、撤销、物理拔盘和瓦片渲染验收。

### 选样冻结

- 三端均以 `manager_confirmed` 选择一个已标注任务和一个空任务。未确认时，预检排除空任务，剩一个合格样本，不能冻结。单独确认负样本后预检为一正一负。同一请求重放只返回一个版本 ID。轮询版本到 `ready`，通过下载接口取包，核对 SHA-256、两张原图字节、空标签及正样本 `[0,0.2,0.2,0.2,0.2]`。重启后版本摘要不变。
- Windows 首次返回 Celery `SUCCESS`，实际训练版本是 `failed/build_failed`。受限子进程对照表明，`0700` 新目录的 ACL 排除了角色 SID，无法写入或回收。改为从已验证的角色私有目录继承 ACL 后，强制构建中断时图像和 RLE 暂存目录均被清除。未放宽用户目录权限。
- 独立测试集群先提交内置存储绑定，再执行 `test_training_datasets.py` 的真实存储重试、撤销发布权限和取消三项，以及 `test_training_instance_rle.py` 的四项打包与物化用例，三端均通过。Mac 和 `dell` 另验 `test_training_dataset_local_reuse.py` 的本机视图与 ZIP 逐项一致、二次冻结复用和改删后原件不变。未验 Windows 本机只读视图或由执行器连续训练两次。

### 按需唤醒

- **生产接线**：已完成生产链路接线，无需人工显式调用唤醒客户端。`apps/api/app/workers/celery_app.py` 经 `after_task_publish` 触发 `OnDemandPublisherWakeDispatcher` 唤醒 `export` 与 `image-pyramid`；FastAPI lifespan 后台周期运行 `OnDemandQueueReconciler` 兜底丢通知与重投；`yoao-host` 为每个按需服务分配独立沙箱槽位目录（`state_dir/slots/<service>/{state,wake}`）并修复退出竞态；Celery 消费端经 `OnDemandIdleDrainStep`（POSIX `asynloop` + Windows `synloop`）在空闲窗口排空并温和退出。单测与生命周期测试 Mac 35/35、`dell` 35/35、`win` 33/33（2 项 POSIX 跳过）全部通过。
- **三端全栈交替配对对照**（真实 PG16 + RustFS 1.1.0 + Valkey/Garnet + `storage-gateway` Native Pyramids + API + 8 组 Worker + Beat + Runner + 4096×4096 PNG 上传 + COCO ZIP + 768 B WebP 瓦片 + 重载控制/恢复探测 + 空闲排空 + 对账重唤醒）：

| 平台                   | 配对轮次                                |                               空闲 RSS（常驻 -> 按需） |                           `gpu.control` p95 比值 |                           `jobs.recovery` p95 比值 | 错误 / 过期 | 结论（110% 门禁）                                                                             |
| ---------------------- | --------------------------------------- | -----------------------------------------------------: | -----------------------------------------------: | -------------------------------------------------: | ----------- | --------------------------------------------------------------------------------------------- |
| Linux x86_64（`dell`） | 5 对（10 次，每队列 20 探针）           | `7,056.16 -> 5,817.85 MiB`（`-1,238.31 MiB / -17.5%`） |                      `0.992×`（62.25->61.74 ms） |                          `1.017×`（6.91->7.03 ms） | 0 / 0       | **通过（可启用按需）**                                                                        |
| Windows x64（`win`）   | 3 对（6 次，每队列 50 探针；温热池 v2） |   `4,421.28 -> 3,741.75 MiB`（`-679.53 MiB / -15.4%`） | `1.002×`（967.45->969.85 ms，按需 p50 25.09 ms） | `1.057×`（971.58->1,027.42 ms，按需 p50 36.14 ms） | 0 / 0       | **通过（同模式较冷启 v1 提速 `4.03–4.69×` / `2.89–2.99×`，距 5 s 线留出 `4.31–4.87×` 余量）** |
| macOS arm64（本机）    | 3 轮×5 对（30 次；下为主交替轮）        |   `4,391.94 -> 3,649.19 MiB`（`-742.75 MiB / -16.9%`） |             `1.227×`（另两轮 `1.094×`/`1.107×`） |               `1.227×`（另两轮 `1.313×`/`1.170×`） | 0 / 0       | **按条款保留 D3b-1 常驻默认**                                                                 |

### 计算与团队版边界

- 三端各用独立 PostgreSQL 和原生队列，限定 GPU 准入登录只可使用策略和状态转换函数。`test_gpu_arbiter_rollout.py`、`test_gpu_plugin_admission_native.py`、`test_ondemand_worker_lifecycle.py` 及个人选样复核共 29 项通过。包含旧请求、并发准入、终态重放与排空竞态；不代表已在物理 GPU 上完成训练让位。
- 三端各运行 9 项团队版 Host 用例，验证任务编辑或删除源文件后冻结内容不变、撤销读取授权后不得发布、普通成员不能读取版本。该项使用团队版测试客户端；个人版继续拒绝非受信 Host。

### 会话与快捷键

- 三端在独立工作区用真实 API 和受限数据库账户启动三次。匿名读取 `/api/v1/auth/me` 返回 `401`；错误 Host 或跨来源兑换返回 `403`。保留首次未使用的凭据，重启后兑换被拒绝；新凭据成功一次，重放返回 `401`。两轮均查到同一用户 ID，用户表只有一行。Windows 用预迁移库，未绕过产品中的宿主隔离检查。
- 在 `/api/v1/auth/me/preferences` 读取默认字符模式，改绑 `image.tool.box` 为 `Shift+g`，停用 `image.tool.select`。只修改 `matchMode` 为 `physical`，重启回读后恢复 `character`。两项绑定在切换和重启后均保持不变。验证的是持久化和身份，不是 Electron 菜单、输入法或实际按键分发。

### 私有文件与安装后复验

三端从同一份 `Cargo.lock` 用 `maturin 1.10.2 build --release --locked --offline` 构建，Windows 使用已核验的本地构建工具 wheel 和 `cargo vendor`。用 `uv pip install --offline --no-index --no-deps` 安装到独立空环境，`python -IB` 从环境内加载扩展。下列摘要只标识本次测试制品，不是签名发布件。

| CPython 3.12 平台 | wheel 字节数 | SHA-256                                                            |
| ----------------- | -----------: | ------------------------------------------------------------------ |
| macOS arm64       |       343857 | `5753cbaf4faedd3aa185e3e14e59fd5c70f459f2272713c5e9f9cdc097617b8f` |
| Linux x64         |       397191 | `e69ccaca62a465ec1b4ec781f79a785eb00e1636813d86ca494925f9ce346d87` |
| Windows x64       |       245398 | `f7cdec3d88b8b6b1b9d542c4f5becf74baa0932089cde1c45dd71f25ef6f252d` |

- 三端均验证中文空格路径、两次原子写后原样读回、显式刷盘、拒绝额外读权限、跨进程非阻塞锁冲突与持锁进程死亡后重新获取。Windows 另验目标文件不共享删除时替换失败、旧内容不变、无残留临时文件，释放读句柄后可以替换。见 [Windows 权限对照](windows-x64.md#d1a-1私有目录和刷盘)。
- 三端 `yoao-os` 的 `fs::tests`、`lock::tests` 通过。安装后用 `pass_fds` 或 Windows `handle_list` 仅交付指定锁，子进程核对文件身份，尝试另开文件抢锁均被拒绝。默认句柄不可继承。未把 Windows 句柄继承解释为父进程退出后字节锁仍有效。
- 在安装该扩展的环境中并发初始化，四个调用方读到同一把主密钥；八线程直接竞争创建时也只发布一把，拒绝追加读权限的密钥。中文空格路径下重复启动不轮换密钥，恢复到新目录的派生凭据一致；旧目录丢失主密钥时拒绝重建。桌面托管模式未生成 systemd 单元。脚本与宿主专项 Mac、Linux 各 19 项通过，Windows 12 项通过、1 项 POSIX 专用测试跳过；API 主密钥与角色隔离各 11 项通过。此处 Python 业务代码从源码加载，不等于整应用离线安装。
- SDK 缓存使用缓存盘的可用字节数。三端在独立工作目录执行 `packages/python-sdk/tests/test_plugin_artifact_cache.py` 各 9 项通过；实际缓存盘均拒绝超大请求，并成功导入 `app.main`。不等于 API 已连接本机服务。

- 三端另在发布前强杀写入进程，旧私有内容未变，下一次原子发布成功。持有另一日志句柄时追加、刷盘和回读均成功。用最小角色环境实际执行不依赖符号链接的工具入口，包括 Windows 的 `Scripts` 路径。

### 私有队列与远端路径

- [后台操作和插件部署队列](../../../../apps/api/app/services/private_queue.py)均验证锁冲突、缺失及超限文档、中文空格路径。给 NTFS 文件增加 Everyone 读取权限或在 Unix 将模式放宽到 `0644` 后拒绝读取。先启动通道时也按同一规则创建队列目录，已存在的宽权限目录不会自动放行。
- 本机 Windows 接受受控盘符绝对路径，拒绝盘符相对路径、UNC 和 `..`。Linux 目标的默认目录不随客户端本机的路径分隔符变化。部署回执和令牌继续要求私有存储。
- 使用临时 PostgreSQL、队列和已安装的原生扩展，三端各通过 62 项：推理及训练通道、节点配对、手动节点交付、主密钥、设备、队列权限与升级中断恢复。未执行会启动登录 shell 修改 `authorized_keys` 的用例。部分用例使用替代传输，不是跨机训练记录。
- 三端另各通过训练执行器监督与分配 5 项、存储网关 9 项、个人工作流及快捷键、设备、休眠恢复和按需 Worker 合计 31 项。不同测试组有交集，不累计为独立用例数。

### 离线环境与候选依赖

- 分别在 `apps/api`、`apps/training-executor`、`apps/inference`（加 `--extra runtime`）以 `uv sync --frozen --offline --no-dev --no-editable` 安装到新的中文空格路径，另装本机原生 wheel。先按锁文件在独立环境补齐 Linux 的 `asyncpg` 与 Windows 的 `pillow` 缓存，未把下载过程算作离线验收。
- API 项目在锁文件中为 `virtual`。另将 `app`、资源及 Runner 脚本放入临时环境，在仓库外以隔离模式执行。三端各加载 56 个 Worker 模块，识别 101 个已注册任务；执行 Runner `--help`、掩码 RLE 往返和 DuckDB 关库重开。训练与推理环境分别导入执行器、预览、文件和插件处理，以及 GPU 调度和管理模块。未发现 editable 安装。此项依赖预备缓存和现有 CPython，未验证无开发工具的干净安装或物理断网。
- 用指向本地 wheel 的真实锁文件离线创建插件环境，从 `bin/python` 或 `Scripts\python.exe` 导入扩展；同锁复用，换用无效锁后原环境和标记未被替换。Windows 的执行隔离仍未放行。
- **早期正式依赖阻断（已修复）**：旧锁定 `yoao_plugin_sdk` wheel（SHA-256 `c9dc5fc71b05b92852fbdde0d128cef0a3a1685c86421254c4764f33222b6e75`）在 `managed_models.py` 顶层导入 `fcntl`，导致 Windows 导入失败。
- **上游已发布锁定包与三端实装复验**：上游 `YOAO-Labs/Plugin-SDK` 已提交 `2598fc9`（对齐平台 `mps` 契约）并发布预发布版 `v0.1.0-rc.20261227`（`manifest.json` SHA-256 `9b977a5b528a03489336bd5d41da0f572315b62030da06c32886a4daa91c3d51`，`yoao_plugin_sdk-0.1.0-py3-none-any.whl` SHA-256 `f39e659de7aa3ba3d29f0f97228e701cf3ed27a4909532eec41c7310e37d14bc`）。同步更新 `scripts/ci/fetch-python-artifacts.py`（并修复 Windows 盘符路径解析）、`packages/requirements-plugin-runtime.txt` 与 `packages/python-sdk/uv.lock`（四份 Python 工程 `uv lock --check --offline` 全通过），三端以精确 SHA-256 离线重装后复测 `test_managed_model_store.py`（全部 8 项含 NTFS 只读共享权重）+ `test_plugin_receipt.py` + `test_plugin_offline_recovery.py` + `test_plugin_uv.py` + `test_plugin_artifact_cache.py` + `test_fetch_python_artifacts.py`：**Mac 43/43 + 7/7、Linux `dell` 43/43 + 7/7、Windows `win` 46 passed / 4 POSIX skipped + 7/7（零失败、零 `fcntl` 报错）**。
- 下表保留早期候选包联测时配套的原生扩展摘要，不作可复现构建或发行签名证明。

| 平台 | 字节数 | `yoao_native` SHA-256                                              |
| ---- | -----: | ------------------------------------------------------------------ |
| Mac  | 343857 | `28cbe33a3a13f91dd60ce1419871eff9f4d107a1cc2013b65e7e7ca360ea1943` |
| dell | 397191 | `23f70d96e17ba671c7052ac35d6d96fe085f6876d1cad1a0038a59eda9855c17` |
| win  | 249089 | `2a5e29e864db9e58c20e34b2de496ad82f37ebeb6d3fa948da23fb3f49770dd2` |

### 消费者断连与队列恢复

- 三端沿用下节测试库和环境变量。消息服务使用本节列出的独立回环实例，开启 AOF。Windows 另需 `--lua --lua-transaction-mode`。在 `apps/api` 执行 `python -m pytest -qs tests/native_queue_delivery.py`。macOS 和 Linux 使用原有 Kombu Redis 传输，均通过 2 项，跳过 2 项 Windows 专项。Windows 4 项均通过。
- 每端在消费者等待期间强杀进程，退出后立即发布。连续 3 次，消息都留在队列且可取回、确认。另在消费者已接单但未确认时强杀，立即发新消息。新消费者收到两个不同 ID，只有旧消息带重投标记，嵌套内容保持一致。
- 另用独立进程取件后不确认直接退出，强杀并重启消息服务。验证 `unacked` 和 `unacked_index` 都恢复了同一条在途消息，测试可见性超时设为 1 秒。重投后核对内容并确认，再次强杀重启，待取队列和两个未确认索引均为空。未改变应用默认可见性超时。
- [Windows 实测](windows-x64.md#d3a断连窗口与原子取件)还覆盖整个 Worker 强退、响应丢失、并发领取与迟到确认。该结果不包含业务数据库恢复或重复执行的副作用。

### 单任务控制与数据库终态

- **切换队列传输之前的基线**：`apps/api/` 下的 `app/workers/{celery_app,windows_job,windows_pool}.py`、`tests/{native_task_pool,test_celery_app}.py`，按上述顺序拼接仓库相对路径、NUL、LF 规范化内容、NUL。三端 SHA-256 为 `95fa3ac699a94fdb734e3c6f0ca02f1124c2bcce301b2918c79412e4a3827242`。
- **复验条件**：各端新建 PostgreSQL `16.16` 私有集群和 `yoao_tasks_test`。数据库所有者无超级用户、建库和建角色权限。核对集群路径、回环监听和 `pgcrypto`、`btree_gist`，再由 pytest 迁移至 `0004`。另起随机密码、随机回环端口的专用 Valkey 或 Garnet，本项不测 AOF。
- **入口**：在 `apps/api` 使用 `YOAO_DISABLE_DOTENV=1`、`YOAO_EDITION=personal`、`YOAO_RUNTIME=desktop` 和临时数据目录。`DATABASE_URL` 与 `TEST_DATABASE_URL` 同指上述测试库。`TEST_REDIS_URL`、`REDIS_URL`、`CELERY_BROKER_URL` 和 `CELERY_RESULT_BACKEND` 同指专用实例的库 0。运行 `python -m pytest -qs tests/test_celery_app.py tests/test_worker_signals.py tests/native_task_pool.py`。最后一个文件须显式指定，不在常规测试中启动外部 Worker。
- **判定**：一个双并发 Worker 同时执行对照和目标任务。测试用独立任务 ID 关联真实运行中作业，调用 `revoke(terminate=True)`、设置 2 秒硬超时或直接强杀任务进程。三端分别得到 `REVOKED / cancelled`、`FAILURE / failed`、`FAILURE / failed`，失败原因分别为 `TimeLimitExceeded` 和 `WorkerLostError`。核对进程退出、端口释放、写入停止和对照任务成功。正常关闭再启动 Worker，新任务成功，绕过结果缓存复查原状态，数据库每项均有完成时间且仅通知一次。
- **边界**：探针由真实 Worker 执行，不运行数据集或媒体业务逻辑。业务取消仍使用 `terminate=False`。强杀任务进程时 Worker 仍存活，不能据此推断整个 Worker 崩溃后消息和作业能恢复。

### 业务作业崩溃恢复

三端执行 `pytest -s tests/native_job_recovery.py`（从 `apps/api` 启动，仅限独占回环队列和可丢弃 PostgreSQL）。实际执行 `run_create_tasks`，每端只发一条消息，不手工重发、不改队列时间戳。下表为同一作业三次启动的记录：

| 平台               | 队列与池                | 第一次强杀 PID | 第二次强杀 PID | 第三次启动后原消息 |
| ------------------ | ----------------------- | -------------: | -------------: | ------------------ |
| macOS arm64        | Valkey / prefork        |          93389 |          93405 | 已确认             |
| Linux x64（dell）  | Valkey / prefork        |        2951809 |        2952742 | 已确认             |
| Windows x64（win） | Garnet / 独立进程 + Job |          25472 |           4700 | 已确认             |

- 对第 3 条源数据加行锁，等第二块实际阻塞后强杀整个 Worker。数据库已提交 2 个任务，作业仍为 `running`，没有终态通知。
- 解锁后由队列重投同一 Celery ID，业务提交后、父进程确认前再次强杀。检查 5 个源数据各有 1 个任务，前 2 个 ID 未变，作业 `completed`，完成通知及其投递记录各 1 条。两次崩溃后都读到对应 ID 的未确认消息和索引。
- 第三次启动再次收到原消息，所有任务 ID、完成时间、结果、通知 ID 和投递记录保持一致。3 块、5 个任务，项目计数为 5，队列和未确认散列、索引均已清空。

仅探针设置可见性超时为 20 秒，等真实租约过期后再拉起 Worker。首次 POSIX 探针在过期前重启，65 秒内未等到下一次扫描；Kombu 异步循环每 10 秒调度一次，QoS 每 10 次执行一次扫描。Windows 另通过过期前重启。此项不改变生产租约，不证明默认恢复时限、调度器自动拉起或主机断电恢复。

### 任务软超时

- 使用上节的测试库、环境变量与三份测试文件。macOS 本机和 Linux `dell` 使用 `prefork`，各通过 45 项。Windows `win` 使用 `custom` 和开启 Lua 事务的 Garnet，通过 43 项，跳过 2 项 POSIX Beat 信号用例。
- 请求指定 1 秒软期限时，休眠中的任务收到 `SoftTimeLimitExceeded`。异常向上传播时，结果为 `FAILURE`，数据库记录 `failed` 和异常类型。捕获后继续休眠的任务在原定 4 秒硬期限被终止，结果为 `TimeLimitExceeded`。并发对照任务完成，重启后终态不变，每个关联作业仅一条终态通知。
- 任务声明的 1 秒软期限可中断 `asyncio` 等待。协程执行 `finally` 后，任务捕获异常并成功返回自身 ID。重启 Worker 时传入 `--soft-time-limit=1`，没有单独指定期限的 CPU 循环能捕获异常并返回；下一项短任务正常完成。三端未确认记录和索引均为空。
- [Windows 软超时实测](windows-x64.md#d3a软超时)还覆盖等待数据库锁、阻塞的原生调用和软硬期限冲突。没有硬期限时，软超时不提供强制退出保证。

---

## 2. 三端制品清单与许可 / 再分发审计

### 2.1 Linux x64（本机已实测）

| 组件                     | 实测来源与版本                                                                        | 架构 / 链接形态                                    | 摘要 / 签名来源                                                                                                                                                                      | 关键动态库依赖（`ldd` 实测）                                                                                                                                  | 许可证与再分发条件                                                                                                                           | 状态                                                  |
| ------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **PostgreSQL 16**        | Pixi conda-forge `16.16`（发行候选：PostgreSQL 官方/自编译可重定位二进制）            | `x86_64` ELF 动态链接                              | 待发行阶段锁定官方 tar.gz SHA256 或可重现构建签名                                                                                                                                    | `libxml2.so.16`, `libssl.so.3`, `libcrypto.so.3`, `libicuuc.so.79`, `libicudata.so.79`, `libkrb5.so.3`, `libz.so.1`, `libc.so.6`（`$ORIGIN/../lib` 可重定位） | PostgreSQL License（类 MIT/BSD，允许随包再分发，保留版权声明）                                                                               | `通过`                                                |
| **RustFS**               | 本地 `~/.local/share/yoao-dev-infra/bin/rustfs`（`1.1.0`, commit `6fcef9a759`）       | `x86_64-unknown-linux-musl` static-pie（未 strip） | 本机 SHA256：`22306d0f838c6eba208fc9f9b959d456fa0ae9f1a2cda1186bf1ffac744fe8dd`；Docker 镜像摘要见 `docker-compose.yml`（`sha256:2b7ab5b9...`）；发行须取 GitHub Release 签名/SHA256 | `statically linked`（零外部动态库依赖）                                                                                                                       | Apache-2.0（允许随包再分发，保留 LICENSE/NOTICE；发行前需确认 strip 后体积）                                                                 | `通过`                                                |
| **Redis**（当前开发栈）  | Pixi conda-forge `8.12.2`（Compose/CI 默认 `redis:7-alpine`）                         | `x86_64` ELF 动态链接                              | 发行不推荐 Redis 7.4+/8.x 二进制随包分发                                                                                                                                             | `libssl.so.3`, `libcrypto.so.3`, `libm.so.6`, `libc.so.6`                                                                                                     | Redis 7.4+ 为 RSALv2 / SSPLv1，Redis 8.0+ 增 AGPLv3；**禁止未经法务批准随桌面包分发**                                                        | `拒绝/阻塞`（分发许可）；运行 `通过`                  |
| **Valkey**（队列候选）   | [9.2.2 Jammy](https://download.valkey.io/releases/valkey-9.2.2-jammy-x86_64.tar.gz)   | `x86_64` ELF                                       | SHA-256：归档 `b6c293fe97ca05fc189258ae5ebe8ff3efddfb68d4060305b2be024884ec7c73`；服务端 `c05ac34e85d0c580a3b15d15f32f89544d8aa08a51efd757b3c3bccc63c5ab7e`                          | 含 `libssl.so.3`、`libcrypto.so.3`、`libsystemd.so.0`，不要求启动系统服务                                                                                     | BSD-3-Clause；保留许可并单独审查依赖                                                                                                         | `通过`（AOF、Kombu、Worker、Beat）                    |
| **Python + uv**          | `uv 0.11.29` + `python-build-standalone` CPython `3.14.3`（`apps/api` 要求 `>=3.11`） | `x86_64-unknown-linux-gnu`                         | `uv` 官方 Release SHA256 + `python-build-standalone` Release 校验                                                                                                                    | CPython 独立构建，仅依赖基础 glibc                                                                                                                            | Python: PSF-2.0；uv: MIT / Apache-2.0（允许随包再分发）                                                                                      | `通过`                                                |
| **FFmpeg / ffprobe**     | Ubuntu 22.04 `4.4.2-0ubuntu0.22.04.1`                                                 | `x86_64` ELF 动态链接                              | 系统 apt 包（**不可直接再分发**）；发行须选 BtbN/自编译 LGPL 静态或可重定位构建并验 SHA256                                                                                           | `libavcodec.so.58`, `libavformat.so.58`, `libavfilter.so.7`, `libavutil.so.56`, `libswscale.so.5` 等系统共享库                                                | 本机含 GPL 组件（`libx264`）；随包分发须明确选用 LGPL 构建（禁用 `--enable-gpl`）或完整履行 GPL 源码分发义务                                 | `拒绝/阻塞`（系统 GPL 构建不可直接随包）；运行 `通过` |
| **libvips + ICC**        | Pixi `libvips 8.19.0` + `pyvips 3.1.1` + `/usr/share/color/icc/sRGB.icc`              | `x86_64` 共享库                                    | 发行须锁定自编译/conda-forge 可重定位 `libvips` 及公共领域/Apache sRGB ICC 文件 SHA256                                                                                               | `libglib-2.0.so.0`, `libgio-2.0.so.0`, `libgobject-2.0.so.0`, `libexpat.so.1`, `libz.so.1`, `libjpeg.so.8`, `libexif.so.12` 等（`$ORIGIN` 同目录）            | `libvips`: LGPL-2.1+（动态链接可随包再分发，允许用户替换动态库）；`pyvips`: MIT；ICC 需选用明确可再分发 sRGB profile（如 `compact-icc` CC0） | `通过`                                                |
| **pycocotools**          | PyPI wheel `2.0.11`                                                                   | `x86_64` `abi3` wheel                              | `uv.lock` 锁定哈希                                                                                                                                                                   | `libpthread.so.0`, `libc.so.6`                                                                                                                                | BSD-2-Clause（允许随包再分发）                                                                                                               | `通过`                                                |
| **DuckDB**               | PyPI wheel `1.5.2`                                                                    | `x86_64` wheel                                     | `uv.lock` 锁定哈希                                                                                                                                                                   | 自包含 C++ 扩展（依赖基础 glibc/`libstdc++`）                                                                                                                 | MIT（允许随包再分发）                                                                                                                        | `通过`                                                |
| **PyO3 / maturin wheel** | 仓内 `yoao_native` + CPython `3.12.13`                                                | `manylinux_2_34_x86_64`                            | [Linux 分卷](linux-x86_64.md)                                                                                                                                                        | 已验目标机加载                                                                                                                                                | 仓内许可                                                                                                                                     | `通过`（不含 Linux arm64）                            |

### 2.2 Windows x64（原生 Windows 11，非普通用户验收）

| 组件                 | 实测来源与架构                                                                                                 | 许可与打包要求                                                      | 结果                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| PostgreSQL 16.16     | 便携版 x64                                                                                                     | PostgreSQL License，核对 VC++ 依赖                                  | `initdb`、扩展、Alembic、异常恢复通过。临时目录曾放宽 ACL，不作为发行配置。                    |
| RustFS 1.1.0         | MSVC x64                                                                                                       | Apache-2.0，保留声明                                                | 版本、条件写、预签名、Range、分片、到期处理和异常恢复通过；按天回收待验。                      |
| Garnet 2.2.15        | [Microsoft ReadyToRun](https://github.com/microsoft/garnet/releases/tag/v2.2.15) `win-x64` + 私有 .NET 10.0.16 | Garnet 源码 MIT，另审 .NET 二进制分发条款、第三方声明和 VC++ 运行库 | 认证、锁、原子取件、重投及 AOF 重启通过。拒绝使用原生 `BRPOP` 的组合。                         |
| Celery 5.6.3         | Windows 原生 `threads` 与仓内 `custom` 候选池                                                                  | BSD-3-Clause、仓内许可                                              | `threads` 无法物理取消。`custom` 已验软硬超时和任务树回收。见 [Windows 实测](windows-x64.md)。 |
| Python / uv / PyO3   | CPython `3.12.16`，`cp312-win_amd64`                                                                           | PSF-2.0、MIT / Apache-2.0、仓内许可                                 | 离线安装通过，不等于无编译器的全新终端验收。                                                   |
| FFmpeg / ffprobe     | Gyan `9.1-full_build`                                                                                          | 含 `--enable-gpl`，须换构建或履行 GPL 义务                          | H.264 编解码、探针、中文空格路径抽帧通过。                                                     |
| libvips + ICC        | `libvips 8.19.0`、`pyvips 3.1.1`                                                                               | LGPL-2.1+ 动态库，发行 ICC 单独锁定                                 | 生成测试 sRGB profile，色彩转换、无损 WebP 回读通过。                                          |
| pycocotools / DuckDB | `2.0.11` / `1.5.2`                                                                                             | BSD-2-Clause / MIT                                                  | RLE、面积、IoU、中文路径写入与只读重开通过。                                                   |

Garnet 归档 `win-x64-based-readytorun.zip` SHA-256 `4edb21afc42d036b2e7feca27e982377988097428e32d0cdf300c07ca822d42a`，`GarnetServer.exe` SHA-256 `65347233b2b3abe0711595e7ca936468c22b6abc648dac19cfd23e75c53cfa5a`。它不是自包含程序。实测加载 [Microsoft .NET x64](https://builds.dotnet.microsoft.com/dotnet/Runtime/10.0.16/dotnet-runtime-10.0.16-win-x64.zip) 私有 `coreclr.dll`，运行库归档 SHA-512 `49d59abed15d08c1369a9b8b4441dc472ef95a915d38c0c1090d0b2d6b5fa9e430cf4e6a410629afeab54dac4b3b0d102ebcdc07ae3930f5954dcf8fe0c30858`。附带的部分 DLL 导入 `MSVCP140`、`VCRUNTIME140` 或 `VCRUNTIME140_1`，尚未验证在干净系统上的依赖闭合。

### 2.3 macOS arm64（Apple M4 Pro，已实测）

| 组件                           | 实测来源与版本                                                                             | 架构 / 形态                            | 摘要 / 签名与 `otool -L` 审计                                                                                                                                                                                | 许可与再分发条件                                                                 | 实测结论与打包前提                                                                                                                                                                                               | 状态                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **PostgreSQL 16**              | Homebrew `postgresql@16` `16.16`（Cellar `78 MiB`，`postgres` 主二进制 `8.0 MiB`）         | `arm64` Mach-O 动态链接                | `codesign`: `adhoc`, `TeamIdentifier=not set`；`otool -L` 链接 `/opt/homebrew/opt/{gettext,zstd,lz4,openssl@4,krb5,icu4c@79}/lib/*.dylib` 与系统 `libxml2`/`libpam`/`libz`/`LDAP`                            | PostgreSQL License（允许随包再分发）                                             | `initdb`、`pgcrypto`、`btree_gist`、6 受限角色、Alembic `0004`、`pg_dump`/`pg_restore` 与 `SIGKILL` 恢复全部通过；发行须改用可重定位 `@rpath` 构建并做 Developer ID 签名与公证                                   | `通过`（运行/恢复）；`待打包`（`@rpath` + 签名公证）           |
| **RustFS 1.1.0**               | GitHub Release 官方 `rustfs-macos-aarch64-v1.1.0.zip`（解压后 `685.2 MiB`）                | `arm64` Mach-O（未 strip，零第三方库） | zip SHA256：`952482d9a68feab924efd9e42ca6c7eecca3235c53f424a1b97a12c63662efb4`（与官方 `SHA256SUMS` 一致）；`otool -L` 仅依赖系统 Frameworks 与 `/usr/lib/{libobjc,libiconv,libSystem}`；`codesign`: `adhoc` | Apache-2.0（允许随包再分发，保留 LICENSE/NOTICE）                                | 全量 S3 语义（`VersionId`、条件写、预签名、Range、分片、生命周期）、`SIGKILL` 恢复与 `test_storage.py`（9/9）全部通过；零第三方动态库，可直接重定位；发行须确认 strip 体积并签名公证                             | `通过`（运行/恢复）；`待打包`（未 strip + 签名公证）           |
| **队列 Broker（Valkey 优先）** | Homebrew `valkey` `9.2.2`（Cellar `3.9 MiB`，`valkey-server` `2.75 MiB`）                  | `arm64` Mach-O 动态链接                | `codesign`: `adhoc`；`otool -L` 仅依赖 `/usr/lib/libSystem.B.dylib` 与 `/opt/homebrew/opt/openssl@4/lib/{libssl,libcrypto}.4.dylib`                                                                          | Valkey: BSD-3-Clause（允许再分发）；Redis 7.4+/8.x: RSALv2/SSPLv1/AGPLv3（拒）   | AOF `appendfsync always`、`SIGKILL` 恢复 0 丢失、Kombu 发布/未确认重投/确认及真实 Celery Worker/Beat 接入全部通过；发行须将 `libssl`/`libcrypto` 打包为 `@rpath` 并签名公证                                      | `通过`（Valkey）；`拒绝/阻塞`（Redis 7.4+/8.x 随包）           |
| **Celery Worker 执行池**       | `celery 5.6.3` `prefork`（`apps/api/app/workers/celery_app.py`）                           | `arm64` POSIX `prefork`                | 随 `apps/api/.venv`（`308 MiB`）                                                                                                                                                                             | BSD-3-Clause                                                                     | 实测心跳、Beat（47 项）、`soft_time_limit`、硬超时 `SIGKILL`、`revoke(terminate=True)` 物理退出恢复与 `worker_max_memory_per_child` 回收全部通过，默认未触发 ObjC `fork()` 崩溃                                  | `通过`                                                         |
| **Python / uv / PyO3 wheel**   | `uv 0.9.9`（`40 MiB`）+ `python-build-standalone` CPython `3.12.12`（`63 MiB`）+ `maturin` | `arm64` Mach-O                         | `yoao_native-0.1.0-cp312-cp312-macosx_11_0_arm64.whl`（`272 KiB`，`.so` `674 KiB`）`otool -L` 仅依赖 `@rpath/yoao_native...` + `/usr/lib/{libiconv,libSystem}`；`codesign`: `adhoc`                          | PSF-2.0 / MIT / Apache-2.0 / 仓内许可                                            | 离线构建并 `--offline` 安装 `yoao_filesystem_read` 与 `yoao_native` 非 editable wheel 至全新 `uv venv` `site-packages` 导入均通过；发行前对 `.so`/二进制补 Developer ID 签名公证                                 | `通过`                                                         |
| **FFmpeg / ffprobe**           | Homebrew `ffmpeg` `9.1_1`（Cellar `53 MiB`；另检出 x-cmd 路径旧版 `6.0` 含 `nonfree`）     | `arm64` Mach-O 动态链接                | `codesign`: `adhoc`；`otool -L` 链接 `/opt/homebrew/Cellar/ffmpeg/9.1_1/lib/lib*.dylib` + Apple Media Frameworks                                                                                             | Homebrew 含 `--enable-gpl`（`libx264`/`libx265`），**不可直接随闭源/宽松包分发** | 软件 H.264 编码、探针、抽帧以及 Apple M4 Pro `h264_videotoolbox` 硬编 + `-hwaccel videotoolbox` 硬解全部通过；发行须切换为 LGPL arm64 构建（保留 `--enable-videotoolbox`）并签名公证                             | `拒绝/阻塞`（Homebrew GPL 构建不可直接随包）；运行/硬解 `通过` |
| **libvips + ICC**              | Homebrew `vips` `8.19.0`（Cellar `6.0 MiB`）+ `pyvips 3.1.1` + 系统 `sRGB Profile.icc`     | `arm64` dylib（sdist-only `pyvips`）   | `codesign`: `adhoc`；`otool -L` 链接 `/opt/homebrew/opt/{glib,gettext,libarchive,fftw,mozjpeg,libpng,webp,...}/lib/*.dylib`                                                                                  | `libvips`: LGPL-2.1+；`pyvips`: MIT；Apple 系统 ICC 不可再分发（须换 CC0 ICC）   | 已修复 `scripts/dev-bootstrap.py` 自动写入 `DYLD_FALLBACK_LIBRARY_PATH` 且由 `YOAO_DYLD_FALLBACK_LIBRARY_PATH` 跨越 `/usr/bin/sandbox-exec` SIP 边界恢复，沙箱内外 `pyvips` 均通过；发行须 `@rpath` 打包+CC0 ICC | `通过`（运行/引导/沙箱已闭环）；`待打包`（`@rpath` + CC0 ICC） |
| **pycocotools / DuckDB**       | PyPI `pycocotools 2.0.11` + `duckdb 1.5.2`                                                 | `universal2` / `arm64` wheel           | `uv.lock` 已锁定 `pycocotools-2.0.11-cp312-abi3-macosx_10_13_universal2.whl`（`otool -L` 仅依赖 `/usr/lib/libSystem.B.dylib`）与 `duckdb-1.5.2-cp312-cp312-macosx_11_0_arm64.whl`                            | BSD-2-Clause / MIT                                                               | RLE 编解码/面积/IoU（`area=64.0, iou=1.0`）与 DuckDB 文件写入及只读重开均通过，目标机无需编译器                                                                                                                  | `通过`                                                         |

---

## 3. Linux x86_64 实测指标与验证证据

所有实测均在独立临时目录、随机回环端口（`127.0.0.1`）运行，测试结束后已停止全部进程并删除临时目录，零残留进程。

### 3.1 组件包体积、冷启动、空闲内存与崩溃恢复实测

| 组件                                                                                   | 实测二进制/环境体积                                                                    | 冷启动耗时                                                                            | 空闲常驻内存（RSS）                       | `SIGKILL` 崩溃恢复耗时                             | 恢复后数据完整性                          |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------- | ----------------------------------------- |
| **PostgreSQL 16.16**（含 `initdb` + Alembic）                                          | `postgres` 主二进制 `11 MiB`（Pixi 运行时共享库环境共 `752 MiB`，含 PG+Redis+libvips） | `initdb`: `358.3 ms`；`pg_ctl start`: `107.5 ms`；`alembic upgrade head`: `2955.6 ms` | `57.93 MiB`（进程树合计）                 | `509.0 ms`（`kill -9` postmaster -> WAL 重放就绪） | 0 丢失（已提交行完整回读）                |
| **RustFS 1.1.0**                                                                       | `720 MiB`（`754,278,648 B`，`not stripped` static-pie）                                | `256.5 ms`（进程启动至 `/health` 200）                                                | `177.97 MiB`                              | `113.0 ms`（`kill -9` -> `/health` 200）           | 0 丢失（对象与精确 `VersionId` 完整回读） |
| **Redis 8.12.2**（AOF `appendfsync always`）                                           | `redis-server` `22 MiB`                                                                | `1642.1 ms`                                                                           | `13.61 MiB`                               | `559.4 ms`（`kill -9` -> AOF 重放就绪）            | 0 丢失（队列 sentinel 完整回读）          |
| **Celery Worker**（`app.workers.celery_app`, `prefork`, `-Q default --concurrency=1`） | `apps/api/.venv` `442 MiB` + 托管 CPython `114 MiB` + `uv` `63 MiB`                    | `3610.6 ms`（至 `HeartbeatStep` 写入 `celery:hb:*`）                                  | `640.83 MiB`（主进程 + 1 prefork 子进程） | —                                                  | —                                         |
| **Celery Beat**（`app.workers.celery_app`, 47 条调度）                                 | 复用 `apps/api/.venv`                                                                  | `2802.3 ms`（至 `beat: Starting...`）                                                 | `331.94 MiB`                              | —                                                  | —                                         |

### 3.2 功能与契约验证记录

1. **PostgreSQL 16.16 隔离验证**：
   - `CREATE EXTENSION pgcrypto` 与 `CREATE EXTENSION btree_gist` 成功，SHA-256 `digest()` 正常。
   - `alembic upgrade head` 单头迁移全量通过（`2955.6 ms`）。
   - 创建 6 个受限角色（`yoao_app`、`yoao_asset_cleanup`、`yoao_jobs_dispatch_relay_client`、`yoao_jobs_publication_client`、`yoao_asset_media_worker_client`、`yoao_asset_image_worker_client`），应用 `pg-lan-production-grants.sql`、`pg-jobs-grants.sql`、`pg-assets-grants.sql`；验证 `yoao_app` 可 `SELECT users` 且被拒绝 `CREATE TABLE`。
   - `pg_dump -Fc`（`353.5 ms`, `14,006,974 B`）与 `pg_restore` 到新库 `annotation_restored`（`4498.6 ms`）数据校验一致。
   - `SIGKILL` 强杀 postmaster 后重启 WAL 恢复（`509.0 ms`），崩溃前已提交记录完好。
2. **RustFS 1.1.0 原生 S3 语义与网关测试**：
   - 版本化桶精确 `VersionId` 写入/读取、覆盖写入后按旧 `VersionId` 读取与定点删除旧版本：全部通过。
   - 条件写 `IfNoneMatch="*"`（重复写返回 `412`）与 `IfMatch=<etag>`（错 ETag 返回 `412`，匹配成功）：全部通过。
   - 预签名 PUT / GET URL（真实 `httpx` 请求）：全部通过。
   - `Range: bytes=0-10` 部分读：通过。
   - 分片上传（`5 MiB` + `16 KiB` 两片合并，SHA-256 与精确 `VersionId` 校验）：通过。
   - 桶生命周期配置写入与回读：通过。
   - `SIGKILL` 强杀重启（`113.0 ms`）后普通对象与分片对象精确 `VersionId` 完整回读：通过。
   - `apps/storage-gateway/tests/test_storage.py`：`9 passed in 0.83s`。
3. **Redis + 真实 Celery 应用与信号测试**：
   - 真实 `celery -A app.workers.celery_app worker --pool=prefork --concurrency=1 -Q default` 启动并由 `HeartbeatStep` 写入 `celery:hb:*` / `celery:hb-meta:*`（`queues: ["default"]`, `direct_queue: true`），`worker_max_memory_per_child=512000`。
   - 通过真实 Kombu/Redis 代理验证消息发布、消费、未确认重投（`requeue`）与 `ack()`：通过。
   - 真实 `celery -A app.workers.celery_app beat` 加载全部 47 条调度项并启动：通过。
   - `apps/api/tests/test_worker_signals.py`（19 用例）与 `apps/api/tests/test_celery_app.py`（22 用例）在一次性 PostgreSQL 16.16 `annotation_test` 库上合计 **`41 passed in 5.94s`**。
4. **媒体与 Python 离线工具链验证**：
   - `ffmpeg` / `ffprobe`：合成 H.264/MP4、JSON 流探针与 PNG 抽帧全部通过。
   - `pyvips 3.1.1` / `libvips 8.19.0` + `/usr/share/color/icc/sRGB.icc`：ICC 转换与 WebP 编码通过。
   - `pycocotools 2.0.11`：RLE 编解码、面积与 IoU 计算通过。
   - `duckdb 1.5.2`：文件型数据库写入与只读重开查询通过。
   - 离线非 editable 安装：使用 `uv build --wheel --offline` 构建 `yoao_filesystem_read-0.1.0-py3-none-any.whl`，在全新 `uv venv` 中 `--offline` 安装并从 `site-packages` 成功导入 `yoao_filesystem_read.roots.RootSpec`。

---

## 3.3 macOS arm64（Apple M4 Pro）实测指标与验证证据

所有实测均在 macOS 27.2.1（Darwin 27.2.0 `arm64`，Apple M4 Pro）独立临时目录、随机回环端口（`127.0.0.1:15461–15466` / `16391–16394` / `19011–19014`）运行，测试结束后已停止全部进程并删除临时目录，零残留进程。

### 组件包体积、冷启动、空闲内存与崩溃恢复实测（macOS arm64）

| 组件                                                                                   | 实测二进制/环境体积                                                     | 冷启动耗时                                                                            | 空闲常驻内存（RSS）                       | `SIGKILL` 崩溃恢复耗时                             | 恢复后数据完整性                         |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------- | ---------------------------------------- |
| **PostgreSQL 16.16**（Homebrew arm64，含 `initdb` + Alembic）                          | `postgres` 主二进制 `8.0 MiB`（Cellar 合计 `78 MiB`）                   | `initdb`: `370.3 ms`；`pg_ctl start`: `118.6 ms`；`alembic upgrade head`: `1460.8 ms` | `47.98 MiB`（6 进程合计）                 | `880.3 ms`（`kill -9` postmaster -> WAL 重放就绪） | 0 丢失（已提交行完整回读）               |
| **RustFS 1.1.0**（官方 `rustfs-macos-aarch64-v1.1.0.zip`）                             | `685.2 MiB`（`718,481,400 B`，未 strip Mach-O arm64，零第三方 dylib）   | `70.8 ms`（进程启动至 `/health` 200）                                                 | `117.64 MiB`                              | `46.6 ms`（`kill -9` -> `/health` 200）            | 0 丢失（普通与分片对象精确 `VersionId`） |
| **Valkey 9.2.2**（BSD-3-Clause，AOF `appendfsync always`）                             | `valkey-server` `2.75 MiB`（Cellar 合计 `3.9 MiB`）                     | `33.6 ms`（至 `PING -> PONG`）                                                        | `7.50 MiB`                                | `52.1 ms`（`kill -9` -> AOF 重放就绪）             | 0 丢失（队列 sentinel 完整回读）         |
| **Celery Worker**（`app.workers.celery_app`, `prefork`, `-Q default --concurrency=1`） | `apps/api/.venv` `308 MiB` + 托管 CPython 3.12 `63 MiB` + `uv` `40 MiB` | `2478.7 ms`（至 `HeartbeatStep` 写入 `celery:hb:*`）                                  | `344.70 MiB`（主进程 + 1 prefork 子进程） | —                                                  | —                                        |
| **Celery Beat**（`app.workers.celery_app`, 47 条调度）                                 | 复用 `apps/api/.venv`                                                   | `1898.9 ms`（至 `beat: Starting...`）                                                 | `308.00 MiB`                              | —                                                  | —                                        |

### macOS arm64 功能、Celery `prefork` 与契约实测记录

1. **PostgreSQL 16.16 隔离验证**：
   - `pgcrypto`（SHA-256 `digest()` 校验通过）与 `btree_gist` 扩展可用，`alembic upgrade head` 单头 `0004` 迁移通过（`1460.8 ms`）。
   - 6 个受限角色 + 3 份授权 SQL 应用通过；验证 `yoao_app` 可 `SELECT count(*) FROM users` 且 `CREATE TABLE` 返回 `permission denied for schema public`。
   - `pg_dump -Fc`（`411.2 ms`, `14,007,173 B`）与 `pg_restore` 至新库 `annotation_restored`（`1401.9 ms`）校验一致；`SIGKILL` postmaster 后 WAL 恢复（`880.3 ms`）0 丢失。
2. **RustFS 1.1.0 原生 S3 语义与网关测试**：
   - 官方 zip SHA256 与 `SHA256SUMS` 一致；版本化 `VersionId` 写入/覆盖/旧版本读取/旧版本定点删除、`IfNoneMatch="*"`（412）与 `IfMatch`（412/200）、`httpx` 真实预签名 PUT/GET、`Range: bytes=0-10`（206）、`5 MiB + 16 KiB` 分片上传 SHA-256 与 `VersionId`、生命周期配置往返、`SIGKILL` 恢复（`46.6 ms`）全部通过。
   - `apps/storage-gateway/tests/test_storage.py`：**9/9 passed**（`0.23s`）。
3. **Valkey 9.2.2 + 真实 Celery `prefork` 行为探针与自动化测试**：
   - Valkey 9.2.2 AOF `SIGKILL` 恢复（`52.1 ms`）与 Kombu 发布/未确认 `requeue()`/`ack()`/队列归零（`LLEN == 0`）全部通过。
   - 真实 `app.workers.celery_app` Worker（`--pool=prefork --concurrency=1 -Q default`）写入 `celery:hb:*` 与 `celery:hb-meta:*`（`worker_max_memory_per_child=512000`），Beat 加载全部 47 条调度。
   - **macOS `prefork` 专项探针**（未设置 `OBJC_DISABLE_INITIALIZE_FORK_SAFETY`，父子进程均调用 `urllib.request.getproxies()` 与 `pyvips.Image.black(64, 64)`）：未触发 Objective-C `fork()` 崩溃；`soft_time_limit=1` 正确捕获 `SoftTimeLimitExceeded`；`time_limit=1` 触发 `TimeLimitExceeded` 并以 `SIGKILL` 物理终止子进程（`child_still_alive=False`）；`app.control.revoke(..., terminate=True, signal="SIGKILL")` 物理终止子进程且新子进程恢复接单；`worker_max_memory_per_child=50_000` KiB 下 1 MiB 任务不误回收，80 MiB 分配任务后触发真实子进程回收（PID `65600` → `65674`，确认 `billiard` 在 macOS 正确换算 `ru_maxrss` 字节单位）。
   - 在一次性 macOS PostgreSQL 16.16 `annotation_test` 上：`apps/api/tests/test_celery_app.py`（22）+ `test_worker_signals.py`（19）共 **41/41 passed**；`scripts/tests/test_dev_bootstrap.py` **10/10 passed**。
4. **媒体与 Python 离线工具链验证**：
   - `ffmpeg 9.1` / `ffprobe`：软件 H.264 编码、JSON 探针、PNG 抽帧以及 Apple M4 Pro `h264_videotoolbox` 硬编与 `-hwaccel videotoolbox` 硬解全部通过（确认 Homebrew 含 `--enable-gpl`，发行须改用 LGPL 构建）。
   - `pyvips 3.1.1` / `libvips 8.19.0`：已修复 `scripts/dev-bootstrap.py`（自动探测 Homebrew `postgresql@16`/`valkey`/`lib` 并导出 `DYLD_FALLBACK_LIBRARY_PATH`）及 `runtime_manifest.py`/`yoao_host.py`（以 `YOAO_DYLD_FALLBACK_LIBRARY_PATH` + 非 SIP 解释器 `execvp` 桥接跨越 `/usr/bin/sandbox-exec` SIP 剥离）；非沙箱 ICC/WebP 编码（`3840 B`）与 macOS Seatbelt 沙箱化 `celery-worker-image-pyramid` 内实跑 `import pyvips` 均通过。
   - `pycocotools 2.0.11`（`universal2` 仅依赖 `libSystem.B.dylib`）RLE/面积/IoU 与 `duckdb 1.5.2`（`arm64`）持久化只读重开均通过。
   - 离线非 editable 安装：`uv build --wheel --offline packages/filesystem-read` 生成 `yoao_filesystem_read-0.1.0-py3-none-any.whl`，与本地构建的 `yoao_native-0.1.0-cp312-cp312-macosx_11_0_arm64.whl` 一同 `--offline` 安装至全新 `uv venv` 的 `site-packages` 并成功导入调用 `yoao_native.host_boot_id()`（返回 `kern.bootsessionuuid` 标准 UUID）。

---

## 4. 下一步解阻建议（供 D3b / 架构决策）

1. **macOS 和 Linux 队列候选**：两端已用 Valkey 9.2.2 验证 AOF、Worker 与 Beat。尚未替换开发栈默认 Redis，不据此批准再分发。
2. **Windows 原生队列与执行池**：当前候选保留 Celery。[独立进程池](../../../../apps/api/app/workers/windows_pool.py)已通过单任务控制和软硬超时专项，[桌面传输](../../../../apps/api/app/workers/windows_queue.py)配合 Garnet 已通过断连、重启和[建任务作业恢复](#业务作业崩溃恢复)。仍需验证完整宿主隔离、安装包启动参数和再分发许可。
3. **补齐 Windows 普通用户实测**：复验受限角色、完整 S3 语义、崩溃恢复、离线启动和无越权访问。Garnet 的协议结果不抵消线程池的失败。
4. **macOS 与三端发行打包收口**：
   - 为 macOS 发行包制作 `@rpath` 可重定位的 PostgreSQL 16、Valkey、libvips 与 LGPL+VideoToolbox FFmpeg 二进制，附带 CC0 sRGB ICC，确认 RustFS 官方二进制是否可 strip（当前 macOS 685.2 MiB / Linux 720 MiB），并对全部 Mach-O 可执行文件与 `.dylib`/`.so` 完成 Developer ID 签名与公证；
   - macOS D1a 原生监督器、跨平台进程原语与 Seatbelt 沙箱隔离均已修复并通过对抗性复核（详见 [macos-arm64.md](macos-arm64.md)）。
